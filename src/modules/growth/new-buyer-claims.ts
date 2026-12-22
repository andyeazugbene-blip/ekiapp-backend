/**
 * Handbook M06: who counts as a new buyer, and the money side of a first-order
 * offer. The budget is one number on the offer row. It only moves together
 * with a claim, in one statement or one transaction, so orders placed at the
 * same moment can't spend more than the seller set aside.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";

const GONE = ["FAILED", "CANCELLED", "REFUNDED"];
const NEVER_PAID = ["PENDING", ...GONE];
const GMAIL = ["gmail.com", "googlemail.com"];

/** One inbox, one key: "Ada.O+eki@Gmail.com" and "adao@gmail.com" are the same person. */
export function contactKeyOf(email: string): string {
  const [name = "", domain = ""] = email.trim().toLowerCase().split("@");
  const plain = name.split("+")[0];
  return GMAIL.includes(domain) ? `${plain.replace(/\./g, "")}@gmail.com` : `${plain}@${domain}`;
}

/** The last nine digits, so 07700 900123 and +44 7700 900123 match. Null when it isn't a full number. */
export function phoneKeyOf(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 9 ? digits.slice(-9) : null;
}

/** True when any account behind this inbox already has a paid order with the seller. */
export async function hasOrderedBefore(vendorId: string, contactKey: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM "Order" o JOIN "User" u ON u.id = o."buyerId"
    WHERE o."vendorId" = ${vendorId} AND NOT (o.status::text = ANY(${NEVER_PAID}))
      AND CASE WHEN split_part(lower(u.email), '@', 2) = ANY(${GMAIL})
        THEN replace(split_part(split_part(lower(u.email), '@', 1), '+', 1), '.', '') || '@gmail.com'
        ELSE split_part(split_part(lower(u.email), '@', 1), '+', 1) || '@' || split_part(lower(u.email), '@', 2) END = ${contactKey}
    LIMIT 1`;
  return rows.length > 0;
}

/** Gives back what was set aside for orders that never went through or were refunded in full. */
export async function settleClaims(offerId: string, now = new Date()): Promise<void> {
  await prisma.$executeRaw`
    WITH freed AS (
      UPDATE "NewBuyerClaim" c SET status = 'RELEASED' FROM "Order" o
      WHERE o.id = c."orderId" AND c."offerId" = ${offerId} AND c.status IN ('HELD', 'USED')
        AND (o.status::text = ANY(${GONE}) OR (c.status = 'HELD' AND o.status::text = 'PENDING' AND c."heldUntil" <= ${now}))
      RETURNING c."discountMinor"
    )
    UPDATE "NewBuyerOffer" SET "committedMinor" = GREATEST(0, "committedMinor" - (SELECT SUM("discountMinor")::int FROM freed))
    WHERE id = ${offerId} AND EXISTS (SELECT 1 FROM freed)`;
}

export interface NewBuyerHold { offerId: string; vendorId: string; contactKey: string; phoneKey: string | null; userId: string; orderId: string; discountMinor: number; fullMinor: number; heldUntil: Date }

const ended = () => new AppError("This first-order offer has just ended. Check your new total before you pay.", 409, undefined, "NEW_BUYER_OFFER_GONE");
export const PHONE_USED = "This phone number has already had this store's first-order offer.";

/** Sets the money aside for one order, inside its checkout transaction. */
export async function holdNewBuyerOffer(tx: Prisma.TransactionClient, hold: NewBuyerHold, now = new Date()): Promise<void> {
  if (hold.phoneKey) {
    const other = await tx.newBuyerClaim.count({ where: { vendorId: hold.vendorId, phoneKey: hold.phoneKey, contactKey: { not: hold.contactKey }, status: { in: ["HELD", "USED"] } } });
    if (other > 0) throw new AppError(PHONE_USED, 409, undefined, "NEW_BUYER_OFFER_GONE");
  }
  const taken = await tx.$executeRaw`
    UPDATE "NewBuyerOffer" SET "committedMinor" = "committedMinor" + ${hold.discountMinor}
    WHERE id = ${hold.offerId} AND status = 'LIVE' AND "endsAt" > ${now} AND "committedMinor" + ${hold.fullMinor} <= "budgetMinor"`;
  if (taken !== 1) throw ended();
  const { fullMinor: _full, vendorId, contactKey, ...rest } = hold;
  const data = { ...rest, status: "HELD", usedAt: null };
  const earlier = await tx.newBuyerClaim.findUnique({ where: { vendorId_contactKey: { vendorId, contactKey } }, select: { id: true } });
  if (!earlier) {
    await tx.newBuyerClaim.create({ data: { ...data, vendorId, contactKey } });
    return;
  }
  const again = await tx.newBuyerClaim.updateMany({ where: { id: earlier.id, status: "RELEASED" }, data });
  if (again.count !== 1) throw new AppError("You already have an order waiting for payment with this offer. Pay for that one, or try again later.", 409, undefined, "NEW_BUYER_OFFER_GONE");
}

/** The order was paid. One paid after its hold ran out still counts against the budget, up to the budget. */
export async function markNewBuyerClaimsUsed(tx: Prisma.TransactionClient, orderId: string, now = new Date()): Promise<void> {
  const claims = await tx.newBuyerClaim.findMany({ where: { orderId, status: { in: ["HELD", "RELEASED"] } }, select: { id: true, offerId: true, status: true, discountMinor: true } });
  for (const claim of claims) {
    const moved = await tx.newBuyerClaim.updateMany({ where: { id: claim.id, orderId, status: claim.status }, data: { status: "USED", usedAt: now } });
    if (moved.count === 1 && claim.status === "RELEASED") {
      await tx.$executeRaw`UPDATE "NewBuyerOffer" SET "committedMinor" = LEAST("budgetMinor", "committedMinor" + ${claim.discountMinor}) WHERE id = ${claim.offerId}`;
    }
  }
}
