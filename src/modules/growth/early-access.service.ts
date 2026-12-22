/**
 * Home Cook handbook, "Early access" and AD09: the seller's app followers hear
 * first about a new cooking day and can order before the public web link
 * opens. The seller picks the window: off, 1, 3 or 24 hours.
 *
 * The window is stamped on the cooking day when it is first published, so a
 * later change to the setting never reopens or closes a day already out.
 * Who counts as early: a signed-in app account that follows the seller. On
 * the web, the app hands its pass to the store page, which swaps it for a
 * short, signed, HttpOnly cookie for that one store.
 */
import { prisma } from "../../lib/prisma";
import { logger, serializeError } from "../../lib/logger";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { commsPauseService } from "../communications/comms-pause.service";
import { notificationsService } from "../notifications/notifications.service";
import { appWelcomeService } from "./app-welcome.service";

export const EARLY_HOURS = [0, 1, 3, 24] as const;
export const EARLY_COOKIE = "eki_early";
const COOKIE_PURPOSE = "early_store";
const COOKIE_MINUTES = 120;
const NOTIFY_BATCH = 50;
const NOTIFY_MAX = 5000;

const sellerVendor = async (userId: string) => {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true, earlyAccessHours: true } });
  if (!vendor) throw new AppError("Only sellers can do this", 403);
  return vendor;
};

/** Reads one cookie from a raw Cookie header. */
export function cookieFrom(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      try { return decodeURIComponent(rest.join("=")); } catch { return null; }
    }
  }
  return null;
}

export const earlyAccessService = {
  async sellerView(userId: string) {
    const vendor = await sellerVendor(userId);
    const followers = await prisma.vendorFollow.count({ where: { vendorId: vendor.id } });
    return { platformOn: await launchSettingsService.isOn("HOME_COOK"), hours: vendor.earlyAccessHours, choices: EARLY_HOURS, followers };
  },

  async update(userId: string, hours: unknown) {
    const vendor = await sellerVendor(userId);
    if (typeof hours !== "number" || !(EARLY_HOURS as readonly number[]).includes(hours)) throw new AppError("Choose off, 1 hour, 3 hours or 24 hours", 400);
    await prisma.vendor.update({ where: { id: vendor.id }, data: { earlyAccessHours: hours } });
    return this.sellerView(userId);
  },

  /** When the public link opens for a cooking day published now. Null: open to everyone at once. */
  async publicFromFor(vendorId: string, now = new Date()): Promise<Date | null> {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return null;
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { earlyAccessHours: true } });
    const hours = vendor?.earlyAccessHours ?? 0;
    return hours > 0 ? new Date(now.getTime() + hours * 3600_000) : null;
  },

  /** True when this account follows the seller, so it can order inside the window. */
  async isFollower(userId: string | null | undefined, vendorId: string): Promise<boolean> {
    if (!userId) return false;
    return (await prisma.vendorFollow.count({ where: { vendorId, userId } })) > 0;
  },

  /** Swaps an app pass for a cookie on this store's web pages. Null when the account doesn't follow the store. */
  async cookieFor(appPass: unknown, slug: unknown, now = new Date()): Promise<{ value: string; maxAgeSeconds: number } | null> {
    const userId = appWelcomeService.readHandoff(appPass);
    const vendor = userId && typeof slug === "string" ? await prisma.vendor.findFirst({ where: { storeSlug: slug }, select: { id: true } }) : null;
    if (!userId || !vendor || !(await this.isFollower(userId, vendor.id))) return null;
    const until = now.getTime() + COOKIE_MINUTES * 60_000;
    return { value: signId(COOKIE_PURPOSE, `${userId}|${vendor.id}|${until}`), maxAgeSeconds: COOKIE_MINUTES * 60 };
  },

  /** The follower behind a store cookie, if it is for this store and still current. */
  userFromCookie(cookieHeader: string | undefined, vendorId: string, now = new Date()): string | null {
    const raw = cookieFrom(cookieHeader, EARLY_COOKIE);
    const inner = raw ? readSignedId(COOKIE_PURPOSE, raw) : null;
    const [userId, forVendor, until] = (inner ?? "").split("|");
    return userId && forVendor === vendorId && Number(until) > now.getTime() ? userId : null;
  },

  /** Push to the seller's followers once, when a cooking day is first published. */
  async tellFollowers(day: { id: string; vendorId: string; date: Date; name: string | null; publicFrom: Date | null }): Promise<number> {
    if (!(await launchSettingsService.isOn("HOME_COOK")) || (await commsPauseService.isCommsPaused())) return 0;
    const vendor = await prisma.vendor.findUnique({ where: { id: day.vendorId }, select: { storeName: true, storeSlug: true, isTest: true, isSuspended: true } });
    if (!vendor || vendor.isTest || vendor.isSuspended) return 0;
    const follows = await prisma.vendorFollow.findMany({ where: { vendorId: day.vendorId, user: { isSuspended: false } }, select: { userId: true }, take: NOTIFY_MAX });
    const when = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(day.date);
    const title = `${vendor.storeName} is cooking ${when}`;
    const body = day.publicFrom ? "You can order now, before it opens to everyone." : "Orders are open now.";
    let sent = 0;
    for (let start = 0; start < follows.length; start += NOTIFY_BATCH) {
      const batch = follows.slice(start, start + NOTIFY_BATCH);
      const results = await Promise.allSettled(batch.map(({ userId }) => notificationsService.enqueue({
        userId,
        type: "AUTOMATION_MESSAGE",
        title,
        body,
        data: { eventKey: "cooking_day_published", storeSlug: vendor.storeSlug, cookingDayId: day.id },
        dedupeKey: `COOKING_DAY_PUBLISHED:${day.id}:${userId}`,
      })));
      sent += results.filter((result) => result.status === "fulfilled").length;
    }
    return sent;
  },
};

/** Fire-and-log wrapper: publishing never fails because a notification did. */
export function tellFollowersQuietly(day: Parameters<typeof earlyAccessService.tellFollowers>[0]): Promise<void> {
  return earlyAccessService.tellFollowers(day).then(() => undefined).catch((error) => { logger.warn("cooking day follower notice failed", { cookingDayId: day.id, ...serializeError(error) }); });
}
