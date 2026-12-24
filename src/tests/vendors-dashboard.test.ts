/**
 * GET /vendor/dashboard — architecture doc "Module 3 — Dashboard
 * Orchestration". Real assertions against real aggregation logic: no test
 * here just checks the response "exists" — each one proves a specific rule
 * (max 3 urgent actions, exactly one recommendation, no duplicate
 * recommendation, hidden zero-counts, market-aware visibility).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({
  prisma: {
    vendor: { findUnique: vi.fn() },
    wallet: { findUnique: vi.fn(), count: vi.fn() },
    orderItem: { count: vi.fn(), groupBy: vi.fn(), findMany: vi.fn(), aggregate: vi.fn() },
    product: { count: vi.fn() },
    message: { count: vi.fn() },
    review: { aggregate: vi.fn() },
    order: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    bundle: { count: vi.fn() },
    flashSale: { count: vi.fn() },
    payoutRequest: { findMany: vi.fn() },
    walletTransaction: { aggregate: vi.fn() },
  },
}));

vi.mock("../shared/utils/wallet-release", () => ({
  releaseVendorEarnings: vi.fn().mockResolvedValue({ released: true, amount: 0 }),
}));

vi.mock("../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../modules/community-buy/market-configuration.service", () => ({
  marketConfigurationService: { get: vi.fn() },
}));

vi.mock("../modules/subscriptions/subscriptions.service", () => ({
  subscriptionsService: { getVendorAccount: vi.fn() },
}));

vi.mock("../modules/vendors/vendor-markets.service", () => ({
  vendorMarketsService: { listForVendor: vi.fn() },
}));

import { prisma } from "../lib/prisma";
import { releaseVendorEarnings } from "../shared/utils/wallet-release";
import { marketConfigurationService } from "../modules/community-buy/market-configuration.service";
import { subscriptionsService } from "../modules/subscriptions/subscriptions.service";
import { vendorMarketsService } from "../modules/vendors/vendor-markets.service";
import { vendorDashboardService } from "../modules/vendors/vendors-dashboard.service";

const m = vi.mocked(prisma, true);
const getMarketConfig = vi.mocked(marketConfigurationService.get);
const getVendorAccount = vi.mocked(subscriptionsService.getVendorAccount);
const listVendorMarkets = vi.mocked(vendorMarketsService.listForVendor);
const mockedReleaseVendorEarnings = vi.mocked(releaseVendorEarnings);

const BASE_ACCOUNT = {
  verificationStatus: "verified",
  accountStatus: "active",
  serviceLevel: "growth",
  serviceName: "Growth",
  renewalDate: "2026-10-01T00:00:00.000Z",
  limits: { bundles: true, flashSales: true, ordersRemaining: 40, maxOrders: 100 },
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeName: "Test Store", country: "GB", verificationStatus: "VERIFIED" } as never);
  m.wallet.findUnique.mockResolvedValue({ pendingBalance: 500, availableBalance: 1000, currency: "gbp" } as never);
  m.wallet.count.mockResolvedValue(1);
  m.order.count.mockResolvedValue(0);
  m.orderItem.count.mockResolvedValue(0);
  m.orderItem.aggregate.mockResolvedValue({ _sum: { totalAmount: 0 } } as never);
  m.product.count.mockResolvedValue(0);
  m.message.count.mockResolvedValue(0);
  m.orderItem.groupBy.mockResolvedValue([] as never);
  m.orderItem.findMany.mockResolvedValue([] as never);
  m.review.aggregate.mockResolvedValue({ _avg: { rating: 0 }, _count: { _all: 0 } } as never);
  m.order.groupBy.mockResolvedValue([] as never);
  m.order.findMany.mockResolvedValue([] as never);
  m.payoutRequest.findMany.mockResolvedValue([] as never);
  m.walletTransaction.aggregate.mockResolvedValue({ _sum: { amount: 0 } } as never);
  m.bundle.count.mockResolvedValue(0);
  m.flashSale.count.mockResolvedValue(0);
  getMarketConfig.mockResolvedValue({ regularDeliveriesEnabled: false, communityBuyEnabled: false } as never);
  getVendorAccount.mockResolvedValue(BASE_ACCOUNT);
  listVendorMarkets.mockResolvedValue([
    { id: "vma-1", vendorId: "vendor-1", marketCode: "GB", countryName: "GB", currency: "GBP", enabled: true, createdAt: new Date(), updatedAt: new Date() },
  ] as never);
});

describe("vendorDashboardService.getDashboard — urgent_actions", () => {
  it("hides every urgent action with zero count instead of showing a 0", async () => {
    const result = await vendorDashboardService.getDashboard("user-1");
    expect(result.urgent_actions).toEqual([]);
  });

  it("surfaces only the urgent actions with real non-zero counts, capped at 3", async () => {
    m.orderItem.count.mockResolvedValue(4);
    m.product.count.mockResolvedValueOnce(2); // low-stock count (first product.count call)
    m.message.count.mockResolvedValue(6);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.urgent_actions).toHaveLength(3);
    expect(result.urgent_actions.map((a) => a.type).sort()).toEqual(["low_stock", "message", "order_action"]);
    expect(result.urgent_actions.length).toBeLessThanOrEqual(3);
  });
});

describe("vendorDashboardService.getDashboard — recommended_action (exactly one, never duplicating an urgent action)", () => {
  it("recommends the First Sale Campaign to a ready store with no orders yet", async () => {
    // First product.count call is the low-stock alert count, second is totalProducts.
    m.product.count.mockResolvedValueOnce(0).mockResolvedValueOnce(5);
    m.bundle.count.mockResolvedValue(1);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.recommended_action).toEqual(expect.objectContaining({ type: "first_sale_campaign", route: "/(vendor)/first-sale-campaign" }));
  });

  it("tells an unverified vendor they can sell, and only need verification to withdraw", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeName: "Test Store", country: "GB", verificationStatus: "PENDING" } as never);
    getVendorAccount.mockResolvedValue({ ...BASE_ACCOUNT, verificationStatus: "pending" } as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.recommended_action?.reason).toContain("before you can withdraw");
    expect(JSON.stringify(result.recommended_action)).not.toMatch(/accept orders|take orders/);
  });

  it("recommends completing verification when the vendor isn't verified — a type no urgent_action ever uses", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeName: "Test Store", country: "GB", verificationStatus: "PENDING" } as never);
    getVendorAccount.mockResolvedValue({ ...BASE_ACCOUNT, verificationStatus: "pending" } as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.recommended_action).toEqual(
      expect.objectContaining({ type: "verify_account" }),
    );
    expect(result.urgent_actions.some((a) => a.type === "verify_account")).toBe(false);
  });

  it("recommends adding a first product when verified but the store is empty", async () => {
    // totalProducts comes from the SECOND product.count call (isActive-only,
    // no stock filter) — the first call is the low-stock alert count.
    m.product.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.recommended_action).toEqual(
      expect.objectContaining({ type: "add_product" }),
    );
  });

  it("recommends trying marketing tools only when the plan supports them and the vendor has never used one", async () => {
    m.product.count.mockResolvedValueOnce(0).mockResolvedValueOnce(3); // has products
    m.bundle.count.mockResolvedValue(0);
    m.flashSale.count.mockResolvedValue(0);
    m.order.count.mockResolvedValue(1); // has sold something

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.recommended_action).toEqual(
      expect.objectContaining({ type: "try_marketing_tools" }),
    );
  });

  it("never recommends marketing tools when the vendor's plan doesn't include them — real plan gate, not invented", async () => {
    m.product.count.mockResolvedValueOnce(0).mockResolvedValueOnce(3);
    m.bundle.count.mockResolvedValue(0);
    m.flashSale.count.mockResolvedValue(0);
    m.order.count.mockResolvedValue(1);
    getVendorAccount.mockResolvedValue({ ...BASE_ACCOUNT, limits: { ...BASE_ACCOUNT.limits, bundles: false } } as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.recommended_action?.type).not.toBe("try_marketing_tools");
    expect(result.marketing_tools.some((t) => t.type === "bundles")).toBe(false);
  });

  it("always returns at most one recommendation, never an array of candidates", async () => {
    // Worst case: unverified AND zero products AND never used marketing —
    // every branch's condition is true at once.
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeName: "Test Store", country: "GB", verificationStatus: "PENDING" } as never);
    getVendorAccount.mockResolvedValue({ ...BASE_ACCOUNT, verificationStatus: "pending" } as never);
    m.product.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    m.bundle.count.mockResolvedValue(0);
    m.flashSale.count.mockResolvedValue(0);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.recommended_action).not.toBeNull();
    expect(Array.isArray(result.recommended_action)).toBe(false);
    // The highest-priority branch (verification) wins — not a later one.
    expect(result.recommended_action?.type).toBe("verify_account");
  });
});

describe("vendorDashboardService.getDashboard — marketing_tools (market-aware visibility)", () => {
  it("hides Regular Deliveries and Community Buy when the vendor's market has neither enabled", async () => {
    getMarketConfig.mockResolvedValue({ regularDeliveriesEnabled: false, communityBuyEnabled: false } as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.marketing_tools.some((t) => t.type === "regular_deliveries")).toBe(false);
    expect(result.marketing_tools.some((t) => t.type === "community_buy")).toBe(false);
  });

  it("shows Regular Deliveries and Community Buy only when the real backend market config enables them for the vendor's country", async () => {
    getMarketConfig.mockResolvedValue({ regularDeliveriesEnabled: true, communityBuyEnabled: true } as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(getMarketConfig).toHaveBeenCalledWith("GB");
    expect(result.marketing_tools.some((t) => t.type === "regular_deliveries")).toBe(true);
    expect(result.marketing_tools.some((t) => t.type === "community_buy")).toBe(true);
  });

  it("never queries or shows market-gated tools for a vendor with no country set and no market assignments", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeName: "Test Store", country: null, verificationStatus: "VERIFIED" } as never);
    listVendorMarkets.mockResolvedValue([] as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(getMarketConfig).not.toHaveBeenCalled();
    expect(result.marketing_tools.some((t) => t.type === "regular_deliveries")).toBe(false);
    expect(result.marketing_tools.some((t) => t.type === "community_buy")).toBe(false);
  });

  it("a two-market vendor (GB + FR) sees a tool enabled in EITHER market — not just their primary one", async () => {
    listVendorMarkets.mockResolvedValue([
      { id: "vma-1", vendorId: "vendor-1", marketCode: "GB", countryName: "United Kingdom", currency: "GBP", enabled: true, createdAt: new Date(), updatedAt: new Date() },
      { id: "vma-2", vendorId: "vendor-1", marketCode: "FR", countryName: "France", currency: "EUR", enabled: true, createdAt: new Date(), updatedAt: new Date() },
    ] as never);
    getMarketConfig.mockImplementation(async (code: string) =>
      (code === "FR"
        ? { regularDeliveriesEnabled: true, communityBuyEnabled: false }
        : { regularDeliveriesEnabled: false, communityBuyEnabled: false }) as never,
    );

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(getMarketConfig).toHaveBeenCalledWith("GB");
    expect(getMarketConfig).toHaveBeenCalledWith("FR");
    expect(result.marketing_tools.some((t) => t.type === "regular_deliveries")).toBe(true);
  });

  it("a disabled (inactive) market assignment is excluded from tool visibility", async () => {
    listVendorMarkets.mockResolvedValue([
      { id: "vma-1", vendorId: "vendor-1", marketCode: "GB", countryName: "United Kingdom", currency: "GBP", enabled: true, createdAt: new Date(), updatedAt: new Date() },
      { id: "vma-2", vendorId: "vendor-1", marketCode: "FR", countryName: "France", currency: "EUR", enabled: false, createdAt: new Date(), updatedAt: new Date() },
    ] as never);
    getMarketConfig.mockImplementation(async (code: string) =>
      (code === "FR"
        ? { regularDeliveriesEnabled: true, communityBuyEnabled: false }
        : { regularDeliveriesEnabled: false, communityBuyEnabled: false }) as never,
    );

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(getMarketConfig).not.toHaveBeenCalledWith("FR");
    expect(result.marketing_tools.some((t) => t.type === "regular_deliveries")).toBe(false);
  });
});

describe("vendorDashboardService.getDashboard — markets served", () => {
  it("returns every market assignment, flagging which one is the primary (matches Vendor.country)", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeName: "Test Store", country: "United Kingdom", verificationStatus: "VERIFIED" } as never);
    listVendorMarkets.mockResolvedValue([
      { id: "vma-1", vendorId: "vendor-1", marketCode: "GB", countryName: "United Kingdom", currency: "GBP", enabled: true, createdAt: new Date(), updatedAt: new Date() },
      { id: "vma-2", vendorId: "vendor-1", marketCode: "FR", countryName: "France", currency: "EUR", enabled: true, createdAt: new Date(), updatedAt: new Date() },
    ] as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.markets).toHaveLength(2);
    expect(result.markets.find((mkt) => mkt.marketCode === "GB")?.isPrimary).toBe(true);
    expect(result.markets.find((mkt) => mkt.marketCode === "FR")?.isPrimary).toBe(false);
    // Each market keeps its own resolved currency — never collapsed into one.
    expect(result.markets.find((mkt) => mkt.marketCode === "FR")?.currency).toBe("EUR");
    expect(result.markets.find((mkt) => mkt.marketCode === "GB")?.currency).toBe("GBP");
  });

  it("a single-market vendor still gets a one-item markets array, never a bare missing field", async () => {
    const result = await vendorDashboardService.getDashboard("user-1");
    expect(result.markets).toHaveLength(1);
  });
});

describe("vendorDashboardService.getDashboard — business_counts / performance (real aggregates, not fabricated)", () => {
  it("computes repeatBuyers only from buyers with 2+ real non-cancelled orders", async () => {
    m.order.groupBy.mockResolvedValue([
      { buyerId: "b1", _count: { _all: 3 } },
      { buyerId: "b2", _count: { _all: 1 } },
      { buyerId: "b3", _count: { _all: 2 } },
    ] as never);

    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.business_counts.buyers).toBe(3);
    expect(result.performance.repeatBuyers).toBe(2);
    expect(m.order.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ vendorId: "vendor-1", status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } }),
      }),
    );
  });

  it("pulls vendor_account_status directly from the real subscription/plan service, never invents plan data", async () => {
    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.vendor_account_status).toEqual({
      verificationStatus: "verified",
      accountStatus: "active",
      serviceLevel: "growth",
      serviceName: "Growth",
      ordersRemaining: 40,
      maxOrders: 100,
      renewalDate: "2026-10-01T00:00:00.000Z",
    });
  });
});

describe("vendorDashboardService.getDashboard — legacy fields preserved (existing mobile client, unchanged)", () => {
  it("still returns greeting/storeName/alerts/earnings/insights alongside the new groups", async () => {
    const result = await vendorDashboardService.getDashboard("user-1");

    expect(result.greeting).toBe("Welcome back,");
    expect(result.storeName).toBe("Test Store");
    expect(result.alerts).toEqual([]);
    expect(result.earnings.currency).toBe("gbp");
    expect(result.insights).toEqual({ bestSellingProduct: null, totalOrders: 0, totalProducts: 0 });
  });
});

describe("vendorDashboardService.getEarnings — self-heals a dispatch-release that silently failed (20 Oct 2026 fix)", () => {
  it("retries releaseVendorEarnings for an order stuck shipped-or-later with no PENDING_TO_AVAILABLE transaction", async () => {
    m.order.findMany.mockResolvedValue([{ id: "order-stuck-1" }] as never);

    await vendorDashboardService.getEarnings("user-1");

    expect(m.order.findMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        status: { in: ["DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED", "AUTO_RELEASED"] },
        payment: { status: "SUCCEEDED" },
        walletTransactions: { none: { type: "PENDING_TO_AVAILABLE" } },
        OR: [{ fulfilment: null }, { earningsDueAt: { lte: expect.any(Date) } }],
      },
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: 200,
    });
    expect(mockedReleaseVendorEarnings).toHaveBeenCalledWith("order-stuck-1");
  });

  it("answers in time when many releases are slow, and leaves the rest for the next visit", async () => {
    m.order.findMany.mockResolvedValue([{ id: "o1" }, { id: "o2" }, { id: "o3" }] as never);
    const clock = vi.spyOn(Date, "now");
    const start = Date.now();
    mockedReleaseVendorEarnings.mockImplementationOnce(async () => {
      clock.mockReturnValue(start + 5_000);
      return { released: true, amount: 1 } as never;
    });

    try {
      const result = await vendorDashboardService.getEarnings("user-1");
      expect(mockedReleaseVendorEarnings).toHaveBeenCalledTimes(1);
      expect(result.availableBalance).toBe(1000);
    } finally {
      clock.mockRestore();
    }
  });

  it("doesn't search for missed releases before the seller has a wallet", async () => {
    m.wallet.count.mockResolvedValue(0);

    await vendorDashboardService.getEarnings("user-1");

    expect(mockedReleaseVendorEarnings).not.toHaveBeenCalled();
  });

  it("never calls releaseVendorEarnings when nothing is stuck", async () => {
    m.order.findMany.mockResolvedValue([] as never);

    await vendorDashboardService.getEarnings("user-1");

    expect(mockedReleaseVendorEarnings).not.toHaveBeenCalled();
  });

  it("one order's release failure doesn't block the others or the earnings response", async () => {
    m.order.findMany.mockResolvedValue([{ id: "order-fails" }, { id: "order-succeeds" }] as never);
    mockedReleaseVendorEarnings
      .mockRejectedValueOnce(new Error("insufficient pendingBalance"))
      .mockResolvedValueOnce({ released: true, amount: 500 });

    const result = await vendorDashboardService.getEarnings("user-1");

    expect(mockedReleaseVendorEarnings).toHaveBeenCalledTimes(2);
    expect(mockedReleaseVendorEarnings).toHaveBeenNthCalledWith(1, "order-fails");
    expect(mockedReleaseVendorEarnings).toHaveBeenNthCalledWith(2, "order-succeeds");
    expect(result.availableBalance).toBe(1000); // from the default wallet mock — response still returns normally
  });
});
