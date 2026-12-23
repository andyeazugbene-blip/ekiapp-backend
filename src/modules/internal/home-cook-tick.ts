/**
 * The clock for things buyers and sellers wait on: planned messages, waitlist
 * emails once a meal is back or opens to everyone, cooking day minimums, and
 * bookings that run out of time.
 *
 * Vercel's own timer runs once a day and GitHub's scheduled runs arrive hours
 * apart, so ordinary visits also move the clock: after a response is sent, at
 * most once every five minutes across all servers, whatever is due is run.
 */
import type { NextFunction, Request, Response } from "express";

import { keepAlive } from "../../lib/after-response";
import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { finishGiftCardRefunds } from "../gift-cards/gift-card-payment";
import { cookInvitesService } from "../growth/cook-invites.service";
import { campaignsService } from "../growth/campaigns.service";
import { bookingsService } from "../home-cook/bookings.service";
import { askForReposts } from "../home-cook/card-reposts";
import { decideCookingDays } from "../home-cook/cooking-day-minimum";
import { demandService } from "../home-cook/demand.service";
import { experiencesService } from "../home-cook/experiences.service";
import { remindKitchens } from "../home-cook/kitchen-reminders";
import { mealPlansService } from "../home-cook/meal-plans.service";
import { withJobLock } from "./job-lock";

const NAME = "home-cook-tick";
const EVERY = 5 * 60_000;
const REMINDERS = "kitchen-reminders";
const HOURLY = 60 * 60_000;
const ASK_EVERY = 60_000;

/** The same names as the daily run, so the two never do the same job at once. */
const TASKS: [string, () => Promise<Record<string, unknown>>][] = [
  ["Seller campaigns that are due", () => campaignsService.runDue()],
  ["Home Cook: cooking days that needed a minimum", () => decideCookingDays()],
  ["Home Cook: requests running out, balance reminders, booking refunds", () => bookingsService.sweep()],
  ["Home Cook: event minimums and finished events", () => experiencesService.sweep()],
  ["Home Cook: ask sellers to repost a changed card", () => askForReposts()],
  ["Home Cook: free months for inviting a cook", () => cookInvitesService.sweep()],
  ["Home Cook: regular meal boxes", () => mealPlansService.sweep()],
  ["Gift cards: refunds that were cut off", () => finishGiftCardRefunds()],
  ["Waitlists: tell waiting buyers once a meal is back", () => demandService.sweep()],
  ["Home Cook: setup and ingredient reminders", async () => ((await claimTick(new Date(), REMINDERS, HOURLY)) ? remindKitchens() : { waiting: true })],
];

export async function runHomeCookTick(): Promise<Record<string, unknown>> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) return { off: true };
  const results: Record<string, unknown> = {};
  for (const [name, task] of TASKS) {
    try { results[name] = await withJobLock(name, task); }
    catch (error) {
      logger.error(`${name} failed`, serializeError(error));
      results[name] = { failed: true };
    }
  }
  return results;
}

/** True for one caller in each period, five minutes unless said otherwise, however many servers ask. */
export async function claimTick(now = new Date(), name = NAME, every = EVERY): Promise<boolean> {
  const moved = await prisma.jobTick.updateMany({ where: { name, ranAt: { lt: new Date(now.getTime() - every) } }, data: { ranAt: now } });
  if (moved.count > 0) return true;
  const added = await prisma.jobTick.createMany({ data: [{ name, ranAt: now }], skipDuplicates: true });
  return added.count > 0;
}

let askedAt = 0;
export function trafficClock(request: Request, response: Response, next: NextFunction): void {
  const now = Date.now();
  if (process.env.NODE_ENV !== "test" && now - askedAt > ASK_EVERY && !request.path.startsWith("/api/internal")) {
    const keep = keepAlive();
    if (keep) {
      askedAt = now;
      keep(new Promise<void>((done) => {
        response.once("close", () => {
          void claimTick()
            .then((mine) => (mine ? runHomeCookTick() : null))
            .catch((error) => logger.warn("Timed jobs after a visit failed", serializeError(error)))
            .finally(done);
        });
      }));
    }
  }
  next();
}
