/**
 * Card-free membership trial and the free allowance (Home Cook handbook, section 10).
 *
 * - One trial per business, started without a card and never charged.
 * - During the trial: no limit on live listings or cooking days.
 * - Free: the default seller plan's listing limit (an admin setting) across
 *   foodstuffs, meals, chef packages and event templates, plus a monthly number
 *   of cooking days (FREE_COOKING_DROPS_PER_MONTH).
 * - When the trial ends without a membership, listings over the free limit are
 *   paused and marked, never deleted. Orders, bookings, tickets and payouts are
 *   untouched. "Restore" brings back only listings paused this way.
 *
 * The card-free trial is offered only while the HOME_COOK switch and the
 * CARD_FREE_TRIAL setting are on, so live Foodstuff sellers see no change.
 */
import type { Request } from "express";
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { launchSettingsService } from "../admin/launch-settings.service";
import { hasOpenIncident } from "../home-cook/food-incidents.service";
import { tellCook } from "../home-cook/buyer-messages";
import { addMonths, offerText, runningOffer, waitingOffer } from "./membership-offer-rules";
import { LIVE_LISTING, runningTrial } from "./membership-rules";
import { subscriptionsService } from "./subscriptions.service";

const DAY_MS = 86_400_000;
const SOLD = ["DELIVERED", "COMPLETED"] as const;

export type ListingKind = "FOODSTUFF" | "MEAL" | "CHEF_PACKAGE" | "EXPERIENCE";
export type Listing = { id: string; title: string; kind: ListingKind; sales: number; publishedAt: Date };

function kindOf(row: { offerType: string; meal: unknown; chefPackage: unknown; experience: unknown }): ListingKind {
  if (row.meal) return "MEAL";
  if (row.chefPackage) return "CHEF_PACKAGE";
  if (row.experience) return "EXPERIENCE";
  return "FOODSTUFF";
}

/** Highest completed sales first, then the earliest published. */
export function rankForKeeping(listings: Listing[]): Listing[] {
  return [...listings].sort((a, b) => b.sales - a.sales || a.publishedAt.getTime() - b.publishedAt.getTime() || a.id.localeCompare(b.id));
}

/** Which listings stay live: the seller's own choice first, then the ranking, up to the limit. */
export function chooseKept(listings: Listing[], chosen: string[], limit: number): Set<string> {
  const live = new Set(listings.map((entry) => entry.id));
  const kept = chosen.filter((id) => live.has(id)).slice(0, limit);
  for (const entry of rankForKeeping(listings)) {
    if (kept.length >= limit) break;
    if (!kept.includes(entry.id)) kept.push(entry.id);
  }
  return new Set(kept);
}

/** First day of the month in the seller's time zone, as a UTC instant at that local midnight's UTC date. */
export function monthStart(now: Date, timeZone: string): Date {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  return new Date(Date.UTC(year, month - 1, 1));
}

async function cardFreeTrialOffered(): Promise<boolean> {
  const [homeCook, trial, days] = await Promise.all([launchSettingsService.isOn("HOME_COOK"), launchSettingsService.isOn("CARD_FREE_TRIAL"), launchSettingsService.get("VENDOR_TRIAL_DAYS")]);
  return homeCook && trial && days > 0;
}


async function paidMember(vendorId: string): Promise<boolean> {
  const plan = await subscriptionsService.planForVendor(vendorId);
  return plan.monthlyPriceCents > 0;
}

async function liveListings(vendorId: string): Promise<Listing[]> {
  const rows = await prisma.product.findMany({
    where: { vendorId, ...LIVE_LISTING },
    select: { id: true, title: true, offerType: true, publishedAt: true, createdAt: true, meal: { select: { productId: true } }, chefPackage: { select: { productId: true } }, experience: { select: { productId: true } } },
  });
  if (rows.length === 0) return [];
  const sales = await prisma.orderItem.groupBy({ by: ["productId"], where: { productId: { in: rows.map((r) => r.id) }, order: { status: { in: [...SOLD] } } }, _sum: { quantity: true } });
  const sold = new Map(sales.map((s) => [s.productId, s._sum.quantity ?? 0]));
  return rows.map((row) => ({ id: row.id, title: row.title, kind: kindOf(row), sales: sold.get(row.id) ?? 0, publishedAt: row.publishedAt ?? row.createdAt }));
}

