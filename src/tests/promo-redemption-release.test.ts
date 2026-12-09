/**
 * 9 Dec 2026 — a code is recorded against the buyer when checkout starts, and
 * nothing gave it back when that order failed, was cancelled or was never
 * paid. One abandoned or declined checkout used up a once-per-buyer code for
 * good. These pin releaseUnusedRedemption() and validatePromo's use of it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  vendorFindUnique: vi.fn(),
  promoCodeFindFirst: vi.fn(),
  promoCodeUpdateMany: vi.fn(),
  redemptionFindUnique: vi.fn(),
  redemptionDeleteMany: vi.fn(),
  orderFindUnique: vi.fn(),
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    vendor: { findUnique: m.vendorFindUnique },
    promoCode: { findFirst: m.promoCodeFindFirst },
    promoRedemption: { findUnique: m.redemptionFindUnique },
    order: { findUnique: m.orderFindUnique },
    $transaction: (fn: any) => fn({ promoRedemption: { deleteMany: m.redemptionDeleteMany }, promoCode: { updateMany: m.promoCodeUpdateMany } }),
  },
}));

vi.mock("../modules/subscriptions/subscriptions.service", () => ({
  subscriptionsService: { enforceCouponLimit: vi.fn(), enforceBundleLimit: vi.fn() },
}));

import { PROMO_HOLD_MINUTES, promosService, releaseUnusedRedemption } from "../modules/promos/promos.service";

const NOW = new Date("2026-12-09T10:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);
const COMEBACK10 = {
  id: "promo-1", vendorId: "vendor-1", code: "COMEBACK10", type: "PERCENTAGE", value: 10, minOrderAmount: null, maxUses: null,
  usedCount: 1, isActive: true, validFrom: new Date("2026-12-01T00:00:00Z"), validUntil: null, productIds: [], bundle: null, flashSale: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  m.redemptionDeleteMany.mockResolvedValue({ count: 1 });
  m.promoCodeUpdateMany.mockResolvedValue({ count: 1 });
});

describe("releaseUnusedRedemption", () => {
  it("is free when the buyer never used the code", async () => {
    m.redemptionFindUnique.mockResolvedValue(null);
    expect(await releaseUnusedRedemption("promo-1", "buyer-1", NOW)).toBe("free");
    expect(m.redemptionDeleteMany).not.toHaveBeenCalled();
  });

  it.each(["FAILED", "CANCELLED"])("gives the code back when the order %s", async (status) => {
    m.redemptionFindUnique.mockResolvedValue({ id: "r1", orderId: "o1" });
    m.orderFindUnique.mockResolvedValue({ status, createdAt: minutesAgo(1) });
    expect(await releaseUnusedRedemption("promo-1", "buyer-1", NOW)).toBe("free");
    expect(m.redemptionDeleteMany).toHaveBeenCalledWith({ where: { id: "r1" } });
    expect(m.promoCodeUpdateMany).toHaveBeenCalledWith({ where: { id: "promo-1", usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
  });

  it("holds the code while an order is still awaiting payment", async () => {
    m.redemptionFindUnique.mockResolvedValue({ id: "r1", orderId: "o1" });
    m.orderFindUnique.mockResolvedValue({ status: "PENDING", createdAt: minutesAgo(PROMO_HOLD_MINUTES - 1) });
    expect(await releaseUnusedRedemption("promo-1", "buyer-1", NOW)).toBe("held");
    expect(m.redemptionDeleteMany).not.toHaveBeenCalled();
  });

  it("gives the code back once an unpaid order is past the hold", async () => {
    m.redemptionFindUnique.mockResolvedValue({ id: "r1", orderId: "o1" });
    m.orderFindUnique.mockResolvedValue({ status: "PENDING", createdAt: minutesAgo(PROMO_HOLD_MINUTES + 1) });
    expect(await releaseUnusedRedemption("promo-1", "buyer-1", NOW)).toBe("free");
    expect(m.redemptionDeleteMany).toHaveBeenCalled();
  });

  it.each(["PAID", "DELIVERED", "REFUNDED"])("keeps the code used when the order is %s", async (status) => {
    m.redemptionFindUnique.mockResolvedValue({ id: "r1", orderId: "o1" });
    m.orderFindUnique.mockResolvedValue({ status, createdAt: minutesAgo(600) });
    expect(await releaseUnusedRedemption("promo-1", "buyer-1", NOW)).toBe("used");
    expect(m.redemptionDeleteMany).not.toHaveBeenCalled();
  });
});

describe("validatePromo with an earlier attempt", () => {
  beforeEach(() => {
    m.vendorFindUnique.mockResolvedValue({ id: "vendor-1", storeSlug: "mama-ade", isSuspended: false, currency: "GBP" });
    m.promoCodeFindFirst.mockResolvedValue(COMEBACK10);
  });

  it("accepts COMEBACK10 again after a declined checkout", async () => {
    m.redemptionFindUnique.mockResolvedValue({ id: "r1", orderId: "o1" });
    m.orderFindUnique.mockResolvedValue({ status: "FAILED", createdAt: new Date() });
    const result = await promosService.validatePromo("buyer-1", { code: "COMEBACK10", orderAmount: 3000, vendorId: "vendor-1" });
    expect(result).toMatchObject({ valid: true, discountAmount: 300 });
  });

  it("explains a code held by an unpaid order", async () => {
    m.redemptionFindUnique.mockResolvedValue({ id: "r1", orderId: "o1" });
    m.orderFindUnique.mockResolvedValue({ status: "PENDING", createdAt: new Date() });
    await expect(promosService.validatePromo("buyer-1", { code: "COMEBACK10", orderAmount: 3000, vendorId: "vendor-1" }))
      .rejects.toMatchObject({ statusCode: 400, code: "PROMO_HELD" });
  });

  it("still refuses a code the buyer really used", async () => {
    m.redemptionFindUnique.mockResolvedValue({ id: "r1", orderId: "o1" });
    m.orderFindUnique.mockResolvedValue({ status: "PAID", createdAt: new Date() });
    await expect(promosService.validatePromo("buyer-1", { code: "COMEBACK10", orderAmount: 3000, vendorId: "vendor-1" }))
      .rejects.toMatchObject({ statusCode: 400, message: "You have already used this promo code" });
  });
});
