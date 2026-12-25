import type { Prisma } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";

/**
 * Puts a payment problem in front of an admin (Admin, Payment anomalies). Never throws: it is
 * called when something already went wrong, and must not hide that.
 */
export async function flagPaymentProblem(input: {
  kind: "PAYMENT_AMOUNT_MISMATCH" | "REFUND_FAILED" | "REFUND_NOT_CONFIRMED" | "PAYMENT_REVERSED";
  key: string;
  orderId: string;
  evidence: Prisma.InputJsonObject;
}): Promise<void> {
  const dedupeKey = `${input.kind}:${input.key}`;
  logger.error("Payment needs a person to look at it", { kind: input.kind, orderId: input.orderId, ...input.evidence });
  await prisma.paymentAnomaly.upsert({
    where: { dedupeKey },
    update: { evidence: input.evidence, lastSeenAt: new Date() },
    create: { kind: input.kind, dedupeKey, businessRefType: "Order", businessRefId: input.orderId, evidence: input.evidence },
  }).catch((error) => logger.error("Payment problem could not be saved", { dedupeKey, error: String(error) }));
}
