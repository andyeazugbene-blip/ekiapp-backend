import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { launchSettingsService } from "../admin/launch-settings.service";
import { tellCook } from "../home-cook/buyer-messages";
import { blockersFor } from "../home-cook/home-cook-eligibility";
import { loadKitchen } from "../home-cook/home-cook-setup.service";
import { membershipTrialService } from "../subscriptions/membership-trial.service";
import { suspiciousReferralReason } from "./vendor-referrals.service";

/**
 * GL07 "Invite a cook". When a kitchen someone invited is approved and has
 * something live to sell, both sellers get one free month of membership. It is
 * free access, never cash. A seller who already pays gets a month's credit on
 * their invoice instead, and an admin adds that, because it touches real money.
 */
const MONTH_DAYS = 30;
const YEAR_MS = 365 * 24 * 3_600_000;
const EARNED = ["PENDING", "ADDED", "OWED", "CREDITED"];

export async function cookInviteLimit(): Promise<number> {
  const [on, limit] = await Promise.all([launchSettingsService.isOn("HOME_COOK"), launchSettingsService.get("COOK_INVITE_MONTHS_PER_YEAR")]);
  return on ? limit : 0;
}

/** Approved to sell in at least one way, with something buyers can order. */
async function kitchenOpen(vendorId: string): Promise<boolean> {
  const kitchen = await loadKitchen(vendorId);
  if (!kitchen || kitchen.vendor.isTest || !kitchen.profile.methods.some((method) => blockersFor(method, kitchen.eligibility).length === 0)) return false;
  const [meals, packages, events] = await Promise.all([
    prisma.meal.count({ where: { vendorId, status: "LIVE" } }),
    prisma.chefPackage.count({ where: { vendorId, status: "LIVE" } }),
    prisma.experience.count({ where: { vendorId, status: "LIVE" } }),
  ]);
  return meals + packages + events > 0;
}

export const monthsThisYear = (vendorId: string, now = new Date()): Promise<number> =>
  prisma.cookInviteReward.count({ where: { vendorId, side: "INVITER", status: { in: EARNED }, createdAt: { gt: new Date(now.getTime() - YEAR_MS) } } });

async function decide(id: string, data: { status: string; days?: number; reason?: string }): Promise<void> {
  await prisma.cookInviteReward.update({ where: { id }, data: { ...data, decidedAt: new Date() } });
}

async function give(row: { id: string; vendorId: string; side: string }, inviteeName: string): Promise<void> {
  const mine = row.side === "INVITER";
  if (await membershipTrialService.isPaidMember(row.vendorId)) {
    await decide(row.id, { status: "OWED" });
    await tellCook(row.vendorId, { title: mine ? `${inviteeName} opened their store` : "Your kitchen is open", body: "You've earned a free month of membership. You already pay for membership, so we'll take a month off an invoice.", data: { type: "membership" }, dedupeKey: `cook-invite:${row.id}` });
    return;
  }
  const endsAt = await membershipTrialService.addRewardDays(row.vendorId, MONTH_DAYS, mine ? "Invited a cook who opened their kitchen" : "Joined through a cook's invite");
  await decide(row.id, { status: "ADDED", days: MONTH_DAYS });
  const until = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(endsAt);
  await tellCook(row.vendorId, {
    title: mine ? `${inviteeName} opened their store` : "Your kitchen is open",
    body: mine ? `Your free month of membership is added. It runs until ${until}.` : `You joined through an invite, so you have a free month of membership until ${until}. No card is needed.`,
    data: { type: "membership" },
    dedupeKey: `cook-invite:${row.id}`,
  });
}

