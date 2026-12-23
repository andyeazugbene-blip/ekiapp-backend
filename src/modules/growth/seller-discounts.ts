/**
 * Discounts a seller pays for and a buyer earned: the app welcome offer and
 * loyalty rewards, and the seller's first-order offer. One per order, never with a promo code or a Hot Deal, and
 * only for an order placed in the app (or on a page the app opened). The
 * first-order offer also works on the web once the buyer proves their email.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { holdNewBuyerOffer, markNewBuyerClaimsUsed } from "./new-buyer-claims";
import type { NewBuyerPick } from "./new-buyer-offer.service";

export interface DiscountTerms { kind: "PERCENT" | "FIXED"; percent: number | null; fixedMinor: number | null; capMinor: number | null }

/** The discount on an amount, never more than the amount. */
export function discountOn(terms: DiscountTerms, baseMinor: number): number {
  const base = Math.max(0, Math.floor(baseMinor));
  const raw = terms.kind === "FIXED" ? terms.fixedMinor ?? 0 : Math.round((base * (terms.percent ?? 0)) / 100);
  const capped = terms.capMinor !== null && terms.capMinor > 0 ? Math.min(raw, terms.capMinor) : raw;
  return Math.max(0, Math.min(capped, base));
}

export const moneyText = (minor: number, currency: string) => {
  try { return new Intl.NumberFormat("en-GB", { style: "currency", currency, minimumFractionDigits: minor % 100 === 0 ? 0 : 2 }).format(minor / 100); }
  catch { return `${(minor / 100).toFixed(2)} ${currency}`; }
};

/** "10% off" or "£3 off", with "up to £5" when capped. */
export function describeDiscount(terms: DiscountTerms, currency: string): string {
  const main = terms.kind === "FIXED" ? `${moneyText(terms.fixedMinor ?? 0, currency)} off` : `${terms.percent}% off`;
  return terms.kind === "PERCENT" && terms.capMinor ? `${main}, up to ${moneyText(terms.capMinor, currency)}` : main;
}

export const termsOf = (row: { kind: string; percent: number | null; fixedMinor: number | null; capMinor: number | null }): DiscountTerms => ({
  kind: row.kind === "FIXED" ? "FIXED" : "PERCENT",
  percent: row.kind === "FIXED" ? null : row.percent,
  fixedMinor: row.kind === "FIXED" ? row.fixedMinor : null,
  capMinor: row.kind === "FIXED" ? null : row.capMinor,
});

const NOT_PAID = ["PENDING", "FAILED", "CANCELLED", "REFUNDED"];
const GONE = ["FAILED", "CANCELLED", "REFUNDED"];
/** A web checkout can stay open for a day at the payment provider; a meal checkout for half an hour. */
const HOLD_MS = { meals: 35 * 60_000, other: 25 * 3600_000 };

interface Claimable { status: string; orderId: string | null; heldUntil: Date | null; expiresAt: Date }

/**
 * Whether an offer or reward can go on a new order. One held by an order that
 * was cancelled, failed or left unpaid past the hold is free again, and so is
 * one used on an order that was then refunded.
 */
export async function stillUsable(row: Claimable, now = new Date()): Promise<boolean> {
  if (row.expiresAt <= now) return false;
  if (row.status === "GIVEN") return true;
  if ((row.status !== "HELD" && row.status !== "USED") || !row.orderId) return false;
  const order = await prisma.order.findUnique({ where: { id: row.orderId }, select: { status: true } });
  const status = order?.status ?? "CANCELLED";
  if (GONE.includes(status)) return true;
  return row.status === "HELD" && status === "PENDING" && Boolean(row.heldUntil && row.heldUntil <= now);
}

export interface SellerDiscountPick {
  source: "welcome" | "loyalty" | "new_buyer";
  id: string;
  status: string;
  heldUntil: Date | null;
  terms: DiscountTerms;
  currency: string;
  label: string;
  expiresAt: Date;
}

export const WELCOME_LABEL = "App welcome offer";
export const LOYALTY_LABEL = "Loyalty reward";

/** The one seller-paid discount for this buyer and seller: the welcome offer first, as it runs out sooner. */
export async function pickSellerDiscount(userId: string, vendorId: string, currency: string, options: { welcomeOn: boolean; loyaltyOn: boolean }, now = new Date()): Promise<SellerDiscountPick | null> {
  const sameCurrency = (row: { currency: string }) => row.currency.toLowerCase() === currency.toLowerCase();
  if (options.welcomeOn) {
    const grants = await prisma.appWelcomeGrant.findMany({ where: { userId, vendorId, status: { in: ["GIVEN", "HELD", "USED"] }, expiresAt: { gt: now } } });
    for (const grant of grants) {
      if (sameCurrency(grant) && (await stillUsable(grant, now))) {
        return { source: "welcome", id: grant.id, status: grant.status, heldUntil: grant.heldUntil, terms: termsOf(grant), currency: grant.currency, label: WELCOME_LABEL, expiresAt: grant.expiresAt };
      }
    }
  }
  if (!options.loyaltyOn) return null;
  const rewards = await prisma.loyaltyReward.findMany({ where: { userId, vendorId, status: { in: ["GIVEN", "HELD", "USED"] }, expiresAt: { gt: now } }, orderBy: { expiresAt: "asc" } });
  for (const reward of rewards) {
    if (sameCurrency(reward) && (await stillUsable(reward, now))) {
      return { source: "loyalty", id: reward.id, status: reward.status, heldUntil: reward.heldUntil, terms: termsOf(reward), currency: reward.currency, label: LOYALTY_LABEL, expiresAt: reward.expiresAt };
    }
  }
  return null;
}

/** Ties the discount to an order inside the checkout transaction. Fails when another checkout took it first. */
export async function holdSellerDiscount(tx: Prisma.TransactionClient, pick: SellerDiscountPick, orderId: string, discountMinor: number, meals: boolean, now = new Date()): Promise<void> {
  const heldUntil = new Date(now.getTime() + (meals ? HOLD_MS.meals : HOLD_MS.other));
  if (pick.source === "new_buyer") {
    const { vendorId, contactKey, phoneKey, userId, fullMinor } = pick as NewBuyerPick;
    await holdNewBuyerOffer(tx, { offerId: pick.id, vendorId, contactKey, phoneKey, userId, orderId, discountMinor, fullMinor, heldUntil }, now);
    return;
  }
  const where = { id: pick.id, status: pick.status, heldUntil: pick.heldUntil };
  const data = { status: "HELD", orderId, discountMinor, usedAt: null, heldUntil };
  const claimed = pick.source === "welcome"
    ? await tx.appWelcomeGrant.updateMany({ where, data })
    : await tx.loyaltyReward.updateMany({ where, data });
  if (claimed.count !== 1) throw new AppError(`Your ${pick.label.toLowerCase()} was just used on another order. Refresh and try again.`, 409, undefined, "SELLER_DISCOUNT_TAKEN");
}

/** Called when an order is paid: whatever it held is now spent. */
export async function markSellerDiscountsUsed(tx: Prisma.TransactionClient, orderId: string, now = new Date()): Promise<void> {
  const data = { status: "USED", usedAt: now };
  await tx.appWelcomeGrant.updateMany({ where: { orderId, status: "HELD" }, data });
  await tx.loyaltyReward.updateMany({ where: { orderId, status: "HELD" }, data });
  await markNewBuyerClaimsUsed(tx, orderId, now);
}

export { NOT_PAID };
