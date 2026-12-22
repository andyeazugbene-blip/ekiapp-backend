/** Home Cook: country food rules and the paid-order decision. */
import type { HomeCookMethod, MarketFoodRule } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { LAUNCH_MARKET_COUNTRIES } from "../shared/currency";
import { ALLERGEN_LISTS, HOME_COOK_COUNTRIES, HOME_COOK_METHODS, parseFoodRules, requirePlace, startingRulesFor } from "../modules/home-cook/food-rules";
import { blockersFor, checksFor, daysLeft, firstTradingDay, holdsUpKitchen, type EligibilityInput } from "../modules/home-cook/home-cook-eligibility";
import { expiryStage } from "../modules/home-cook/expiring-checks";
import { resolveFromRows } from "../modules/home-cook/market-food-rules.service";

const row = (over: Partial<MarketFoodRule>): MarketFoodRule =>
  ({ id: "r1", countryCode: "GB", regionCode: "", version: 1, status: "APPROVED", rules: startingRulesFor("GB").rules, ordersOpen: true, effectiveFrom: new Date("2026-01-01"), ...over }) as MarketFoodRule;

describe("starting food rules", () => {
  it("every starting rule passes the same validation as an admin's edit", () => {
    for (const country of HOME_COOK_COUNTRIES) {
      expect(parseFoodRules(startingRulesFor(country.code).rules)).toEqual(startingRulesFor(country.code).rules);
      for (const region of country.regions) {
        const { rules } = startingRulesFor(country.code, region.code);
        expect(parseFoodRules(rules)).toEqual(rules);
      }
    }
  });

  it("uses each country's own words, units, allergens and tax display", () => {
    expect(startingRulesFor("US").rules).toMatchObject({ allergenList: "US_9", units: { volume: "QT" }, tax: { display: "ADDED_AT_CHECKOUT" }, words: { collection: "Pickup", postcode: "ZIP code" } });
    expect(startingRulesFor("GB").rules).toMatchObject({ allergenList: "UK_EU_14", tax: { display: "INCLUDED" }, words: { collection: "Collection" } });
    expect(startingRulesFor("AU").rules.allergenList).toBe("FSANZ");
    expect(ALLERGEN_LISTS.UK_EU_14.items).toHaveLength(14);
    expect(ALLERGEN_LISTS.US_9.items).toHaveLength(9);
  });

  it("only the UK has the 28-day wait", () => {
    const fixed = HOME_COOK_COUNTRIES.filter((country) => startingRulesFor(country.code).rules.waiting.kind === "FIXED_DAYS").map((country) => country.code);
    expect(fixed).toEqual(["GB"]);
  });

  it("a country nobody reviewed has no made-up registration question", () => {
    expect(startingRulesFor("NG")).toMatchObject({ known: false, rules: { registrationQuestion: null, waiting: { kind: "NOT_SET" } } });
  });

  it("every country has a real time zone, and Australia did not join Community Buy", () => {
    for (const country of HOME_COOK_COUNTRIES) {
      expect(country.timeZone).not.toBe("UTC");
      for (const zone of [country.timeZone, ...country.regions.map((region) => region.timeZone)]) expect(() => new Intl.DateTimeFormat("en", { timeZone: zone })).not.toThrow();
    }
    expect(LAUNCH_MARKET_COUNTRIES.some((country) => country.code === "AU")).toBe(false);
    expect(HOME_COOK_COUNTRIES.find((country) => country.code === "US")!.regions).toHaveLength(51);
  });

  it("asks for the region only where rules differ inside the country", () => {
    expect(() => requirePlace("US", "")).toThrow("state");
    expect(() => requirePlace("US", "ZZ")).toThrow();
    expect(requirePlace("FR", undefined).region).toBeNull();
    expect(() => requirePlace("XX", "")).toThrow("country");
  });

  it.each([
    ["a script link", { guidanceUrl: "javascript:alert(1)" }],
    ["a link that breaks out of its attribute", { guidanceUrl: 'https://a.b/"onclick="x' }],
    ["no waiting days", { waiting: { kind: "FIXED_DAYS", days: null } }],
    ["a made-up method rule", { fromHome: { COOKING_DAY: "MAYBE" } }],
    ["required training without a name", { training: { label: null, required: true } }],
  ])("refuses %s", (_name, change) => {
    expect(() => parseFoodRules({ ...startingRulesFor("GB").rules, ...change })).toThrow();
  });
});

