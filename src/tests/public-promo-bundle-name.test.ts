/**
 * Until 23 Dec 2026 the app shared a new bundle with its name in the link
 * instead of its code, so buyers opened the store and never saw the bundle.
 * Those links are already in people's chats, so the name must keep working.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ vendor: vi.fn(), promo: vi.fn() }));
vi.mock("../lib/prisma", () => ({
  prisma: { vendor: { findUnique: m.vendor, findMany: vi.fn().mockResolvedValue([]) }, promoCode: { findFirst: m.promo }, auditLog: { findFirst: vi.fn() } },
}));

import { publicStoresService } from "../modules/public-stores/public-stores.service";

const row = {
  id: "p1", vendorId: "v1", code: "BUNDLE202612AB", type: "FIXED_AMOUNT", value: 497, productIds: ["a", "b"], minOrderAmount: null, maxUses: null, usedCount: 0,
  validFrom: new Date(0), validUntil: null, isActive: true, createdAt: new Date("2026-12-23"), flashSale: null,
  bundle: { name: "Jollof Night Box", isActive: true, items: [{ productId: "a" }, { productId: "b" }] },
};

beforeEach(() => {
  vi.clearAllMocks();
  m.vendor.mockResolvedValue({ id: "v1", storeSlug: "mama", isSuspended: false });
});

describe("a bundle link that carries the bundle's name", () => {
  it("finds the bundle inside that store only, and answers with its real code", async () => {
    m.promo.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    const promo = await publicStoresService.getPublicPromo("mama", " JOLLOF NIGHT BOX ");
    expect(promo).toMatchObject({ code: "BUNDLE202612AB", deal: { kind: "BUNDLE", name: "Jollof Night Box" } });
    expect(m.promo.mock.calls[1][0].where).toMatchObject({ vendorId: "v1", isActive: true, bundle: { name: { equals: "JOLLOF NIGHT BOX", mode: "insensitive" }, isActive: true } });
  });

  it("a real code is used as it is, without looking for a name", async () => {
    m.promo.mockResolvedValueOnce(row);
    await publicStoresService.getPublicPromo("mama", "bundle202612ab");
    expect(m.promo).toHaveBeenCalledTimes(1);
  });

  it("anything else is still refused", async () => {
    m.promo.mockResolvedValue(null);
    await expect(publicStoresService.getPublicPromo("mama", "NOPE")).rejects.toMatchObject({ statusCode: 400 });
  });
});
