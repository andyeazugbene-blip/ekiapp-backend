import { describe, expect, it } from "vitest";

import { tipChoices } from "../modules/home-cook/bookings.service";

describe("tip choices", () => {
  it("offers whole amounts near 10, 15 and 20 percent of what was paid", () => {
    expect(tipChoices(50_000)).toEqual([5000, 7500, 10_000]);
    expect(tipChoices(12_345)).toEqual([1200, 1900, 2500]);
  });

  it("still offers three different amounts on a small booking", () => {
    expect(tipChoices(400)).toEqual([100, 200, 500]);
  });

  it("never offers more than the most a tip can be", () => {
    for (const cents of tipChoices(10_000_000)) expect(cents).toBeLessThanOrEqual(50_000);
  });

  it("never repeats an amount", () => {
    for (const paid of [900, 1000, 1500, 10_000, 300_000, 400_000]) expect(new Set(tipChoices(paid)).size).toBe(tipChoices(paid).length);
  });
});
