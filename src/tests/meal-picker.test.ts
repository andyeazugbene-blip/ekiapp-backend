import { describe, expect, it } from "vitest";

import { asPick, pickData, PICKER_SCRIPT, renderPickItem, type PickSource } from "../modules/public-stores/meal-picker";

const size = (id: string, priceInCents: number, available = true) => ({ id, label: id, priceInCents, portions: 1, available });
const meal = (over: Partial<PickSource> = {}): PickSource => ({ id: "m1", title: "Egusi", image: null, sizes: [size("s", 900), size("l", 1500)], groups: [], allergens: ["Fish"], mayContain: [], left: null, ...over });
const money = (cents: number) => `£${(cents / 100).toFixed(2)}`;

describe("the food picker two pages share", () => {
  it("shows the lowest price a buyer can really get", () => {
    expect(asPick(meal({ sizes: [size("s", 900, false), size("l", 1500)] }))).toMatchObject({ from: 1500, simple: true, soldOut: false });
    expect(asPick(meal())).toMatchObject({ from: 900, simple: false });
  });

  it("is sold out at none left or with no size on sale, but not when there is no limit", () => {
    expect(asPick(meal({ left: 0 })).soldOut).toBe(true);
    expect(asPick(meal({ sizes: [size("s", 900, false)] })).soldOut).toBe(true);
    expect(asPick(meal({ left: null })).soldOut).toBe(false);
  });

  it("never offers a button for food that can't be bought, and escapes names", () => {
    const html = renderPickItem(asPick(meal({ title: "<b>Egusi</b>", left: 0 })), 0, true, money);
    expect(html).toContain("Sold out");
    expect(html).not.toContain("data-add");
    expect(html).not.toContain("<b>Egusi</b>");
    expect(renderPickItem(asPick(meal()), 0, false, money)).not.toContain("data-add");
  });

  it("sends the script what it needs and nothing about the kitchen", () => {
    expect(Object.keys(pickData(asPick(meal())))).toEqual(["id", "title", "sizes", "groups", "left", "soldOut", "simple"]);
  });

  it("is a script a browser can read", () => {
    expect(() => new Function(PICKER_SCRIPT)).not.toThrow();
  });
});
