import type { DeliveryZone } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { countryNamesForMarketCode, resolveMarketCode } from "../../shared/currency";
import { findGlobalDeliveryZone, resolveVendorDeliveryZone, type VendorEligibilityReason } from "../../shared/delivery-eligibility";
import { getFxRate, normalizeMoneyMinor } from "../../shared/fx-normalizer";
import { calculateDeliveryFee } from "../../shared/pricing";
import { launchSettingsService } from "../admin/launch-settings.service";

export type DeliveryCharge =
  | { ok: true; zone: DeliveryZone; feeMinor: number }
  | { ok: false; reason: VendorEligibilityReason };

/**
 * What one store charges to deliver a basket, in the store's own currency.
 * The app's price check, the app's payment and the website all use this, so a
 * buyer is never shown one delivery price and charged another.
 */
export async function deliveryCharge(input: {
  vendorId: string;
  country: string;
  weightGrams: number;
  /** The store's currency. A zone priced in another one is converted. */
  currency: string;
  /** Leave out to look up the shared zone for the country. */
  globalZone?: DeliveryZone | null;
}): Promise<DeliveryCharge> {
  const globalZone = input.globalZone === undefined ? await findGlobalDeliveryZone(input.country) : input.globalZone;
  const { zone, reason } = await resolveVendorDeliveryZone(input.vendorId, input.country, globalZone);
  if (!zone) return { ok: false, reason: reason ?? "NO_COVERAGE" };
  if (zone.maxWeightGrams && input.weightGrams > zone.maxWeightGrams) return { ok: false, reason: "OVER_MAX_WEIGHT" };
  const fee = calculateDeliveryFee({
    baseFeeAmount: zone.baseFeeAmount,
    feePerKgAmount: zone.feePerKgAmount,
    totalWeightGrams: input.weightGrams,
    minimumFeeFormula: await launchSettingsService.isOn("SHIPPING_MINIMUM_FEE_FORMULA"),
  });
  const same = zone.currency.toLowerCase() === input.currency.toLowerCase();
  return { ok: true, zone, feeMinor: same ? fee : normalizeMoneyMinor(fee, zone.currency, input.currency, getFxRate(zone.currency, input.currency)) };
}

/** Every country this store can deliver foodstuffs to: its own zones, plus Eki's shared ones it hasn't switched off. */
export async function deliveryCountryNames(vendorId: string): Promise<string[]> {
  const zones = await prisma.deliveryZone.findMany({
    where: { OR: [{ vendorId }, { vendorId: null, isActive: true }] },
    select: { country: true, vendorId: true, isActive: true },
  });
  const key = (country: string) => resolveMarketCode(country) ?? country.trim().toLowerCase();
  const own = zones.filter((zone) => zone.vendorId && zone.country?.trim());
  const on = new Set(own.filter((zone) => zone.isActive).map((zone) => key(zone.country)));
  const off = new Set(own.map((zone) => key(zone.country)).filter((country) => !on.has(country)));
  const names = new Map<string, string>();
  for (const zone of [...own.filter((row) => row.isActive), ...zones.filter((row) => !row.vendorId && row.country?.trim())]) {
    const code = key(zone.country);
    if (!off.has(code) && !names.has(code)) names.set(code, resolveMarketCode(zone.country) ? countryNamesForMarketCode(code)[0] : zone.country.trim());
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}
