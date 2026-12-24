/** The delivery time and note a seller sets are kept, and a page never promises a time nobody gave. */
import { describe, expect, it } from "vitest";

import { deliveryTimeText } from "../modules/delivery/delivery-time";
import { validateCreateDeliveryZoneInput, validateUpdateDeliveryZoneInput } from "../modules/delivery/delivery-zones.validation";

const zone = (estimatedDays: string | null, deliveryMethods: { minDays: number; maxDays: number }[] = []) => ({ estimatedDays, deliveryMethods });
const base = { name: "UK", country: "United Kingdom", baseFeeAmount: 300, feePerKgAmount: 100 };

describe("deliveryTimeText", () => {
  it("says nothing when the seller hasn't", () => {
    expect(deliveryTimeText([])).toBeNull();
    expect(deliveryTimeText([zone(null), zone(null)])).toBeNull();
  });

  it("covers every place the seller delivers to", () => {
    expect(deliveryTimeText([zone("1-2 days"), zone("5-7 days"), zone(null)])).toBe("1-7 days");
  });

  it("uses the delivery methods when no time is set", () => {
    expect(deliveryTimeText([zone(null, [{ minDays: 1, maxDays: 1 }])])).toBe("1 day");
    expect(deliveryTimeText([zone("3-5 days", [{ minDays: 1, maxDays: 9 }])])).toBe("3-5 days");
  });

  it("keeps words it can't read as a range", () => {
    expect(deliveryTimeText([zone("Every Friday")])).toBe("Every Friday");
  });
});

describe("saving a zone", () => {
  it("keeps the time and note", () => {
    expect(validateCreateDeliveryZoneInput({ ...base, estimatedDays: " 3-5 days ", notes: "Sent on Mondays" })).toMatchObject({ estimatedDays: "3-5 days", notes: "Sent on Mondays" });
  });

  it("leaves them alone when an older app doesn't send them", () => {
    expect(validateUpdateDeliveryZoneInput({ isActive: true })).toEqual({ isActive: true });
  });

  it("clears them when they're emptied", () => {
    expect(validateUpdateDeliveryZoneInput({ estimatedDays: null, notes: "  " })).toEqual({ estimatedDays: null, notes: null });
  });

  it("refuses text that is too long or not text", () => {
    expect(() => validateUpdateDeliveryZoneInput({ notes: "x".repeat(301) })).toThrow(/300/);
    expect(() => validateCreateDeliveryZoneInput({ ...base, estimatedDays: 5 })).toThrow(/Invalid/);
  });
});