async function pauseListing(id: string, kind: ListingKind, at: Date): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.product.update({ where: { id }, data: { membershipPausedAt: at, ...(kind === "FOODSTUFF" ? { isActive: false } : {}) } });
    if (kind === "MEAL") await tx.meal.update({ where: { productId: id }, data: { status: "PAUSED" } });
    if (kind === "CHEF_PACKAGE") await tx.chefPackage.update({ where: { productId: id }, data: { status: "PAUSED" } });
    if (kind === "EXPERIENCE") await tx.experience.update({ where: { productId: id }, data: { status: "PAUSED" } });
  });
}

async function freeLimits(vendorId: string) {
  const plan = await subscriptionsService.planForVendor(vendorId);
  const drops = await launchSettingsService.get("FREE_COOKING_DROPS_PER_MONTH");
  return { listings: plan.maxProducts, drops, planName: plan.name, paid: plan.monthlyPriceCents > 0 };
}

async function timeZoneOf(vendorId: string): Promise<string> {
  return (await prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { timeZone: true } }))?.timeZone ?? "UTC";
}

async function dropsUsed(vendorId: string, now = new Date()): Promise<number> {
  return prisma.cookingDay.count({ where: { vendorId, freeDrop: true, publishedAt: { gte: monthStart(now, await timeZoneOf(vendorId)) } } });
}

async function vendorOf(userId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true, storeName: true, contactEmail: true, user: { select: { email: true } } } });
  if (!vendor) throw new AppError("Vendor profile not found", 404);
  return vendor;
}

async function restorable(vendorId: string) {
  const rows = await prisma.product.findMany({
    where: { vendorId, membershipPausedAt: { not: null } },
    select: { id: true, title: true, offerType: true, stock: true, adminUnpublishedAt: true, publishedAt: true, createdAt: true, meal: { select: { productId: true, status: true } }, chefPackage: { select: { productId: true, status: true } }, experience: { select: { productId: true, status: true } } },
    orderBy: { membershipPausedAt: "asc" },
  });
  const out: { id: string; title: string; kind: ListingKind; ready: boolean; why: string | null }[] = [];
  for (const row of rows) {
    const kind = kindOf(row);
    let why: string | null = null;
    if (row.adminUnpublishedAt) why = "Eki took this off sale";
    else if (kind === "FOODSTUFF" && row.stock <= 0) why = "Out of stock";
    else if (kind === "MEAL" && (await hasOpenIncident(row.id))) why = "A food safety report is open";
    out.push({ id: row.id, title: row.title, kind, ready: !why, why });
  }
  return out;
}

export async function tellSellerByEmail(vendorId: string, title: string, body: string) {
  try {
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { storeName: true, contactEmail: true, user: { select: { email: true } } } });
    const to = vendor?.contactEmail || vendor?.user.email;
    if (!to) return;
    const mail = emailTemplates.sellerNotice({ title, body, storeName: vendor!.storeName });
    await enqueueEmail({ to, subject: mail.subject, html: mail.html });
  } catch (error) {
    logger.error("Could not email the seller about their trial", { vendorId, errorMessage: error instanceof Error ? error.message : String(error) });
  }
}

