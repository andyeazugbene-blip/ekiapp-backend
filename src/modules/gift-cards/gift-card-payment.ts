/**
 * Paying for meals and bookings with a gift card (handbook 5a, F07). The value
 * is held on the card while the buyer pays, spent once the payment is
 * confirmed, and put back when the order ends unpaid or is refunded.
 */
import { settleOnce } from "../../lib/lost-race";
import { Prisma, RefundStatus, type GiftCardPayment, type PurchasedGiftCard } from "@prisma/client";

import { sendEmail } from "../../lib/email";
import { formatAmountDisplay } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { completeWalletRefund } from "../orders/order-paid";
import { reverseRefundedOrder } from "../orders/refund-reversal";
import { maskGiftCardCode, normaliseGiftCardCode } from "./gift-card-code";

type Db = Prisma.TransactionClient | typeof prisma;

/** The card network refuses smaller charges, so a gift card never leaves less than this to pay. */
export const SMALLEST_CARD_CHARGE = 50;
/** A refunded amount can always be spent for this long, even on a card that has run out. */
const DAYS_AFTER_REFUND = 30;

const notFound = () => new AppError("We don't recognise that gift card code. Check it and try again.", 404, undefined, "GIFT_CARD_NOT_FOUND");

export async function giftCardsAtCheckoutOn(): Promise<boolean> {
  const [homeCook, atCheckout] = await Promise.all([launchSettingsService.isOn("HOME_COOK"), launchSettingsService.isOn("GIFT_CARD_AT_CHECKOUT")]);
  return homeCook && atCheckout;
}

/** How much the card pays, and how much is left for the bank card. */
export function splitWithGiftCard(input: { total: number; eligible: number; balance: number }): { gift: number; card: number } {
  const gift = Math.min(input.balance, input.eligible, input.total);
  const card = input.total - gift;
  if (gift <= 0 || card === 0 || card >= SMALLEST_CARD_CHARGE) return { gift: Math.max(0, gift), card: input.total - Math.max(0, gift) };
  const smaller = Math.max(0, input.total - SMALLEST_CARD_CHARGE);
  return { gift: smaller, card: input.total - smaller };
}

/** The card behind a code, when it can pay in this currency now. */
async function usableCard(db: Db, rawCode: unknown, currency: string): Promise<PurchasedGiftCard> {
  const code = normaliseGiftCardCode(rawCode);
  if (!code) throw notFound();
  const card = await db.purchasedGiftCard.findUnique({ where: { code } });
  if (!card?.paidAt || card.status === "PENDING_PAYMENT") throw notFound();
  if (card.status === "CANCELLED") throw new AppError("This gift card was cancelled.", 409, undefined, "GIFT_CARD_CANCELLED");
  if (card.status === "PAUSED") throw new AppError("This gift card can't be used right now. Contact Eki support.", 409, undefined, "GIFT_CARD_PAUSED");
  if (card.status === "EXPIRED" || (card.expiresAt && card.expiresAt <= new Date())) throw new AppError("This gift card has expired.", 410, undefined, "GIFT_CARD_EXPIRED");
  if (card.remainingBalance <= 0 && (await db.giftCardPayment.count({ where: { purchasedGiftCardId: card.id, status: "HELD" } })) > 0) {
    throw new AppError("This gift card is being used in a payment that isn't finished. Finish it, or try again in 30 minutes.", 409, undefined, "GIFT_CARD_HELD");
  }
  if (card.remainingBalance <= 0) throw new AppError("This gift card has nothing left on it.", 409, undefined, "GIFT_CARD_ALREADY_REDEEMED");
  if (card.currency.toLowerCase() !== currency.toLowerCase()) {
    throw new AppError(`This gift card is in ${card.currency.toUpperCase()}, but this order is in ${currency.toUpperCase()}.`, 409, undefined, "GIFT_CARD_CURRENCY_MISMATCH");
  }
  return card;
}

