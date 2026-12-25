import type { PaystackTransaction, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { asLocalProvider } from "./local-provider";

/** The payment statuses Admin works with, and what they are called on a local payment. */
const STATUS = { PENDING: ["PENDING"], SUCCEEDED: ["SUCCESS", "REVERSED"], FAILED: ["FAILED"] } as const;

export const isLocalProviderName = (value: unknown): value is "paystack" | "nomba" => value === "paystack" || value === "nomba";

/** A local payment in the shape Admin shows card payments in. Never includes the company's raw answer or the buyer's payment page. */
export function asAdminPayment(row: PaystackTransaction, split: { platformFeeAmount: number | null; vendorEarnings: number | null }) {
  const collected = row.status === "SUCCESS" || row.status === "REVERSED";
  return {
    id: row.id, orderId: row.orderId, provider: asLocalProvider(row.provider), amount: row.amount, currency: row.currency, createdAt: row.createdAt,
    status: collected ? "SUCCEEDED" as const : row.status === "FAILED" ? "FAILED" as const : "PENDING" as const,
    // What to search for in the company's own dashboard.
    providerReference: row.providerTransactionId ?? row.reference,
    stripePaymentIntentId: null, paymentMethodType: null, failureCode: null, failureMessage: null,
    providerStatus: row.status === "REVERSED" ? "refunded" : row.status.toLowerCase(),
    processedAt: collected ? row.updatedAt : null,
    platformFeeAmount: collected ? split.platformFeeAmount : null,
    vendorEarningsAmount: collected ? split.vendorEarnings : null,
    moneyCollected: collected,
  };
}

const ORDER = {
  id: true, orderNumber: true, status: true, totalAmount: true, currency: true, vendorId: true, buyerId: true, platformFeeAmount: true, vendorEarnings: true,
  buyer: { select: { id: true, name: true, email: true } },
} satisfies Prisma.OrderSelect;

interface Filters { provider: "paystack" | "nomba"; status?: keyof typeof STATUS; vendorId?: string; search?: string; includeTest: boolean; from?: Date; to?: Date }

export async function listLocalPayments(filters: Filters, page: { limit: number; cursor?: string }) {
  const order: Prisma.OrderWhereInput = {
    ...(filters.includeTest ? {} : { isTest: false }),
    ...(filters.vendorId ? { vendorId: filters.vendorId } : {}),
  };
  const text = filters.search && { contains: filters.search, mode: "insensitive" as const };
  const where: Prisma.PaystackTransactionWhereInput = {
    provider: filters.provider, order,
    ...(filters.status ? { status: { in: [...STATUS[filters.status]] } } : {}),
    createdAt: { gte: filters.from, lte: filters.to },
    ...(text ? { OR: [{ id: filters.search }, { reference: filters.search }, { providerTransactionId: filters.search }, { order: { orderNumber: text } }, { order: { buyer: { email: text } } }, { order: { buyer: { name: text } } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.paystackTransaction.findMany({
      where, include: { order: { select: ORDER } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: page.limit + 1,
      ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
    }),
    prisma.paystackTransaction.count({ where }),
  ]);
  const more = rows.length > page.limit;
  const shown = rows.slice(0, page.limit);
  const vendors = await prisma.vendor.findMany({ where: { id: { in: shown.map((row) => row.order.vendorId ?? "") } }, select: { id: true, storeName: true } });
  const names = new Map(vendors.map((vendor) => [vendor.id, vendor.storeName]));
  return {
    items: shown.map(({ order: placed, ...row }) => ({ ...asAdminPayment(row, placed), order: placed, vendorName: names.get(placed.vendorId ?? "") ?? null })),
    nextCursor: more ? shown[shown.length - 1]!.id : null,
    total,
  };
}

export async function getLocalPayment(id: string) {
  const found = await prisma.paystackTransaction.findUnique({ where: { id }, include: { order: { select: ORDER } } });
  if (!found) return null;
  const { order, ...row } = found;
  const [vendor, webhookEvents, refunds] = await Promise.all([
    order.vendorId ? prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeName: true } }) : null,
    prisma.webhookEvent.findMany({
      where: { orderId: row.orderId }, orderBy: { createdAt: "desc" }, take: 20,
      select: { id: true, stripeEventId: true, eventType: true, status: true, createdAt: true, processedAt: true },
    }),
    prisma.refund.findMany({ where: { orderId: row.orderId }, orderBy: { createdAt: "desc" }, take: 20 }),
  ]);
  return { ...asAdminPayment(row, order), order, vendorName: vendor?.storeName ?? null, webhookEvents, refunds, stripeLivemode: false };
}