export const cookInvitesService = {
  async sweep(): Promise<{ opened: number }> {
    const limit = await cookInviteLimit();
    if (limit <= 0) return { opened: 0 };
    const done = await prisma.cookInviteReward.findMany({ where: { side: "INVITED", status: { not: "PENDING" } }, select: { referralId: true } });
    const kitchens = await prisma.vendor.findMany({ where: { isSuspended: false, isTest: false, homeCookProfile: { isNot: null }, sellingCategories: { some: { category: "HOME_COOK", status: "APPROVED" } } }, select: { id: true, userId: true, storeName: true } });
    const byUser = new Map(kitchens.map((kitchen) => [kitchen.userId, kitchen]));
    const referrals = await prisma.referral.findMany({ where: { referredId: { in: [...byUser.keys()] }, id: { notIn: done.map((row) => row.referralId) } }, orderBy: { createdAt: "asc" }, take: 200 });
    let opened = 0;
    for (const referral of referrals) {
      try {
        const invited = byUser.get(referral.referredId)!;
        const inviter = await prisma.vendor.findUnique({ where: { userId: referral.referrerId }, select: { id: true, isSuspended: true, isTest: true } });
        if (!inviter || inviter.id === invited.id || !(await kitchenOpen(invited.id))) continue;
        const why = inviter.isTest || inviter.isSuspended ? "store_not_active" : await suspiciousReferralReason(referral.referrerId, referral.referredId);
        // The invited side is written last, so a run that stops halfway is picked up again.
        for (const [side, vendorId] of [["INVITER", inviter.id], ["INVITED", invited.id]] as const) {
          const over = side === "INVITER" && !why && (await prisma.cookInviteReward.count({ where: { referralId: referral.id, side } })) === 0 && (await monthsThisYear(inviter.id)) >= limit;
          await prisma.cookInviteReward.createMany({ data: [{ referralId: referral.id, side, vendorId, status: why ? "REFUSED" : over ? "OVER_LIMIT" : "PENDING", reason: why }], skipDuplicates: true });
          const row = await prisma.cookInviteReward.findUniqueOrThrow({ where: { referralId_side: { referralId: referral.id, side } } });
          if (row.status === "PENDING") await give(row, invited.storeName);
        }
        if (!why) opened += 1;
      } catch (error) {
        logger.error("Could not reward a cook invite", { referralId: referral.id, ...serializeError(error) });
      }
    }
    return { opened };
  },

  /** What the inviting seller sees next to each person: the store is open, and whether a month was added. */
  async forInviter(userId: string) {
    const limit = await cookInviteLimit();
    if (limit <= 0) return null;
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) return null;
    const [used, rewards] = await Promise.all([
      monthsThisYear(vendor.id),
      prisma.cookInviteReward.findMany({ where: { vendorId: vendor.id, side: "INVITER" }, select: { referralId: true, status: true } }),
    ]);
    return { limit, used, byReferral: new Map(rewards.map((row) => [row.referralId, row.status])) };
  },

  async listForAdmin() {
    const rows = await prisma.cookInviteReward.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
    const vendors = await prisma.vendor.findMany({ where: { id: { in: [...new Set(rows.map((row) => row.vendorId))] } }, select: { id: true, storeName: true } });
    const names = new Map(vendors.map((vendor) => [vendor.id, vendor.storeName]));
    return rows.map((row) => ({ id: row.id, store: names.get(row.vendorId) ?? "Unknown", side: row.side, status: row.status, reason: row.reason, createdAt: row.createdAt, amountMinor: row.amountMinor, currency: row.currency }));
  },

  /** A paying seller's month, taken off their next Stripe invoice. */
  async credit(adminId: string, id: string, reason: string) {
    const row = await prisma.cookInviteReward.findUnique({ where: { id } });
    if (!row) throw new AppError("Reward not found", 404);
    if (row.status !== "OWED") throw new AppError("This reward isn't waiting for a credit.", 409);
    const subscription = await prisma.vendorSubscription.findUnique({ where: { vendorId: row.vendorId }, select: { stripeCustomerId: true, sellerPlan: { select: { monthlyPriceCents: true, currency: true } } } });
    const plan = subscription?.sellerPlan;
    if (!subscription?.stripeCustomerId || !plan || plan.monthlyPriceCents <= 0) {
      // They stopped paying since, so the month is free access like everyone else's.
      const claimed = await prisma.cookInviteReward.updateMany({ where: { id, status: "OWED" }, data: { status: "ADDED", days: MONTH_DAYS, decidedById: adminId, decidedAt: new Date() } });
      if (claimed.count === 0) throw new AppError("This reward has just changed. Refresh and try again.", 409);
      await membershipTrialService.addRewardDays(row.vendorId, MONTH_DAYS, reason);
      return { status: "ADDED" as const };
    }
    const claimed = await prisma.cookInviteReward.updateMany({ where: { id, status: "OWED" }, data: { status: "CREDITED", amountMinor: plan.monthlyPriceCents, currency: plan.currency, decidedById: adminId, decidedAt: new Date() } });
    if (claimed.count === 0) throw new AppError("This reward has just changed. Refresh and try again.", 409);
    try {
      const balance = await stripe.customers.createBalanceTransaction(
        subscription.stripeCustomerId,
        { amount: -plan.monthlyPriceCents, currency: plan.currency.toLowerCase(), description: "Eki: free month for inviting a cook", metadata: { cookInviteRewardId: id } },
        { idempotencyKey: `cook-invite:${id}` },
      );
      await prisma.cookInviteReward.update({ where: { id }, data: { stripeBalanceTransactionId: balance.id } });
    } catch (error) {
      await prisma.cookInviteReward.update({ where: { id }, data: { status: "OWED", amountMinor: null, currency: null, decidedById: null, decidedAt: null } });
      logger.error("Could not add a cook invite credit", { id, ...serializeError(error) });
      throw new AppError("Stripe didn't accept the credit. Nothing was changed.", 502, undefined, "CREDIT_NOT_APPLIED");
    }
    await recordAudit({ actorId: adminId, action: "cook_invite.credited", entityType: "Vendor", entityId: row.vendorId, reason, metadata: { rewardId: id, amountMinor: plan.monthlyPriceCents, currency: plan.currency }, failClosed: true });
    return { status: "CREDITED" as const };
  },
};
