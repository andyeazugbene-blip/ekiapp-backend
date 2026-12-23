import { describe, expect, it } from "vitest";

import { boxAfter, boxesBetween, chargeAt, chargeDay, dayInWeek, lastTryAt, menuFixedAt, skipBy, weekOf } from "../modules/home-cook/meal-box-dates";
import { hasNewAllergen } from "../modules/home-cook/meal-box-picks";
import type { PricedMealLine } from "../modules/home-cook/meal-basket.service";
import { planUrl, readPlanToken } from "../modules/home-cook/meal-plans.service";

const UK = "Europe/London";

describe("when a box comes", () => {
  it("counts weeks from the first box", () => {
    expect(boxAfter("2027-01-08", "WEEKLY", "2027-01-08")).toBe("2027-01-15");
    expect(boxAfter("2027-01-08", "WEEKLY", "2027-01-14")).toBe("2027-01-15");
    expect(boxAfter("2027-01-08", "TWO_WEEKLY", "2027-01-15")).toBe("2027-01-22");
    expect(boxAfter("2027-01-08", "WEEKLY", "2026-12-01")).toBe("2027-01-08");
  });
  it("keeps the same weekday of the month, and never a fifth one", () => {
    expect(boxAfter("2027-01-08", "MONTHLY", "2027-01-08")).toBe("2027-02-12");
    expect(boxAfter("2027-01-29", "MONTHLY", "2027-01-29")).toBe("2027-02-26");
    expect(boxAfter("2027-01-29", "MONTHLY", "2027-02-26")).toBe("2027-03-26");
    expect(boxAfter("2027-12-03", "MONTHLY", "2027-12-03")).toBe("2028-01-07");
  });
  it("lists every box between two days", () => {
    expect(boxesBetween("2027-01-08", "WEEKLY", "2027-01-09", "2027-01-29")).toEqual(["2027-01-15", "2027-01-22", "2027-01-29"]);
    expect(boxesBetween("2027-01-08", "WEEKLY", "2027-01-08", "2027-01-08")).toEqual(["2027-01-08"]);
    expect(boxesBetween("2027-01-08", "TWO_WEEKLY", "2027-01-09", "2027-01-20")).toEqual([]);
  });
  it("puts Sunday at the end of the week", () => {
    expect(weekOf("2027-01-10")).toBe("2027-01-04");
    expect(weekOf("2027-01-04")).toBe("2027-01-04");
    expect(dayInWeek("2027-01-04", 0)).toBe("2027-01-10");
    expect(dayInWeek("2027-01-04", 5)).toBe("2027-01-08");
  });
});

describe("the days before a box", () => {
  it("tells the buyer first, then closes, then charges, then stops trying", () => {
    const moments = [menuFixedAt, skipBy, chargeAt, lastTryAt].map((moment) => moment("2027-01-08", UK).toISOString());
    expect(moments).toEqual(["2027-01-05T18:00:00.000Z", "2027-01-06T18:00:00.000Z", "2027-01-07T06:00:00.000Z", "2027-01-07T18:00:00.000Z"]);
    expect(chargeDay("2027-01-01")).toBe("2026-12-31");
  });
  it("uses the kitchen's own clock, also after the clocks change", () => {
    expect(chargeAt("2027-07-09", UK).toISOString()).toBe("2027-07-08T05:00:00.000Z");
    expect(chargeAt("2027-01-08", "Africa/Lagos").toISOString()).toBe("2027-01-07T05:00:00.000Z");
  });
});

describe("a change after the buyer was told what is in the box", () => {
  const line = (allergens: string[], mayContain: string[] = []) => ({ snapshot: { allergens, mayContain } }) as unknown as PricedMealLine;
  it("stops the charge for a new allergen or a may-contain that became certain", () => {
    expect(hasNewAllergen([line(["Milk"])], [line(["Milk", "Fish"])])).toBe(true);
    expect(hasNewAllergen([line(["Milk"], ["Fish"])], [line(["Milk", "Fish"])])).toBe(true);
    expect(hasNewAllergen([line([])], [line([], ["Nuts"])])).toBe(true);
  });
  it("lets the same or fewer allergens through", () => {
    expect(hasNewAllergen([line(["Milk", "Fish"])], [line(["Milk"])])).toBe(false);
    expect(hasNewAllergen([line(["Milk"], ["Fish"])], [line(["Milk"], ["Fish"])])).toBe(false);
  });
});

describe("the private link of a meal box", () => {
  it("opens only that box", () => {
    const token = planUrl("p1").split("/").pop()!;
    expect(readPlanToken(token)).toBe("p1");
    expect(readPlanToken("p1")).toBeNull();
    expect(readPlanToken(`${Buffer.from("p2").toString("base64url")}.${token.split(".")[1]}`)).toBeNull();
  });
});