describe("which version applies", () => {
  it("starting values never open paid orders", () => {
    expect(resolveFromRows("GB", "ENG", [])).toMatchObject({ reviewed: false, ordersOpen: false, ruleId: null });
  });
  it("the newest approved version that has started wins", () => {
    const rows = [row({}), row({ id: "r2", version: 2 }), row({ id: "r3", version: 3, effectiveFrom: new Date("2999-01-01") }), row({ id: "r4", version: 4, status: "DRAFT" })];
    expect(resolveFromRows("GB", "ENG", rows).ruleId).toBe("r2");
  });
  it("a region's own version beats the country's", () => {
    expect(resolveFromRows("GB", "SCT", [row({}), row({ id: "sct", regionCode: "SCT", ordersOpen: false })])).toMatchObject({ ruleId: "sct", ordersOpen: false });
  });
  it("a US-wide review can't open a state", () => {
    const us = row({ countryCode: "US", rules: startingRulesFor("US").rules as never });
    expect(resolveFromRows("US", "TX", [us])).toMatchObject({ reviewed: false, ordersOpen: false });
    expect(resolveFromRows("US", "TX", [us, row({ id: "tx", countryCode: "US", regionCode: "TX", rules: startingRulesFor("US").rules as never })])).toMatchObject({ reviewed: true, ordersOpen: true });
    expect(resolveFromRows("US", "CA", [us]).rules.registrationQuestion).toContain("MEHKO");
  });
});

