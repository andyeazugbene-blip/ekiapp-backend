/**
 * Two quiet nudges for cooks. N01: a kitchen whose setup stopped for 48 hours
 * hears about the next step once. I06P: a cook whose noted stock won't cover a
 * coming cooking day hears about it once for that day.
 */
import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { tellCook } from "./buyer-messages";
import { homeCookSetupService } from "./home-cook-setup.service";
import { shortIngredients } from "./shopping-lists.service";

const HOUR = 3_600_000;
const STUCK_AFTER = 48 * HOUR;
/** After two weeks it is too late to call a kitchen almost ready. */
const STUCK_UNTIL = 14 * 24 * HOUR;
const BATCH = 200;

/** Phones stay quiet at night, on the cook's own clock. */
export function isDaytime(now: Date, timeZone: string): boolean {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now));
  return hour >= 9 && hour < 20;
}

export function listOf(names: string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return names.length === 3 ? `${names[0]}, ${names[1]} and ${names[2]}` : `${names[0]}, ${names[1]} and ${names.length - 2} more ingredients`;
}

export const shortStockText = (short: { date: string; meal: string; names: string[] }): string =>
  `You're cooking ${short.meal} on ${new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(new Date(`${short.date}T00:00:00Z`))}. You may need more ${listOf(short.names)}.`;

const once = async (dedupeKey: string): Promise<boolean> => (await prisma.notification.count({ where: { dedupeKey } })) === 0;

async function remindStuckKitchens(now: Date): Promise<number> {
  const kitchens = await prisma.homeCookProfile.findMany({
    where: {
      updatedAt: { lt: new Date(now.getTime() - STUCK_AFTER), gt: new Date(now.getTime() - STUCK_UNTIL) },
      vendor: {
        isSuspended: false, closedAt: null,
        sellingCategories: { some: { category: "HOME_COOK", status: "SETTING_UP" } },
        homeCookChecks: { none: { updatedAt: { gte: new Date(now.getTime() - STUCK_AFTER) } } },
      },
    },
    select: { vendorId: true, timeZone: true, vendor: { select: { userId: true } } }, orderBy: { updatedAt: "asc" }, take: BATCH,
  });
  let told = 0;
  for (const kitchen of kitchens) {
    const dedupeKey = `kitchen_setup:${kitchen.vendorId}`;
    if (!isDaytime(now, kitchen.timeZone) || !(await once(dedupeKey))) continue;
    try {
      const state = await homeCookSetupService.getState(kitchen.vendor.userId);
      const next = ("checklist" in state ? state.checklist : undefined)?.find((step) => !step.done);
      if (!next) continue;
      await tellCook(kitchen.vendorId, { title: "Your kitchen is almost ready", body: `Finish "${next.title}" in about ${next.minutes} min.`, data: { screen: "setup" }, dedupeKey });
      told += 1;
    } catch (error) {
      logger.warn("Couldn't remind a kitchen about its setup", { vendorId: kitchen.vendorId, ...serializeError(error) });
    }
  }
  return told;
}

async function remindShortStock(now: Date): Promise<number> {
  const kitchens = await prisma.vendor.findMany({
    where: { isSuspended: false, closedAt: null, kitchenStock: { some: {} }, sellingCategories: { some: { category: "HOME_COOK", status: "APPROVED" } } },
    select: { id: true, userId: true, currency: true, homeCookProfile: { select: { timeZone: true } } }, orderBy: { id: "asc" }, take: BATCH * 5,
  });
  let told = 0;
  for (const kitchen of kitchens) {
    const timeZone = kitchen.homeCookProfile?.timeZone;
    if (!timeZone || !isDaytime(now, timeZone)) continue;
    try {
      const short = await shortIngredients(kitchen, timeZone, now);
      if (!short) continue;
      const dedupeKey = `kitchen_stock:${kitchen.id}:${short.date}`;
      if (!(await once(dedupeKey))) continue;
      await tellCook(kitchen.id, { title: "Check your ingredients", body: shortStockText(short), data: { screen: "shopping" }, dedupeKey });
      told += 1;
    } catch (error) {
      logger.warn("Couldn't check a kitchen's stock", { vendorId: kitchen.id, ...serializeError(error) });
    }
  }
  return told;
}

export async function remindKitchens(now = new Date()): Promise<{ setup: number; stock: number }> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) return { setup: 0, stock: 0 };
  return { setup: await remindStuckKitchens(now), stock: await remindShortStock(now) };
}
