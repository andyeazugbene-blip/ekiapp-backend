import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { DEFAULT_DEMO_CATALOGUE, validateDemoCatalogue } from "../modules/demo/demo-catalogue";
import { customerSegments, planHistory } from "../modules/demo/demo-history";
import { createDemoRandom } from "../modules/demo/demo-random";
import { sendEmailDetailed } from "../lib/email";

const products = DEFAULT_DEMO_CATALOGUE.products.map((p) => ({ key: p.key, priceMinor: p.priceMinor, popularity: p.popularity ?? 5 }));
const customerKeys = Array.from({ length: 36 }, (_, i) => `customer:${i}`);
const now = new Date("2026-12-02T12:00:00Z");
const plan = (seed = 42, at = now) => planHistory({ seed, now: at, days: 90, customerKeys, products, deliveryFeeMinor: 499, promo: { code: "WELCOME10", percent: 10 } });

describe("demo random", () => {
  it("repeats for the same seed and differs for another", () => {
    const a = createDemoRandom(7);
    const b = createDemoRandom(7);
    const c = createDemoRandom(8);
    const first = [a.next(), a.next(), a.next()];
    expect([b.next(), b.next(), b.next()]).toEqual(first);
    expect(c.next()).not.toBe(first[0]);
  });
});

describe("planHistory", () => {
  it("is the same story for the same seed", () => {
    const one = plan();
    const two = plan();
    expect(two.orders.map((o) => [o.customerKey, o.createdAt.toISOString(), o.status, o.subtotalMinor])).toEqual(one.orders.map((o) => [o.customerKey, o.createdAt.toISOString(), o.status, o.subtotalMinor]));
  });

  it("moves with today's date on a restore", () => {
    const later = new Date(now.getTime() + 10 * 24 * 3600 * 1000);
    const shifted = plan(42, later);
    expect(shifted.orders[0].createdAt.getTime() - plan().orders[0].createdAt.getTime()).toBe(10 * 24 * 3600 * 1000);
  });

  it("covers 90 days, never the future", () => {
    const { orders } = plan();
    const start = now.getTime() - 90 * 24 * 3600 * 1000;
    expect(orders.every((o) => o.createdAt.getTime() >= start - 24 * 3600 * 1000 && o.createdAt.getTime() < now.getTime())).toBe(true);
    expect(orders.length).toBeGreaterThan(80);
  });

  it("has repeat buyers and one-off buyers", () => {
    const counts = new Map<string, number>();
    for (const order of plan().orders) counts.set(order.customerKey, (counts.get(order.customerKey) ?? 0) + 1);
    expect([...counts.values()].filter((n) => n >= 4).length).toBeGreaterThanOrEqual(5);
    expect([...counts.values()].filter((n) => n === 1).length).toBeGreaterThanOrEqual(5);
  });

  it("has orders at every fulfilment stage", () => {
    const statuses = new Set(plan().orders.map((o) => o.status));
    for (const status of ["PAID", "PROCESSING", "IN_TRANSIT", "DELIVERED", "COMPLETED"]) expect(statuses.has(status as never)).toBe(true);
  });

  it("adds up: subtotals match the items and a discount only comes with the code", () => {
    for (const order of plan().orders) {
      expect(order.subtotalMinor).toBe(order.items.reduce((sum, item) => sum + item.quantity * item.unitMinor, 0));
      expect(order.discountMinor > 0).toBe(order.promoCode === "WELCOME10");
      if (order.deliveredAt) expect(order.dispatchedAt).toBeDefined();
      if (order.review) expect(order.status).toBe("COMPLETED");
    }
  });

  it("leaves some carts abandoned and some buyers lapsed", () => {
    const result = plan();
    expect(result.abandonedCarts.length).toBe(5);
    expect(result.customers.some((c) => c.segment === "lapsed")).toBe(true);
    expect(customerSegments(36).filter((s) => s === "loyal").length).toBe(8);
  });
});

describe("validateDemoCatalogue", () => {
  it("accepts the default catalogue", () => {
    expect(validateDemoCatalogue(DEFAULT_DEMO_CATALOGUE).products).toHaveLength(DEFAULT_DEMO_CATALOGUE.products.length);
  });

  it("reports every problem at once", () => {
    const bad = { products: [
      { key: "Bad Key", title: "", priceMinor: 0, weightGrams: 10, category: "x", stock: 1, images: [] },
      { key: "dup", title: "A", priceMinor: 100, weightGrams: 10, category: "x", stock: 1, images: ["http://insecure"] },
      { key: "dup", title: "B", priceMinor: 100, weightGrams: 10, category: "x", stock: 1, images: [] },
    ] };
    expect(() => validateDemoCatalogue(bad)).toThrow(/key must be.*title is required.*priceMinor.*https links.*used twice/);
  });

  it("needs at least one product", () => {
    expect(() => validateDemoCatalogue({ products: [] })).toThrow(/at least one product/);
  });
});

describe("email to demo customers", () => {
  it("is never sent", async () => {
    await expect(sendEmailDetailed({ to: "ada.okafor.abc1230@customers.demo.eki.invalid", subject: "Hi", html: "<p>Hi</p>" } as never)).resolves.toEqual({ ok: false, error: "demo_address" });
  });
});
