import type { PaystackTransaction } from "@prisma/client";

import { retryLostRace } from "../../lib/lost-race";
import { logger } from "../../lib/logger";
import { nomba, type NombaPayment } from "../../lib/nomba";
import { paystack } from "../../lib/paystack";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { returnStock } from "../products/kit-stock";
import { paystackService } from "../paystack/paystack.service";
import { flagPaymentProblem } from "./local-anomaly";
import { asLocalProvider } from "./local-provider";

/** "held": money arrived but not the right amount, so a person has to look. */
export type SettledState = "paid" | "open" | "failed" | "none" | "held";

/**
 * Asks Nomba about one payment and secures the order only when Nomba itself says it is paid,
 * for this order, in naira, for the right amount. Safe to call as often as you like.
 */
export async function settleNombaPayment(reference: string, transactionId?: string): Promise<SettledState> {
  const payment = await prisma.paystackTransaction.findUnique({ where: { reference } });
  if (!payment || asLocalProvider(payment.provider) !== "nomba") return "none";
  if (payment.status === "SUCCESS" || payment.status === "REVERSED") return "paid";

  let found = await nomba.findPayment({ orderReference: reference });
  // A buyer can try a card twice. The notice names the try that worked.
  if (found.state !== "paid" && transactionId) found = await nomba.findPayment({ transactionId });
  if (found.state !== "paid") return found.state;

  const ours = found.orderReference === reference || (payment.providerOrderId !== null && found.orderId === payment.providerOrderId);
  if (!ours) {
    logger.error("Nomba answered about a different order", { reference, transactionId: found.transactionId });
    return "none";
  }
  if (!paidInFull(found, payment.amount, payment.currency)) {
    await flagPaymentProblem({
      kind: "PAYMENT_AMOUNT_MISMATCH", key: `nomba:${found.transactionId}`, orderId: payment.orderId,
      evidence: { reference, transactionId: found.transactionId, expectedMinor: payment.amount, expectedCurrency: payment.currency, paidMinor: found.paidKobo, feeMinor: found.feeKobo, paidCurrency: found.currency },
    });
    return "held";
  }
  await paystackService.handleChargeSuccess(reference, { ...found, amount: payment.amount }, { provider: "nomba", transactionId: found.transactionId });
  return "paid";
}

/** Nomba can add its fee on top of the order for the buyer to pay. Both ways are the full price, and nothing else is. */
function paidInFull(found: NombaPayment, amount: number, currency: string): boolean {
  if (found.currency !== currency.toUpperCase() || found.paidKobo === null) return false;
  return found.paidKobo === amount || found.paidKobo - found.feeKobo === amount;
}

/** Closes an order nobody paid for and puts its stock back. False when it was paid or closed already. */
export async function closeUnpaidLocalOrder(orderId: string): Promise<boolean> {
  return retryLostRace(() => prisma.$transaction(async (tx) => {
    const claimed = await tx.order.updateMany({
      where: { id: orderId, status: "PENDING", escrowType: "DOMESTIC_AFRICA", paystackTransaction: { is: { status: { in: ["PENDING", "FAILED"] } } } }, data: { status: "FAILED" },
    });
    if (claimed.count !== 1) return false;
    await tx.paystackTransaction.updateMany({ where: { orderId, status: "PENDING" }, data: { status: "FAILED" } });
    for (const item of await tx.orderItem.findMany({ where: { orderId }, select: { productId: true, quantity: true, kitParts: true } })) await returnStock(tx, item);
    return true;
  }));
}

const PAGE_OPEN_MS = 60 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;
const SWEEP_FOR_MS = 20_000;

/**
 * Unpaid orders keep stock from other buyers, so close them after an hour. The payment company is asked
 * first, because its notice may have been lost, and its page is closed so nobody pays for a closed order.
 */
