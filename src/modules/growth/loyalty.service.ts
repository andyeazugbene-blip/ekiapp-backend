/**
 * Home Cook handbook, loyalty (M13 "Reward your regulars", M15 "Your rewards
 * with [Kitchen]"): a stamp card the seller pays for.
 *
 * - A stamp for each completed order from that seller, from when the card
 *   started, at or over the minimum, on an account whose email is proven.
 *   Web orders count once saved to the app (the same proven email).
 * - Enough stamps give one reward: a discount, never cash, with an end date.
 *   One open reward at a time; further stamps wait for the next one.
 * - A refunded or cancelled order loses its stamp. A reward not yet used that
 *   rested on it is taken back and its other stamps count again.
 */
import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { describeDiscount, termsOf } from "./seller-discounts";

const DONE = ["DELIVERED", "COMPLETED", "AUTO_RELEASED"] as const;
const UNDONE = ["REFUNDED", "CANCELLED"] as const;
const OPEN = ["GIVEN", "HELD"];
const DAY = 86400_000;

export interface LoyaltyCard {
  vendorId: string;
  storeName: string;
  storeSlug: string;
  stamps: number;
  needed: number;
  reward: string;
  minimum: string | null;
  rewardDays: number;
  open: { offer: string; expiresAt: string } | null;
}

const money = (minor: number, currency: string) => {
  try { return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(minor / 100); }
  catch { return `${(minor / 100).toFixed(2)} ${currency}`; }
};

async function vendorOfSeller(userId: string): Promise<{ id: string; currency: string }> {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true, currency: true } });
  if (!vendor) throw new AppError("Only sellers can do this", 403);
  return vendor;
}