describe("can this kitchen take a paid order", () => {
  const profile = { premisesType: "HOME", methods: ["COOKING_DAY" as const, "PRIVATE_CHEF" as const], timeZone: "Europe/London", buyerFacingAddress: "1 High St", kitchenDeclaredAt: new Date(), allergenDeclaredAt: new Date() };
  const registered = { key: "FOOD_REGISTRATION", status: "APPROVED" as const, effectiveOn: new Date("2026-11-01T00:00:00Z"), expiresOn: null };
  const ok = (over: Partial<EligibilityInput> = {}): EligibilityInput => ({
    featureOn: true, sellerActive: true, categoryStatus: "APPROVED", identityOk: true,
    place: resolveFromRows("GB", "ENG", [row({})]), profile, checks: [registered], now: new Date("2026-12-21T12:00:00Z"), ...over,
  });
  const codes = (input: EligibilityInput, method: (typeof HOME_COOK_METHODS)[number] = "COOKING_DAY") => blockersFor(method, input).map((blocker) => blocker.code);

  it("yes when everything is in place", () => expect(codes(ok())).toEqual([]));

  it.each([
    ["the switch is off", { featureOn: false }, "HOME_COOK_OFF"],
    ["the store is paused", { sellerActive: false }, "SELLER_PAUSED"],
    ["the kitchen is still in review", { categoryStatus: "IN_REVIEW" as const }, "NOT_APPROVED"],
    ["an admin paused the kitchen", { categoryStatus: "PAUSED" as const }, "NOT_APPROVED"],
    ["the ID check is required and missing", { identityOk: false }, "IDENTITY_NOT_VERIFIED"],
    ["local rules are not reviewed", { place: resolveFromRows("GB", "ENG", []) }, "RULES_NOT_REVIEWED"],
    ["orders are closed there", { place: resolveFromRows("GB", "ENG", [row({ ordersOpen: false })]) }, "ORDERS_CLOSED_HERE"],
    ["registration is missing", { checks: [] }, "CHECK_MISSING"],
    ["registration is only sent", { checks: [{ ...registered, status: "SUBMITTED" as const }] }, "CHECK_MISSING"],
    ["the permit expired yesterday", { checks: [{ ...registered, expiresOn: new Date("2026-12-20T00:00:00Z") }] }, "CHECK_EXPIRED"],
    ["the statements are not ticked", { profile: { ...profile, allergenDeclaredAt: null } }, "DECLARATION_MISSING"],
    ["there is no address for buyers", { profile: { ...profile, buyerFacingAddress: null } }, "BUYER_ADDRESS_MISSING"],
  ])("no when %s", (_name, change, code) => expect(codes(ok(change))).toContain(code));

  it("no for a method the seller didn't choose", () => expect(codes(ok(), "PARTY_ORDER")).toEqual(["METHOD_NOT_CHOSEN"]));

  it("a permit is still good on its last day", () => {
    expect(codes(ok({ checks: [{ ...registered, expiresOn: new Date("2026-12-21T00:00:00Z") }] }))).toEqual([]);
  });

  it("the UK wait ends on day 28 where the cook lives, not in UTC", () => {
    const checks = [{ ...registered, effectiveOn: new Date("2026-12-01T00:00:00Z") }];
    expect(blockersFor("COOKING_DAY", ok({ checks }))[0]).toMatchObject({ code: "WAITING_PERIOD", availableFrom: "2026-12-29" });
    expect(codes(ok({ checks, now: new Date("2026-12-29T00:30:00Z") }))).toEqual([]);
    const sydney = { ...profile, timeZone: "Australia/Sydney" };
    expect(codes(ok({ checks, profile: sydney, now: new Date("2026-12-28T14:00:00Z") }))).toEqual([]);
  });

  it("no other country inherits the UK wait", () => {
    const place = resolveFromRows("IE", "", [row({ countryCode: "IE", rules: startingRulesFor("IE").rules as never })]);
    expect(codes(ok({ place, checks: [{ ...registered, effectiveOn: new Date("2026-12-21T00:00:00Z") }] }))).toEqual([]);
    expect(firstTradingDay(place.rules, undefined)).toBeNull();
  });

  it("a ban on home kitchens blocks home, not a permitted kitchen", () => {
    const uk = startingRulesFor("GB").rules;
    const place = resolveFromRows("GB", "ENG", [row({ rules: { ...uk, fromHome: { ...uk.fromHome, COOKING_DAY: "NOT_ALLOWED" } } as never })]);
    expect(codes(ok({ place }))).toEqual(["NOT_ALLOWED_FROM_HOME"]);
    expect(codes(ok({ place }), "PRIVATE_CHEF")).not.toContain("NOT_ALLOWED_FROM_HOME");
    const shared = { ...profile, premisesType: "PERMITTED_KITCHEN" };
    expect(codes(ok({ place, profile: shared }))).toEqual(["CHECK_MISSING"]);
    expect(codes(ok({ place, profile: shared, checks: [registered, { key: "KITCHEN_PERMIT", status: "APPROVED", effectiveOn: null, expiresOn: null }] }))).toEqual([]);
  });

  it("chef checks appear only for chefs and block only chefs", () => {
    const rules = { ...startingRulesFor("GB").rules, serviceInsurance: false, chefEvidence: "Right to work" };
    expect(checksFor(rules, { premisesType: "HOME", methods: ["COOKING_DAY"] }).map((check) => check.key)).not.toContain("CHEF_SERVICE");
    const place = resolveFromRows("GB", "ENG", [row({ rules: rules as never })]);
    expect(codes(ok({ place }))).toEqual([]);
    expect(codes(ok({ place }), "PRIVATE_CHEF")).toEqual(["CHECK_MISSING"]);
  });

  it("chefs and hosts need cover that is still running, and meals never wait for it", () => {
    const both = { ...profile, methods: ["COOKING_DAY", "PRIVATE_CHEF", "DINING_EXPERIENCE"] as HomeCookMethod[] };
    const insured = (expiresOn: string) => [registered, { key: "SERVICE_INSURANCE", status: "APPROVED" as const, effectiveOn: null, expiresOn: new Date(expiresOn) }];
    expect(codes(ok({ profile: both }), "DINING_EXPERIENCE")).toEqual(["CHECK_MISSING"]);
    expect(codes(ok({ profile: both }), "COOKING_DAY")).toEqual([]);
    expect(codes(ok({ profile: both, checks: insured("2099-01-01") }), "PRIVATE_CHEF")).toEqual([]);
    expect(codes(ok({ profile: both, checks: insured("2020-01-01") }), "PRIVATE_CHEF")).toEqual(["CHECK_EXPIRED"]);
    expect(codes(ok({ profile: both, checks: insured("2020-01-01") }), "COOKING_DAY")).toEqual([]);
    const insurance = checksFor(startingRulesFor("GB").rules, both).find((check) => check.key === "SERVICE_INSURANCE")!;
    expect(insurance).toMatchObject({ required: true, needsExpiry: true });
    expect(holdsUpKitchen(insurance, both.methods)).toBe(false);
    expect(holdsUpKitchen(insurance, ["PRIVATE_CHEF"])).toBe(true);
  });

  it("rules saved before the insurance choice existed ask for it, and an admin can turn it off", () => {
    const { serviceInsurance: _gone, ...older } = startingRulesFor("GB").rules;
    expect(parseFoodRules(older).serviceInsurance).toBe(true);
    expect(parseFoodRules({ ...older, serviceInsurance: false }).serviceInsurance).toBe(false);
  });

  it("warns at 30 days, 7 days and once it ran out, counted where the cook lives", () => {
    expect([31, 30, 8, 7, 0, -1].map(expiryStage)).toEqual([null, 30, 30, 7, 7, 0]);
    const lateInSydney = new Date("2027-01-31T14:00:00Z");
    expect(daysLeft(new Date("2027-01-31"), "Australia/Sydney", lateInSydney)).toBe(-1);
    expect(daysLeft(new Date("2027-01-31"), "Europe/London", lateInSydney)).toBe(0);
  });

  it("optional training never blocks", () => {
    expect(checksFor(startingRulesFor("GB").rules, profile).find((check) => check.key === "FOOD_TRAINING")).toMatchObject({ required: false });
    expect(codes(ok())).toEqual([]);
  });
});
