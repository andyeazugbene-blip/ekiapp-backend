/** Cold parcels: which days they go, where to and what they cost. */
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { courierDates, isWholePostcode, OFF_MAINLAND, parcelFee, sendsTo, sitsOverSunday, waitsInDepot, type CourierTerms } from "../modules/home-cook/courier-rules";
import { HOME_COOK_COUNTRIES, parseFoodRules, startingRulesFor } from "../modules/home-cook/food-rules";
import { areaClosedText, areaRunsOn } from "../modules/home-cook/kitchen-calendar";
import { formatWeight } from "../modules/home-cook/weights";

const terms = (over: Partial<CourierTerms> = {}): CourierTerms => ({
  sendDays: [1, 2, 3, 4, 5], cutoffDays: 1, cutoffTime: "12:00", transitDays: 1, postcodes: [], notPostcodes: [], feeInCents: 995, perKgInCents: 0, packagingFeeInCents: 0, minOrderInCents: 0, maxGrams: 5000, ...over,
});
// Wednesday 6 January 2027, 10:00 in London.
const now = new Date("2027-01-06T10:00:00Z");
const datesOf = (over: Partial<CourierTerms> = {}, rules = new Map()) => courierDates(terms(over), rules, now, "Europe/London");

describe("sending days", () => {
  it("never leaves food in a depot over Sunday", () => {
    expect(sitsOverSunday(6, 1)).toBe(true);
    expect(sitsOverSunday(5, 2)).toBe(true);
    expect(sitsOverSunday(5, 1)).toBe(false);
    expect(sitsOverSunday(0, 1)).toBe(true);
    expect(sitsOverSunday(4, 2)).toBe(false);
    for (const entry of datesOf({ sendDays: [0, 1, 2, 3, 4, 5, 6], transitDays: 2 })) expect([0, 5, 6]).not.toContain(new Date(entry.date).getUTCDay());
  });

  it("closes each day at its order-by time", () => {
    expect(datesOf()[0]).toMatchObject({ date: "2027-01-07", arriveOn: "2027-01-08", orderBy: new Date("2027-01-06T12:00:00Z") });
    expect(datesOf({ cutoffTime: "09:00" })[0].date).toBe("2027-01-08");
    expect(datesOf({ cutoffDays: 0 })[0].date).toBe("2027-01-06");
  });

  it("keeps food off the road on Christmas and New Year", () => {
    expect(waitsInDepot("2026-12-24", 1)).toBe(true);
    expect(waitsInDepot("2026-12-23", 1)).toBe(false);
    expect(waitsInDepot("2026-12-31", 1)).toBe(true);
  });

  it("skips a day the kitchen closed", () => {
    expect(datesOf({}, new Map([["2027-01-07", { closed: true, dailyPortions: null }]]))[0].date).toBe("2027-01-08");
  });
});

describe("price and places", () => {
  it("counts every kilogram that was started, after the first", () => {
    const byWeight = { feeInCents: 995, perKgInCents: 150, packagingFeeInCents: 200 };
    expect([1, 1000, 1001, 2000, 2001].map((grams) => parcelFee(byWeight, grams))).toEqual([1195, 1195, 1345, 1345, 1495]);
  });

  it("leaves out islands and other places the cook doesn't send to", () => {
    const mainland = { postcodes: [], notPostcodes: OFF_MAINLAND.GB };
    expect(sendsTo(mainland, "SE15 4QN", "GB")).toBe(true);
    for (const code of ["BT1 5GS", "JE2 3QA", "PO30 1UD", "ZE1 0LL"]) expect(sendsTo(mainland, code, "GB")).toBe(false);
    expect(sendsTo(mainland, "PO3 5LZ", "GB")).toBe(true);
    expect(sendsTo({ postcodes: ["SE15"], notPostcodes: [] }, "SW1A 1AA", "GB")).toBe(false);
  });

  it("asks for the whole postcode, so an unfinished one can't slip past the list", () => {
    expect(isWholePostcode("PO3", "GB")).toBe(false);
    expect(isWholePostcode("po30 1ud", "GB")).toBe(true);
  });
});

describe("where it is allowed", () => {
  it("starts closed in countries that need a legal check, and stays closed for rules saved before", () => {
    const open = HOME_COOK_COUNTRIES.filter((country) => startingRulesFor(country.code).rules.mealCourier).map((country) => country.code);
    expect(open).toContain("GB");
    for (const code of ["US", "CA", "AU"]) expect(open).not.toContain(code);
    const { mealCourier: _new, ...older } = startingRulesFor("GB").rules;
    expect(parseFoodRules(older).mealCourier).toBe(false);
  });
});

describe("local delivery areas", () => {
  const area = { weekdays: [5, 6, 0], orderByTime: "12:00" };
  it("runs only on its days, and stops same-day orders at the cut-off", () => {
    expect(areaRunsOn(area, "2027-01-08", now, "Europe/London")).toBe(true);
    expect(areaRunsOn(area, "2027-01-07", now, "Europe/London")).toBe(false);
    expect(areaRunsOn({ weekdays: [], orderByTime: "12:00" }, "2027-01-06", now, "Europe/London")).toBe(true);
    expect(areaRunsOn({ weekdays: [], orderByTime: "09:00" }, "2027-01-06", now, "Europe/London")).toBe(false);
    expect(areaClosedText([area], "2027-01-07", now, "Europe/London", "en-GB")).toMatch(/Fri/);
  });
});

it("writes weights in the country's own unit", () => {
  expect(formatWeight(1500, "KG")).toMatch(/1\.5 ?kg/);
  expect(formatWeight(1500, "LB")).toMatch(/3\.3 ?lb/);
});