export async function checkGiftCard(rawCode: unknown, currency: string): Promise<{ balanceInCents: number; ending: string; expiresAt: string | null }> {
  if (!(await giftCardsAtCheckoutOn())) throw new AppError("Gift cards can't be used here right now.", 409, undefined, "GIFT_CARDS_OFF");
  const card = await usableCard(prisma, rawCode, currency);
  return { balanceInCents: card.remainingBalance, ending: card.code!.slice(-4), expiresAt: card.expiresAt?.toISOString() ?? null };
}

/** Which card an open payment is using, so a changed code starts a new payment. */
export async function giftCardIdFor(rawCode: unknown): Promise<string | null> {
  const code = normaliseGiftCardCode(rawCode);
  if (!code) return null;
  return (await prisma.purchasedGiftCard.findUnique({ where: { code }, select: { id: true } }))?.id ?? null;
}

async function takeFrom(tx: Prisma.TransactionClient, card: PurchasedGiftCard, amount: number): Promise<number> {
  const taken = await tx.purchasedGiftCard.updateMany({
    where: { id: card.id, status: { in: ["ACTIVE", "REDEEMED"] }, remainingBalance: { gte: amount } },
    data: { remainingBalance: { decrement: amount } },
  });
  if (taken.count !== 1) throw new AppError("This gift card was just used somewhere else. Check what is left on it.", 409, undefined, "GIFT_CARD_CONFLICT");
  const left = card.remainingBalance - amount;
  if (left === 0) await tx.purchasedGiftCard.update({ where: { id: card.id }, data: { status: "REDEEMED", isRedeemed: true, redeemedAt: new Date(), statusChangedAt: new Date() } });
  return left;
}

/**
 * Holds the gift card's share of a new checkout. Only meals and bookings can
 * be paid this way, so a mixed basket keeps its foodstuff on the bank card.
 * Runs inside the Serializable transaction that creates the orders.
 */
export async function holdGiftCard(tx: Prisma.TransactionClient, input: { code: string; checkoutId: string }): Promise<number> {
  if (!(await giftCardsAtCheckoutOn())) throw new AppError("Gift cards can't be used here right now.", 409, undefined, "GIFT_CARDS_OFF");
  const checkout = await tx.checkout.findUniqueOrThrow({
    where: { id: input.checkoutId },
    select: { totalAmount: true, currency: true, buyerId: true, orders: { where: { mealMethod: { not: null } }, select: { id: true, totalAmount: true }, orderBy: { id: "asc" } } },
  });
  const card = await usableCard(tx, input.code, checkout.currency);
  const eligible = checkout.orders.reduce((sum, order) => sum + order.totalAmount, 0);
  if (eligible === 0) throw new AppError("Gift cards pay for meals and bookings only.", 409, undefined, "GIFT_CARD_NOT_FOR_THIS");
  const { gift } = splitWithGiftCard({ total: checkout.totalAmount, eligible, balance: card.remainingBalance });
  if (gift === 0) throw new AppError("There isn't enough on this gift card to use it here.", 409, undefined, "GIFT_CARD_TOO_SMALL");

  let left = gift;
  let balance = await takeFrom(tx, card, gift) + gift;
  for (const order of checkout.orders) {
    const share = Math.min(left, order.totalAmount);
    if (share <= 0) break;
    left -= share;
    balance -= share;
    await tx.giftCardPayment.create({ data: { purchasedGiftCardId: card.id, checkoutId: input.checkoutId, orderId: order.id, amountMinor: share, currency: checkout.currency } });
    await tx.giftCardRedemption.create({ data: { purchasedGiftCardId: card.id, redeemerId: checkout.buyerId, amountMinor: share, currency: card.currency, orderId: order.id, balanceAfter: balance } });
  }
  return gift;
}

