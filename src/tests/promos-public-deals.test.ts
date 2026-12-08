import { describe, it, expect, vi, beforeEach } from "vitest";

// promosService.listPublicDeals is the legacy "Hot Deals" read the buyer
// Home screen actually calls (GET /api/promo-codes/deals) — it snapshots
// productIds from an audit-log blob taken at deal-creation time rather than
// joining the live Product row, so it never noticed a vendor unpublishing
// (drafting) a product afterward. These tests guard the fix: every
// referenced product's current isActive state is re-checked on every read.
vi.mock("../lib/prisma", () => ({
  prisma: {
    promoCode: { findMany: vi.fn() },
    auditLog: { findMany: vi.fn() },
    product: { findMany: vi.fn() },
    bundle: { findMany: vi.fn() },
    flashSale: { findMany: vi.fn() },
  },
}));

import { prisma } from "../lib/prisma";
import { promosService } from "../modules/promos/promos.service";

const m = vi.mocked(prisma, true);

beforeEach(() => {
  vi.clearAllMocks();
  m.bundle.findMany.mockResolvedValue([] as never);
  m.flashSale.findMany.mockResolvedValue([] as never);
});

function promoRow(id: string, code: string) {
  return { id, vendorId: "vendor-1", code, value: 500, type: "FIXED_AMOUNT", vendor: { storeName: "Queen Foods" }, validUntil: null };
}

function auditRow(entityId: string, productIds: string[]) {
  return { entityId, metadata: { productIds, audience: "all" } };
}

describe("promosService.listPublicDeals — draft/unpublished products never shown live", () => {
  it("keeps a bundle deal but drops the drafted product from its productIds, when at least one item is still active", async () => {
    m.promoCode.findMany
      .mockResolvedValueOnce([promoRow("promo-1", "BUNDLE1")] as never) // bundles scan
      .mockResolvedValueOnce([] as never); // flash scan
    m.auditLog.findMany.mockResolvedValue([auditRow("promo-1", ["p-active", "p-drafted"])] as never);
    m.product.findMany.mockResolvedValue([{ id: "p-active" }] as never); // only p-active is still isActive:true

    const deals = await promosService.listPublicDeals();

    expect(deals.bundles).toHaveLength(1);
    expect(deals.bundles[0].productIds).toEqual(["p-active"]);
  });

  it("drops a bundle deal entirely once every one of its products has been drafted", async () => {
    m.promoCode.findMany
      .mockResolvedValueOnce([promoRow("promo-1", "BUNDLE1")] as never)
      .mockResolvedValueOnce([] as never);
    m.auditLog.findMany.mockResolvedValue([auditRow("promo-1", ["p-drafted-1", "p-drafted-2"])] as never);
    m.product.findMany.mockResolvedValue([] as never); // neither is active any more

    const deals = await promosService.listPublicDeals();

    expect(deals.bundles).toEqual([]);
  });

  it("keeps a store-wide deal (no productIds ever logged) regardless of any product's draft state", async () => {
    m.promoCode.findMany
      .mockResolvedValueOnce([promoRow("promo-1", "BUNDLE1")] as never)
      .mockResolvedValueOnce([] as never);
    m.auditLog.findMany.mockResolvedValue([auditRow("promo-1", [])] as never);
    m.product.findMany.mockResolvedValue([] as never);

    const deals = await promosService.listPublicDeals();

    expect(deals.bundles).toHaveLength(1);
    expect(deals.bundles[0].productIds).toEqual([]);
  });

  it("drops a flash-sale deal once its one product has been drafted", async () => {
    m.promoCode.findMany
      .mockResolvedValueOnce([] as never) // bundles scan
      .mockResolvedValueOnce([promoRow("promo-2", "FLASH1")] as never); // flash scan
    m.auditLog.findMany.mockResolvedValue([auditRow("promo-2", ["p-drafted"])] as never);
    m.product.findMany.mockResolvedValue([] as never);

    const deals = await promosService.listPublicDeals();

    expect(deals.flashSales).toEqual([]);
  });

  it("keeps a flash-sale deal whose product is still active", async () => {
    m.promoCode.findMany
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([promoRow("promo-2", "FLASH1")] as never);
    m.auditLog.findMany.mockResolvedValue([auditRow("promo-2", ["p-active"])] as never);
    m.product.findMany.mockResolvedValue([{ id: "p-active" }] as never);

    const deals = await promosService.listPublicDeals();

    expect(deals.flashSales).toHaveLength(1);
    expect(deals.flashSales[0].productId).toBe("p-active");
  });

  it("skips the product lookup entirely when no deal references any product (no wasted query)", async () => {
    m.promoCode.findMany.mockResolvedValueOnce([] as never).mockResolvedValueOnce([] as never);
    m.auditLog.findMany.mockResolvedValue([] as never);

    const deals = await promosService.listPublicDeals();

    expect(m.product.findMany).not.toHaveBeenCalled();
    expect(deals).toEqual({ bundles: [], flashSales: [] });
  });
});

