import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { AppError } from "../../shared/errors/app-error";
import { releaseVendorEarnings } from "../../shared/utils/wallet-release";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { launchSettingsService } from "../admin/launch-settings.service";
import { marketConfigurationService } from "../community-buy/market-configuration.service";
import { vendorMarketsService } from "./vendor-markets.service";
import type { DashboardAlert, DashboardToolEntry, RecommendedAction, VendorDashboardData, VendorEarningsData } from "./vendors-dashboard.types";

function startOfDay(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function startOfWeek(): Date {
  const d = new Date();
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Monday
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

/** Handbook 8.2: what the dashboard should put first. The dashboard's recommendation already gives the next step. */
async function dashboardState(vendorId: string, totalOrders: number): Promise<VendorDashboardData["state"]> {
  if (totalOrders === 0) return "NO_SALE";
  const repeat = await prisma.order.groupBy({
    by: ["buyerId"],
    where: { items: { some: { vendorId } }, payment: { status: "SUCCEEDED" } },
    having: { buyerId: { _count: { gt: 1 } } },
    orderBy: { buyerId: "asc" },
    take: 1,
  }).catch(() => []);
  return repeat.length > 0 ? "REPEAT_BUYERS" : "HAS_SALES";
}

/** How much catching up one visit to Earnings may do before the page answers. */
const RELEASE_RETRY_LIMIT = 200;
const RELEASE_RETRY_MS = 2_000;

export const vendorDashboardService = {
  async getDashboard(userId: string): Promise<VendorDashboardData> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true, storeName: true, country: true, currency: true, verificationStatus: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const wallet = await prisma.wallet.findUnique({
      where: { vendorId: vendor.id },
      select: { pendingBalance: true, availableBalance: true, currency: true },
    });

    // Get order counts for alerts
    const [actionableOrders, actionableFoodstuffs, lowStockProducts, unreadMessages] = await Promise.all([
      prisma.orderItem.count({
        where: {
          vendorId: vendor.id,
          order: { status: { in: ["PAID", "CONFIRMED"] } },
        },
      }),
      prisma.orderItem.count({
        where: {
          vendorId: vendor.id,
          order: { status: { in: ["PAID", "CONFIRMED"] }, mealMethod: null },
        },
      }),
      prisma.product.count({
        where: { vendorId: vendor.id, isActive: true, isKit: false, stock: { lte: 5 } },
      }),
      prisma.message.count({
        where: {
          conversation: {
            OR: [{ participantA: userId }, { participantB: userId }],
          },
          senderId: { not: userId },
          readAt: null,
          isInternal: false,
        },
      }),
    ]);

    // Hide unavailable features (spec rule) — a zero-count urgent action is
    // "unavailable" (nothing to act on), so it's dropped, not shown as 0.
    const alerts: DashboardAlert[] = [];
    if (actionableOrders > 0) {
      alerts.push({ id: "a1", type: "order_action", label: "Orders requiring action", count: actionableOrders, foodstuffs: actionableFoodstuffs });
    }
    if (lowStockProducts > 0) {
      alerts.push({ id: "a2", type: "low_stock", label: "Low stock alerts", count: lowStockProducts });
    }
    if (unreadMessages > 0) {
      alerts.push({ id: "a3", type: "message", label: "Unread buyer messages", count: unreadMessages });
    }
    // Maximum three urgent actions (spec rule) — defensive cap; today there
    // are only 3 possible alert types, so this never actually truncates.
    const urgentActions = alerts.slice(0, 3);

    // Sales aggregation
    const todayStart = startOfDay();
    const weekStart = startOfWeek();
    const monthStart = startOfMonth();

    const [salesToday, salesThisWeek, salesThisMonth] = await Promise.all([
      this.sumVendorSales(vendor.id, todayStart),
      this.sumVendorSales(vendor.id, weekStart),
      this.sumVendorSales(vendor.id, monthStart),
    ]);

    // Best selling product
    const bestSelling = await prisma.orderItem.groupBy({
      by: ["productTitle"],
      where: { vendorId: vendor.id, order: { status: { notIn: ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] } } },
      _sum: { quantity: true },
      orderBy: { _sum: { quantity: "desc" } },
      take: 1,
    });

    const totalOrders = await prisma.order.count({
      where: { items: { some: { vendorId: vendor.id } }, status: { notIn: ["PENDING", "FAILED"] } },
    });

    const totalProducts = await prisma.product.count({
      where: { vendorId: vendor.id, isActive: true },
    });

    // ─── New architecture-mandated groups (doc "Module 3 — Dashboard
    // Orchestration" / screen 01) — additive alongside the legacy fields
    // above, which the shipped mobile client still reads unchanged. ───────

    const [ratingAgg, buyerOrderCounts, bundleCount, flashSaleCount, marketAssignments, account] = await Promise.all([
      prisma.review.aggregate({ where: { vendorId: vendor.id, status: "APPROVED" }, _avg: { rating: true }, _count: { _all: true } }),
      prisma.order.groupBy({
        by: ["buyerId"],
        where: { vendorId: vendor.id, status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } },
        _count: { _all: true },
      }),
      prisma.bundle.count({ where: { vendorId: vendor.id } }),
      prisma.flashSale.count({ where: { vendorId: vendor.id } }),
      vendorMarketsService.listForVendor(vendor.id),
      subscriptionsService.getVendorAccount(userId),
    ]);

    // A multi-market vendor sees a marketing tool if ANY of their active
    // markets has it enabled — not just whichever market happens to be
    // primary. Falls back to vendor.country directly for a vendor with no
    // assignment rows yet (pre-backfill edge case).
    const activeAssignments = marketAssignments.filter((m) => m.enabled);
    const marketConfigs = activeAssignments.length > 0
      ? await Promise.all(activeAssignments.map((m) => marketConfigurationService.get(m.marketCode)))
      : vendor.country
        ? [await marketConfigurationService.get(vendor.country)]
        : [];
    const inApp = await launchSettingsService.read(["APP_COMMUNITY_BUY", "APP_SUBSCRIPTIONS"]);
    const anyMarketHas = (flag: "regularDeliveriesEnabled" | "communityBuyEnabled"): boolean =>
      inApp[flag === "communityBuyEnabled" ? "APP_COMMUNITY_BUY" : "APP_SUBSCRIPTIONS"] === 1 && marketConfigs.some((config) => config?.[flag] === true);

    const buyersCount = buyerOrderCounts.length;
    const repeatBuyers = buyerOrderCounts.filter((b) => b._count._all >= 2).length;
    const isVerified = vendor.verificationStatus === "VERIFIED";

    // Exactly one recommendation, and never one that repeats what an
    // urgent action already surfaced (spec rule) — each branch here covers
    // ground no urgent_action type does (verification / onboarding / an
    // unused feature), so there's no overlap to filter out after the fact.
    let recommendedAction: RecommendedAction | null = null;
    if (!isVerified) {
      recommendedAction = { id: "verify_account", type: "verify_account", label: "Complete your verification", reason: "You can sell now, but you'll need this before you can withdraw your earnings.", route: "/(vendor-verification)" };
    } else if (totalProducts === 0) {
      recommendedAction = { id: "add_product", type: "add_product", label: "Add your first foodstuff", reason: "Your store has no listed products yet.", route: "/(vendor)/foodstuff-add" };
    } else if (totalOrders === 0) {
      recommendedAction = { id: "first_sale_campaign", type: "first_sale_campaign", label: "Start your First Sale Campaign", reason: "We'll help you reach your first buyers.", route: "/(vendor)/first-sale-campaign" };
    } else if (account.limits.bundles && bundleCount === 0 && flashSaleCount === 0) {
      recommendedAction = { id: "try_marketing_tools", type: "try_marketing_tools", label: "Try a Bundle or Flash Sale", reason: "You haven't used any marketing tools yet.", route: "/(vendor)/create-bundle" };
    } else if (repeatBuyers > 0 && inApp.APP_SUBSCRIPTIONS === 1) {
      recommendedAction = { id: "offer_subscription", type: "offer_subscription", label: "Offer a Foodstuff Subscription", reason: "You have buyers who order again.", route: "/(vendor)/regular-deliveries" };
    } else {
      recommendedAction = { id: "invite_vendors", type: "invite_vendors", label: "Invite other vendors", reason: "Earn credit towards your Eki Membership.", route: "/(vendor)/referrals" };
    }

    const marketingTools: DashboardToolEntry[] = [];
    if (account.limits.bundles) {
      marketingTools.push({ id: "bundles", type: "bundles", label: "Bundles", route: "/(vendor)/create-bundle" });
    }
    if (account.limits.flashSales) {
      marketingTools.push({ id: "flash_sales", type: "flash_sales", label: "Flash Sales", route: "/(vendor)/create-flash-sale" });
    }
    // Market-aware visibility (spec rule: "do not show Community Buy in
    // unsupported markets") — real backend market config, not a client guess.
    if (anyMarketHas("regularDeliveriesEnabled")) {
      marketingTools.push({ id: "regular_deliveries", type: "regular_deliveries", label: "Foodstuff Subscriptions", route: "/(vendor)/regular-deliveries" });
    }
    if (anyMarketHas("communityBuyEnabled")) {
      marketingTools.push({ id: "community_buy", type: "community_buy", label: "Community Buy", route: "/(vendor)/community-buy-supplier" });
    }

    const businessTools: DashboardToolEntry[] = [
      { id: "orders", type: "orders", label: "Orders", route: "/(vendor)/orders", count: totalOrders },
      { id: "foodstuff", type: "foodstuff", label: "Foodstuff", route: "/(vendor)/foodstuff", count: totalProducts },
      { id: "buyers", type: "buyers", label: "Buyers", route: "/(vendor)/buyers", count: buyersCount },
      { id: "messages", type: "messages", label: "Messages", route: "/(vendor)/messages", count: unreadMessages },
    ];

    const state = await dashboardState(vendor.id, totalOrders);
    return {
      state,
      greeting: "Welcome back,",
      storeName: vendor.storeName,
      alerts,
      earnings: {
        salesToday,
        salesThisWeek,
        salesThisMonth,
        pendingPayout: wallet?.pendingBalance ?? 0,
        availableBalance: wallet?.availableBalance ?? 0,
        currency: wallet?.currency ?? vendor.currency,
      },
      insights: {
        bestSellingProduct: bestSelling[0]?.productTitle ?? null,
        totalOrders,
        totalProducts,
      },

      header: { greeting: "Welcome back,", storeName: vendor.storeName, verified: isVerified },
      urgent_actions: urgentActions,
      recommended_action: recommendedAction,
      business_overview: {
        salesToday,
        salesThisWeek,
        salesThisMonth,
        currency: wallet?.currency ?? vendor.currency,
        pendingPayout: wallet?.pendingBalance ?? 0,
        availableBalance: wallet?.availableBalance ?? 0,
        bestSellingProduct: bestSelling[0]?.productTitle ?? null,
        totalOrders,
        totalProducts,
      },
      marketing_tools: marketingTools,
      business_tools: businessTools,
      business_counts: {
        products: totalProducts,
        orders: totalOrders,
        buyers: buyersCount,
        lowStock: lowStockProducts,
      },
      performance: {
        rating: ratingAgg._avg.rating ?? 0,
        totalReviews: ratingAgg._count._all,
        repeatBuyers,
      },
      vendor_account_status: {
        verificationStatus: account.verificationStatus,
        accountStatus: account.accountStatus,
        serviceLevel: account.serviceLevel,
        serviceName: account.serviceName,
        ordersRemaining: account.limits.ordersRemaining,
        maxOrders: account.limits.maxOrders,
        renewalDate: account.renewalDate,
      },
      markets: marketAssignments.map((m) => ({
        marketCode: m.marketCode,
        countryName: m.countryName,
        currency: m.currency,
        enabled: m.enabled,
        isPrimary: m.countryName.trim().toLowerCase() === (vendor.country ?? "").trim().toLowerCase(),
      })),
    };
  },

  /**
   * Self-heal (20 Oct 2026): updateVendorOrderStatus's dispatch-triggered
   * releaseVendorEarnings() call is wrapped in a catch-and-log only (never
   * rethrown — a dispatch that already succeeded shouldn't fail just
   * because the release step had a problem) — orders.service.ts's own
   * comment confirms this is deliberate. But that means a transient
   * failure there (DB hiccup, a concurrent-modification retry exhausted)
   * left a vendor's earnings stuck in pendingBalance forever, with no
   * retry path and no visibility: a real report was "buyer confirmed
   * delivery, I still can't withdraw." releaseVendorEarnings() is already
   * idempotent (wallet-release.ts), so it's safe to re-attempt here for
   * any order that reached a shipped-or-later status with a successful
   * payment but never got its PENDING_TO_AVAILABLE release transaction —
   * every time the vendor opens Earnings, not just once at dispatch time.
   */
  async retryMissedEarningsReleases(vendorId: string): Promise<void> {
    const stuckOrders = await prisma.order.findMany({
      where: {
        vendorId,
        status: { in: ["DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED", "AUTO_RELEASED"] },
        payment: { status: "SUCCEEDED" },
        walletTransactions: { none: { type: "PENDING_TO_AVAILABLE" } },
        // Food orders pay out once handed over, not when they are marked ready.
        OR: [{ fulfilment: null }, { earningsDueAt: { lte: new Date() } }],
      },
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: RELEASE_RETRY_LIMIT,
    });

    const stopAt = Date.now() + RELEASE_RETRY_MS;
    for (const order of stuckOrders) {
      // The rest are picked up the next time, so the page never waits long.
      if (Date.now() > stopAt) break;
      try {
        await releaseVendorEarnings(order.id);
      } catch (error) {
        logger.error("Retry of missed vendor earnings release failed", {
          orderId: order.id, vendorId, errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    }
  },

  async getEarnings(userId: string): Promise<VendorEarningsData> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true, currency: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    // Without a wallet nothing has been earned yet, so there is nothing to catch up.
    if (await prisma.wallet.count({ where: { vendorId: vendor.id } })) await this.retryMissedEarningsReleases(vendor.id);

    const wallet = await prisma.wallet.findUnique({
      where: { vendorId: vendor.id },
    });

    const todayStart = startOfDay();
    const weekStart = startOfWeek();
    const monthStart = startOfMonth();

    const [salesToday, salesThisWeek, salesThisMonth] = await Promise.all([
      this.sumVendorSales(vendor.id, todayStart),
      this.sumVendorSales(vendor.id, weekStart),
      this.sumVendorSales(vendor.id, monthStart),
    ]);

    // Total earnings = all PAYMENT_PENDING_CREDIT transactions
    const totalEarningsAgg = await prisma.walletTransaction.aggregate({
      where: { vendorId: vendor.id, type: "PAYMENT_PENDING_CREDIT" },
      _sum: { amount: true },
    });

    const recentPayouts = await prisma.payoutRequest.findMany({
      where: { vendorId: vendor.id },
      orderBy: CURSOR_ORDER_BY,
      take: 10,
      select: {
        id: true,
        amount: true,
        currency: true,
        status: true,
        createdAt: true,
      },
    });

    return {
      totalEarnings: totalEarningsAgg._sum.amount ?? 0,
      pendingPayout: wallet?.pendingBalance ?? 0,
      availableBalance: wallet?.availableBalance ?? 0,
      salesToday,
      salesThisWeek,
      salesThisMonth,
      currency: wallet?.currency ?? vendor.currency,
      recentPayouts,
    };
  },

  async sumVendorSales(vendorId: string, since: Date): Promise<number> {
    const result = await prisma.orderItem.aggregate({
      where: {
        vendorId,
        order: {
          status: { in: ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED"] },
          createdAt: { gte: since },
        },
      },
      _sum: { totalAmount: true },
    });
    return result._sum.totalAmount ?? 0;
  },
};
