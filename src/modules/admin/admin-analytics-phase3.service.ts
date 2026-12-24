import { OrderStatus, WalletTransactionType } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { notTest, notTestOf } from "../../shared/utils/test-records";
import { marketCodeToCountryName, resolveMarketCode } from "../../shared/currency";
import { reportCurrencyConverter, sumInReportCurrency } from "./report-currency";

const PAID_STATUSES: OrderStatus[] = [
  "PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED",
];

const VALID_RANGES = { "7d": 7, "30d": 30, "90d": 90 } as const;
type Range = keyof typeof VALID_RANGES;

function sinceDate(days: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - (days - 1));
  return d;
}

/** "GB", "UK" and "United Kingdom" are one place on a report. */
function countryLabel(raw: string): string {
  const code = resolveMarketCode(raw);
  return (code && marketCodeToCountryName(code)) || raw.trim();
}

interface PlaceRow { country: string | null; city: string | null; _count: { _all: number } }

function topPlaces(rows: PlaceRow[]): { country: string; city: string | null; count: number }[] {
  const places = new Map<string, { country: string; city: string | null; count: number }>();
  for (const row of rows) {
    if (!row.country?.trim()) continue;
    const country = countryLabel(row.country);
    const city = row.city?.trim() || null;
    const key = `${country}|${city ?? ""}`.toLowerCase();
    const place = places.get(key) ?? { country, city, count: 0 };
    place.count += row._count._all;
    places.set(key, place);
  }
  return [...places.values()].sort((a, b) => b.count - a.count).slice(0, 30);
}

function parseRange(raw: unknown): { range: Range; days: number } {
  const value = typeof raw === "string" && raw in VALID_RANGES ? raw : "30d";
  return { range: value as Range, days: VALID_RANGES[value as Range] };
}

// ─── PAYMENT ANALYTICS ────────────────────────────────────────────────────────

export interface PaymentAnalyticsResult {
  successfulPayments: { count: number; amount: number };
  failedPayments: { count: number; amount: number };
  refunds: { count: number; amount: number };
  escrow: {
    pendingCredits: { count: number; amount: number };
    releases: { count: number; amount: number };
    payoutDebits: { count: number; amount: number };
    adjustments: { count: number; amount: number };
  };
  payouts: {
    totalPaid: { count: number; amount: number };
    totalPending: { count: number; amount: number };
    recentPayouts: {
      id: string;
      vendorId: string;
      storeName: string;
      amount: number;
      netAmount: number;
      /** A payout is one real transfer, so it stays in the seller's own currency. */
      currency: string;
      status: string;
      paidAt: string | null;
      createdAt: string;
    }[];
  };
  currency: string;
}

