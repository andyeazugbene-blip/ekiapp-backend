import { beforeEach, describe, expect, it, vi } from "vitest";

const zones: Record<string, unknown>[] = [];
let minimumFee = false;
vi.mock("../lib/prisma", () => ({
  prisma: {
    deliveryZone: {
      findFirst: vi.fn(async ({ where }: { where: { vendorId: string | null; isActive?: boolean; OR: { country: { equals: string } }[] } }) =>
        zones.find((zone) => zone.vendorId === where.vendorId && (where.isActive === undefined || zone.isActive === where.isActive)
          && where.OR.some((row) => row.country.equals.toLowerCase() === String(zone.country).toLowerCase())) ?? null),
      findMany: vi.fn(async () => zones.filter((zone) => zone.vendorId === "shop" || (zone.vendorId === null && zone.isActive))),
    },
  },
}));
vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn: vi.fn(async () => minimumFee) } }));

import { deliveryCharge, deliveryCountryNames } from "../modules/delivery/delivery-charge";

const zone = (country: string, vendorId: string | null, extra = {}) => zones.push({ id: `${country}-${vendorId}`, country, vendorId, isActive: true, currency: "GBP", baseFeeAmount: 500, feePerKgAmount: 200, maxWeightGrams: null, ...extra });
const ask = (country: string, weightGrams = 1500, currency = "GBP") => deliveryCharge({ vendorId: "shop", country, weightGrams, currency });

describe("one delivery price for the app and the website", () => {
  beforeEach(() => { zones.length = 0; minimumFee = false; });

  it("finds the same country however it is written", async () => {
    zone("United Kingdom", null);
    for (const name of ["UK", "gb", "England", " united kingdom ", "Northern Ireland"]) expect(await ask(name)).toMatchObject({ ok: true, feeMinor: 900 });
    zone("Australia", null, { currency: "AUD" });
    expect(await ask("AU", 1000, "AUD")).toMatchObject({ ok: true, feeMinor: 700 });
  });

  it("never falls back to the shared price for a country the store switched off", async () => {
    zone("United Kingdom", null);
    zone("United Kingdom", "shop", { isActive: false });
    expect(await ask("UK")).toEqual({ ok: false, reason: "VENDOR_ZONE_INACTIVE" });
  });

  it("converts a zone priced in another currency", async () => {
    zone("United Kingdom", null);
    expect(await ask("UK", 1500, "EUR")).toMatchObject({ ok: true, feeMinor: 1053 });
  });

  it("follows the Admin switch for a minimum fee, and the zone's weight limit", async () => {
    zone("United Kingdom", null, { maxWeightGrams: 5000 });
    minimumFee = true;
    expect(await ask("UK", 1500)).toMatchObject({ feeMinor: 500 });
    expect(await ask("UK", 4000)).toMatchObject({ feeMinor: 800 });
    expect(await ask("UK", 5001)).toEqual({ ok: false, reason: "OVER_MAX_WEIGHT" });
  });

  it("offers each country once, without the ones switched off", async () => {
    zone("UK", "shop"); zone("United Kingdom", null); zone("France", null); zone("France", "shop", { isActive: false }); zone("Canada", null); zone("Ghana", null);
    expect(await deliveryCountryNames("shop")).toEqual(["Canada", "Ghana", "United Kingdom"]);
  });
});
