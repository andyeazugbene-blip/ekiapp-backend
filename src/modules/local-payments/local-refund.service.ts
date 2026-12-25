import { NotificationType, Prisma, RefundStatus, type OrderStatus } from "@prisma/client";

import { settleOnce } from "../../lib/lost-race";
import { logger } from "../../lib/logger";
import { nomba } from "../../lib/nomba";
import { paystack } from "../../lib/paystack";
import { prisma } from "../../lib/prisma";
import { ProviderRefused } from "../../lib/provider-refused";
import { AppError } from "../../shared/errors/app-error";
import { EVENT_NAMES, eventsService } from "../events/events.service";
import { ledgerService } from "../ledger/ledger.service";
import { notificationsService } from "../notifications/notifications.service";
import { returnStock } from "../products/kit-stock";
import { flagPaymentProblem } from "./local-anomaly";
import { PROVIDER_NAME, asLocalProvider } from "./local-provider";

const LIVE = [RefundStatus.REQUESTED, RefundStatus.PROCESSING, RefundStatus.COMPLETED];
const CLOSED: OrderStatus[] = ["REFUNDED", "CANCELLED"];
export const SYSTEM_ACTOR = "system";
/** After this many refusals a person has to look. */
const AUTOMATIC_TRIES = 3;

export interface LocalRefundInput {
  orderId: string;
  /** In the order's own currency, minor units. Everything still owed when left out. */
  amount?: number;
  actorId: string;
  reason: string;
  finalStatus?: "REFUNDED" | "CANCELLED";
  key?: string;
}

export interface LocalRefund { refundRowId: string; reference: string; amount: number; currency: string; status: string; provider: "paystack" | "nomba"; full: boolean; /** The same request came in again; nothing new was sent. */ repeat: boolean }

const money = (amount: number, currency: string) => `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`;

/**
 * Sends a buyer's money back through the African payment company that took it.
 *
 * The request is written down before the company is called. A clear "no" leaves it FAILED and it can be
 * tried again. No clear answer leaves it PROCESSING, which blocks another try until a person has checked,
 * because neither company promises that a repeated refund is ignored.
 */
