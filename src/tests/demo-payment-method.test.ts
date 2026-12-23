/**
 * 9 Dec 2026 — on live Stripe a demo account can't save a card, so Foodstuff
 * Subscriptions stopped at "Add payment method" in the demo. Demo accounts
 * get a demo payment method instead, which must never reach Stripe.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  pmFindFirst: vi.fn(),
  pmFindUnique: vi.fn(),
  pmCreate: vi.fn(),
  pmDelete: vi.fn(),
  subscriptionCount: vi.fn(),
  detach: vi.fn(),
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    user: { findUnique: m.userFindUnique },
    buyerPaymentMethod: { findFirst: m.pmFindFirst, findUnique: m.pmFindUnique, create: m.pmCreate, delete: m.pmDelete },
    buyerSubscription: { count: m.subscriptionCount },
    campaignContribution: { count: async () => 0 },
  },
}));
vi.mock("../lib/stripe", () => ({ stripe: { paymentMethods: { detach: m.detach } } }));

import { buyerPaymentMethodsService } from "../modules/regular-deliveries/payment-methods.service";
import { bundleStorefrontStatus } from "../modules/promos/bundles.service";
import { isDemoPaymentMethod } from "../shared/test-accounts";

beforeEach(() => {
  vi.clearAllMocks();
  m.detach.mockResolvedValue({});
});

describe("demo payment method", () => {
  it("is created for a demo account, without calling Stripe", async () => {
    m.userFindUnique.mockResolvedValue({ isTest: true });
    m.pmFindFirst.mockResolvedValue(null);
    m.pmCreate.mockResolvedValue({ id: "pm-row-1" });
    expect(await buyerPaymentMethodsService.addDemo("buyer-1")).toEqual({ id: "pm-row-1" });
    const data = m.pmCreate.mock.calls[0][0].data;
    expect(data.stripePaymentMethodId).toMatch(/^demo_pm_/);
    expect(data.stripeCustomerId).toBe("demo_cus_buyer-1");
    expect(data.brand).toBe("demo");
    expect(data.isDefault).toBe(true);
  });

  it("is reused, one per buyer", async () => {
    m.userFindUnique.mockResolvedValue({ isTest: true });
    m.pmFindFirst.mockResolvedValueOnce({ id: "existing" });
    expect(await buyerPaymentMethodsService.addDemo("buyer-1")).toEqual({ id: "existing" });
    expect(m.pmCreate).not.toHaveBeenCalled();
  });

  it("is refused for a real account", async () => {
    m.userFindUnique.mockResolvedValue({ isTest: false });
    await expect(buyerPaymentMethodsService.addDemo("buyer-1")).rejects.toMatchObject({ statusCode: 403, code: "DEMO_PAYMENT_NOT_ALLOWED" });
    expect(m.pmCreate).not.toHaveBeenCalled();
  });

  it("is removed without a Stripe call", async () => {
    m.pmFindUnique.mockResolvedValue({ id: "pm-row-1", buyerId: "buyer-1", stripePaymentMethodId: "demo_pm_x" });
    m.subscriptionCount.mockResolvedValue(0);
    await buyerPaymentMethodsService.remove("buyer-1", "pm-row-1");
    expect(m.detach).not.toHaveBeenCalled();
    expect(m.pmDelete).toHaveBeenCalled();
  });

  it("is recognised by its id, and real cards are not", () => {
    expect(isDemoPaymentMethod({ stripePaymentMethodId: "demo_pm_123" })).toBe(true);
    expect(isDemoPaymentMethod({ stripePaymentMethodId: "pm_1Pabc" })).toBe(false);
    expect(isDemoPaymentMethod(null)).toBe(false);
  });
});

describe("bundle storefront status for the vendor", () => {
  const item = (title: string, isActive = true, stock = 5) => ({ product: { title, isActive, stock } });
  const code = { isActive: true, maxUses: null, usedCount: 0 };

  it("says a live bundle is live, and who sees it", () => {
    expect(bundleStorefrontStatus({ isActive: true, items: [item("Ground Egusi 1kg")], promoCode: code }, { isTest: true }))
      .toEqual({ live: true, reason: null, audience: "demo" });
  });

  it("names the product that hides it", () => {
    expect(bundleStorefrontStatus({ isActive: true, items: [item("Red Palm Oil 1L"), item("Ground Egusi 1kg", true, 0)], promoCode: code }, { isTest: false }))
      .toMatchObject({ live: false, reason: "Ground Egusi 1kg is out of stock", audience: "real" });
    expect(bundleStorefrontStatus({ isActive: true, items: [item("Stockfish Cuts 500g", false)], promoCode: code }, { isTest: false }).reason)
      .toBe("Stockfish Cuts 500g isn't published");
  });

  it("covers a switched-off bundle, a missing code and a sold-out code", () => {
    expect(bundleStorefrontStatus({ isActive: false, items: [item("A")], promoCode: code }, { isTest: false }).reason).toBe("Switched off");
    expect(bundleStorefrontStatus({ isActive: true, items: [item("A")], promoCode: null }, { isTest: false }).reason).toBe("Its code is switched off");
    expect(bundleStorefrontStatus({ isActive: true, items: [item("A")], promoCode: { isActive: true, maxUses: 2, usedCount: 2 } }, { isTest: false }).reason).toBe("Sold out");
  });
});
