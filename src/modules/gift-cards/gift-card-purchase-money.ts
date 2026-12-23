import type { Prisma } from "@prisma/client";

import { logger } from "../../lib/logger";

/** Written on the card, and read back when the bank decides, so an admin's own pause is never lifted here. */
const BANK_QUESTION = "The bank payment for this card is being disputed";

async function cardBoughtWith(tx: Prisma.TransactionClient, paymentIntentId: string) {
  return tx.purchasedGiftCard.findFirst({ where: { stripePaymentIntentId: paymentIntentId, paidAt: { not: null } } });
}

async function cancel(tx: Prisma.TransactionClient, card: { id: string; amount: number; remainingBalance: number; currency: string }, reason: string): Promise<void> {
  await tx.purchasedGiftCard.update({ where: { id: card.id }, data: { status: "CANCELLED", statusReason: reason, statusChangedAt: new Date() } });
  const spent = card.amount - card.remainingBalance;
  if (spent > 0) {
    logger.error("A gift card was used before the payment for it was taken back; an admin must settle it", { purchasedGiftCardId: card.id, spent, currency: card.currency });
  }
}

/** The money paid for a gift card went back, so the card stops working. A partial refund is left to the admin who made it. */
export async function giftCardPurchaseRefunded(tx: Prisma.TransactionClient, paymentIntentId: string, refundedInFull: boolean): Promise<void> {
  const card = await cardBoughtWith(tx, paymentIntentId);
  if (!card || card.status === "CANCELLED") return;
  if (!refundedInFull) {
    logger.error("Part of a gift card's price was refunded; its balance has not changed", { purchasedGiftCardId: card.id });
    return;
  }
  await cancel(tx, card, "The payment for this card was refunded");
}

/** The buyer's bank questioned the payment. Nothing can be spent from the card until the bank decides. */
export async function giftCardPurchaseDisputed(tx: Prisma.TransactionClient, paymentIntentId: string): Promise<void> {
  const card = await cardBoughtWith(tx, paymentIntentId);
  if (!card) return;
  await tx.purchasedGiftCard.updateMany({
    where: { id: card.id, status: { in: ["ACTIVE", "REDEEMED"] } },
    data: { status: "PAUSED", statusReason: BANK_QUESTION, statusChangedAt: new Date(), statusChangedById: null },
  });
}

export async function giftCardPurchaseDisputeClosed(tx: Prisma.TransactionClient, paymentIntentId: string, lost: boolean): Promise<void> {
  const card = await cardBoughtWith(tx, paymentIntentId);
  if (!card || card.status === "CANCELLED") return;
  if (lost) return cancel(tx, card, "The bank took back the payment for this card");
  if (card.status !== "PAUSED" || card.statusReason !== BANK_QUESTION) return;
  await tx.purchasedGiftCard.update({
    where: { id: card.id },
    data: { status: card.remainingBalance > 0 ? "ACTIVE" : "REDEEMED", statusReason: null, statusChangedAt: new Date() },
  });
}