export async function refundLocalPayment(input: LocalRefundInput): Promise<LocalRefund> {
  const reason = input.reason.trim() || "No reason recorded";
  const prepared = await settleOnce(() => prisma.$transaction(async (tx) => {
    // One refund decision at a time per order, or two at once could each see the same money as unspent.
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${input.orderId} FOR UPDATE`;
    const payment = await tx.paystackTransaction.findUnique({ where: { orderId: input.orderId }, include: { order: { select: { currency: true } } } });
    if (!payment) throw new AppError("No payment found for this order", 400);
    const provider = asLocalProvider(payment.provider);
    if (payment.status !== "SUCCESS") throw new AppError(`Can only refund successful ${PROVIDER_NAME[provider]} payments`, 400);

    const earlier = input.key ? await tx.refund.findUnique({ where: { idempotencyKey: input.key } }) : null;
    if (earlier) {
      if (earlier.orderId !== input.orderId || earlier.status === RefundStatus.FAILED) throw new AppError("This refund request was already made and failed. Start a new refund.", 409);
      return { payment, provider, row: earlier, before: 0, repeat: true };
    }
    const [sum, count] = await Promise.all([
      tx.refund.aggregate({ where: { orderId: input.orderId, status: { in: LIVE } }, _sum: { amountMinor: true } }),
      tx.refund.count({ where: { orderId: input.orderId } }),
    ]);
    const before = sum._sum.amountMinor ?? 0;
    const remaining = payment.amount - before;
    if (remaining <= 0) throw new AppError("This order has already been fully refunded", 409);
    const amount = input.amount ?? remaining;
    if (!Number.isInteger(amount) || amount <= 0 || amount > remaining) {
      throw new AppError(`Refund amount cannot exceed the remaining refundable amount (${remaining} minor units)`, 400);
    }
    const row = await tx.refund.create({
      data: {
        orderId: input.orderId, amountMinor: amount, currency: payment.order.currency, status: RefundStatus.REQUESTED, provider,
        reason, actorId: input.actorId, idempotencyKey: input.key || `refund:${input.orderId}:${amount}:${count}`,
      },
    });
    return { payment, provider, row, before, repeat: false };
  }));

  const { payment, provider, row, before } = prepared;
  const full = before + row.amountMinor >= payment.amount;
  const done = (status: string): LocalRefund => ({ refundRowId: row.id, reference: payment.reference, amount: row.amountMinor, currency: row.currency, status, provider, full, repeat: prepared.repeat });
  if (prepared.repeat) return done(row.status.toLowerCase());

  eventsService.emit({
    name: EVENT_NAMES.refund_requested, actorType: input.actorId === SYSTEM_ACTOR ? "system" : "admin", actorId: input.actorId === SYSTEM_ACTOR ? undefined : input.actorId,
    entityType: "Refund", entityId: row.id, secondaryEntities: { orderId: input.orderId }, source: "local_refund", amountMinor: row.amountMinor, currency: row.currency,
    payload: { eventKey: `refund_requested:${row.id}`, provider },
  });

  const company = PROVIDER_NAME[provider];
  try {
    // The whole payment in one go also gives back a fee the buyer paid on top.
    const partOnly = row.amountMinor === payment.amount ? undefined : row.amountMinor;
    if (provider === "nomba") {
      if (!payment.providerTransactionId) throw new ProviderRefused("The Nomba transaction id is missing");
      await nomba.refund(payment.providerTransactionId, partOnly);
    } else {
      await paystack.refundTransaction(payment.reference, input.amount ?? partOnly);
    }
  } catch (error) {
    const why = error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
    const refused = error instanceof ProviderRefused;
    // If this save fails the row stays REQUESTED, which also blocks another try.
    await prisma.refund.update({ where: { id: row.id }, data: { status: refused ? RefundStatus.FAILED : RefundStatus.PROCESSING, failureReason: why } })
      .catch((saveError) => logger.error("Refund answer could not be saved", { refundId: row.id, error: String(saveError) }));
    await flagPaymentProblem({
      kind: refused ? "REFUND_FAILED" : "REFUND_NOT_CONFIRMED", key: row.id, orderId: input.orderId,
      evidence: { refundId: row.id, provider, reference: payment.reference, transactionId: payment.providerTransactionId, amount: money(row.amountMinor, row.currency), why },
    });
    if (refused) throw new AppError(`${company} refused this refund, so no money was sent. Check the reason in Refunds, then try again.`, 502, undefined, "REFUND_REFUSED");
    throw new AppError(`${company} didn't give a clear answer, so this refund may already be on its way. Don't refund again. Check the payment in ${company}, then record the answer in Refunds.`, 502, undefined, "REFUND_UNCLEAR");
  }

  await finishLocalRefund(row.id, input.finalStatus);
  return done("reversed");
}

/** Records a refund the company accepted, once, however often it is called. */
export async function finishLocalRefund(refundId: string, finalStatus: "REFUNDED" | "CANCELLED" = "REFUNDED"): Promise<boolean> {
  const finished = await settleOnce(() => prisma.$transaction(async (tx) => {
    const row = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${row.orderId} FOR UPDATE`;
    const payment = await tx.paystackTransaction.findUniqueOrThrow({
      where: { orderId: row.orderId },
      include: { order: { select: { status: true, buyerId: true, orderNumber: true, items: { select: { productId: true, quantity: true, kitParts: true } } } } },
    });
    const claimed = await tx.refund.updateMany({
      where: { id: refundId, status: { in: [RefundStatus.REQUESTED, RefundStatus.PROCESSING] } },
      data: { status: RefundStatus.COMPLETED, providerRefundId: `${payment.provider}:${row.id}`, failureReason: null },
    });
    if (claimed.count !== 1) return null;

    const sum = await tx.refund.aggregate({ where: { orderId: row.orderId, status: RefundStatus.COMPLETED }, _sum: { amountMinor: true } });
    if ((sum._sum.amountMinor ?? 0) >= payment.amount) {
      await tx.paystackTransaction.update({ where: { id: payment.id }, data: { status: "REVERSED" } });
      const closed = await tx.order.updateMany({ where: { id: row.orderId, status: { notIn: CLOSED } }, data: { status: finalStatus } });
      // An order that failed, or was cancelled, already put its stock back.
      if (closed.count === 1 && payment.order.status !== "FAILED") {
        for (const item of payment.order.items) await returnStock(tx, item);
      }
      await ledgerService.reverseEntries(tx, {
        businessRefType: "Order", businessRefId: row.orderId, providerRef: payment.reference, description: `Refund of order ${row.orderId}`,
      });
    }
    return { row, provider: asLocalProvider(payment.provider), buyerId: payment.order.buyerId, orderNumber: payment.order.orderNumber };
  }));
  if (!finished) return false;

  const { row, provider } = finished;
  eventsService.emit({
    name: EVENT_NAMES.refund_completed, actorType: "system", entityType: "Refund", entityId: row.id, secondaryEntities: { orderId: row.orderId },
    source: "local_refund", amountMinor: row.amountMinor, currency: row.currency, payload: { eventKey: `refund_completed:${row.id}`, provider },
  });
  await notificationsService.enqueue({
    userId: finished.buyerId,
    type: NotificationType.ADMIN_BROADCAST,
    title: "Refund sent",
    body: `${money(row.amountMinor, row.currency)} for order ${finished.orderNumber} is on its way back to you. A card can take up to 7 working days to show it.`,
    data: { type: "order_refunded", orderIds: [row.orderId] },
  }).catch((error) => logger.error("Refund message could not be sent", { orderId: row.orderId, error: String(error) }));
  return true;
}

