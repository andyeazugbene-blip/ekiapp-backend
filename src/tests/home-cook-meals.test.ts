/** Home Cook: prices, choices, dates and what is left. */
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { ALLERGEN_LISTS } from "../modules/home-cook/food-rules";
import { addDays, coversPostcode, emptyUse, momentOf, openDates, parseWindows, tightest, left, weekdayOf, type ScheduleInput } from "../modules/home-cook/kitchen-calendar";
import { fromPrice, parseChoices, priceSelection } from "../modules/home-cook/meal-options";
import { parseMealLines } from "../modules/home-cook/meal-basket.service";
import { missingToPublish } from "../modules/home-cook/meals.service";

const KEYS = ALLERGEN_LISTS.UK_EU_14.items;
const raw = {
  sizes: [{ id: "m", label: "Medium", priceInCents: 1200, portions: 1 }, { id: "l", label: "Large", priceInCents: 2000, portions: 2 }],
  groups: [
    { id: "pro", name: "Protein", kind: "PROTEIN", min: 1, max: 1, options: [{ id: "chicken", label: "Chicken", priceInCents: 0 }, { id: "fish", label: "Fish", priceInCents: 300, priceBySize: { l: 500, gone: 1 }, allergens: ["Fish"] }, { id: "goat", label: "Goat", priceInCents: 400, available: false }] },
    { id: "side", name: "Extras", kind: "SIDE", min: 0, max: 2, options: [{ id: "plantain", label: "Plantain", priceInCents: 250, portions: 1, notWith: ["yam"] }, { id: "yam", label: "Yam", priceInCents: 200 }, { id: "egg", label: "Egg", priceInCents: 100, allergens: ["Eggs"] }] },
  ],
};
const choices = parseChoices(raw, KEYS);
const price = (sizeId: string, optionIds: string[]) => priceSelection("Jollof rice", choices, { sizeId, optionIds });

describe("meal choices", () => {
  it("adds the size, the options and prices that differ by size", () => {
    expect(price("m", ["fish"])).toMatchObject({ unitInCents: 1500, portions: 1, optionAllergens: ["Fish"] });
    expect(price("l", ["fish", "plantain"])).toMatchObject({ unitInCents: 2750, portions: 3 });
    expect(fromPrice(choices.sizes)).toBe(1200);
    expect(choices.groups[0].options[1].priceBySize).toEqual({ l: 500 });
  });

  it("refuses anything the menu doesn't offer", () => {
    expect(() => price("xl", ["chicken"])).toThrow("Choose a size");
    expect(() => price("m", [])).toThrow("Protein: choose one");
    expect(() => price("m", ["chicken", "fish"])).toThrow("choose up to 1");
    expect(() => price("m", ["goat"])).toThrow("Goat is sold out");
    expect(() => price("m", ["chicken", "made-up"])).toThrow("have changed");
    expect(() => price("m", ["chicken", "chicken"])).toThrow();
    expect(() => price("m", ["chicken", "yam", "plantain"])).toThrow("can't be ordered together");
  });

  it("refuses broken menus", () => {
    const size = raw.sizes[0];
    for (const bad of [
      { sizes: [] }, { sizes: [{ ...size, priceInCents: 0 }] }, { sizes: [{ ...size, priceInCents: -5 }] }, { sizes: [{ ...size, priceInCents: 12.5 }] },
      { sizes: [size, { ...size, id: "z" }] }, { sizes: [size, { ...size, label: "Other" }] },
      { sizes: [size], groups: [{ name: "Protein", options: [] }] },
      { sizes: [size], groups: [{ name: "Protein", min: 2, max: 1, options: [{ label: "A" }, { label: "B" }] }] },
      { sizes: [size], groups: [{ name: "Protein", options: [{ label: "A", priceInCents: -1 }] }] },
      { sizes: [size], groups: [{ name: "Protein", options: [{ label: "A", allergens: ["Dust"] }] }] },
    ]) expect(() => parseChoices(bad, KEYS)).toThrow();
  });
});

