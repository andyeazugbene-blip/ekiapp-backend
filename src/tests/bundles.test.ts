import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../lib/prisma", () => ({
  prisma: {
    vendor: { findUnique: vi.fn() },
    product: { findMany: vi.fn() },
    bundle: { findFirst: vi.fn(), findMany: vi.fn(), delete: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock("../modules/vendors/vendors.service", () => ({
  buildVendorShareUrl: (slug: string) => `https://culinarytales.app/store/${slug}`,
}));

vi.mock("../modules/subscriptions/subscriptions.service", () => ({
  subscriptionsService: { enforceBundleLimit: vi.fn() },
}));

import { prisma } from "../lib/prisma";
import { bundlesService } from "../modules/promos/bundles.service";

const m = vi.mocked(prisma, true);

beforeEach(() => vi.clearAllMocks());

describe("bundlesService.create — real structured data, no upfront money captured by this action", () => {
  const vendor = { id: "vendor-1", storeSlug: "queen-foods", isSuspended: false };

  it("rejects fewer than 2 products", async () => {
    m.vendor.findUnique.mockResolvedValue(vendor as never);
    await expect(
      bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1"], bundlePriceMinor: 500, currency: "GBP" }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("rejects a product that doesn't belong to this vendor", async () => {
    m.vendor.findUnique.mockResolvedValue(vendor as never);
    m.product.findMany.mockResolvedValue([{ id: "p1", priceInCents: 1000, currency: "GBP" }] as never); // only 1 of 2 found
    await expect(
      bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1", "p2"], bundlePriceMinor: 500, currency: "GBP" }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("rejects a bundle price that isn't actually a discount off the real regular total", async () => {
    m.vendor.findUnique.mockResolvedValue(vendor as never);
    m.product.findMany.mockResolvedValue([
      { id: "p1", priceInCents: 1000, currency: "GBP" },
      { id: "p2", priceInCents: 1000, currency: "GBP" },
    ] as never);
    await expect(
      bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1", "p2"], bundlePriceMinor: 2500, currency: "GBP" }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("creates a real Bundle row with the actual bundlePriceMinor persisted — never lost, never zeroed", async () => {
    m.vendor.findUnique.mockResolvedValue(vendor as never);
    m.product.findMany.mockResolvedValue([
      { id: "p1", priceInCents: 1000, currency: "GBP" },
      { id: "p2", priceInCents: 1000, currency: "GBP" },
    ] as never);
    const promoCreate = vi.fn().mockResolvedValue({ id: "promo-1", code: "BUNDLE202609ABCD" });
    const bundleCreate = vi.fn().mockResolvedValue({
      id: "bundle-1", name: "Duo pack", bundlePriceMinor: 1500, currency: "GBP",
      items: [{ product: { priceInCents: 1000 } }, { product: { priceInCents: 1000 } }],
      promoCode: { code: "BUNDLE202609ABCD" },
    });
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ promoCode: { create: promoCreate }, bundle: { create: bundleCreate } }));

    const result = await bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1", "p2"], bundlePriceMinor: 1500, currency: "GBP" });

    // Discount value = regularTotal(2000) - bundlePrice(1500) = 500
    expect(promoCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: "FIXED_AMOUNT", value: 500 }) }));
    expect(result.bundlePriceMinor).toBe(1500); // the real price, not 0
    expect(result.currency).toBe("GBP");
    expect(result.shareUrl).toContain("queen-foods");
  });

  it("rejects a quantityAvailable that isn't a positive whole number", async () => {
    m.vendor.findUnique.mockResolvedValue(vendor as never);
    m.product.findMany.mockResolvedValue([
      { id: "p1", priceInCents: 1000, currency: "GBP" },
      { id: "p2", priceInCents: 1000, currency: "GBP" },
    ] as never);
    await expect(
      bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1", "p2"], bundlePriceMinor: 500, currency: "GBP", quantityAvailable: 0 }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1", "p2"], bundlePriceMinor: 500, currency: "GBP", quantityAvailable: 2.5 }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("a real quantityAvailable becomes the linked PromoCode's maxUses — the same already-proven limit enforcement, not a second mechanism", async () => {
    m.vendor.findUnique.mockResolvedValue(vendor as never);
    m.product.findMany.mockResolvedValue([
      { id: "p1", priceInCents: 1000, currency: "GBP" },
      { id: "p2", priceInCents: 1000, currency: "GBP" },
    ] as never);
    const promoCreate = vi.fn().mockResolvedValue({ id: "promo-1", code: "BUNDLE202609ABCD" });
    const bundleCreate = vi.fn().mockResolvedValue({
      id: "bundle-1", name: "Duo pack", bundlePriceMinor: 1500, currency: "GBP",
      items: [{ product: { priceInCents: 1000 } }, { product: { priceInCents: 1000 } }],
      promoCode: { code: "BUNDLE202609ABCD", maxUses: 10, usedCount: 0 },
    });
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ promoCode: { create: promoCreate }, bundle: { create: bundleCreate } }));

    const result = await bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1", "p2"], bundlePriceMinor: 1500, currency: "GBP", quantityAvailable: 10 });

    expect(promoCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ maxUses: 10 }) }));
    expect(result.quantityAvailable).toBe(10);
    expect(result.quantitySold).toBe(0);
  });

  it("an unset quantityAvailable means unlimited — maxUses stays null", async () => {
    m.vendor.findUnique.mockResolvedValue(vendor as never);
    m.product.findMany.mockResolvedValue([
      { id: "p1", priceInCents: 1000, currency: "GBP" },
      { id: "p2", priceInCents: 1000, currency: "GBP" },
    ] as never);
    const promoCreate = vi.fn().mockResolvedValue({ id: "promo-1", code: "BUNDLE202609ABCD" });
    const bundleCreate = vi.fn().mockResolvedValue({
      id: "bundle-1", name: "Duo pack", bundlePriceMinor: 1500, currency: "GBP",
      items: [{ product: { priceInCents: 1000 } }, { product: { priceInCents: 1000 } }],
      promoCode: { code: "BUNDLE202609ABCD", maxUses: null, usedCount: 0 },
    });
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ promoCode: { create: promoCreate }, bundle: { create: bundleCreate } }));

    const result = await bundlesService.create("user-1", { name: "Duo pack", productIds: ["p1", "p2"], bundlePriceMinor: 1500, currency: "GBP" });

    expect(promoCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ maxUses: null }) }));
    expect(result.quantityAvailable).toBeNull();
  });
});

