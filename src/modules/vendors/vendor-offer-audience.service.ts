import { OrderStatus } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { WALK_IN_DOMAIN } from "../public-stores/tap-kind";
import { sellerPermissionService } from "../communications/seller-permission.service";

/**
 * Who a vendor's offer goes to, decided on the server from the vendor's whole
 * buyer list.
 *
 * Before 2026-12-08 the app worked this out itself from the first page of
 * GET /vendors/me/buyers (20 buyers, sorted by spend), so "inactive buyers"
 * only ever looked at the 20 biggest spenders — Buyer Insights counted every
 * buyer, which is how a store could show 12 inactive customers and send its
 * offer to 3. Insights and offers now share the order statuses and the
 * 30-day rule below.
 */

/** Orders that count as a purchase, for Buyer Insights and for offer audiences. */
export const BUYER_COUNTED_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.PAID,
  OrderStatus.PAYMENT_SECURED,
  OrderStatus.CONFIRMED,
  OrderStatus.VENDOR_CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.DISPATCHED,
  OrderStatus.IN_TRANSIT,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
  OrderStatus.AUTO_RELEASED,
];

export const INACTIVE_AFTER_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isInactiveBuyer(lastOrderAt: Date, now: Date = new Date()): boolean {
  return lastOrderAt.getTime() < now.getTime() - INACTIVE_AFTER_DAYS * DAY_MS;
}

export const OFFER_AUDIENCES = [
  "all_buyers",
  "last_30_days",
  "repeat_buyers",
  "inactive_buyers",
  "first_time_buyers",
  "top_customers",
  "specific_buyer",
  "bought_specific_product",
] as const;
export type OfferAudience = (typeof OFFER_AUDIENCES)[number];

export function isOfferAudience(value: unknown): value is OfferAudience {
  return typeof value === "string" && (OFFER_AUDIENCES as readonly string[]).includes(value);
}

/** Why a buyer in the audience is not sent the offer. */
export type OfferExclusionReason =
  | "no_marketing_consent"
  | "account_suspended"
  | "account_closed"
  | "test_account_boundary";

export interface VendorBuyerStat {
  buyerId: string;
  orders: number;
  totalSpent: number;
  lastOrderAt: Date;
  lastOrderId: string;
}

export interface OfferAudienceBreakdown {
  audience: OfferAudience;
  /** Buyers who match the audience, before anyone is left out. */
  segmentTotal: number;
  /** Buyers the offer can go to. */
  eligible: number;
  /** How many were left out, by reason. */
  excluded: Partial<Record<OfferExclusionReason, number>>;
}

export interface ResolvedOfferAudience extends OfferAudienceBreakdown {
  /** Buyers who agreed to Eki marketing: reached by an in-app message. */
  recipients: { buyerId: string; orderId: string }[];
  /** Buyers who agreed to emails from this store: reached by email only. */
  emailRecipients: { buyerId: string; email: string; permissionId: string }[];
}

