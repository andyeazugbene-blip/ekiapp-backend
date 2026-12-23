/**
 * The fee a seller reads must be the fee taken from a sale. The home page and
 * the seller's account said "20% platform fee" from the plan row while the real
 * charge was 0%, because only the charge looked at the sales commission switch.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ setting: vi.fn(), plans: vi.fn(), plan: vi.fn(), vendor: vi.fn(), subscription: vi.fn() }));
vi.mock("../lib/prisma", () => ({
  prisma: {
    adminPlatformSetting: { findUnique: m.setting },
    subscriptionPlanConfig: { count: vi.fn().mockResolvedValue(1) },
    sellerPlan: { count: vi.fn().mockResolvedValue(1), findMany: m.plans, findUnique: m.plan, findFirst: m.plan },
    vendor: { findUnique: m.vendor },
    vendorSubscription: { findUnique: m.subscription },
    product: { count: vi.fn().mockResolvedValue(3) },
    order: { count: vi.fn().mockResolvedValue(5) },
    promoCode: { count: vi.fn().mockResolvedValue(7) },
    bundle: { count: vi.fn().mockResolvedValue(2) },
  },
}));
vi.mock("../lib/stripe", () => ({ stripe: {} }));

import { subscriptionsService } from "../modules/subscriptions/subscriptions.service";

const tier = { id: "t1", label: null, minSubtotalCents: 0, maxSubtotalCents: null, platformFeeBps: 1500, isActive: true, displayOrder: 0 };
const growth = {
  id: "plan-growth", slug: "growth", name: "Growth", legacyPlan: "GROWTH", monthlyPriceCents: 2000, currency: "GBP",
  defaultPlatformFeeBps: 2000, withdrawalFeeBps: 0, maxProducts: 100, maxOrders: null, bundles: true, discounts: true,
  canReceiveOrders: true, isActive: true, deletedAt: null, displayOrder: 1, commissionTiers: [] as unknown[],
};

beforeEach(() => {
  m.setting.mockResolvedValue(null);
  m.plans.mockResolvedValue([growth]);
  m.plan.mockResolvedValue(growth);
  m.vendor.mockResolvedValue({ id: "v1", userId: "u1", verificationStatus: "VERIFIED", isActive: true });
  m.subscription.mockResolvedValue({ sellerPlanId: "plan-growth", plan: "GROWTH", status: "ACTIVE", currentPeriodEnd: null });
});

describe("the fee shown is the fee charged", () => {
  it("shows 0% everywhere while sales commission is off, whatever the plan row says", async () => {
    const [plan] = await subscriptionsService.listPublicPlans();
    expect(plan).toMatchObject({ platformFeeBps: 0, defaultPlatformFeeBps: 0, platformFeePercent: "0%" });
    expect(await subscriptionsService.getVendorAccount("u1")).toMatchObject({ platformFeeBps: 0, platformFeePercent: "0%" });
  });

  it("shows the plan's fee once an admin switches sales commission on", async () => {
    m.setting.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === "FLAG_SALES_COMMISSION_ENABLED" ? { key: where.key, value: 1 } : null);
    expect((await subscriptionsService.listPublicPlans())[0].platformFeePercent).toBe("20%");
    m.plans.mockResolvedValue([{ ...growth, commissionTiers: [tier] }]);
    expect((await subscriptionsService.listPublicPlans())[0].platformFeePercent).toBe("15%");
  });

  it("counts the seller's real bundles", async () => {
    expect((await subscriptionsService.getVendorAccount("u1")).limits).toMatchObject({ currentBundles: 2, currentCoupons: 7 });
  });
});
