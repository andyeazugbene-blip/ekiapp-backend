import { OrderStatus, UserRole } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { notTest, notTestOf } from "../../shared/utils/test-records";
import { ofRealVendors } from "./real-vendors";
import { getActionCentre } from "./admin-action-centre.service";
import { reportCurrencyConverter, sumInReportCurrency } from "./report-currency";
import type {
  AdminAnalyticsData,
  AdminAuditLogItem,
  AdminDashboardData,
  ListAuditLogsQuery,
} from "./admin-dashboard.types";

function startOfDay(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function startOfWeek(): Date {
  const d = new Date();
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

function startOfMonth(): Date {
  const d = new Date();
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d;
}

const PAID_STATUSES: OrderStatus[] = [
  "PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED",
];

export const adminDashboardService = {
  async getDashboard(): Promise<AdminDashboardData> {
    const weekStart = startOfWeek();

    const sevenDaysFromNow = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const realVendors = await ofRealVendors();

    const [
      totalVendors,
      pendingApprovals,
      suspendedVendors,
      totalOrders,
      pendingOrders,
      totalBuyers,
      newVendorsThisWeek,
      newOrdersThisWeek,
      revenueByCurrency,
      pendingPayoutsCount,
      expiringSubscriptionsCount,
      openDisputes,
      convert,
    ] = await Promise.all([
      prisma.vendor.count({ where: notTest() }),
      prisma.vendor.count({ where: { verificationStatus: "PENDING", ...notTest() } }),
      prisma.vendor.count({ where: { isSuspended: true, ...notTest() } }),
      prisma.order.count({ where: notTest() }),
      prisma.order.count({ where: { status: "PENDING", ...notTest() } }),
      prisma.user.count({ where: { role: UserRole.BUYER, ...notTest() } }),
      prisma.vendor.count({ where: { createdAt: { gte: weekStart }, ...notTest() } }),
      prisma.order.count({ where: { createdAt: { gte: weekStart }, ...notTest() } }),
      prisma.payment.groupBy({
        by: ["currency"],
        where: { status: "SUCCEEDED", ...notTest() },
        _sum: { amount: true },
      }),
      prisma.payoutRequest.count({ where: { status: "PENDING", ...notTestOf("vendor") } }),
      prisma.vendorSubscription.count({
        where: { status: "ACTIVE", currentPeriodEnd: { not: null, lte: sevenDaysFromNow }, ...realVendors },
      }),
      prisma.dispute.count({ where: { status: "OPEN", ...notTestOf("order") } }),
      reportCurrencyConverter(),
    ]);

    const activeVendors = totalVendors - suspendedVendors;

    return {
      totalVendors,
      pendingApprovals,
      activeVendors,
      suspendedVendors,
      totalOrders,
      pendingOrders,
      openDisputes,
      totalRevenue: sumInReportCurrency(revenueByCurrency, (row) => row._sum.amount, convert),
      totalBuyers,
      newVendorsThisWeek,
      newOrdersThisWeek,
      pendingPayoutsCount,
      expiringSubscriptionsCount,
      currency: env.defaultCurrency,
    };
  },

  async getAnalytics(): Promise<AdminAnalyticsData> {
    const todayStart = startOfDay();
    const weekStart = startOfWeek();
    const monthStart = startOfMonth();

    // Each currency is converted before it is added to a total.
    const convert = await reportCurrencyConverter();
    const [revenueToday, revenueWeek, revenueMonth, revenueAll] = await Promise.all([
      prisma.payment.groupBy({
        by: ["currency"],
        where: { status: "SUCCEEDED", processedAt: { gte: todayStart }, ...notTest() },
        _sum: { amount: true },
      }),
      prisma.payment.groupBy({
        by: ["currency"],
        where: { status: "SUCCEEDED", processedAt: { gte: weekStart }, ...notTest() },
        _sum: { amount: true },
      }),
      prisma.payment.groupBy({
        by: ["currency"],
        where: { status: "SUCCEEDED", processedAt: { gte: monthStart }, ...notTest() },
        _sum: { amount: true },
      }),
      prisma.payment.groupBy({
        by: ["currency"],
        where: { status: "SUCCEEDED", ...notTest() },
        _sum: { amount: true },
      }),
    ]);

    // Order status counts
    const [totalOrders, pendingOrders, paidOrders, completedOrders, failedOrders] =
      await Promise.all([
        prisma.order.count({ where: notTest() }),
        prisma.order.count({ where: { status: "PENDING", ...notTest() } }),
        prisma.order.count({ where: { status: { in: PAID_STATUSES }, ...notTest() } }),
        prisma.order.count({ where: { status: "COMPLETED", ...notTest() } }),
        prisma.order.count({ where: { status: "FAILED", ...notTest() } }),
      ]);

    // Top sellers: converted first, so a naira total can't outrank a pound total by its size alone.
    const sellerRows = await prisma.orderItem.groupBy({
      by: ["vendorId", "currency"],
      where: { order: { status: { in: PAID_STATUSES }, ...notTest() } },
      _sum: { totalAmount: true },
      _count: { orderId: true },
    });
    const sellers = new Map<string, { totalOrders: number; totalRevenue: number }>();
    for (const row of sellerRows) {
      const seller = sellers.get(row.vendorId) ?? { totalOrders: 0, totalRevenue: 0 };
      seller.totalOrders += row._count.orderId;
      seller.totalRevenue += convert(row._sum.totalAmount, row.currency);
      sellers.set(row.vendorId, seller);
    }
    const best = [...sellers.entries()].sort((a, b) => b[1].totalRevenue - a[1].totalRevenue).slice(0, 10);
    const names = await prisma.vendor.findMany({
      where: { id: { in: best.map(([id]) => id) } },
      select: { id: true, storeName: true },
    });
    const nameOf = new Map(names.map((vendor) => [vendor.id, vendor.storeName]));
    const topVendors = best.map(([vendorId, seller]) => ({
      vendorId,
      storeName: nameOf.get(vendorId) ?? "Unknown",
      totalOrders: seller.totalOrders,
      totalRevenue: Math.round(seller.totalRevenue),
    }));

    // Growth + active counts
    const [newUsersThisWeek, newVendorsThisWeek, newOrdersThisWeek, activeVendors, totalBuyers] = await Promise.all([
      prisma.user.count({ where: { createdAt: { gte: weekStart }, ...notTest() } }),
      prisma.vendor.count({ where: { createdAt: { gte: weekStart }, ...notTest() } }),
      prisma.order.count({ where: { createdAt: { gte: weekStart }, ...notTest() } }),
      prisma.vendor.count({ where: { isSuspended: false, ...notTest() } }),
      prisma.user.count({ where: { role: UserRole.BUYER, ...notTest() } }),
    ]);

    return {
      revenue: {
        today: sumInReportCurrency(revenueToday, (row) => row._sum.amount, convert),
        thisWeek: sumInReportCurrency(revenueWeek, (row) => row._sum.amount, convert),
        thisMonth: sumInReportCurrency(revenueMonth, (row) => row._sum.amount, convert),
        allTime: sumInReportCurrency(revenueAll, (row) => row._sum.amount, convert),
        currency: env.defaultCurrency,
      },
      orders: {
        total: totalOrders,
        pending: pendingOrders,
        paid: paidOrders,
        completed: completedOrders,
        failed: failedOrders,
      },
      topVendors,
      growth: {
        newUsersThisWeek,
        newVendorsThisWeek,
        newOrdersThisWeek,
      },
      vendors: { active: activeVendors },
      buyers: { active: totalBuyers },
    };
  },

  /** Handbook §3 Action Centre — see admin-action-centre.service.ts. */
  getActionCentre,

  async listAuditLogs(query: ListAuditLogsQuery) {
    const items = await prisma.auditLog.findMany({
      where: {
        ...(query.actorId ? { actorId: query.actorId } : {}),
        ...(query.action ? { action: query.action } : {}),
        ...(query.entityType ? { entityType: query.entityType } : {}),
        ...(query.entityId ? { entityId: query.entityId } : {}),
      },
      orderBy: CURSOR_ORDER_BY,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    let nextCursor: string | null = null;
    if (items.length > query.limit) {
      const next = items.pop();
      nextCursor = next?.id ?? null;
    }

    const actorIds = Array.from(new Set(items.map((item) => item.actorId).filter(Boolean)));
    const users = actorIds.length
      ? await prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, name: true, email: true, role: true },
        })
      : [];
    const userMap = new Map(users.map((user) => [user.id, user]));

    const enriched: AdminAuditLogItem[] = items.map((item) => ({
      ...item,
      entityId: item.entityId ?? null,
      metadata: item.metadata ?? null,
      actor: userMap.get(item.actorId) ?? null,
    }));

    return { items: enriched, nextCursor };
  },
};
