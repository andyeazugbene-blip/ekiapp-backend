import { Prisma, RefundStatus } from "@prisma/client";

import { settleOnce } from "../../lib/lost-race";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { getFxRate, normalizeMoneyMinor } from "../../shared/fx-normalizer";
import { notificationsService } from "../notifications/notifications.service";
import { reverseRefundedOrder } from "./refund-reversal";

type Db = Prisma.TransactionClient | typeof prisma;
interface SavedCheckout { campaignDiscount?: number; walletDeduction?: number; vendorGroups?: { vendorId: string; normalizedTotalAmount: number }[] }

/** What the buyer really paid for one order: its price, less what Eki paid, split between the bank card and Eki wallet. */
export interface OrderPaid {
  /** In the order's own currency. `paidMinor` is the most that can ever be given back. */
  paidMinor: number;
  walletMinor: number;
  ekiDiscountMinor: number;
  /** The same two parts in the currency that was charged. */
  charged: { card: number; wallet: number };
}

/** Item `at`'s part of `whole`, shared by size, so that all the parts always add up to it. */
function shareOf(whole: number, sizes: number[], at: number): number {
  const all = sizes.reduce((sum, size) => sum + size, 0);
  if (whole <= 0 || all <= 0) return 0;
  const before = sizes.slice(0, at).reduce((sum, size) => sum + size, 0);
  return Math.round((whole * (before + sizes[at])) / all) - Math.round((whole * before) / all);
}

export function paidFor(metadata: unknown, order: { vendorId: string | null; totalAmount: number; normalizedTotalAmount?: number | null }): OrderPaid {
  const saved = (metadata ?? {}) as SavedCheckout, groups = saved.vendorGroups ?? [];
  const at = groups.findIndex((group) => group.vendorId === order.vendorId), own = groups[at]?.normalizedTotalAmount ?? 0;
  if (at < 0 || own <= 0) return { paidMinor: order.totalAmount, walletMinor: 0, ekiDiscountMinor: 0, charged: { card: order.normalizedTotalAmount ?? order.totalAmount, wallet: 0 } };
  const sizes = groups.map((group) => group.normalizedTotalAmount), off = Number(saved.campaignDiscount) || 0;
  const paid = sizes.map((size, i) => size - shareOf(off, sizes, i));
  const wallet = shareOf(Number(saved.walletDeduction) || 0, paid, at);
  const ekiDiscountMinor = Math.min(order.totalAmount, Math.round(((own - paid[at]) * order.totalAmount) / own));
  const paidMinor = order.totalAmount - ekiDiscountMinor;
  return { paidMinor, ekiDiscountMinor, walletMinor: paid[at] > 0 ? Math.round((wallet * paidMinor) / paid[at]) : 0, charged: { card: paid[at] - wallet, wallet } };
}

/** What an Eki offer took off this order, in the order's own currency. The seller is still paid in full. */
export const ekiDiscountOn = (metadata: unknown, vendorId: string | null, totalAmount: number): number => paidFor(metadata, { vendorId, totalAmount }).ekiDiscountMinor;

export async function orderPaid(db: Db, order: { checkoutId?: string | null; vendorId: string | null; totalAmount: number; normalizedTotalAmount?: number | null }): Promise<OrderPaid> {
  const checkout = order.checkoutId ? await db.checkout.findUnique({ where: { id: order.checkoutId }, select: { metadata: true } }) : null;
  return paidFor(checkout?.metadata, order);
}

/** `amount` in the charged currency, counting what went back before, so that several part refunds never add up to more than was charged. */
export function inChargedCurrency(amount: number, before: number, part: { minor: number; charged: number }): number {
  if (part.minor <= 0) return 0;
  const upTo = (minor: number) => (minor >= part.minor ? part.charged : Math.round((minor * part.charged) / part.minor));
  return upTo(before + amount) - upTo(before);
}

const LIVE = [RefundStatus.REQUESTED, RefundStatus.PROCESSING, RefundStatus.COMPLETED];

/** Puts one recorded wallet refund back, once, however often it is called. Stripe sends no message about this money. */
export async function completeWalletRefund(refundId: string): Promise<void> {
  const done = await settleOnce(() => prisma.$transaction(async (tx) => {
    const claimed = await tx.refund.updateMany({ where: { id: refundId, provider: "wallet", status: RefundStatus.REQUESTED }, data: { status: RefundStatus.COMPLETED } });
    if (claimed.count !== 1) return null;
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    const order = await tx.order.findUniqueOrThrow({
      where: { id: refund.orderId },
      select: { id: true, buyerId: true, vendorId: true, orderNumber: true, totalAmount: true, normalizedTotalAmount: true, checkoutId: true, checkout: { select: { currency: true } }, payment: { select: { id: true } }, items: { select: { productId: true, quantity: true, kitParts: true } } },
    });
    const paid = await orderPaid(tx, order);
    const before = await tx.refund.aggregate({ where: { orderId: order.id, provider: "wallet", status: RefundStatus.COMPLETED, id: { not: refund.id } }, _sum: { amountMinor: true } });
    const given = before._sum.amountMinor ?? 0;
    if (given + refund.amountMinor > paid.walletMinor) throw new AppError("This is more than the wallet paid", 409);
    let amount = inChargedCurrency(refund.amountMinor, given, { minor: paid.walletMinor, charged: paid.charged.wallet }), currency = (order.checkout?.currency ?? refund.currency).toLowerCase();
    const wallet = await tx.buyerWallet.upsert({ where: { buyerId: order.buyerId }, create: { buyerId: order.buyerId, currency }, update: {} });
    if (wallet.currency.toLowerCase() !== currency) {
      // An empty wallet takes the refund's currency; one with money in it keeps its own.
      if (wallet.balance === 0) await tx.buyerWallet.update({ where: { id: wallet.id }, data: { currency } });
      else {
        amount = normalizeMoneyMinor(amount, currency, wallet.currency, getFxRate(currency, wallet.currency));
        currency = wallet.currency.toLowerCase();
      }
    }
    await tx.buyerWallet.update({ where: { id: wallet.id }, data: { balance: { increment: amount } } });
    await tx.buyerWalletTransaction.create({ data: { walletId: wallet.id, buyerId: order.buyerId, orderId: order.id, type: "REFUND_CREDIT", amount, currency, description: `Refund for order ${order.orderNumber}` } });
    const back = await tx.refund.aggregate({ where: { orderId: order.id, status: { in: [RefundStatus.PROCESSING, RefundStatus.COMPLETED] } }, _sum: { amountMinor: true } });
    if ((back._sum.amountMinor ?? 0) >= paid.paidMinor) await reverseRefundedOrder(tx, order);
    return order;
  }, { isolationLevel: "Serializable" }));
  if (!done) return;
  await notificationsService.enqueue({
    userId: done.buyerId, type: "ADMIN_BROADCAST", title: "Refund in your Eki wallet",
    body: `The part of order ${done.orderNumber} you paid with your Eki wallet is back in it.`, data: { type: "order_refunded", orderIds: [done.id] },
  }).catch(() => undefined);
}

/** Money already given back or on its way, by where it went. */
export async function refundedBy(db: Db, orderId: string): Promise<(provider: string) => number> {
  const rows = await db.refund.groupBy({ by: ["provider"], where: { orderId, status: { in: LIVE } }, _sum: { amountMinor: true } });
  return (provider) => rows.find((row) => row.provider === provider)?._sum.amountMinor ?? 0;
}