export async function closeStaleLocalOrders(): Promise<{ closed: number; paid: number }> {
  const started = new Date();
  const result = { closed: 0, paid: 0 };
  while (Date.now() - started.getTime() < SWEEP_FOR_MS) {
    const stale = await prisma.paystackTransaction.findMany({
      where: { status: "PENDING", createdAt: { lt: new Date(started.getTime() - PAGE_OPEN_MS) }, updatedAt: { lt: started }, order: { status: "PENDING", escrowType: "DOMESTIC_AFRICA" } },
      orderBy: { updatedAt: "asc" }, take: 20,
    });
    if (stale.length === 0) break;
    // Looked at once per run, and behind the others next time, so ones that can't be settled never hold up the rest.
    await prisma.paystackTransaction.updateMany({ where: { id: { in: stale.map((payment) => payment.id) }, status: "PENDING" }, data: { updatedAt: new Date() } });
    for (const payment of stale) await settleStaleOrder(payment, result);
  }
  return result;
}

async function settleStaleOrder(payment: PaystackTransaction, result: { closed: number; paid: number }): Promise<void> {
  const old = payment.createdAt.getTime() < Date.now() - GIVE_UP_MS;
  try {
    const state = await askAndClosePage(payment.reference, asLocalProvider(payment.provider), payment.providerOrderId);
    if (state === "paid") result.paid++;
    else if ((state === "closed" || old) && await closeUnpaidLocalOrder(payment.orderId)) result.closed++;
  } catch (error) {
    logger.error("Unpaid order could not be checked", { reference: payment.reference, error: error instanceof Error ? error.message : String(error) });
  }
}

async function askAndClosePage(reference: string, provider: "paystack" | "nomba", providerOrderId: string | null): Promise<"paid" | "open" | "closed"> {
  if (provider === "nomba") {
    const state = await settleNombaPayment(reference);
    if (state === "paid") return "paid";
    if (state === "held") return "open";
    return !providerOrderId || await nomba.cancelCheckout(providerOrderId) ? "closed" : "open";
  }
  const answer = await paystack.verifyTransaction(reference);
  if (answer.status === "success") {
    await paystackService.handleChargeSuccess(reference, answer);
    return "paid";
  }
  return answer.status === "failed" || answer.status === "abandoned" ? "closed" : "open";
}

interface NombaNotice {
  event_type?: unknown;
  data?: { transaction?: { transactionId?: unknown; type?: unknown }; order?: { orderReference?: unknown; orderId?: unknown } };
}

const id = (value: unknown) => (typeof value === "string" && value.length <= 200 ? value : "");

/** A notice from Nomba, sender already checked. It only says where to look: the order part of it isn't signed. */
export async function handleNombaNotice(notice: NombaNotice): Promise<void> {
  const kind = id(notice.event_type);
  const reference = id(notice.data?.order?.orderReference);
  const orderId = id(notice.data?.order?.orderId);
  const transactionId = id(notice.data?.transaction?.transactionId);
  const known = [reference && { reference }, orderId && { providerOrderId: orderId }, transactionId && { providerTransactionId: transactionId }].filter((where) => where !== "");
  const payment = known.length ? await prisma.paystackTransaction.findFirst({ where: { provider: "nomba", OR: known } }) : null;
  if (!payment) {
    logger.info("Nomba notice isn't about an Eki order", { kind });
    return;
  }

  if (kind === "payment_success") {
    const state = await settleNombaPayment(payment.reference, transactionId || undefined);
    // Not ready on their side yet. An error makes Nomba send the notice again later.
    if (state === "open" || state === "none") throw new AppError("Payment isn't confirmed yet", 503);
  } else if (kind === "payment_reversal") {
    // Our own refunds can cause this too. Without one, money left without anyone here asking for it.
    const asked = await prisma.refund.count({ where: { orderId: payment.orderId, status: { in: ["REQUESTED", "PROCESSING", "COMPLETED"] } } });
    if (asked === 0) await flagPaymentProblem({ kind: "PAYMENT_REVERSED", key: `nomba:${payment.reference}`, orderId: payment.orderId, evidence: { reference: payment.reference, transactionId } });
  } else {
    logger.info("Nomba notice noted", { kind, orderId: payment.orderId });
  }
}
