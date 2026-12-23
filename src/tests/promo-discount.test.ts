import { describe, expect, it } from "vitest";

import { coveredProducts, promoDiscount, promoRule } from "../modules/promos/promo-discount";

const promo = (over: Record<string, unknown> = {}) => promoRule({ type: "FIXED_AMOUNT", value: 300, productIds: [], bundle: null, flashSale: null, ...over } as never);
const line = (productId: string, amount: number, quantity = 1) => ({ productId, amount, quantity });

describe("what a code takes off, in the app and on the web store", () => {
  it("a code for one product leaves the rest of the basket at full price", () => {
    const rule = promo({ type: "PERCENTAGE", value: 50, productIds: ["a"] });
    expect(promoDiscount(rule, [line("a", 2000, 2), line("b", 9000)])).toEqual({ off: 1000, coveredAmount: 2000 });
    expect(() => promoDiscount(rule, [line("b", 9000)])).toThrow(/doesn't apply/);
  });

  it("a code with no product list covers the whole basket and never goes below zero", () => {
    expect(coveredProducts(promo())).toBeNull();
    expect(promoDiscount(promo({ value: 5000 }), [line("a", 1200)]).off).toBe(1200);
  });

  it("a flash sale cuts the price of each unit, of that product only", () => {
    const rule = promo({ flashSale: { productId: "a", isActive: true } });
    expect(promoDiscount(rule, [line("a", 3000, 3), line("b", 5000, 5)]).off).toBe(900);
  });

  it("a bundle price needs every item", () => {
    const rule = promo({ bundle: { name: "Box", isActive: true, items: [{ productId: "a" }, { productId: "b" }] } });
    expect(promoDiscount(rule, [line("a", 1000), line("b", 1500), line("c", 700)]).off).toBe(300);
    expect(() => promoDiscount(rule, [line("a", 1000), line("c", 700)])).toThrow(/every item in "Box"/);
  });

  it("a deal the seller has ended no longer works", () => {
    expect(() => promo({ flashSale: { productId: "a", isActive: false } })).toThrow(/ended/);
    expect(() => promo({ bundle: { name: "Box", isActive: false, items: [] } })).toThrow(/ended/);
  });
});