/** True when only a person can say whether this refund went, by looking at the payment company. */
export function needsRefundAnswer(row: { provider: string; status: RefundStatus; createdAt: Date }): boolean {
  if (row.provider !== "nomba" && row.provider !== "paystack") return false;
  // A fresh request may still be waiting for the company to reply.
  return row.status === RefundStatus.PROCESSING || (row.status === RefundStatus.REQUESTED && Date.now() - row.createdAt.getTime() > 5 * 60_000);
}

/** A person checked a refund with no clear answer at the payment company, and says what really happened. */
export async function recordRefundAnswer(refundId: string, sent: boolean): Promise<{ before: string; after: string; orderId: string }> {
  const row = await prisma.refund.findUnique({ where: { id: refundId } });
  if (!row || (row.provider !== "nomba" && row.provider !== "paystack")) throw new AppError("Refund not found", 404);
  if (!needsRefundAnswer(row)) throw new AppError("This refund already has its answer", 409);
  if (sent) {
    if (!(await finishLocalRefund(refundId))) throw new AppError("This refund already has its answer", 409);
  } else {
    const changed = await prisma.refund.updateMany({ where: { id: refundId, status: row.status }, data: { status: RefundStatus.FAILED, failureReason: row.failureReason ?? "Checked by an admin: not sent" } });
    if (changed.count !== 1) throw new AppError("This refund already has its answer", 409);
  }
  await prisma.paymentAnomaly.updateMany({ where: { dedupeKey: `REFUND_NOT_CONFIRMED:${refundId}` }, data: { status: "RESOLVED", resolvedAt: new Date() } });
  return { before: row.status, after: sent ? RefundStatus.COMPLETED : RefundStatus.FAILED, orderId: row.orderId };
}

/** The server stopped between asking for a refund and hearing back, so nobody knows whether it went. */
async function flagInterruptedRefunds(): Promise<void> {
  const stuck = await prisma.refund.findMany({
    where: { provider: { in: ["nomba", "paystack"] }, status: RefundStatus.REQUESTED, createdAt: { lt: new Date(Date.now() - 10 * 60_000) } }, take: 50,
  });
  for (const row of stuck) {
    const why = "The server stopped before the answer came back";
    const moved = await prisma.refund.updateMany({ where: { id: row.id, status: RefundStatus.REQUESTED }, data: { status: RefundStatus.PROCESSING, failureReason: why } });
    if (moved.count === 1) await flagPaymentProblem({ kind: "REFUND_NOT_CONFIRMED", key: row.id, orderId: row.orderId, evidence: { refundId: row.id, provider: row.provider, amount: money(row.amountMinor, row.currency), why } });
  }
}

/**
 * Closed orders whose buyer paid and has nothing on the way back: the refund was refused, or the server
 * stopped between closing the order and asking for it. Stops after a few refusals and leaves it to a person.
 */
export async function retryOwedRefunds(): Promise<{ sent: number; failed: number }> {
  // Left out of the search, not only skipped below: they stay in this state, and would fill the list for good.
  const [givenUp, onTheWay] = await Promise.all([
    prisma.refund.groupBy({ by: ["orderId"], where: { status: RefundStatus.FAILED, provider: { not: "stripe" } }, having: { orderId: { _count: { gte: AUTOMATIC_TRIES } } } }),
    prisma.refund.findMany({ where: { status: { in: [RefundStatus.REQUESTED, RefundStatus.PROCESSING] }, provider: { not: "stripe" } }, select: { orderId: true } }),
  ]);
  const owed = await prisma.paystackTransaction.findMany({
    where: { status: "SUCCESS", orderId: { notIn: [...givenUp, ...onTheWay].map((refund) => refund.orderId) }, order: { status: { in: ["CANCELLED", "FAILED"] } } },
    select: { orderId: true }, orderBy: { updatedAt: "asc" }, take: 100,
  });
  const result = { sent: 0, failed: 0 };
  await flagInterruptedRefunds();
  for (const { orderId } of owed) {
    const tries = await prisma.refund.groupBy({ by: ["status"], where: { orderId }, _count: { _all: true } });
    const refused = tries.find((group) => group.status === RefundStatus.FAILED)?._count._all ?? 0;
    if (refused >= AUTOMATIC_TRIES || tries.some((group) => group.status === RefundStatus.REQUESTED || group.status === RefundStatus.PROCESSING)) continue;
    try {
      await refundLocalPayment({ orderId, actorId: SYSTEM_ACTOR, reason: "The order was closed after the buyer paid", finalStatus: "CANCELLED" });
      result.sent++;
    } catch (error) {
      result.failed++;
      logger.error("Owed refund failed again", { orderId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