/** One row per buyer who has a counted order with this vendor. */
export async function loadVendorBuyerStats(vendorId: string): Promise<VendorBuyerStat[]> {
  const orders = await prisma.order.findMany({
    // People who tapped a card at a stall share one stand-in account, so they aren't a buyer to count or write to.
    where: { vendorId, status: { in: BUYER_COUNTED_ORDER_STATUSES }, buyer: { email: { not: { endsWith: WALK_IN_DOMAIN } } } },
    select: { id: true, buyerId: true, totalAmount: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });
  const byBuyer = new Map<string, VendorBuyerStat>();
  for (const order of orders) {
    const current = byBuyer.get(order.buyerId);
    if (current) {
      current.orders += 1;
      current.totalSpent += order.totalAmount;
    } else {
      // Newest first, so the first order seen is the latest.
      byBuyer.set(order.buyerId, { buyerId: order.buyerId, orders: 1, totalSpent: order.totalAmount, lastOrderAt: order.createdAt, lastOrderId: order.id });
    }
  }
  return [...byBuyer.values()];
}

/** The audience rule on its own, with no consent or account checks. */
export async function selectAudience(
  vendorId: string,
  stats: VendorBuyerStat[],
  audience: OfferAudience,
  options: { buyerId?: string; productId?: string } = {},
  now: Date = new Date(),
): Promise<{ buyerId: string; orderId: string }[]> {
  const pick = (rows: VendorBuyerStat[]) => rows.map((row) => ({ buyerId: row.buyerId, orderId: row.lastOrderId }));
  switch (audience) {
    case "all_buyers":
      return pick(stats);
    case "last_30_days":
      return pick(stats.filter((row) => !isInactiveBuyer(row.lastOrderAt, now)));
    case "inactive_buyers":
      return pick(stats.filter((row) => isInactiveBuyer(row.lastOrderAt, now)));
    case "repeat_buyers":
      return pick(stats.filter((row) => row.orders >= 2));
    case "first_time_buyers":
      return pick(stats.filter((row) => row.orders === 1));
    case "top_customers": {
      const spenders = stats.filter((row) => row.totalSpent > 0);
      const limit = Math.max(1, Math.min(25, Math.ceil(stats.length * 0.2)));
      return pick([...spenders].sort((a, b) => b.totalSpent - a.totalSpent || b.orders - a.orders).slice(0, limit));
    }
    case "specific_buyer": {
      if (!options.buyerId) throw new AppError("Choose a buyer before sending this offer.", 400);
      return pick(stats.filter((row) => row.buyerId === options.buyerId));
    }
    case "bought_specific_product": {
      if (!options.productId) throw new AppError("Choose a product before sending this offer.", 400);
      const lines = await prisma.orderItem.findMany({
        where: { productId: options.productId, order: { vendorId, status: { in: BUYER_COUNTED_ORDER_STATUSES } } },
        select: { order: { select: { id: true, buyerId: true, createdAt: true } } },
        orderBy: { order: { createdAt: "desc" } },
      });
      const latest = new Map<string, string>();
      for (const line of lines) if (!latest.has(line.order.buyerId)) latest.set(line.order.buyerId, line.order.id);
      return [...latest.entries()].map(([buyerId, orderId]) => ({ buyerId, orderId }));
    }
  }
}

/**
 * The audience, then the people who can be sent marketing: buyers who gave
 * marketing consent (the same `marketingConsentAt` opt-in the automation
 * engine and admin campaigns require, cleared by unsubscribing), whose
 * account is open and not suspended, and who are on the same side of the
 * demo/real boundary as the store.
 *
 * A buyer can also answer for this one store: ticking its box at checkout
 * allows its emails, and unsubscribing from it blocks its offers everywhere.
 */
export async function resolveOfferAudience(
  vendorId: string,
  audience: OfferAudience,
  options: { buyerId?: string; productId?: string; buyerIds?: string[] } = {},
  now: Date = new Date(),
): Promise<ResolvedOfferAudience> {
  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { isTest: true } });
  if (!vendor) throw new AppError("Vendor profile required", 403);

  const stats = await loadVendorBuyerStats(vendorId);
  let segment = await selectAudience(vendorId, stats, audience, options, now);
  if (options.buyerIds) {
    const chosen = new Set(options.buyerIds);
    segment = segment.filter((row) => chosen.has(row.buyerId));
  }

  return { audience, segmentTotal: segment.length, ...(await splitByPermission(vendorId, vendor.isTest, segment)) };
}

/**
 * Who of these people this store may send marketing to, and how. One rule for offers and campaigns.
 * WhatsApp has its own yes, so it is only looked at when a campaign asks for it.
 */
export async function splitByPermission<T extends { buyerId: string }>(vendorId: string, storeIsTest: boolean, segment: T[], options: { whatsApp?: boolean } = {}) {
  const users = await prisma.user.findMany({
    where: { id: { in: segment.map((row) => row.buyerId) } },
    select: { id: true, email: true, isTest: true, isSuspended: true, anonymisedAt: true, marketingConsentAt: true },
  });
  const userById = new Map(users.map((user) => [user.id, user]));
  const [permissions, emailsOn, onWhatsApp] = await Promise.all([
    sellerPermissionService.statesFor(vendorId, segment.map((row) => row.buyerId)),
    launchSettingsService.isOn("SELLER_EMAIL_PERMISSION"),
    options.whatsApp ? sellerPermissionService.statesFor(vendorId, segment.map((row) => row.buyerId), "WHATSAPP") : null,
  ]);

  const excluded: Partial<Record<OfferExclusionReason, number>> = {};
  const recipients: T[] = [];
  const emailRecipients: ResolvedOfferAudience["emailRecipients"] = [];
  const whatsAppRecipients: T[] = [];
  let eligible = 0;
  for (const row of segment) {
    const user = userById.get(row.buyerId);
    const permission = permissions.get(row.buyerId);
    const byMessage = !!user?.marketingConsentAt && permission?.state !== "withdrawn";
    const byEmail = emailsOn && permission?.state === "granted";
    const agreed = onWhatsApp?.get(row.buyerId);
    const byWhatsApp = agreed?.state === "granted" && !!agreed.destination;
    const reason: OfferExclusionReason | null = !user || user.anonymisedAt
      ? "account_closed"
      : user.isTest !== storeIsTest
        ? "test_account_boundary"
        : user.isSuspended
          ? "account_suspended"
          : !byMessage && !byEmail && !byWhatsApp
            ? "no_marketing_consent"
            : null;
    if (reason || !user) {
      excluded[reason ?? "account_closed"] = (excluded[reason ?? "account_closed"] ?? 0) + 1;
      continue;
    }
    eligible += 1;
    if (byWhatsApp) whatsAppRecipients.push(row);
    if (byMessage) recipients.push(row);
    if (byEmail && permission) emailRecipients.push({ buyerId: row.buyerId, email: user.email, permissionId: permission.permissionId });
  }

  return { eligible, excluded, recipients, emailRecipients, whatsAppRecipients };
}
