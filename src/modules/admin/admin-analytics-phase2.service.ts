import { OrderStatus, UserRole } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { notTest, notTestOf } from "../../shared/utils/test-records";
import { reportCurrencyConverter } from "./report-currency";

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

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function weekKey(date: Date): string {
  const d = new Date(date);
  const day = d.getUTCDay();
  const diff = d.getUTCDate() - day + (day === 0 ? -6 : 1);
  d.setUTCDate(diff);
  return dayKey(d);
}

function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function parseRange(raw: unknown): { range: Range; days: number } {
  const value = typeof raw === "string" && raw in VALID_RANGES ? raw : "30d";
  return { range: value as Range, days: VALID_RANGES[value as Range] };
}

// ─── BUYER ANALYTICS ────────────────────────────────────────────────────────

export interface BuyerAnalytics {
  newBuyers: number;
  returningBuyers: number;
  repeatPurchaseRate: number;
  avgOrdersPerBuyer: number;
  topBuyers: {
    buyerId: string;
    name: string;
    totalOrders: number;
    totalSpend: number;
    lastOrderDate: string | null;
  }[];
  buyerLocations: { country: string; count: number }[];
  currency: string;
}

export async function getBuyerAnalytics(rawRange: unknown): Promise<BuyerAnalytics> {
  const { days } = parseRange(rawRange);
  const since = sinceDate(days);

  // Distinct buyers with paid orders in range
  const buyersInRange = await prisma.order.findMany({
    where: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } },
    select: { buyerId: true },
    distinct: ["buyerId"],
  });
  const buyerIdsInRange = buyersInRange.map((b) => b.buyerId);

  // Returning = had paid order BEFORE range too
  const returningBuyerRows = buyerIdsInRange.length > 0
    ? await prisma.order.findMany({
        where: {
          status: { in: PAID_STATUSES }, ...notTest(),
          createdAt: { lt: since },
          buyerId: { in: buyerIdsInRange },
        },
        select: { buyerId: true },
        distinct: ["buyerId"],
      })
    : [];
  const returningBuyers = returningBuyerRows.length;
  const newBuyers = buyerIdsInRange.length - returningBuyers;

  // Repeat purchase rate (all-time): buyers with >1 paid order / buyers with >=1
  const buyerOrderCounts = await prisma.order.groupBy({
    by: ["buyerId"],
    where: { status: { in: PAID_STATUSES }, ...notTest() },
    _count: { _all: true },
  });
  const totalActiveBuyers = buyerOrderCounts.length;
  const repeatBuyers = buyerOrderCounts.filter((b) => b._count._all > 1).length;
  const repeatPurchaseRate = totalActiveBuyers > 0
    ? Math.round((repeatBuyers / totalActiveBuyers) * 10000) / 100
    : 0;

  // Avg orders per buyer in range
  const paidOrdersInRange = await prisma.order.count({
    where: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } },
  });
  const avgOrdersPerBuyer = buyerIdsInRange.length > 0
    ? Math.round((paidOrdersInRange / buyerIdsInRange.length) * 100) / 100
    : 0;

  // Top 10 buyers by spend in range
  const convert = await reportCurrencyConverter();
  const spendRows = await prisma.order.groupBy({
    by: ["buyerId", "currency"],
    where: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } },
    _sum: { totalAmount: true },
    _count: { _all: true },
    _max: { createdAt: true },
  });
  // A buyer can shop in more than one currency, so the ranking happens after converting.
  const spendByBuyer = new Map<string, { orders: number; spend: number; last: Date | null }>();
  for (const row of spendRows) {
    const entry = spendByBuyer.get(row.buyerId) ?? { orders: 0, spend: 0, last: null };
    entry.orders += row._count._all;
    entry.spend += convert(row._sum.totalAmount, row.currency);
    const last = row._max.createdAt;
    if (last && (!entry.last || last > entry.last)) entry.last = last;
    spendByBuyer.set(row.buyerId, entry);
  }
  const topBuyerAgg = [...spendByBuyer.entries()]
    .sort((a, b) => b[1].spend - a[1].spend)
    .slice(0, 10)
    .map(([buyerId, entry]) => ({ buyerId, ...entry }));
  const topBuyerIds = topBuyerAgg.map((b) => b.buyerId);
  const topBuyerUsers = topBuyerIds.length > 0
    ? await prisma.user.findMany({
        where: { id: { in: topBuyerIds } },
        select: { id: true, name: true },
      })
    : [];
  const userNameMap = new Map(topBuyerUsers.map((u) => [u.id, u.name]));

  const topBuyers = topBuyerAgg.map((b) => ({
    buyerId: b.buyerId,
    name: userNameMap.get(b.buyerId) ?? "Unknown",
    totalOrders: b.orders,
    totalSpend: Math.round(b.spend),
    lastOrderDate: b.last?.toISOString() ?? null,
  }));

  // Buyer locations by country
  const buyerCountries = await prisma.user.groupBy({
    by: ["country"],
    where: { role: UserRole.BUYER, country: { not: null }, ...notTest() },
    _count: { id: true },
    orderBy: { _count: { id: "desc" } },
    take: 20,
  });
  const buyerLocations = buyerCountries
    .filter((c) => c.country)
    .map((c) => ({ country: c.country!, count: c._count.id }));

  return {
    newBuyers,
    returningBuyers,
    repeatPurchaseRate,
    avgOrdersPerBuyer,
    topBuyers,
    buyerLocations,
    currency: env.defaultCurrency,
  };
}

