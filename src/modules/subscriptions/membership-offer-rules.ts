/** Dates, prices and wording for free months and discounts on a membership. Imports no services. */
import type { MembershipOffer, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";

export type OfferKind = "FREE_MONTHS" | "PERCENT" | "AMOUNT";
type OfferTerms = { kind: string; value: number; months: number | null; currency?: string | null };

/** The same day some months later, or that month's last day when it is shorter. */
export function addMonths(from: Date, months: number): Date {
  const out = new Date(from);
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  return out;
}

/**
 * How long a Stripe coupon must run to cover `payments` monthly payments. Stripe
 * counts from the day it is applied, so whole months that pass before the first
 * payment, such as a long free trial, are added on top.
 */
export function couponMonths(payments: number, from: Date, firstPayment: Date): number {
  let waiting = 0;
  while (addMonths(from, waiting + 1) < firstPayment) waiting += 1;
  return payments + waiting;
}

export function money(minor: number, currency: string): string {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(minor / 100).replace(/\.00$/, "");
}

export const dateText = (date: Date): string => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(date);
const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What a seller pays each month while the offer runs. */
export function priceWith(offer: OfferTerms, priceMinor: number): number {
  if (offer.kind === "FREE_MONTHS") return 0;
  if (offer.kind === "PERCENT") return priceMinor - Math.round((priceMinor * offer.value) / 100);
  return Math.max(0, priceMinor - offer.value);
}

/** "2 free months", "50% off for 3 months", "£5 off every month". */
export function offerText(offer: OfferTerms): string {
  if (offer.kind === "FREE_MONTHS") return `${count(offer.value, "free month")}`;
  const off = offer.kind === "PERCENT" ? `${offer.value}% off` : `${money(offer.value, offer.currency ?? "GBP")} off`;
  return offer.months ? `${off} for ${count(offer.months, "month")}` : `${off} every month`;
}

type OfferTable = { findFirst?: (args: unknown) => Promise<unknown> } | undefined;

/** The discount waiting for this seller, if it can still be used. Tolerates test doubles without the table. */
export async function waitingOffer(vendorId: string, now = new Date()): Promise<MembershipOffer | null> {
  const table = (prisma as unknown as { membershipOffer?: OfferTable }).membershipOffer;
  if (!table?.findFirst) return null;
  return (await table.findFirst({ where: { vendorId, status: "PENDING", claimBy: { gt: now } } })) as MembershipOffer | null;
}

/** The discount on this seller's card payments right now. */
export async function runningOffer(vendorId: string, now = new Date()): Promise<MembershipOffer | null> {
  const table = (prisma as unknown as { membershipOffer?: OfferTable }).membershipOffer;
  if (!table?.findFirst) return null;
  return (await table.findFirst({ where: { vendorId, status: "ACTIVE", channel: "CARD", OR: [{ endsAt: null }, { endsAt: { gt: now } }] } })) as MembershipOffer | null;
}

/** The seller paid with a waiting discount: it runs from now. False when an admin stopped it first. */
export async function startPaidOffer(tx: Prisma.TransactionClient, metadata: Record<string, string>, vendorId: string, stripeSubscriptionId: string, now: Date): Promise<boolean> {
  const months = Number(metadata.membershipOfferMonths) || null;
  const started = await tx.membershipOffer.updateMany({
    where: { id: metadata.membershipOfferId, vendorId, status: "PENDING" },
    data: { status: "ACTIVE", stripeSubscriptionId, startsAt: now, endsAt: months ? addMonths(now, months) : null },
  });
  return started.count > 0;
}

/** The membership ended, so its discount did too. */
export async function endCardOffers(stripeSubscriptionId: string): Promise<void> {
  const table = (prisma as unknown as { membershipOffer?: { updateMany?: (args: unknown) => Promise<unknown> } }).membershipOffer;
  await table?.updateMany?.({ where: { stripeSubscriptionId, status: { in: ["ACTIVE", "UNSURE"] } }, data: { status: "ENDED", openKey: null } });
}