export const loyaltyService = {
  // ── Seller: M13 ──

  async sellerView(sellerUserId: string, now = new Date()) {
    const vendor = await vendorOfSeller(sellerUserId);
    const rule = await prisma.loyaltyRule.findUnique({ where: { vendorId: vendor.id } });
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [collecting, given, used] = await Promise.all([
      prisma.loyaltyStamp.findMany({ where: { vendorId: vendor.id, reversedAt: null }, select: { userId: true }, distinct: ["userId"] }),
      prisma.loyaltyReward.count({ where: { vendorId: vendor.id, issuedAt: { gte: monthStart } } }),
      prisma.loyaltyReward.count({ where: { vendorId: vendor.id, status: "USED", usedAt: { gte: monthStart } } }),
    ]);
    return {
      platformOn: await launchSettingsService.isOn("HOME_COOK"),
      created: Boolean(rule),
      enabled: rule?.enabled ?? false,
      stampsNeeded: rule?.stampsNeeded ?? 5,
      minOrderMinor: rule?.minOrderMinor ?? null,
      kind: rule?.kind === "FIXED" ? "FIXED" : "PERCENT",
      percent: rule?.percent ?? 10,
      fixedMinor: rule?.fixedMinor ?? null,
      capMinor: rule?.capMinor ?? null,
      rewardDays: rule?.rewardDays ?? 60,
      startedAt: rule?.startedAt.toISOString() ?? null,
      currency: vendor.currency,
      stats: { collecting: collecting.length, givenThisMonth: given, usedThisMonth: used },
    };
  },

  async update(sellerUserId: string, input: Record<string, unknown>) {
    const vendor = await vendorOfSeller(sellerUserId);
    const whole = (value: unknown, name: string, min: number, max: number, optional = true): number | null => {
      if (optional && (value === null || value === undefined || value === "")) return null;
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new AppError(`${name} must be a whole number from ${min} to ${max}`, 400);
      return value;
    };
    const kind = input.kind === "FIXED" ? "FIXED" : "PERCENT";
    const data = {
      enabled: input.enabled === true,
      stampsNeeded: whole(input.stampsNeeded, "Orders needed", 2, 20, false) as number,
      minOrderMinor: whole(input.minOrderMinor, "The minimum order", 1, 1_000_00),
      kind,
      percent: kind === "PERCENT" ? whole(input.percent, "The percentage off", 5, 50, false) : null,
      fixedMinor: kind === "FIXED" ? whole(input.fixedMinor, "The amount off", 1, 100_00, false) : null,
      capMinor: kind === "PERCENT" ? whole(input.capMinor, "The most off", 1, 100_00) : null,
      rewardDays: whole(input.rewardDays, "Days a reward lasts", 14, 365, false) as number,
    };
    await prisma.loyaltyRule.upsert({ where: { vendorId: vendor.id }, create: { vendorId: vendor.id, ...data }, update: data });
    return this.sellerView(sellerUserId);
  },

  // ── Stamps and rewards ──

  /** Brings one buyer's card with one seller up to date. Safe to run at any time, and twice at once. */
  async sync(userId: string, vendorId: string, now = new Date()): Promise<void> {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return;
    const rule = await prisma.loyaltyRule.findUnique({ where: { vendorId } });
    if (!rule) return;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } });
    await prisma.$transaction(async (tx) => {
      // One run per buyer and seller at a time, so a reward is never given twice.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`loyalty:${vendorId}:${userId}`}))`;

      // A refunded or cancelled order loses its stamp.
      const stamped = await tx.loyaltyStamp.findMany({ where: { vendorId, userId, reversedAt: null }, select: { id: true, orderId: true, rewardId: true } });
      if (stamped.length) {
        const undone = await tx.order.findMany({ where: { id: { in: stamped.map((stamp) => stamp.orderId) }, status: { in: [...UNDONE] } }, select: { id: true } });
        const undoneIds = new Set(undone.map((order) => order.id));
        for (const stamp of stamped.filter((entry) => undoneIds.has(entry.orderId))) {
          await tx.loyaltyStamp.update({ where: { id: stamp.id }, data: { reversedAt: now } });
          if (!stamp.rewardId) continue;
          const revoked = await tx.loyaltyReward.updateMany({ where: { id: stamp.rewardId, status: "GIVEN" }, data: { status: "REVOKED" } });
          if (revoked.count === 1) await tx.loyaltyStamp.updateMany({ where: { rewardId: stamp.rewardId, reversedAt: null }, data: { rewardId: null } });
        }
      }

      // New stamps, only while the card is on and the email is proven.
      if (rule.enabled && user?.emailVerifiedAt) {
        const orders = await tx.order.findMany({
          where: { buyerId: userId, vendorId, status: { in: [...DONE] }, isTest: false, guestLinkPending: false, createdAt: { gte: rule.startedAt } },
          select: { id: true, subtotalAmount: true, sellerDiscountAmount: true },
        });
        const counts = orders.filter((order) => !rule.minOrderMinor || order.subtotalAmount + order.sellerDiscountAmount >= rule.minOrderMinor);
        if (counts.length) await tx.loyaltyStamp.createMany({ data: counts.map((order) => ({ vendorId, userId, orderId: order.id, earnedAt: now })), skipDuplicates: true });
      }

      // A full card gives one reward, unless one is still open.
      if (!rule.enabled) return;
      const open = await tx.loyaltyReward.count({ where: { vendorId, userId, status: { in: OPEN }, expiresAt: { gt: now } } });
      if (open > 0) return;
      const free = await tx.loyaltyStamp.findMany({ where: { vendorId, userId, reversedAt: null, rewardId: null }, orderBy: { earnedAt: "asc" }, select: { id: true }, take: rule.stampsNeeded });
      if (free.length < rule.stampsNeeded) return;
      const vendor = await tx.vendor.findUnique({ where: { id: vendorId }, select: { currency: true } });
      const reward = await tx.loyaltyReward.create({
        data: { vendorId, userId, ...termsOf(rule), currency: vendor?.currency ?? "GBP", expiresAt: new Date(now.getTime() + rule.rewardDays * DAY) },
      });
      await tx.loyaltyStamp.updateMany({ where: { id: { in: free.map((stamp) => stamp.id) } }, data: { rewardId: reward.id } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 });
  },

  /** Whether this seller has a stamp card buyers can collect on now. */
  async isOpen(vendorId: string): Promise<boolean> {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return false;
    return (await prisma.loyaltyRule.count({ where: { vendorId, enabled: true } })) > 0;
  },

  async card(userId: string, vendorId: string, now = new Date()): Promise<LoyaltyCard | null> {
    // Nothing is promised while the platform switch is off: checkout wouldn't take it off.
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return null;
    await this.sync(userId, vendorId, now);
    const [rule, vendor] = await Promise.all([
      prisma.loyaltyRule.findUnique({ where: { vendorId } }),
      prisma.vendor.findUnique({ where: { id: vendorId }, select: { storeName: true, storeSlug: true, currency: true } }),
    ]);
    if (!rule || !vendor) return null;
    const [stamps, open] = await Promise.all([
      prisma.loyaltyStamp.count({ where: { vendorId, userId, reversedAt: null, rewardId: null } }),
      prisma.loyaltyReward.findFirst({ where: { vendorId, userId, status: { in: OPEN }, expiresAt: { gt: now } }, orderBy: { expiresAt: "asc" } }),
    ]);
    // A card that's off is shown only while a reward on it is still to use.
    if (!rule.enabled && !open) return null;
    return {
      vendorId,
      storeName: vendor.storeName,
      storeSlug: vendor.storeSlug,
      stamps: Math.min(stamps, rule.stampsNeeded),
      needed: rule.stampsNeeded,
      reward: describeDiscount(termsOf(rule), vendor.currency),
      minimum: rule.minOrderMinor ? money(rule.minOrderMinor, vendor.currency) : null,
      rewardDays: rule.rewardDays,
      open: open ? { offer: describeDiscount(termsOf(open), open.currency), expiresAt: open.expiresAt.toISOString() } : null,
    };
  },

  /** M15 across every seller the buyer has a card with. */
  async mine(userId: string, now = new Date()): Promise<LoyaltyCard[]> {
    const vendors = await prisma.order.findMany({ where: { buyerId: userId, vendorId: { not: null }, status: { in: [...DONE] } }, select: { vendorId: true }, distinct: ["vendorId"], take: 50 });
    const withRules = await prisma.loyaltyRule.findMany({ where: { vendorId: { in: vendors.map((entry) => entry.vendorId as string) } }, select: { vendorId: true } });
    const cards: LoyaltyCard[] = [];
    for (const { vendorId } of withRules) {
      const card = await this.card(userId, vendorId, now);
      if (card) cards.push(card);
    }
    return cards;
  },

  async forStore(userId: string, slug: string, now = new Date()): Promise<LoyaltyCard | null> {
    const vendor = await prisma.vendor.findFirst({ where: { storeSlug: slug }, select: { id: true } });
    return vendor ? this.card(userId, vendor.id, now) : null;
  },

  /** Daily: cards for orders that finished or were refunded lately. */
  async sweep(now = new Date()): Promise<{ synced: number }> {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return { synced: 0 };
    const rules = await prisma.loyaltyRule.findMany({ select: { vendorId: true } });
    if (!rules.length) return { synced: 0 };
    const pairs = await prisma.order.findMany({
      where: { vendorId: { in: rules.map((rule) => rule.vendorId) }, updatedAt: { gte: new Date(now.getTime() - 3 * DAY) }, status: { in: [...DONE, ...UNDONE] }, isTest: false },
      select: { buyerId: true, vendorId: true },
      distinct: ["buyerId", "vendorId"],
      take: 2000,
    });
    for (const pair of pairs) await this.sync(pair.buyerId, pair.vendorId as string, now);
    return { synced: pairs.length };
  },
};
