import { describe, expect, it } from "vitest";
import request from "supertest";
import { Prisma } from "@prisma/client";

import { app } from "../app";
import { lostRace } from "../lib/lost-race";
import { contactKeyOf, phoneKeyOf } from "../modules/growth/new-buyer-claims";
import { coveredBase, fullDiscount, placeOffer } from "../modules/growth/new-buyer-offer.service";
import { easterSunday, occasionStarts } from "../modules/growth/occasions";
import { isEmpty, seasonState } from "../modules/growth/seasons.service";

const known = (code: string, meta?: Record<string, unknown>) => new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "x", meta });
const terms = { kind: "PERCENT", percent: 20, fixedMinor: null, capMinor: 500, currency: "GBP" } as never;
const offer = (over = {}) => ({ terms, productIds: [] as string[], cookingDayId: null as string | null, minOrderMinor: 1500 as number | null, ...over });
const part = (minor: number, over = {}) => ({ lines: [{ productId: "a", totalMinor: minor }], cookingDayId: null, ...over }) as never;

describe("first-order offer", () => {
  it("treats one inbox and one phone as one person", () => {
    expect(contactKeyOf("Ada.O+shop@googlemail.com")).toBe(contactKeyOf("adao@gmail.com"));
    expect(contactKeyOf("ada.o@example.com")).not.toBe(contactKeyOf("adao@example.com"));
    expect(phoneKeyOf("+44 7700 900123")).toBe(phoneKeyOf("07700 900123"));
  });

  it("needs the minimum on the items it covers", () => {
    expect(coveredBase(offer(), part(1499))).toBe(0);
    expect(coveredBase(offer(), part(1500))).toBe(1500);
    expect(coveredBase(offer({ productIds: ["b"] }), part(5000))).toBe(0);
    expect(coveredBase(offer({ cookingDayId: "d1" }), part(5000, { cookingDayId: "d2" }))).toBe(0);
  });

  it("goes on one order only, where it takes off the most, and never past the cap", () => {
    expect(placeOffer(offer(), [part(2000), part(9000)], part(4000))).toEqual({ meal: 1, offMinor: 500, baseMinor: 9000 });
    expect(placeOffer(offer(), [], part(2000))).toEqual({ meal: null, offMinor: 400, baseMinor: 2000 });
    expect(placeOffer(offer(), [part(100)], null)).toBeNull();
    expect(fullDiscount({ kind: "PERCENT", percent: 20, fixedMinor: null, capMinor: 500 } as never)).toBe(500);
  });
});

describe("seasonal pages", () => {
  it("knows when Easter is", () => {
    expect([2025, 2026, 2027, 2028].map(easterSunday)).toEqual(["2025-04-20", "2026-04-05", "2027-03-28", "2028-04-16"]);
  });

  it("suggests the next date, soonest first, and says an Eid date is expected", () => {
    const starts = occasionStarts("2026-12-26");
    const date = (occasion: string) => starts.find((row) => row.occasion === occasion)?.date;
    expect(date("CHRISTMAS")).toBe("2027-12-25");
    expect(date("NEW_YEAR")).toBe("2027-01-01");
    expect(starts[0]!.occasion).toBe("NEW_YEAR");
    expect(starts.at(-1)!.occasion).toBe("CUSTOM");
    expect(starts.filter((row) => row.occasion.startsWith("EID")).every((row) => row.date && row.dateNote?.includes("moon"))).toBe(true);
    expect(occasionStarts("2026-12-25").find((row) => row.occasion === "CHRISTMAS")?.date).toBe("2026-12-25");
  });

  it("closes at the deadline", () => {
    const orderBy = new Date("2026-12-20T20:00:00Z");
    expect(seasonState({ status: "PUBLISHED", orderBy }, new Date("2026-12-20T19:59:00Z"))).toBe("OPEN");
    expect(seasonState({ status: "PUBLISHED", orderBy }, orderBy)).toBe("CLOSED");
    expect(seasonState({ status: "DRAFT", orderBy }, orderBy)).toBe("DRAFT");
    expect(isEmpty({ days: [], products: [], party: false })).toBe(true);
    expect(isEmpty({ days: [], products: [], party: true })).toBe(false);
  });
});

describe("two buyers at once", () => {
  it("sees a lost race in both forms, and nothing else", () => {
    expect(lostRace(known("P2034"))).toBe(true);
    expect(lostRace(known("P2010", { code: "40001" }))).toBe(true);
    expect(lostRace(known("P2010", { code: "42P01" }))).toBe(false);
    expect(lostRace(known("P2002"))).toBe(false);
    expect(lostRace(new Error("40001"))).toBe(false);
  });
});

describe("private link pages", () => {
  it.each(["/track/x", "/pay/x", "/booking/x", "/kitchen-sheets/x"])("%s can run its own script but send data nowhere else", async (path) => {
    const policy = String((await request(app).get(path)).headers["content-security-policy"]);
    expect(policy).toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("form-action 'self'");
    expect(policy).toContain("frame-ancestors 'self'");
  });

  it("keeps the strict policy on the API", async () => {
    const policy = String((await request(app).get("/api/nothing-here")).headers["content-security-policy"]);
    expect(policy).toContain("script-src 'self';");
  });
});
