/**
 * Stage 8 part 3: the app welcome offer, loyalty rewards and early access.
 * Pure parts only; the journeys cover checkout, stamps and the store pages.
 */
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { mealLineCharges, type CostedMealGroup } from "../modules/home-cook/meal-orders";
import { maskEmail } from "../modules/growth/app-welcome.service";
import { cookieFrom } from "../modules/growth/early-access.service";
import { describeDiscount, discountOn, termsOf } from "../modules/growth/seller-discounts";
import { APP_PASS_JS } from "../modules/public-stores/page-widgets";

const percent = (value: number, cap: number | null = null) => ({ kind: "PERCENT" as const, percent: value, fixedMinor: null, capMinor: cap });

describe("discountOn", () => {
  it("takes a percentage, rounded to the nearest minor unit", () => {
    expect(discountOn(percent(10), 2999)).toBe(300);
    expect(discountOn(percent(15), 1000)).toBe(150);
  });
  it("respects the cap", () => {
    expect(discountOn(percent(20, 500), 4000)).toBe(500);
    expect(discountOn(percent(20, 500), 1000)).toBe(200);
  });
  it("never takes more than the amount, and never goes negative", () => {
    expect(discountOn({ kind: "FIXED", percent: null, fixedMinor: 800, capMinor: null }, 500)).toBe(500);
    expect(discountOn(percent(10), -50)).toBe(0);
    expect(discountOn({ kind: "FIXED", percent: null, fixedMinor: null, capMinor: null }, 500)).toBe(0);
  });
});

describe("describeDiscount and termsOf", () => {
  it("states the offer in the store's currency", () => {
    expect(describeDiscount(percent(10, 500), "GBP")).toBe("10% off, up to £5");
    expect(describeDiscount({ kind: "FIXED", percent: null, fixedMinor: 350, capMinor: null }, "EUR")).toBe("€3.50 off");
  });
  it("drops fields that don't belong to the kind", () => {
    expect(termsOf({ kind: "FIXED", percent: 10, fixedMinor: 300, capMinor: 500 })).toEqual({ kind: "FIXED", percent: null, fixedMinor: 300, capMinor: null });
    expect(termsOf({ kind: "ODD", percent: 10, fixedMinor: 300, capMinor: 500 })).toEqual({ kind: "PERCENT", percent: 10, fixedMinor: null, capMinor: 500 });
  });
});

describe("mealLineCharges", () => {
  const group = (off: number, totals: number[]) => ({ sellerDiscountInCents: off, lines: totals.map((totalInCents) => ({ totalInCents })) }) as unknown as CostedMealGroup;
  it("spreads the discount and adds up exactly", () => {
    const charges = mealLineCharges(group(150, [1000, 500, 333]));
    expect(charges.reduce((sum, value) => sum + value, 0)).toBe(1833 - 150);
    expect(charges.every((value) => value >= 0)).toBe(true);
  });
  it("can take a whole line to zero but never below", () => {
    expect(mealLineCharges(group(600, [500, 200]))).toEqual([71, 29]);
    expect(mealLineCharges(group(700, [500, 200]))).toEqual([0, 0]);
  });
  it("leaves lines alone with no discount", () => {
    expect(mealLineCharges(group(0, [400, 300]))).toEqual([400, 300]);
  });
});

describe("maskEmail and cookieFrom", () => {
  it("shows only the first letter and the domain", () => {
    expect(maskEmail("ada@example.test")).toBe("a•••@example.test");
  });
  it("reads one cookie and ignores look-alikes", () => {
    expect(cookieFrom("a=1; eki_early=abc.def; eki_early_x=2", "eki_early")).toBe("abc.def");
    expect(cookieFrom("eki_earlyx=1", "eki_early")).toBeNull();
    expect(cookieFrom(undefined, "eki_early")).toBeNull();
    expect(cookieFrom("eki_early=%E0%A4%A", "eki_early")).toBeNull();
  });
});

describe("APP_PASS_JS", () => {
  const runWith = (hash: string) => {
    const store = new Map<string, string>();
    const page = {
      location: { hash, pathname: "/store/mama", search: "" },
      history: { replaceState: (_s: unknown, _t: string, url: string) => { page.replaced = url; } },
      sessionStorage: { setItem: (key: string, value: string) => store.set(key, value), getItem: (key: string) => store.get(key) ?? null },
      document: { getElementById: () => null },
      replaced: "",
    };
    const pass = runInNewContext(`${APP_PASS_JS}; ekiAppPass();`, page) as string;
    return { pass, replaced: page.replaced };
  };
  it("keeps the pass and takes it out of the address bar", () => {
    expect(runWith("#app=abcdefghij.klmnop")).toEqual({ pass: "abcdefghij.klmnop", replaced: "/store/mama" });
  });
  it("keeps another anchor the link had", () => {
    expect(runWith("#meals&app=abcdefghij.klmnop")).toEqual({ pass: "abcdefghij.klmnop", replaced: "/store/mama#meals" });
  });
  it("ignores anything that isn't a pass", () => {
    expect(runWith("#app=<script>").pass).toBe("");
    expect(runWith("#meals").pass).toBe("");
  });
});
