/** Home Cook: labels, preparation totals, agreed prices and private codes. */
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { markAllergens, prepTotals, readSheetToken, type PrepOrder } from "../modules/home-cook/kitchen-prep.service";
import { readManualPayToken, shareAgreedPrice } from "../modules/home-cook/manual-orders.service";
import type { PricedMealLine } from "../modules/home-cook/meal-basket.service";
import { readOrderTrackToken } from "../modules/public-stores/order-track-link";
import { shortCode, signId } from "../shared/utils/signed-id";

const line = (over: Partial<PrepOrder["lines"][number]>): PrepOrder["lines"][number] => ({
  productId: "jollof", title: "Jollof", quantity: 1, portions: 1, size: "Medium", choices: [], allergens: [], mayContain: [], ingredients: null, prepacked: false, storage: null, useBy: null, note: null, ...over,
});
const order = (id: string, lines: PrepOrder["lines"]): PrepOrder => ({ id, kind: "EKI", number: id, buyer: "Ada", from: "12:00", to: "14:00", fulfilment: "COLLECTION", address: null, status: "TO_DO", notes: null, lines });
const goat = [{ group: "Protein", label: "Goat" }];
const fish = [{ group: "Protein", label: "Fish" }];

describe("allergens on a label", () => {
  it("prints each allergen in bold where it appears", () => {
    const { parts, missing } = markAllergens("Rice, Butter (Milk), stockfish, pepper", ["Milk", "Fish"]);
    expect(parts.filter((part) => part.bold).map((part) => part.text)).toEqual(["Butter", "Milk", "stockfish"]);
    expect(parts.map((part) => part.text).join("")).toBe("Rice, Butter (Milk), stockfish, pepper");
    expect(missing).toEqual([]);
  });

  it("names an allergen the ingredients never mention", () => {
    expect(markAllergens("Rice, tomato", ["Milk"]).missing).toEqual(["Milk"]);
  });

  it("does not mistake part of a word for an allergen", () => {
    expect(markAllergens("Eggplant, buttermilkweed", ["Eggs", "Milk"]).missing).toEqual(["Eggs", "Milk"]);
  });
});

describe("preparation totals", () => {
  it("adds sizes and choices across orders", () => {
    const [meal] = prepTotals([order("1", [line({ quantity: 2, size: "Large", choices: goat })]), order("2", [line({ quantity: 1, choices: fish, note: "No pepper" }), line({ quantity: 3, size: "Large", choices: goat })])]);
    expect(meal.quantity).toBe(6);
    expect(meal.sizes).toEqual([{ label: "Large", quantity: 5 }, { label: "Medium", quantity: 1 }]);
    expect(meal.choices).toEqual([{ group: "Protein", options: [{ label: "Goat", quantity: 5 }, { label: "Fish", quantity: 1 }] }]);
    expect(meal.notes).toEqual([{ number: "2", buyer: "Ada", note: "No pepper" }]);
  });
});

describe("an agreed price", () => {
  const priced = (totalInCents: number, quantity = 1) => ({ totalInCents, quantity, unitInCents: totalInCents / quantity }) as PricedMealLine;

  it("always adds up to the exact amount", () => {
    for (const agreed of [0, 1, 999, 1000, 3001, 12345]) {
      const lines = shareAgreedPrice([priced(1000), priced(1000), priced(333, 3)], agreed);
      expect(lines.reduce((sum, entry) => sum + entry.totalInCents, 0)).toBe(agreed);
      expect(lines.every((entry) => entry.totalInCents >= 0)).toBe(true);
    }
  });
});

describe("private codes and links", () => {
  it("gives every order its own steady 4-number code", () => {
    expect(shortCode("handover", "order-1")).toMatch(/^\d{4}$/);
    expect(shortCode("handover", "order-1")).toBe(shortCode("handover", "order-1"));
    expect(new Set(Array.from({ length: 200 }, (_, index) => shortCode("handover", `order-${index}`))).size).toBeGreaterThan(180);
  });

  it("never lets one kind of link open another", () => {
    const track = signId("order-track", "x");
    const pay = signId("manual-order-pay", "x");
    expect(readOrderTrackToken(track)).toBe("x");
    expect(readManualPayToken(pay)).toBe("x");
    expect(readManualPayToken(track)).toBeNull();
    expect(readOrderTrackToken(pay)).toBeNull();
    expect(readManualPayToken(`${pay}a`)).toBeNull();
  });

  it("ends a kitchen sheet link on time", () => {
    expect(readSheetToken(signId("kitchen-sheets", `v1|2026-12-24|${Date.now() + 1000}`))).toEqual({ vendorId: "v1", date: "2026-12-24" });
    expect(readSheetToken(signId("kitchen-sheets", `v1|2026-12-24|${Date.now() - 1}`))).toBeNull();
    expect(readSheetToken("v1|2026-12-24|9999999999999")).toBeNull();
  });
});