describe("bundlesService.listMine — real prices returned, never 0", () => {
  it("computes regularPriceMinor live from the joined products, returns the real stored bundlePriceMinor", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeSlug: "queen-foods", isSuspended: false } as never);
    m.bundle.findMany.mockResolvedValue([
      {
        id: "bundle-1", name: "Duo pack", bundlePriceMinor: 1500, currency: "GBP",
        items: [{ product: { priceInCents: 1000 } }, { product: { priceInCents: 1000 } }],
        promoCode: { code: "BUNDLE1", usedCount: 0 },
      },
    ] as never);

    const bundles = await bundlesService.listMine("user-1");

    expect(bundles[0].bundlePriceMinor).toBe(1500);
    expect(bundles[0].regularPriceMinor).toBe(2000);
  });
});

describe("bundlesService.listPublic — sold-out bundles never shown for sale", () => {
  // A bundle can't be honoured once any one of its products is unpublished
  // (drafted) — it must drop off the public feed the moment a vendor does
  // that to any item, without anyone touching the bundle row itself.
  it("requires every item's product to be published and in stock, and the bundle's code to be on", async () => {
    m.bundle.findMany.mockResolvedValue([]);
    await bundlesService.listPublic();
    expect(m.bundle.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          items: { some: {}, every: { product: { isActive: true, stock: { gt: 0 } } } },
          promoCode: { isActive: true },
        }),
      }),
    );
  });

  it("returns what the storefront needs to show and sell the bundle", async () => {
    m.bundle.findMany.mockResolvedValue([
      {
        id: "egusi", vendorId: "vendor-1", name: "Egusi Soup Bundle", bundlePriceMinor: 2500, currency: "GBP",
        vendor: { storeName: "Queen Foods", storeSlug: "queen-foods" },
        items: [
          { productId: "p1", product: { id: "p1", title: "Egusi", priceInCents: 1800, currency: "GBP", images: ["https://img/egusi.jpg"] } },
          { productId: "p2", product: { id: "p2", title: "Palm Oil", priceInCents: 1200, currency: "GBP", images: [] } },
        ],
        promoCode: { code: "BUNDLEX", type: "FIXED_AMOUNT", value: 500, maxUses: null, usedCount: 0 },
      },
    ] as never);
    const [bundle] = await bundlesService.listPublic();
    expect(bundle).toMatchObject({
      name: "Egusi Soup Bundle", code: "BUNDLEX", bundlePriceMinor: 2500, regularPriceMinor: 3000, quantityAvailable: null,
      productIds: ["p1", "p2"],
      items: [{ productId: "p1", title: "Egusi", image: "https://img/egusi.jpg" }, { productId: "p2", title: "Palm Oil", image: null }],
    });
  });

  it("excludes a bundle whose maxUses has been reached, includes one that hasn't", async () => {
    m.bundle.findMany.mockResolvedValue([
      {
        id: "bundle-sold-out", vendorId: "vendor-1", name: "Gone", bundlePriceMinor: 1000, currency: "GBP",
        vendor: { storeName: "Queen Foods", storeSlug: "queen-foods" },
        items: [{ productId: "p1", product: { id: "p1", title: "A", priceInCents: 1000, currency: "GBP", images: [] } }],
        promoCode: { code: "BUNDLE1", type: "FIXED_AMOUNT", value: 100, maxUses: 5, usedCount: 5 },
      },
      {
        id: "bundle-available", vendorId: "vendor-1", name: "Available", bundlePriceMinor: 1000, currency: "GBP",
        vendor: { storeName: "Queen Foods", storeSlug: "queen-foods" },
        items: [{ productId: "p2", product: { id: "p2", title: "B", priceInCents: 1000, currency: "GBP", images: [] } }],
        promoCode: { code: "BUNDLE2", type: "FIXED_AMOUNT", value: 100, maxUses: 5, usedCount: 2 },
      },
    ] as never);

    const items = await bundlesService.listPublic();

    expect(items.map((b) => b.id)).toEqual(["bundle-available"]);
    expect(items[0].quantityAvailable).toBe(3);
  });
});

describe("bundlesService.remove", () => {
  it("refuses to delete a bundle that has already been purchased", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeSlug: "queen-foods", isSuspended: false } as never);
    m.bundle.findFirst.mockResolvedValue({ id: "bundle-1", promoCode: { usedCount: 3 } } as never);
    await expect(bundlesService.remove("user-1", "bundle-1")).rejects.toMatchObject({ statusCode: 409 });
    expect(m.bundle.delete).not.toHaveBeenCalled();
  });

  it("deletes a never-purchased bundle", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1", storeSlug: "queen-foods", isSuspended: false } as never);
    m.bundle.findFirst.mockResolvedValue({ id: "bundle-1", promoCode: { usedCount: 0 } } as never);
    m.bundle.delete.mockResolvedValue({} as never);
    await bundlesService.remove("user-1", "bundle-1");
    expect(m.bundle.delete).toHaveBeenCalledWith({ where: { id: "bundle-1" } });
  });
});
