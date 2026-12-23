import { describe, expect, it } from "vitest";

import { assertNoBreak, awayWords, isAway } from "../modules/vendors/store-break";

const since = new Date("2027-01-01T10:00:00Z");
const back = new Date("2027-01-05T00:00:00Z");

describe("a seller's break", () => {
  it("runs until the day the store opens again, then ends by itself", () => {
    expect(isAway({ awaySince: since, awayUntil: back }, new Date("2027-01-04T23:59:59Z"))).toBe(true);
    expect(isAway({ awaySince: since, awayUntil: back }, back)).toBe(false);
  });

  it("without a day it runs until the seller ends it", () => {
    expect(isAway({ awaySince: since, awayUntil: null }, new Date("2030-01-01T00:00:00Z"))).toBe(true);
    expect(isAway({ awaySince: null, awayUntil: back }, since)).toBe(false);
    expect(isAway(null)).toBe(false);
  });

  it("tells buyers when the store is back", () => {
    expect(awayWords({ storeName: "Mama T", awaySince: since, awayUntil: back }, since)).toBe("Mama T is taking a break and opens again on Tuesday 5 January.");
    expect(awayWords({ storeName: "Mama T" }, since)).toBeNull();
  });

  it("refuses an order as soon as one seller in it is on a break", async () => {
    const client = (rows: object[]) => ({ vendor: { findMany: async () => rows } }) as never;
    await expect(assertNoBreak(["a", "b"], client([{ storeName: "A" }, { storeName: "B", awaySince: since, awayUntil: null }]))).rejects.toMatchObject({ statusCode: 409, code: "STORE_ON_BREAK" });
    await expect(assertNoBreak(["a"], client([{ storeName: "A", awaySince: null, awayUntil: null }]))).resolves.toBeUndefined();
  });
});