// ─── VENDOR ANALYTICS ───────────────────────────────────────────────────────

export interface VendorAnalytics {
  topVendorsByRevenue: {
    vendorId: string;
    storeName: string;
    totalRevenue: number;
    totalOrders: number;
  }[];
  topVendorsByOrders: {
    vendorId: string;
    storeName: string;
    totalOrders: number;
    totalRevenue: number;
  }[];
  vendorsWithNoOrders: number;
  vendorLocations: { country: string; city: string | null; count: number }[];
  vendorRetentionRate: number;
  totalVendors: number;
  currency: string;
}

export async function getVendorAnalytics(rawRange: unknown): Promise<VendorAnalytics> {
  const { days } = parseRange(rawRange);
  const since = sinceDate(days);
  const previousSince = sinceDate(days * 2);

  // Sales per seller (from OrderItem for accuracy), converted before they are ranked.
  const [convert, sellerRows] = await Promise.all([
    reportCurrencyConverter(),
    prisma.orderItem.groupBy({
      by: ["vendorId", "currency"],
      where: { order: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } } },
      _sum: { totalAmount: true },
      _count: { orderId: true },
    }),
  ]);
  const salesByVendor = new Map<string, { vendorId: string; orders: number; revenue: number }>();
  for (const row of sellerRows) {
    const entry = salesByVendor.get(row.vendorId) ?? { vendorId: row.vendorId, orders: 0, revenue: 0 };
    entry.orders += row._count.orderId;
    entry.revenue += convert(row._sum.totalAmount, row.currency);
    salesByVendor.set(row.vendorId, entry);
  }
  const revenueAgg = [...salesByVendor.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 10);
  const orderAgg = [...salesByVendor.values()].sort((a, b) => b.orders - a.orders).slice(0, 10);

  // Resolve vendor names
  const allVendorIds = [
    ...new Set([
      ...revenueAgg.map((v) => v.vendorId),
      ...orderAgg.map((v) => v.vendorId),
    ]),
  ];
  const vendors = allVendorIds.length > 0
    ? await prisma.vendor.findMany({
        where: { id: { in: allVendorIds } },
        select: { id: true, storeName: true },
      })
    : [];
  const vendorNameMap = new Map(vendors.map((v) => [v.id, v.storeName]));

  const topVendorsByRevenue = revenueAgg.map((v) => ({
    vendorId: v.vendorId,
    storeName: vendorNameMap.get(v.vendorId) ?? "Unknown",
    totalRevenue: Math.round(v.revenue),
    totalOrders: v.orders,
  }));

  const topVendorsByOrders = orderAgg.map((v) => ({
    vendorId: v.vendorId,
    storeName: vendorNameMap.get(v.vendorId) ?? "Unknown",
    totalOrders: v.orders,
    totalRevenue: Math.round(v.revenue),
  }));

  // Vendors with no orders in range
  const vendorsWithOrdersInRange = await prisma.order.findMany({
    where: {
      status: { in: PAID_STATUSES }, ...notTest(),
      createdAt: { gte: since },
      vendorId: { not: null },
    },
    select: { vendorId: true },
    distinct: ["vendorId"],
  });
  const totalVendors = await prisma.vendor.count({ where: notTest() });
  const vendorsWithNoOrders = totalVendors - vendorsWithOrdersInRange.length;

  // Vendor locations
  const vendorLocs = await prisma.vendor.groupBy({
    by: ["country", "city"],
    where: { country: { not: null }, ...notTest() },
    _count: { id: true },
    orderBy: { _count: { id: "desc" } },
    take: 20,
  });
  const vendorLocations = vendorLocs
    .filter((v) => v.country)
    .map((v) => ({ country: v.country!, city: v.city, count: v._count.id }));

  // Vendor retention: active in both current and previous period
  const currentVendorIds = new Set(vendorsWithOrdersInRange.map((v) => v.vendorId));
  const previousPeriodVendors = await prisma.order.findMany({
    where: {
      status: { in: PAID_STATUSES }, ...notTest(),
      vendorId: { not: null },
      createdAt: { gte: previousSince, lt: since },
    },
    select: { vendorId: true },
    distinct: ["vendorId"],
  });
  const previousIds = previousPeriodVendors.map((v) => v.vendorId!);
  const retained = previousIds.filter((id) => currentVendorIds.has(id)).length;
  const vendorRetentionRate = previousIds.length > 0
    ? Math.round((retained / previousIds.length) * 10000) / 100
    : 0;

  return {
    topVendorsByRevenue,
    topVendorsByOrders,
    vendorsWithNoOrders,
    vendorLocations,
    vendorRetentionRate,
    totalVendors,
    currency: env.defaultCurrency,
  };
}

