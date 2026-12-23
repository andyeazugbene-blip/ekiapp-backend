/** Recipe maths: units, waste, choices, packs and what the shopping list asks for. */
import { describe, expect, it } from "vitest";

import { amountText, listingPack, toBase, type KitchenUnit } from "../modules/home-cook/kitchen-units";
import { costOf, needOf, parseRecipe, type RecipeLine } from "../modules/home-cook/recipes.service";
import { buyOf, mergeNeeds, portionsOrdered } from "../modules/home-cook/shopping-lists.service";

const line = (over: Partial<RecipeLine>): RecipeLine => ({ id: "l1", kind: "INGREDIENT", name: "Rice", amount: 500, unit: "g", loss: 0, optionId: null, productId: null, packAmount: null, packUnit: null, packPrice: null, ...over });
const need = (recipeLine: RecipeLine, portions: number, batch = 5, options = new Map<string, number>()) => needOf({ portions: batch, lines: [recipeLine] }, portions, options)[0]?.need ?? 0;

describe("how much a day needs", () => {
  it("follows the handbook example: 10 portions at 500 g for five is 1 kg", () => {
    expect(amountText(need(line({}), 10), "kg")).toBe("1 kg");
  });
  it("adds what is lost in peeling", () => {
    expect(need(line({ amount: 750, loss: 25 }), 5)).toBe(toBase(1, "kg"));
  });
  it("counts an ingredient for one choice only when buyers picked it", () => {
    expect(need(line({ optionId: "goat" }), 10, 5, new Map([["goat", 5]]))).toBe(toBase(500, "g"));
    expect(needOf({ portions: 5, lines: [line({ optionId: "fish" })] }, 10, new Map([["goat", 5]]))).toEqual([]);
  });
  it("adds portions up by meal and by choice, and leaves ready-made meals out", () => {
    const orders = [{ lines: [{ productId: "m", portions: 4, optionIds: ["goat"] }, { productId: "ready", portions: 0, optionIds: [] }] }, { lines: [{ productId: "m", portions: 2, optionIds: ["fish"] }] }];
    const count = portionsOrdered(orders).get("m")!;
    expect([count.all, count.byOption.get("goat"), count.byOption.get("fish")]).toEqual([6, 4, 2]);
    expect(portionsOrdered(orders).has("ready")).toBe(false);
  });
});

describe("one list for several meals", () => {
  const packs = () => ({ base: toBase(1, "kg"), unit: "kg" as KitchenUnit, minor: 200 });
  it("adds the same ingredient up, whatever the capitals or the weight unit", () => {
    const [row, ...rest] = mergeNeeds([{ mealTitle: "Jollof", line: line({}), need: toBase(500, "g") }, { mealTitle: "Fried rice", line: line({ name: " RICE ", unit: "kg" }), need: toBase(1, "kg") }], [], packs);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ need: toBase(1.5, "kg"), unit: "kg", meals: ["Jollof", "Fried rice"], have: null });
  });
  it("never adds a weight to a number of pieces", () => {
    expect(mergeNeeds([{ mealTitle: "A", line: line({ name: "Onion" }), need: 1 }, { mealTitle: "A", line: line({ name: "Onion", unit: "piece" }), need: 1 }], [], () => null)).toHaveLength(2);
  });
  it("keeps the cook's answers, and what was bought for an order since cancelled", () => {
    const before = mergeNeeds([{ mealTitle: "A", line: line({}), need: 1000 }, { mealTitle: "A", line: line({ name: "Goat" }), need: 1000 }], [], () => null).map((row) => ({ ...row, have: 5, got: 7, paid: 300 }));
    const after = mergeNeeds([{ mealTitle: "A", line: line({}), need: 2000 }], before, () => null);
    expect(after.find((row) => row.name === "Rice")).toMatchObject({ need: 2000, have: 5, got: 7 });
    expect(after.find((row) => row.name === "Goat")).toMatchObject({ need: 0, got: 7, paid: 300 });
  });
});

describe("what to buy", () => {
  const pack = { base: toBase(1, "kg"), unit: "kg" as KitchenUnit, minor: 250 };
  it("takes off what the cook has, then rounds up to whole packs", () => {
    expect(buyOf({ need: toBase(2.6, "kg"), have: toBase(500, "g"), pack, unit: "kg" })).toMatchObject({ short: toBase(2.1, "kg"), packs: 3, minor: 750 });
  });
  it("buys nothing when there is enough", () => {
    expect(buyOf({ need: 1000, have: 5000, pack, unit: "g" })).toMatchObject({ short: 0, packs: 0, minor: 0 });
  });
  it("says so when a pack is counted another way, and never guesses", () => {
    expect(buyOf({ need: 1000, have: null, pack: { ...pack, unit: "litre" }, unit: "g" })).toMatchObject({ packs: null, minor: null, unitsDiffer: true });
  });
  it("reads pack sizes from listings, except in the seller's own words", () => {
    expect(listingPack({ weightGrams: 5000, weightUnit: "kg" })).toEqual({ base: toBase(5, "kg"), unit: "kg" });
    expect(listingPack({ weightGrams: 2, weightUnit: "litre" })).toEqual({ base: toBase(2, "litre"), unit: "litre" });
    expect(listingPack({ weightGrams: 3, weightUnit: "paint bucket" })).toBeNull();
  });
});

describe("cost of a portion", () => {
  it("adds what is known, splits choices out, and names what has no price", () => {
    const lines = [line({ packAmount: 1, packUnit: "kg", packPrice: 200 }), line({ id: "2", name: "Goat", amount: 1, unit: "kg", optionId: "goat", packAmount: 1, packUnit: "kg", packPrice: 1000 }), line({ id: "3", name: "Salt" })];
    expect(costOf({ portions: 5, lines }, [], new Map([["goat", "Goat"]]))).toEqual({ perPortionMinor: 20, choices: [{ label: "Goat", minor: 200 }], missing: ["Salt"] });
  });
  it("shows no cost at all when nothing has a price", () => {
    expect(costOf({ portions: 5, lines: [line({})] }, [], new Map()).perPortionMinor).toBeNull();
  });
});

describe("saving a recipe", () => {
  const base = { portions: 5, lines: [{ name: "Rice", amount: 500, unit: "g" }] };
  it("refuses another seller's listing, a removed choice and an empty recipe", () => {
    expect(() => parseRecipe({ ...base, lines: [{ ...base.lines[0], productId: "theirs" }] }, [], ["mine"])).toThrow(/your own/);
    expect(() => parseRecipe({ ...base, lines: [{ ...base.lines[0], optionId: "gone" }] }, ["goat"], [])).toThrow(/isn't on this meal/);
    expect(() => parseRecipe({ ...base, lines: [{ ...base.lines[0], kind: "PACKAGING" }] }, [], [])).toThrow(/at least one ingredient/);
  });
  it.each([0, -1, Number.NaN, "5"])("refuses the amount %s", (amount) => {
    expect(() => parseRecipe({ ...base, lines: [{ ...base.lines[0], amount }] }, [], [])).toThrow(/Amount of Rice/);
  });
});