describe("promosService.listPublicDeals — bundles and flash sales from their own tables", () => {
  const vendor = { storeName: "Queen Foods", storeSlug: "queen-foods" };

  it("shows a published flash sale with its product and sale price (it used to be dropped: no audit-log product id)", async () => {
    m.promoCode.findMany.mockResolvedValue([] as never);
    m.auditLog.findMany.mockResolvedValue([] as never);
    m.flashSale.findMany.mockResolvedValue([
      {
        id: "sale-1", vendorId: "vendor-1", productId: "garri", salePriceMinor: 700, currency: "GBP",
        startsAt: new Date(Date.now() - 3_600_000), endsAt: new Date(Date.now() + 86_400_000), vendor,
        product: { id: "garri", title: "Yellow Garri", priceInCents: 1000, currency: "GBP", images: [] },
        promoCode: { code: "FLASH202612AB", type: "FIXED_AMOUNT", value: 300 },
      },
    ] as never);

    const deals = await promosService.listPublicDeals();

    expect(deals.flashSales).toHaveLength(1);
    expect(deals.flashSales[0]).toMatchObject({ kind: "flash", productId: "garri", productTitle: "Yellow Garri", salePriceMinor: 700, regularPriceMinor: 1000, code: "FLASH202612AB" });
  });

  it("shows a published bundle with its name, price and items", async () => {
    m.promoCode.findMany.mockResolvedValue([] as never);
    m.auditLog.findMany.mockResolvedValue([] as never);
    m.bundle.findMany.mockResolvedValue([
      {
        id: "bundle-1", vendorId: "vendor-1", name: "Egusi Soup Bundle", bundlePriceMinor: 2500, currency: "GBP", vendor,
        items: [
          { productId: "p1", product: { id: "p1", title: "Egusi", priceInCents: 1800, currency: "GBP", images: [] } },
          { productId: "p2", product: { id: "p2", title: "Palm Oil", priceInCents: 1200, currency: "GBP", images: [] } },
        ],
        promoCode: { code: "BUNDLE202612CD", type: "FIXED_AMOUNT", value: 500, maxUses: null, usedCount: 0 },
      },
    ] as never);

    const deals = await promosService.listPublicDeals();

    expect(deals.bundles).toHaveLength(1);
    expect(deals.bundles[0]).toMatchObject({ kind: "bundle", name: "Egusi Soup Bundle", bundlePriceMinor: 2500, regularPriceMinor: 3000, productIds: ["p1", "p2"] });
  });

  it("only scans prefix codes that have no Bundle or FlashSale row, so nothing is listed twice", async () => {
    m.promoCode.findMany.mockResolvedValue([] as never);
    m.auditLog.findMany.mockResolvedValue([] as never);

    await promosService.listPublicDeals();

    const wheres = m.promoCode.findMany.mock.calls.map((call) => (call[0] as { where: Record<string, unknown> }).where);
    expect(wheres).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: { startsWith: "BUNDLE" }, bundle: null }),
      expect.objectContaining({ code: { startsWith: "FLASH" }, flashSale: null }),
    ]));
  });

  it("keeps demo stores and real buyers apart", async () => {
    m.promoCode.findMany.mockResolvedValue([] as never);
    m.auditLog.findMany.mockResolvedValue([] as never);

    await promosService.listPublicDeals(false);

    const bundleWhere = (m.bundle.findMany.mock.calls[0][0] as { where: { vendor: unknown } }).where;
    const saleWhere = (m.flashSale.findMany.mock.calls[0][0] as { where: { vendor: unknown } }).where;
    expect(bundleWhere.vendor).toEqual({ isTest: false, isSuspended: false });
    expect(saleWhere.vendor).toEqual({ isTest: false, isSuspended: false });
  });
});