async function putBack(tx: Prisma.TransactionClient, held: GiftCardPayment, amount: number, redeemerId: string, keepUsable: boolean): Promise<void> {
  const card = await tx.purchasedGiftCard.findUniqueOrThrow({ where: { id: held.purchasedGiftCardId } });
  const soonest = new Date(Date.now() + DAYS_AFTER_REFUND * 86_400_000);
  const extend = keepUsable && card.expiresAt !== null && card.expiresAt < soonest;
  await tx.purchasedGiftCard.update({
    where: { id: card.id },
    data: {
      remainingBalance: { increment: amount },
      ...(extend ? { expiresAt: soonest } : {}),
      // A card an admin paused or cancelled stays that way.
      ...(card.status === "REDEEMED" || (card.status === "EXPIRED" && keepUsable) ? { status: "ACTIVE", isRedeemed: false, redeemedAt: null, statusChangedAt: new Date() } : {}),
    },
  });
  await tx.giftCardRedemption.create({
    data: { purchasedGiftCardId: card.id, redeemerId, amountMinor: -amount, currency: card.currency, orderId: held.orderId, balanceAfter: card.remainingBalance + amount },
  });
}

/** The order ended without being paid. Safe to call for any order, any number of times. */
export async function releaseHeldGiftCard(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  const claimed = await tx.giftCardPayment.updateMany({ where: { orderId, status: "HELD" }, data: { status: "RELEASED" } });
  if (claimed.count !== 1) return;
  const held = await tx.giftCardPayment.findUniqueOrThrow({ where: { orderId } });
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { buyerId: true } });
  await putBack(tx, held, held.amountMinor, order.buyerId, false);
}

/** The rest was paid, so the held value is spent. Returns the gift card's share of this order. */
export async function spendHeldGiftCard(tx: Prisma.TransactionClient, orderId: string): Promise<number> {
  const held = await tx.giftCardPayment.findUnique({ where: { orderId } });
  if (!held) return 0;
  if (held.status === "RELEASED") {
    // The payment page was paid in the same minute the order was let go. Take the value again.
    const card = await tx.purchasedGiftCard.findUniqueOrThrow({ where: { id: held.purchasedGiftCardId } });
    if (card.remainingBalance < held.amountMinor || !["ACTIVE", "REDEEMED"].includes(card.status)) {
      logger.error("A late payment arrived after its gift card value was used elsewhere; an admin must settle it", { orderId, giftCardPaymentId: held.id });
      return 0;
    }
    const balanceAfter = await takeFrom(tx, card, held.amountMinor);
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { buyerId: true } });
    await tx.giftCardRedemption.create({ data: { purchasedGiftCardId: card.id, redeemerId: order.buyerId, amountMinor: held.amountMinor, currency: card.currency, orderId, balanceAfter } });
  }
  await tx.giftCardPayment.update({ where: { orderId }, data: { status: "SPENT" } });
  return held.amountMinor;
}

/** What Stripe should have charged is the total less this. */
export async function giftCardShareOf(db: Db, checkoutId: string): Promise<number> {
  const sum = await db.giftCardPayment.aggregate({ where: { checkoutId }, _sum: { amountMinor: true } });
  return sum._sum.amountMinor ?? 0;
}

/** What a gift card paid towards one order, for the buyer's own pages. Zero for almost every order. */
export async function giftCardPaidOn(orderId: string): Promise<number> {
  const row = await prisma.giftCardPayment.findUnique({ where: { orderId }, select: { status: true, amountMinor: true } });
  return row?.status === "SPENT" ? row.amountMinor : 0;
}

/** A refund goes to the bank card first, then to the gift card, never more than each one paid. */
export function splitRefund(input: { amount: number; orderTotal: number; giftPaid: number; giftRefunded: number; cardRefunded: number }): { card: number; gift: number } {
  const card = Math.min(input.amount, Math.max(0, input.orderTotal - input.giftPaid - input.cardRefunded));
  return { card, gift: Math.min(input.amount - card, input.giftPaid - input.giftRefunded) };
}