describe("kitchen calendar", () => {
  const monday = new Date("2026-12-21T09:00:00Z");
  const schedule: ScheduleInput = { weekdays: [3, 5], windows: parseWindows([{ from: "16:00", to: "18:00", maxOrders: 2 }, { from: "12:00", to: "14:00" }]), noticeHours: 48, horizonDays: 14, dailyPortions: 10, paused: false };
  const open = (over: Partial<ScheduleInput> = {}, rules = new Map(), use = new Map(), now = monday) => openDates({ schedule: { ...schedule, ...over }, rules, use, now, timeZone: "Europe/London" });

  it("knows local time through clock changes", () => {
    expect(momentOf("2026-12-24", "12:00", "Europe/London").toISOString()).toBe("2026-12-24T12:00:00.000Z");
    expect(momentOf("2026-07-01", "12:00", "Europe/London").toISOString()).toBe("2026-07-01T11:00:00.000Z");
    expect(momentOf("2026-03-29", "12:00", "Europe/London").toISOString()).toBe("2026-03-29T11:00:00.000Z");
    expect(momentOf("2026-11-01", "09:00", "America/Chicago").toISOString()).toBe("2026-11-01T15:00:00.000Z");
    expect(momentOf("2027-01-02", "08:00", "Australia/Sydney").toISOString()).toBe("2027-01-01T21:00:00.000Z");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(weekdayOf("2026-12-23")).toBe(3);
  });

  it("offers only working days with enough notice", () => {
    expect(open().map((day) => day.date)).toEqual(["2026-12-23", "2026-12-25", "2026-12-30", "2027-01-01"]);
    // 48 hours before 12:00 on Wednesday has passed; the 16:00 time is still fine.
    expect(open({}, new Map(), new Map(), new Date("2026-12-21T13:00:00Z"))[0]).toMatchObject({ date: "2026-12-23", windows: [{ from: "16:00", to: "18:00" }] });
    expect(open({ paused: true })).toEqual([]);
    expect(open({ windows: [] })).toEqual([]);
  });

  it("honours days off, a day's own limit, full days and full times", () => {
    const rules = new Map([["2026-12-23", { closed: true, dailyPortions: null }], ["2026-12-25", { closed: false, dailyPortions: 3 }]]);
    const use = new Map([["2026-12-25", { ...emptyUse(), portions: 2 }], ["2026-12-30", { ...emptyUse(), portions: 10 }], ["2027-01-01", { ...emptyUse(), byWindow: { "16:00": 2 } }]]);
    expect(open({}, rules, use)).toEqual([
      { date: "2026-12-25", portionsLeft: 1, windows: [{ from: "12:00", to: "14:00" }, { from: "16:00", to: "18:00" }] },
      { date: "2027-01-01", portionsLeft: 10, windows: [{ from: "12:00", to: "14:00" }] },
    ]);
  });

  it("takes the tightest limit, and no limit means no limit", () => {
    expect(tightest(null, 5, 3)).toBe(3);
    expect(tightest(null, null)).toBeNull();
    expect(left(4, 9)).toBe(0);
    expect(left(null, 9)).toBeNull();
  });

  it("refuses times that overlap or run backwards", () => {
    expect(() => parseWindows([{ from: "12:00", to: "14:00" }, { from: "13:00", to: "15:00" }])).toThrow("overlap");
    expect(() => parseWindows([{ from: "12:00", to: "11:00" }])).toThrow("after the start");
    expect(() => parseWindows([{ from: "25:00", to: "26:00" }])).toThrow();
  });

  it("matches delivery areas without confusing LS1 and LS11", () => {
    expect(coversPostcode("LS1", "LS1 1AA", "GB")).toBe(true);
    expect(coversPostcode("LS1", "LS11 5AA", "GB")).toBe(false);
    expect(coversPostcode("LS", "ls115aa", "GB")).toBe(true);
    expect(coversPostcode("L", "LS1 1AA", "GB")).toBe(false);
    expect(coversPostcode("LS1 1", "LS1 1AA", "GB")).toBe(true);
    expect(coversPostcode("LS1 1", "LS1 2AA", "GB")).toBe(false);
    expect(coversPostcode("LS11", "LS1 1AA", "GB")).toBe(false);
    expect(coversPostcode("ls11aa", "LS1 1AA", "GB")).toBe(true);
    expect(coversPostcode("SW1A", "SW1A 1AA", "GB")).toBe(true);
    expect(coversPostcode("SW1", "SW1A 1AA", "GB")).toBe(true);
    expect(coversPostcode("SW1", "SW11 1AA", "GB")).toBe(false);
    expect(coversPostcode("LS1", "LS1", "GB")).toBe(true);
    expect(coversPostcode("77002", "77002-1234", "US")).toBe(true);
    expect(coversPostcode("M5V", "m5v 2t6", "CA")).toBe(true);
    expect(coversPostcode("77002", "", "US")).toBe(false);
  });
});

describe("basket input and publishing", () => {
  const line = { mealId: "p", sizeId: "m", optionIds: ["chicken"], quantity: 1, date: "2026-12-23", from: "12:00", fulfilment: "COLLECTION" };
  it("reads a basket and drops any price the browser sends", () => {
    expect(parseMealLines([{ ...line, unitInCents: 1, note: "  no pepper " }])[0]).toEqual({ ...line, note: "no pepper", cookingDayId: null, pointId: null, group: null });
    expect(parseMealLines(undefined)).toEqual([]);
  });
  it("refuses odd quantities, dates and ways to get the food", () => {
    for (const bad of [{ quantity: 0 }, { quantity: -1 }, { quantity: 1.5 }, { quantity: "2" }, { date: "2026-02-30" }, { from: "noon" }, { fulfilment: "TELEPORT" }, { note: "x".repeat(301) }]) {
      expect(() => parseMealLines([{ ...line, ...bad }])).toThrow();
    }
  });
  it("keeps a meal off sale until it is complete", () => {
    const ready = { soldBy: ["READY_MADE" as const], allergensCheckedAt: new Date(), prepacked: true, ingredients: "Rice", storage: "CHILLED" as never, useBy: new Date("2026-12-25") };
    expect(missingToPublish(ready, ["https://x/a.jpg"], "2026-12-21")).toEqual([]);
    expect(missingToPublish(ready, ["https://x/a.jpg"], "2026-12-26")).toEqual(["The use-by date has passed"]);
    expect(missingToPublish({ ...ready, soldBy: [], allergensCheckedAt: null, ingredients: null }, [], "2026-12-21")).toHaveLength(4);
  });
});
