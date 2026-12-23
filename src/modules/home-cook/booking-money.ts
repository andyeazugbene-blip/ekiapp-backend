import { retryLostRace } from "../../lib/lost-race";
import { LedgerAccountType, LedgerDirection, LedgerOwnerType } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { releaseVendorEarnings } from "../../shared/utils/wallet-release";
import { executeOrderRefund } from "../admin/admin-refunds.controller";
import { ledgerService } from "../ledger/ledger.service";
import { cancelUnpaidCheckout } from "../public-stores/unpaid-checkout";

export type RefundOutcome = "REFUNDED" | "KEPT" | "UNPAID" | "BUYER_PAYING" | "FAILED";

const refundKey = (orderId: string) => `booking-refund:${orderId}`;

/**
 * A part refund sends money back but leaves the seller's earnings as they
 * were, so Eki would pay the difference. This takes the refunded share off
 * the seller's earnings and Eki's fee in the same proportion. Runs once.
 */
async function shrinkEarnings(orderId: string, refundInCents: number): Promise<void> {
  await retryLostRace(() => prisma.$transaction(async (tx) => {
    const key = `booking-part-refund:${orderId}`;
    if (await tx.webhookEvent.findUnique({ where: { stripeEventId: key } })) return;
    await tx.webhookEvent.create({ data: { stripeEventId: key, eventType: "booking.part_refund", orderId, status: "PROCESSED", processedAt: new Date() } });
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { payment: true } });
    const payment = order.payment;
    if (!payment || !order.vendorId || order.totalAmount <= 0) return;
    const kept = Math.max(0, order.totalAmount - refundInCents);
    const earnings = Math.floor((payment.vendorEarningsAmount * kept) / order.totalAmount);
    const earningsCut = payment.vendorEarningsAmount - earnings;
    const feeCut = Math.min(payment.platformFeeAmount, refundInCents - earningsCut);
    await tx.payment.update({ where: { id: payment.id }, data: { vendorEarningsAmount: earnings, platformFeeAmount: payment.platformFeeAmount - feeCut } });
    await tx.order.update({ where: { id: orderId }, data: { vendorEarnings: earnings, platformFeeAmount: order.platformFeeAmount - feeCut } });

    const credited = await tx.walletTransaction.findFirst({ where: { orderId, vendorId: order.vendorId, type: "PAYMENT_PENDING_CREDIT" } });
    const wallet = credited ? await tx.wallet.findUnique({ where: { vendorId: order.vendorId } }) : null;
    if (wallet && earningsCut > 0) {
      const released = await tx.walletTransaction.findFirst({ where: { orderId, vendorId: order.vendorId, type: "PENDING_TO_AVAILABLE" } });
      const moved = released
        ? await tx.wallet.updateMany({ where: { id: wallet.id, availableBalance: { gte: earningsCut } }, data: { availableBalance: { decrement: earningsCut } } })
        : await tx.wallet.updateMany({ where: { id: wallet.id, pendingBalance: { gte: earningsCut } }, data: { pendingBalance: { decrement: earningsCut } } });
      if (moved.count === 0) logger.error("A booking part refund is bigger than the seller's balance; an admin must settle it", { orderId, earningsCut });
      await tx.walletTransaction.create({ data: { walletId: wallet.id, vendorId: order.vendorId, orderId, type: "ADJUSTMENT_DEBIT", amount: -earningsCut, currency: payment.currency, description: `Part refund for booking order ${order.orderNumber}` } });
    }
    await ledgerService.postEntriesSafely(tx, {
      currency: payment.currency, businessRefType: "Refund", businessRefId: `booking-part:${orderId}`, description: `Part refund of booking order ${order.orderNumber}`,
      legs: [
        { accountType: LedgerAccountType.VENDOR_PAYABLE, ownerType: LedgerOwnerType.VENDOR, ownerId: order.vendorId, direction: LedgerDirection.DEBIT, amount: earningsCut },
        { accountType: LedgerAccountType.PLATFORM_FEE_REVENUE, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.DEBIT, amount: feeCut },
        { accountType: LedgerAccountType.PROVIDER_CASH, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.CREDIT, amount: earningsCut + feeCut },
      ],
    });
  }, { isolationLevel: "Serializable" }));
}

/**
 * Gives back `refundInCents` of one booking payment. Safe to run again: the
 * same order always uses the same refund key, so the money goes back once.
 * Whatever the buyer doesn't get back is the seller's, paid out at once.
 */
export async function refundBookingOrder(orderId: string, refundInCents: number, actorId: string, reason: string): Promise<RefundOutcome> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, totalAmount: true, checkoutId: true, payment: { select: { status: true } } } });
  if (!order) return "UNPAID";
  if (order.payment?.status !== "SUCCEEDED") {
    if (order.status !== "PENDING") return "UNPAID";
    return order.checkoutId && (await cancelUnpaidCheckout(order.checkoutId)) ? "UNPAID" : "BUYER_PAYING";
  }
  const amount = Math.min(refundInCents, order.totalAmount);
  try {
    const done = await prisma.refund.findUnique({ where: { idempotencyKey: refundKey(orderId) } });
    if (amount > 0 && done?.status !== "COMPLETED") {
      if (!(order.status === "CANCELLED" || order.status === "REFUNDED")) {
        await executeOrderRefund(orderId, actorId, amount < order.totalAmount ? amount : undefined, reason, "CANCELLED", false, undefined, refundKey(orderId));
      }
    }
    if (amount > 0 && amount < order.totalAmount) await shrinkEarnings(orderId, amount);
  } catch (error) {
    logger.error("A booking refund didn't go through", { orderId, errorMessage: error instanceof Error ? error.message : String(error) });
    return "FAILED";
  }
  if (amount >= order.totalAmount) return "REFUNDED";
  // The kept part is earned now: the booking is over.
  await prisma.order.updateMany({ where: { id: orderId, status: { notIn: ["CANCELLED", "REFUNDED"] } }, data: { status: "COMPLETED", deliveredAt: new Date(), earningsDueAt: new Date() } });
  try {
    await releaseVendorEarnings(orderId);
  } catch (error) {
    logger.error("Couldn't pay the seller's share of a cancelled booking yet; the daily job tries again", { orderId, errorMessage: error instanceof Error ? error.message : String(error) });
  }
  return amount > 0 ? "REFUNDED" : "KEPT";
}