/**
 * Carries out one recorded gift card refund, once, however often it is called.
 * Stripe sends no message about this money, so when it completes a full refund
 * the seller's earnings and the stock are put right here too.
 */
export async function completeGiftCardRefund(refundId: string): Promise<void> {
  const done = await settleOnce(() => prisma.$transaction(async (tx) => {
    const claimed = await tx.refund.updateMany({ where: { id: refundId, provider: "gift_card", status: RefundStatus.REQUESTED }, data: { status: RefundStatus.COMPLETED } });
    if (claimed.count !== 1) return null;
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    const held = await tx.giftCardPayment.findUniqueOrThrow({ where: { orderId: refund.orderId }, include: { purchasedGiftCard: { select: { code: true } } } });
    const counted = await tx.giftCardPayment.updateMany({ where: { id: held.id, status: "SPENT", refundedMinor: { lte: held.amountMinor - refund.amountMinor } }, data: { refundedMinor: { increment: refund.amountMinor } } });
    if (counted.count !== 1) throw new AppError("This is more than the gift card paid", 409);
    const order = await tx.order.findUniqueOrThrow({ where: { id: refund.orderId }, select: { id: true, vendorId: true, totalAmount: true, buyerId: true, orderNumber: true, buyer: { select: { email: true } }, payment: { select: { id: true } }, items: { select: { productId: true, quantity: true, kitParts: true } } } });
    await putBack(tx, held, refund.amountMinor, order.buyerId, true);
    const back = await tx.refund.aggregate({ where: { orderId: order.id, status: { in: [RefundStatus.PROCESSING, RefundStatus.COMPLETED] } }, _sum: { amountMinor: true } });
    if ((back._sum.amountMinor ?? 0) >= order.totalAmount) await reverseRefundedOrder(tx, order);
    return { ...order, amount: refund.amountMinor, currency: refund.currency, code: maskGiftCardCode(held.purchasedGiftCard.code) };
  }, { isolationLevel: "Serializable" }));
  if (!done?.buyer.email) return;
  const value = formatAmountDisplay(done.amount, done.currency);
  await sendEmail({
    to: done.buyer.email,
    subject: `${value} is back on your gift card`,
    html: `<p>We put ${value} back on the gift card ending ${done.code?.slice(-4)} for order ${done.orderNumber}.</p><p>Use the same code next time. You have at least ${DAYS_AFTER_REFUND} days to spend it.</p><p>Anything you paid by bank card goes back to that card.</p>`,
    text: `We put ${value} back on the gift card ending ${done.code?.slice(-4)} for order ${done.orderNumber}. Use the same code next time. You have at least ${DAYS_AFTER_REFUND} days to spend it. Anything you paid by bank card goes back to that card.`,
  }).catch((error: unknown) => logger.error("Gift card refund email failed", { refundId, errorMessage: String(error) }));
}

/** Finishes gift card and wallet refunds that were written down but cut off before the money moved. */
export async function finishGiftCardRefunds(now = new Date()): Promise<{ finished: number }> {
  const waiting = await prisma.refund.findMany({ where: { provider: { in: ["gift_card", "wallet"] }, status: RefundStatus.REQUESTED, createdAt: { lt: new Date(now.getTime() - 10 * 60_000) } }, select: { id: true, provider: true, idempotencyKey: true }, take: 50 });
  let finished = 0;
  for (const row of waiting) {
    // The bank card's part comes first. Until that is accepted, this one waits.
    const bankCard = await prisma.refund.findUnique({ where: { idempotencyKey: row.idempotencyKey.replace(/:(gift-card|wallet)$/, "") }, select: { status: true } });
    if (bankCard?.status === RefundStatus.REQUESTED) continue;
    try {
      await (row.provider === "wallet" ? completeWalletRefund(row.id) : completeGiftCardRefund(row.id));
      finished += 1;
    } catch (error) {
      logger.error("A gift card refund is still waiting", { refundId: row.id, errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }
  return { finished };
}