export async function getPaymentAnalytics(rawRange: unknown): Promise<PaymentAnalyticsResult> {
  const { days } = parseRange(rawRange);
  const since = sinceDate(days);

  const [convert, successRows, failedRows, refundRows, walletRows, paidPayoutRows, pendingPayoutRows, recentPayouts] =
    await Promise.all([
      reportCurrencyConverter(),
      prisma.payment.groupBy({
        by: ["currency"],
        where: { status: "SUCCEEDED", createdAt: { gte: since }, ...notTest() },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      prisma.payment.groupBy({
        by: ["currency"],
        where: { status: "FAILED", createdAt: { gte: since }, ...notTest() },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      prisma.order.groupBy({
        by: ["currency"],
        where: { status: "REFUNDED", updatedAt: { gte: since }, ...notTest() },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      prisma.walletTransaction.groupBy({
        by: ["type", "currency"],
        where: { createdAt: { gte: since } },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      prisma.payoutRequest.groupBy({
        by: ["currency"],
        where: { status: "PAID", createdAt: { gte: since }, ...notTestOf("vendor") },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      prisma.payoutRequest.groupBy({
        by: ["currency"],
        where: { status: "PENDING", ...notTestOf("vendor") },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      prisma.payoutRequest.findMany({
        where: { status: "PAID", ...notTestOf("vendor") },
        orderBy: { paidAt: "desc" },
        take: 10,
        include: { vendor: { select: { id: true, storeName: true } } },
      }),
    ]);

  const countOf = (rows: { _count: { _all: number } }[]) => rows.reduce((total, row) => total + row._count._all, 0);
  const walletByType = new Map<WalletTransactionType, { count: number; amount: number }>();
  for (const w of walletRows) {
    const entry = walletByType.get(w.type) ?? { count: 0, amount: 0 };
    entry.count += w._count._all;
    entry.amount += convert(w._sum.amount, w.currency);
    walletByType.set(w.type, entry);
  }
  for (const entry of walletByType.values()) entry.amount = Math.round(entry.amount);
  const getWT = (t: WalletTransactionType) => walletByType.get(t) ?? { count: 0, amount: 0 };

  const adjCredit = getWT("ADJUSTMENT_CREDIT");
  const adjDebit = getWT("ADJUSTMENT_DEBIT");

  return {
    successfulPayments: {
      count: countOf(successRows),
      amount: sumInReportCurrency(successRows, (row) => row._sum.amount, convert),
    },
    failedPayments: {
      count: countOf(failedRows),
      amount: sumInReportCurrency(failedRows, (row) => row._sum.amount, convert),
    },
    refunds: {
      count: countOf(refundRows),
      amount: sumInReportCurrency(refundRows, (row) => row._sum.totalAmount, convert),
    },
    escrow: {
      pendingCredits: getWT("PAYMENT_PENDING_CREDIT"),
      releases: getWT("PENDING_TO_AVAILABLE"),
      payoutDebits: getWT("PAYOUT_DEBIT"),
      adjustments: {
        count: adjCredit.count + adjDebit.count,
        amount: adjCredit.amount - adjDebit.amount,
      },
    },
    payouts: {
      totalPaid: {
        count: countOf(paidPayoutRows),
        amount: sumInReportCurrency(paidPayoutRows, (row) => row._sum.amount, convert),
      },
      totalPending: {
        count: countOf(pendingPayoutRows),
        amount: sumInReportCurrency(pendingPayoutRows, (row) => row._sum.amount, convert),
      },
      recentPayouts: recentPayouts.map((p) => ({
        id: p.id,
        vendorId: p.vendorId,
        storeName: p.vendor.storeName,
        amount: p.amount,
        netAmount: p.netAmount ?? p.amount,
        currency: p.currency,
        status: p.status,
        paidAt: p.paidAt?.toISOString() ?? null,
        createdAt: p.createdAt.toISOString(),
      })),
    },
    currency: env.defaultCurrency,
  };
}

// ─── GEOGRAPHIC ANALYTICS ──────────────────────────────────────────────────────

export interface GeographicAnalyticsResult {
  ordersByCountry: { country: string; count: number; gmv: number }[];
  ordersByCity: { city: string; country: string; count: number; gmv: number }[];
  buyerLocations: { country: string; city: string | null; count: number }[];
  vendorLocations: { country: string; city: string | null; count: number }[];
  currency: string;
}

export async function getGeographicAnalytics(rawRange: unknown): Promise<GeographicAnalyticsResult> {
  const { days } = parseRange(rawRange);
  const since = sinceDate(days);

  // Paid orders in range
  const paidOrders = await prisma.order.findMany({
    where: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } },
    select: { buyerId: true, totalAmount: true, currency: true },
  });

  const convert = await reportCurrencyConverter();

  // Buyer addresses (prefer default) for geographic mapping
  const buyerIds = [...new Set(paidOrders.map((o) => o.buyerId))];
  const buyerAddresses =
    buyerIds.length > 0
      ? await prisma.buyerAddress.findMany({
          where: { buyerId: { in: buyerIds } },
          select: { buyerId: true, country: true, city: true, isDefault: true },
          orderBy: { isDefault: "desc" },
        })
      : [];

  // One address per buyer (default first)
  const buyerAddrMap = new Map<string, { country: string; city: string }>();
  for (const addr of buyerAddresses) {
    if (!buyerAddrMap.has(addr.buyerId)) {
      buyerAddrMap.set(addr.buyerId, { country: countryLabel(addr.country), city: addr.city });
    }
  }

  // Aggregate orders by country + city
  const countryAgg = new Map<string, { count: number; gmv: number }>();
  const cityAgg = new Map<string, { country: string; count: number; gmv: number }>();

  for (const order of paidOrders) {
    const addr = buyerAddrMap.get(order.buyerId);
    if (!addr) continue;

    const cEntry = countryAgg.get(addr.country) ?? { count: 0, gmv: 0 };
    cEntry.count++;
    cEntry.gmv += convert(order.totalAmount, order.currency);
    countryAgg.set(addr.country, cEntry);

    if (addr.city) {
      const cityKey = `${addr.city}|${addr.country}`;
      const ctEntry = cityAgg.get(cityKey) ?? { country: addr.country, count: 0, gmv: 0 };
      ctEntry.count++;
      ctEntry.gmv += convert(order.totalAmount, order.currency);
      cityAgg.set(cityKey, ctEntry);
    }
  }

  const ordersByCountry = [...countryAgg.entries()]
    .sort((a, b) => b[1].gmv - a[1].gmv)
    .slice(0, 20)
    .map(([country, v]) => ({ country, count: v.count, gmv: Math.round(v.gmv) }));

  const ordersByCity = [...cityAgg.entries()]
    .sort((a, b) => b[1].gmv - a[1].gmv)
    .slice(0, 20)
    .map(([key, v]) => ({ city: key.split("|")[0], country: v.country, count: v.count, gmv: Math.round(v.gmv) }));

  // One default address per buyer, and one row per store.
  const [buyerRows, vendorRows] = await Promise.all([
    prisma.buyerAddress.groupBy({ by: ["country", "city"], where: { isDefault: true }, _count: { _all: true } }),
    prisma.vendor.groupBy({ by: ["country", "city"], where: { country: { not: null }, ...notTest() }, _count: { _all: true } }),
  ]);
  const buyerLocations = topPlaces(buyerRows);
  const vendorLocations = topPlaces(vendorRows);

  return {
    ordersByCountry,
    ordersByCity,
    buyerLocations,
    vendorLocations,
    currency: env.defaultCurrency,
  };
}