// ─── ORDER ANALYTICS ────────────────────────────────────────────────────────

export interface OrderAnalytics {
  ordersByDay: { date: string; count: number; gmv: number }[];
  ordersByWeek: { week: string; count: number; gmv: number }[];
  ordersByMonth: { month: string; count: number; gmv: number }[];
  avgOrderValue: number;
  topProducts: {
    productId: string;
    title: string;
    totalQuantity: number;
    totalRevenue: number;
  }[];
  topCategories: {
    category: string;
    totalQuantity: number;
    totalRevenue: number;
  }[];
  currency: string;
}

export async function getOrderAnalytics(rawRange: unknown): Promise<OrderAnalytics> {
  const { days } = parseRange(rawRange);
  const since = sinceDate(days);

  const convert = await reportCurrencyConverter();

  // Fetch paid orders in range
  const rows = await prisma.order.findMany({
    where: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } },
    select: { totalAmount: true, currency: true, createdAt: true },
  });
  const orders = rows.map((o) => ({ createdAt: o.createdAt, amount: convert(o.totalAmount, o.currency) }));

  // Group by day
  const byDay = new Map<string, { count: number; gmv: number }>();
  const byWeek = new Map<string, { count: number; gmv: number }>();
  const byMonth = new Map<string, { count: number; gmv: number }>();

  for (const o of orders) {
    const dk = dayKey(o.createdAt);
    const wk = weekKey(o.createdAt);
    const mk = monthKey(o.createdAt);

    const d = byDay.get(dk) ?? { count: 0, gmv: 0 };
    d.count++;
    d.gmv += o.amount;
    byDay.set(dk, d);

    const w = byWeek.get(wk) ?? { count: 0, gmv: 0 };
    w.count++;
    w.gmv += o.amount;
    byWeek.set(wk, w);

    const m = byMonth.get(mk) ?? { count: 0, gmv: 0 };
    m.count++;
    m.gmv += o.amount;
    byMonth.set(mk, m);
  }

  const ordersByDay = [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, v]) => ({ date, count: v.count, gmv: Math.round(v.gmv) }));

  const ordersByWeek = [...byWeek.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([week, v]) => ({ week, count: v.count, gmv: Math.round(v.gmv) }));

  const ordersByMonth = [...byMonth.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, v]) => ({ month, count: v.count, gmv: Math.round(v.gmv) }));

  // AVG order value
  const totalGmv = orders.reduce((s, o) => s + o.amount, 0);
  const avgOrderValue = orders.length > 0 ? Math.round(totalGmv / orders.length) : 0;

  // Top products by quantity sold. A product has one price currency, but it can change over time.
  const productRows = await prisma.orderItem.groupBy({
    by: ["productId", "currency"],
    where: { order: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } } },
    _sum: { quantity: true, totalAmount: true },
  });
  const salesByProduct = new Map<string, { productId: string; quantity: number; revenue: number }>();
  for (const row of productRows) {
    const entry = salesByProduct.get(row.productId) ?? { productId: row.productId, quantity: 0, revenue: 0 };
    entry.quantity += row._sum.quantity ?? 0;
    entry.revenue += convert(row._sum.totalAmount, row.currency);
    salesByProduct.set(row.productId, entry);
  }
  const productAgg = [...salesByProduct.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 10);

  const productIds = productAgg.map((p) => p.productId);
  const products = productIds.length > 0
    ? await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, title: true, category: true },
      })
    : [];
  const productMap = new Map(products.map((p) => [p.id, p]));

  const topProducts = productAgg.map((p) => ({
    productId: p.productId,
    title: productMap.get(p.productId)?.title ?? "Unknown",
    totalQuantity: p.quantity,
    totalRevenue: Math.round(p.revenue),
  }));

  // Top categories by revenue
  // Need to join OrderItem → Product for category
  const itemsWithProducts = await prisma.orderItem.findMany({
    where: { order: { status: { in: PAID_STATUSES }, ...notTest(), createdAt: { gte: since } } },
    select: {
      quantity: true,
      totalAmount: true,
      currency: true,
      product: { select: { category: true } },
    },
  });

  const catMap = new Map<string, { totalQuantity: number; totalRevenue: number }>();
  for (const item of itemsWithProducts) {
    const cat = item.product?.category || "Uncategorized";
    const entry = catMap.get(cat) ?? { totalQuantity: 0, totalRevenue: 0 };
    entry.totalQuantity += item.quantity;
    entry.totalRevenue += convert(item.totalAmount, item.currency);
    catMap.set(cat, entry);
  }

  const topCategories = [...catMap.entries()]
    .sort((a, b) => b[1].totalRevenue - a[1].totalRevenue)
    .slice(0, 10)
    .map(([category, v]) => ({ category, totalQuantity: v.totalQuantity, totalRevenue: Math.round(v.totalRevenue) }));

  return {
    ordersByDay,
    ordersByWeek,
    ordersByMonth,
    avgOrderValue,
    topProducts,
    topCategories,
    currency: env.defaultCurrency,
  };
}
