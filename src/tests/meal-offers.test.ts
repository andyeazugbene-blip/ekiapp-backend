import { describe, expect, it } from "vitest";

import { describeMealOffer, mealRule, placeMealOffer, type MealOfferRule } from "../modules/home-cook/meal-offers";

const money = (minor: number) => `£${(minor / 100).toFixed(2)}`;
const rule = (over: Partial<MealOfferRule>): MealOfferRule => ({ kind: "PERCENT", value: 10, productIds: [], minOrderMinor: null, minMeals: null, ...over });
const line = (productId: string, totalInCents: number, quantity = 1) => ({ productId, totalInCents, quantity });
type Group = Parameters<typeof placeMealOffer>[1][number];
const group = (lines: Group["lines"], over: Partial<Group> = {}): Group => ({ fulfilment: "COLLECTION", groupOrder: null, subtotalInCents: lines.reduce((sum, row) => sum + row.totalInCents, 0), deliveryFeeInCents: 0, lines, ...over });

describe("offers on meals", () => {
  it("leaves foodstuff codes alone", () => {
    expect(mealRule({ mealKind: null, value: 10, productIds: [], minOrderAmount: null })).toBeNull();
    expect(mealRule({ value: 10, productIds: [], minOrderAmount: null })).toBeNull();
  });
  it("goes on the one order where it takes off the most", () => {
    expect(placeMealOffer(rule({}), [group([line("a", 1000)]), group([line("b", 3000)])], money).placed).toEqual({ meal: 1, offMinor: 300, delivery: false });
  });
  it("covers only the chosen meals", () => {
    expect(placeMealOffer(rule({ productIds: ["a"], value: 50 }), [group([line("a", 1000), line("b", 3000)])], money).placed?.offMinor).toBe(500);
    expect(placeMealOffer(rule({ productIds: ["z"] }), [group([line("a", 1000)])], money)).toEqual({ placed: null, why: "This offer doesn't cover the meals in your order." });
  });
  it("needs every meal of a bundle in the same order", () => {
    const bundle = rule({ kind: "BUNDLE", value: 300, productIds: ["soup", "swallow"] });
    expect(placeMealOffer(bundle, [group([line("soup", 1200)]), group([line("swallow", 400)])], money).placed).toBeNull();
    expect(placeMealOffer(bundle, [group([line("soup", 1200), line("swallow", 400)])], money).placed?.offMinor).toBe(300);
  });
  it("counts meals for buy more, save more, and says how many are missing", () => {
    const more = rule({ kind: "MORE", minMeals: 3 });
    expect(placeMealOffer(more, [group([line("a", 1000, 2)])], money).why).toBe("Add 1 more meal to get this offer.");
    expect(placeMealOffer(more, [group([line("a", 2000, 2), line("b", 1000)])], money).placed?.offMinor).toBe(300);
  });
  it("gives free delivery only on the kitchen's own delivery", () => {
    const free = rule({ kind: "DELIVERY", value: 0 });
    expect(placeMealOffer(free, [group([line("a", 1000)], { fulfilment: "LOCAL_DELIVERY", deliveryFeeInCents: 350 })], money).placed).toEqual({ meal: 0, offMinor: 350, delivery: true });
    expect(placeMealOffer(free, [group([line("a", 1000)], { fulfilment: "COURIER", deliveryFeeInCents: 700 })], money).placed).toBeNull();
    expect(placeMealOffer(free, [group([line("a", 1000)])], money).placed).toBeNull();
  });
  it("respects the minimum spend and never goes below zero", () => {
    expect(placeMealOffer(rule({ kind: "AMOUNT", value: 500, minOrderMinor: 2000 }), [group([line("a", 1500)])], money).why).toContain("£20.00");
    expect(placeMealOffer(rule({ kind: "AMOUNT", value: 5000 }), [group([line("a", 1500)])], money).placed?.offMinor).toBe(1500);
  });
  it("says what it is in plain words", () => {
    expect(describeMealOffer(rule({ kind: "MORE", minMeals: 3 }), money)).toBe("10% off 3 meals or more");
    expect(describeMealOffer(rule({ kind: "BUNDLE", value: 300 }), money)).toBe("£3.00 off when bought together");
  });
});
