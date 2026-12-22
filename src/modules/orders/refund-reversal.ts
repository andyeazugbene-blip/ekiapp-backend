import type { Prisma } from "@prisma/client";

import { logger } from "../../lib/logger";
import { ledgerService } from "../ledger/ledger.service";
import { returnStock } from "../products/kit-stock";

export interface RefundedOrder {
  id: string;
  vendorId: string | null;
  payment: { id: string } | null;
  items: { productId: string; quantity: number; kitParts: unknown }[];
}

/**
 * A fully refunded order: mark it, take the earnings back from the seller and
 * return the stock. Runs once per order, whether the money went back through
 * Stripe or to a gift card. False when it was already done.
 */
export async function reverseRefundedOrder(tx: Prisma.TransactionClient, order: RefundedOrder, providerRef?: string): Promise<boolean> {
  // Exactly-once per order: a later refund message (for another seller's
  // order in the same checkout) must not reverse this one again.
  const key = `refund-reversal:${order.id}`;
  if (await tx.webhookEvent.findUnique({ where: { stripeEventId: key }, select: { id: true } })) return false;
  await tx.webhookEvent.create({
    data: { stripeEventId: key, eventType: "order.refund_reversal", orderId: order.id, status: "PROCESSED", processedAt: new Date() },
  });
  // Mark order refunded (conditional — don't re-refund)
  await tx.order.updateMany({
    where: { id: order.id, status: { notIn: ["REFUNDED", "CANCELLED"] } },
    data: { status: "REFUNDED" },
  });

  // Reverse vendor wallet credit if it exists
  if (order.payment) {
    const vendorId = order.vendorId;
    if (vendorId) {
      const existingCredit = await tx.walletTransaction.findFirst({
        where: { orderId: order.id, vendorId, type: "PAYMENT_PENDING_CREDIT" },
      });

      if (existingCredit) {
        const wallet = await tx.wallet.findUnique({ where: { vendorId } });
        if (wallet) {
          // A vendor marking an order DISPATCHED moves its earnings
          // pending -> available (wallet-release.ts's
          // releaseVendorEarnings()) — a refund arriving AFTER that
          // (e.g. admin refunds a DISPATCHED/DELIVERED order; only
          // REFUNDED/CANCELLED/open-dispute orders are blocked, see
          // admin-refunds.controller.ts) must claw back from
          // availableBalance instead, or the pendingBalance decrement
          // below silently misses money the vendor could otherwise
          // still withdraw for an order the buyer was refunded on.
          const alreadyReleased = await tx.walletTransaction.findFirst({
            where: { orderId: order.id, vendorId, type: "PENDING_TO_AVAILABLE" },
          });

          if (alreadyReleased) {
            // Guarded like releaseVendorEarnings()/payout debits —
            // never drive the balance negative. If the vendor already
            // cashed out past this order's earnings (balances are a
            // fungible pool, not per-order), there's nothing left to
            // claw back automatically; log loudly for manual admin
            // reconciliation rather than silently under/over-debiting
            // unrelated orders' earnings.
            const clawback = await tx.wallet.updateMany({
              where: { id: wallet.id, availableBalance: { gte: existingCredit.amount } },
              data: { availableBalance: { decrement: existingCredit.amount } },
            });
            if (clawback.count === 0) {
              logger.error("Refund clawback exceeds available balance — vendor may have already been paid out for this order's earnings; needs manual admin reconciliation", {
                orderId: order.id, vendorId, amount: existingCredit.amount,
              });
            }
          } else {
            // Debit the pending balance (reverse the credit)
            await tx.wallet.update({
              where: { id: wallet.id },
              data: { pendingBalance: { decrement: existingCredit.amount } },
            });
          }

          await tx.walletTransaction.create({
            data: {
              walletId: wallet.id,
              vendorId,
              orderId: order.id,
              type: "ADJUSTMENT_DEBIT",
              amount: -existingCredit.amount,
              currency: existingCredit.currency,
              description: `Refund reversal for order ${order.id}`,
            },
          });

          if (order.payment) {
            await ledgerService.reverseEntries(tx, {
              businessRefType: "Payment",
              businessRefId: order.payment.id,
              providerRef,
              description: `Refund reverses payment capture for order ${order.id}`,
            }).catch((error) => {
              logger.error("Ledger reversal failed (non-fatal — refund still proceeds)", {
                orderId: order.id, errorMessage: error instanceof Error ? error.message : String(error),
              });
            });
          }
        }
      }
    }
  }

  // Restore stock
  for (const item of order.items) {
    await returnStock(tx, item);
  }
  return true;
}
