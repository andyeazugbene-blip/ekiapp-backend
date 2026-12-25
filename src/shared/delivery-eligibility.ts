import type { DeliveryZone } from "@prisma/client";

import { prisma } from "../lib/prisma";
import { countryNamesForMarketCode, resolveMarketCode } from "./currency";

export type VendorEligibilityReason = "VENDOR_ZONE_INACTIVE" | "NO_COVERAGE" | "OVER_MAX_WEIGHT";

export interface VendorEligibilityResult {
  vendorId: string;
  eligible: boolean;
  /** The zone whose fee should be used for this vendor. Null when ineligible. */
  zone: DeliveryZone | null;
  reason?: VendorEligibilityReason;
}

/**
 * The shared, admin-managed zone for a country (vendorId: null) — Eki's
 * default delivery coverage that every vendor inherits unless they've
 * configured their own zone for that country. Must filter vendorId: null
 * explicitly; a plain `findFirst({ country })` could otherwise return an
 * arbitrary vendor's own zone as the "global" fallback for every OTHER
 * vendor in the cart.
 */
export async function findGlobalDeliveryZone(country: string): Promise<DeliveryZone | null> {
  return findZone(country, (OR) => prisma.deliveryZone.findFirst({ where: { vendorId: null, OR, isActive: true } }));
}

/**
 * Every spelling of the same country, so "GB", "UK" and "United Kingdom"
 * all find a zone saved as "United Kingdom". Accounts made from a country
 * code (Admin's demo accounts store "GB") and the app's "UK" default used
 * to match nothing, and every item showed as undeliverable.
 */
export function countrySpellings(country: string): string[] {
  const trimmed = country.trim();
  const code = resolveMarketCode(trimmed);
  // These aren't Community Buy markets, so the table above leaves them out.
  const other = [["Australia", "AU"], ["Nigeria", "NG"], ["Ghana", "GH"]].find((pair) => pair.some((name) => name.toLowerCase() === trimmed.toLowerCase()));
  const names = code ? [code, ...countryNamesForMarketCode(code)] : other ?? [];
  return [...new Set([trimmed, ...names].filter(Boolean))];
}

/** Sellers deliver to the UK, the US, Canada or "Europe" as a whole. Null when a country isn't part of that Europe. */
export function deliveryRegion(country: string): "Europe" | null {
  const code = resolveMarketCode(country);
  return code && !["GB", "US", "CA"].includes(code) ? "Europe" : null;
}

const named = (name: string) => ({ country: { equals: name, mode: "insensitive" as const } });

/** A zone for the country itself wins. Otherwise a French buyer is covered by the seller's "Europe" zone. */
async function findZone(country: string, find: (names: ReturnType<typeof named>[]) => Promise<DeliveryZone | null>): Promise<DeliveryZone | null> {
  const region = deliveryRegion(country);
  return (await find(countrySpellings(country).map(named))) ?? (region ? await find([named(region)]) : null);
}

/**
 * Resolves one vendor's delivery eligibility/zone for a country,
 * independently of every other vendor in the cart.
 *
 * - No zone of their own for this country → inherits the global zone
 *   (Eki's default coverage). Eligible if a global zone exists.
 * - A zone of their own for this country, active → use it (their own rate
 *   overrides the global one). Always eligible.
 * - A zone of their own for this country, explicitly deactivated (the
 *   "Active" toggle on the vendor's delivery-zone screen) → the vendor has
 *   explicitly opted out of delivering to this country. Ineligible — this
 *   does NOT fall back to the global zone, otherwise a vendor would have no
 *   way to actually stop shipping somewhere.
 */
export async function resolveVendorDeliveryZone(
  vendorId: string,
  country: string,
  globalZone: DeliveryZone | null,
): Promise<VendorEligibilityResult> {
  const vendorZone = await findZone(country, (OR) => prisma.deliveryZone.findFirst({ where: { vendorId, OR } }));

  if (vendorZone) {
    if (!vendorZone.isActive) {
      return { vendorId, eligible: false, zone: null, reason: "VENDOR_ZONE_INACTIVE" };
    }
    return { vendorId, eligible: true, zone: vendorZone };
  }

  if (globalZone) {
    return { vendorId, eligible: true, zone: globalZone };
  }

  return { vendorId, eligible: false, zone: null, reason: "NO_COVERAGE" };
}