export const membershipTrialService = {
  /** Throws FREE_ALLOWANCE_USED when publishing one more listing goes over the free limit. */
  assertListingRoom: (vendorId: string) => subscriptionsService.enforceProductLimit(vendorId),

  /** Called as a cooking day opens. Returns whether it counts toward the free monthly cooking days. */
  async claimCookingDrop(vendorId: string): Promise<boolean> {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return false;
    if (await runningTrial(vendorId)) return false;
    if (await paidMember(vendorId)) return false;
    const limit = await launchSettingsService.get("FREE_COOKING_DROPS_PER_MONTH");
    const used = await dropsUsed(vendorId);
    if (used >= limit) {
      throw new AppError(`You've used your ${limit} free cooking days this month.`, 403, { limit, used }, "FREE_DROPS_USED");
    }
    return true;
  },

  async status(userId: string) {
    const vendor = await vendorOf(userId);
    const now = new Date();
    const [trial, limits, listings, paused, offered, firstOrder, ordersCount, trialDays, followers] = await Promise.all([
      prisma.membershipTrial.findUnique({ where: { vendorId: vendor.id } }),
      freeLimits(vendor.id),
      liveListings(vendor.id),
      restorable(vendor.id),
      cardFreeTrialOffered(),
      prisma.order.findFirst({ where: { vendorId: vendor.id, status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } }, orderBy: { createdAt: "asc" }, select: { id: true, orderNumber: true, createdAt: true } }),
      prisma.order.count({ where: { vendorId: vendor.id, status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } } }),
      launchSettingsService.get("VENDOR_TRIAL_DAYS"),
      prisma.vendorFollow.count({ where: { vendorId: vendor.id } }),
    ]);
    const running = trial && !trial.endedAt && trial.endsAt > now ? trial : null;
    const sub = await prisma.vendorSubscription.findUnique({ where: { vendorId: vendor.id }, select: { trialStartedAt: true, stripeSubscriptionId: true, status: true } });
    const kind = limits.paid ? "MEMBER" : running ? "TRIAL" : "FREE";
    const offer = (await runningOffer(vendor.id, now)) ?? (await waitingOffer(vendor.id, now));
    const daysLeft = running ? Math.max(1, Math.ceil((running.endsAt.getTime() - now.getTime()) / DAY_MS)) : 0;
    const keepLimit = limits.listings === -1 ? listings.length : limits.listings;
    const ranked = rankForKeeping(listings);
    const kept = chooseKept(listings, trial?.keepIds ?? [], keepLimit);
    return {
      kind,
      planName: limits.planName,
      paysByCard: !!sub?.stripeSubscriptionId && (sub.status === "ACTIVE" || sub.status === "PAST_DUE"),
      offer: offer ? { text: offerText(offer), waiting: offer.status === "PENDING", until: offer.status === "PENDING" ? offer.claimBy : offer.endsAt } : null,
      canStartTrial: kind === "FREE" && offered && (!trial || trial.source === "REWARD") && !sub?.trialStartedAt,
      trialDays,
      trial: trial
        ? { startedAt: trial.startedAt, endsAt: trial.endsAt, endedAt: trial.endedAt, daysLeft, endingSoon: !!running && daysLeft <= 7, pausedCount: trial.pausedCount, keepChosen: !!trial.keepChosenAt }
        : null,
      listings: { used: listings.length, limit: kind === "FREE" ? limits.listings : -1, freeLimit: limits.listings },
      cookingDays: { used: kind === "FREE" ? await dropsUsed(vendor.id, now) : 0, limit: kind === "FREE" ? limits.drops : -1, freeLimit: limits.drops },
      keep: {
        limit: keepLimit,
        willPause: running && keepLimit !== -1 ? Math.max(0, listings.length - keepLimit) : 0,
        items: ranked.map((entry) => ({ id: entry.id, title: entry.title, kind: entry.kind, sales: entry.sales, kept: kept.has(entry.id) })),
      },
      paused,
      firstOrder: ordersCount === 1 && firstOrder ? { id: firstOrder.id, orderNumber: firstOrder.orderNumber } : null,
      results: { orders: ordersCount, liveListings: listings.length, followers },
    };
  },

  async start(userId: string, request?: Request) {
    const vendor = await vendorOf(userId);
    if (!(await cardFreeTrialOffered())) throw new AppError("The free trial isn't available right now.", 409, undefined, "TRIAL_UNAVAILABLE");
    if (await paidMember(vendor.id)) throw new AppError("You already have a membership.", 409, undefined, "ALREADY_MEMBER");
    const [existing, sub] = await Promise.all([
      prisma.membershipTrial.findUnique({ where: { vendorId: vendor.id } }),
      prisma.vendorSubscription.findUnique({ where: { vendorId: vendor.id }, select: { trialStartedAt: true } }),
    ]);
    // A free month from an invite doesn't use up the seller's own free trial.
    const onlyReward = existing?.source === "REWARD" && existing.endsAt <= new Date();
    if ((existing && !onlyReward) || sub?.trialStartedAt) throw new AppError("Your business has already had its free trial.", 409, undefined, "TRIAL_USED");
    const days = await launchSettingsService.get("VENDOR_TRIAL_DAYS");
    const now = new Date();
    try {
      if (onlyReward) await prisma.membershipTrial.update({ where: { vendorId: vendor.id }, data: { startedAt: now, endsAt: new Date(now.getTime() + days * DAY_MS), source: "SELF", endedAt: null, reminder7At: null, reminder1At: null, keepIds: [], keepChosenAt: null, pausedCount: 0 } });
      else await prisma.membershipTrial.create({ data: { vendorId: vendor.id, startedAt: now, endsAt: new Date(now.getTime() + days * DAY_MS), source: "SELF" } });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") throw new AppError("Your business has already had its free trial.", 409, undefined, "TRIAL_USED");
      throw error;
    }
    await recordAudit({ actorId: userId, action: "MEMBERSHIP_TRIAL_STARTED", entityType: "Vendor", entityId: vendor.id, metadata: { days }, request });
    return this.status(userId);
  },

  /** T05: the listings to keep live when the trial ends. */
  async chooseKeep(userId: string, ids: unknown) {
    const vendor = await vendorOf(userId);
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new AppError("Choose the listings to keep", 400);
    const trial = await prisma.membershipTrial.findUnique({ where: { vendorId: vendor.id } });
    if (!trial || trial.endedAt) throw new AppError("There's no trial to choose for.", 409);
    const { listings: limit } = await freeLimits(vendor.id);
    const live = new Set((await liveListings(vendor.id)).map((entry) => entry.id));
    const chosen = [...new Set(ids as string[])];
    if (chosen.some((id) => !live.has(id))) throw new AppError("Choose from your live listings", 400);
    if (limit !== -1 && chosen.length > limit) throw new AppError(`Choose up to ${limit}.`, 400, undefined, "TOO_MANY_KEPT");
    await prisma.membershipTrial.update({ where: { id: trial.id }, data: { keepIds: chosen, keepChosenAt: new Date() } });
    return this.status(userId);
  },

  /** T07: takes one live listing off sale to make room for another. It waits with the paused listings. */
  async swapOut(userId: string, id: unknown, request?: Request) {
    const vendor = await vendorOf(userId);
    const listing = (await liveListings(vendor.id)).find((entry) => entry.id === id);
    if (!listing) throw new AppError("Choose one of your live listings", 400);
    await pauseListing(listing.id, listing.kind, new Date());
    await recordAudit({ actorId: userId, action: "LISTING_SWAPPED_OUT", entityType: "Product", entityId: listing.id, metadata: { vendorId: vendor.id }, request });
    return this.status(userId);
  },

  /** T10: bring back listings paused when the trial ended, as far as the allowance goes. */
  async restore(userId: string) {
    const vendor = await vendorOf(userId);
    const paused = (await restorable(vendor.id)).filter((entry) => entry.ready);
    const unlimited = (await runningTrial(vendor.id)) !== null;
    const plan = await subscriptionsService.planForVendor(vendor.id);
    let room = unlimited || plan.maxProducts === -1 ? paused.length : Math.max(0, plan.maxProducts - (await prisma.product.count({ where: { vendorId: vendor.id, ...LIVE_LISTING } })));
    let restored = 0;
    for (const entry of paused) {
      if (room <= 0) break;
      await prisma.$transaction(async (tx) => {
        await tx.product.update({ where: { id: entry.id }, data: { membershipPausedAt: null, ...(entry.kind === "FOODSTUFF" ? { isActive: true } : {}) } });
        if (entry.kind === "MEAL") await tx.meal.update({ where: { productId: entry.id }, data: { status: "LIVE" } });
        if (entry.kind === "CHEF_PACKAGE") await tx.chefPackage.update({ where: { productId: entry.id }, data: { status: "LIVE" } });
        if (entry.kind === "EXPERIENCE") await tx.experience.update({ where: { productId: entry.id }, data: { status: "LIVE" } });
      });
      restored += 1;
      room -= 1;
    }
    return { restored, left: paused.length - restored, status: await this.status(userId) };
  },

  /** Daily: reminders seven days and one day before, then the end of the trial. */
  async sweep(now = new Date()) {
    const result = { reminded: 0, ended: 0, paused: 0 };
    const due = await prisma.membershipTrial.findMany({ where: { endedAt: null, endsAt: { lte: new Date(now.getTime() + 7 * DAY_MS) } }, take: 500 });
    for (const trial of due) {
      try {
        if (trial.endsAt <= now) {
          result.paused += await this.end(trial.id, now);
          result.ended += 1;
          continue;
        }
        const daysLeft = Math.ceil((trial.endsAt.getTime() - now.getTime()) / DAY_MS);
        if (await paidMember(trial.vendorId)) continue;
        if (daysLeft <= 1 && !trial.reminder1At) {
          await prisma.membershipTrial.update({ where: { id: trial.id }, data: { reminder1At: now, reminder7At: trial.reminder7At ?? now } });
          await tellCook(trial.vendorId, { title: "Your free trial ends tomorrow", body: "Choose the listings that stay live, or keep everything with a membership.", data: { type: "membership" }, dedupeKey: `trial-1:${trial.id}` });
          result.reminded += 1;
        } else if (daysLeft <= 7 && !trial.reminder7At) {
          const [listings, { listings: limit }] = await Promise.all([liveListings(trial.vendorId), freeLimits(trial.vendorId)]);
          const over = limit === -1 ? 0 : Math.max(0, listings.length - limit);
          await prisma.membershipTrial.update({ where: { id: trial.id }, data: { reminder7At: now } });
          const body = over > 0
            ? `You have ${listings.length} live listings. ${over} will pause when the trial ends, unless you choose what stays live or keep a membership. Nothing is deleted.`
            : `All ${listings.length} of your live listings fit the free plan, so nothing will pause.`;
          await tellCook(trial.vendorId, { title: "Your free trial is ending soon", body, data: { type: "membership" }, dedupeKey: `trial-7:${trial.id}` });
          await tellSellerByEmail(trial.vendorId, "Your free trial is ending soon", body);
          result.reminded += 1;
        }
      } catch (error) {
        logger.error("Membership trial sweep failed for one trial", { trialId: trial.id, errorMessage: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  },

  /** Ends one trial. Pauses listings over the free limit unless the seller is a member. Returns how many paused. */
  async end(trialId: string, now = new Date()): Promise<number> {
    const trial = await prisma.membershipTrial.findUnique({ where: { id: trialId } });
    if (!trial || trial.endedAt) return 0;
    // Claim the trial first so two sweeps never pause twice.
    const claimed = await prisma.membershipTrial.updateMany({ where: { id: trialId, endedAt: null }, data: { endedAt: now } });
    if (claimed.count === 0) return 0;
    if (await paidMember(trial.vendorId)) return 0;
    const [listings, { listings: limit }] = await Promise.all([liveListings(trial.vendorId), freeLimits(trial.vendorId)]);
    let paused = 0;
    if (limit !== -1 && listings.length > limit) {
      const kept = chooseKept(listings, trial.keepIds, limit);
      for (const entry of listings) {
        if (kept.has(entry.id)) continue;
        await pauseListing(entry.id, entry.kind, now);
        paused += 1;
      }
    }
    await prisma.membershipTrial.update({ where: { id: trialId }, data: { pausedCount: paused } });
    const body = paused > 0
      ? `${listings.length - paused} listings are still live. ${paused} are paused and saved; nothing was deleted. Your orders, bookings and earnings are not affected.`
      : "Your listings are all still live. Your orders, bookings and earnings are not affected.";
    await tellCook(trial.vendorId, { title: "Look what you've built", body, data: { type: "membership" }, dedupeKey: `trial-end:${trial.id}` });
    await tellSellerByEmail(trial.vendorId, "Your free trial has ended", body);
    return paused;
  },

  async adminView(vendorId: string) {
    const [trial, paused] = await Promise.all([prisma.membershipTrial.findUnique({ where: { vendorId } }), prisma.product.count({ where: { vendorId, membershipPausedAt: { not: null } } })]);
    return { trial, pausedListings: paused };
  },

  /** Whole months of card-free time from an admin, added after any free time already running. */
  async addFreeMonths(vendorId: string, months: number, now = new Date()): Promise<{ from: Date; endsAt: Date }> {
    const existing = await prisma.membershipTrial.findUnique({ where: { vendorId } });
    const running = !!existing && existing.endsAt > now;
    const from = running ? existing.endsAt : now;
    const endsAt = addMonths(from, months);
    const days = Math.round((endsAt.getTime() - from.getTime()) / DAY_MS);
    if (existing) {
      // The old end date in the filter stops two admins from writing over each other's months.
      const saved = await prisma.membershipTrial.updateMany({ where: { id: existing.id, endsAt: existing.endsAt }, data: { endsAt, endedAt: null, reminder7At: null, reminder1At: null, extendedDays: existing.extendedDays + days, source: "ADMIN" } });
      if (saved.count === 0) throw new AppError("This seller's free time has just changed. Refresh and try again.", 409, undefined, "FREE_TIME_CHANGED");
    } else {
      await prisma.membershipTrial.create({ data: { vendorId, startedAt: now, endsAt, source: "ADMIN", extendedDays: days } });
    }
    return { from, endsAt };
  },

  /** Takes card-free time back from the end. Returns the new end, or null when none is left and the free time is over. */
  async takeBackTime(vendorId: string, ms: number, now = new Date()): Promise<Date | null> {
    const trial = await prisma.membershipTrial.findUnique({ where: { vendorId } });
    if (!trial || trial.endedAt || trial.endsAt <= now) return null;
    const endsAt = ms >= trial.endsAt.getTime() - now.getTime() ? now : new Date(trial.endsAt.getTime() - Math.max(0, ms));
    await prisma.membershipTrial.update({ where: { id: trial.id }, data: { endsAt, reminder7At: null, reminder1At: null } });
    if (endsAt > now) return endsAt;
    await this.end(trial.id, now);
    return null;
  },

  /** A month earned by inviting a cook, or by being invited. Added after any free time already running. */
  async addRewardDays(vendorId: string, days: number, reason: string): Promise<Date> {
    const now = new Date();
    const existing = await prisma.membershipTrial.findUnique({ where: { vendorId } });
    const from = existing && existing.endsAt > now ? existing.endsAt : now;
    const endsAt = new Date(from.getTime() + days * DAY_MS);
    if (existing) await prisma.membershipTrial.update({ where: { id: existing.id }, data: { endsAt, endedAt: null, reminder7At: null, reminder1At: null, extendedDays: existing.extendedDays + days } });
    else await prisma.membershipTrial.create({ data: { vendorId, startedAt: now, endsAt, source: "REWARD", extendedDays: days } });
    await recordAudit({ actorId: "system:cook-invites", action: "MEMBERSHIP_TRIAL_EXTENDED", entityType: "Vendor", entityId: vendorId, metadata: { days, endsAt: endsAt.toISOString(), reason } });
    return endsAt;
  },

  isPaidMember: paidMember,

  /** Admin entitlement: start or extend a card-free trial. */
  async adminExtend(vendorId: string, days: unknown, reason: string, adminId: string, request?: Request) {
    const extra = typeof days === "number" && Number.isInteger(days) ? days : Number.NaN;
    if (!(extra >= 1 && extra <= 365)) throw new AppError("Days must be a whole number from 1 to 365", 400);
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor not found", 404);
    const now = new Date();
    const existing = await prisma.membershipTrial.findUnique({ where: { vendorId } });
    const from = existing && existing.endsAt > now ? existing.endsAt : now;
    const endsAt = new Date(from.getTime() + extra * DAY_MS);
    const trial = existing
      ? await prisma.membershipTrial.update({ where: { id: existing.id }, data: { endsAt, endedAt: null, reminder7At: null, reminder1At: null, extendedDays: existing.extendedDays + extra, source: "ADMIN" } })
      : await prisma.membershipTrial.create({ data: { vendorId, startedAt: now, endsAt, source: "ADMIN", extendedDays: extra } });
    await recordAudit({ actorId: adminId, action: "MEMBERSHIP_TRIAL_EXTENDED", entityType: "Vendor", entityId: vendorId, metadata: { days: extra, endsAt: endsAt.toISOString(), reason }, request, failClosed: true });
    await tellCook(vendorId, { title: "Eki extended your free trial", body: `You have full access until ${endsAt.toISOString().slice(0, 10)}. No card is needed.`, data: { type: "membership" } });
    return { trial, pausedListings: await prisma.product.count({ where: { vendorId, membershipPausedAt: { not: null } } }) };
  },
};
