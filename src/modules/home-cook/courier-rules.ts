import type { KitchenCourier } from "@prisma/client";

import { addDays, coversPostcode, momentOf, weekdayOf, type DateRule } from "./kitchen-calendar";
import { localDay } from "./home-cook-eligibility";

/** When a cold parcel can go, where to and for how much. No database here, so every rule can be tested alone. */
export const PACKAGING = ["INSULATED_BOX", "ICE_PACKS", "FROZEN_SOLID"] as const;
export const LONGEST_TRANSIT_DAYS = 2;
const HORIZON_DAYS = 30;

export type CourierTerms = Pick<KitchenCourier, "sendDays" | "cutoffDays" | "cutoffTime" | "transitDays" | "postcodes" | "notPostcodes" | "feeInCents" | "perKgInCents" | "packagingFeeInCents" | "minOrderInCents" | "maxGrams">;
export interface CourierDate { date: string; arriveOn: string; orderBy: Date }

/** Parcels aren't collected or moved on Sundays, so food would sit in a depot. */
export function sitsOverSunday(sendWeekday: number, transitDays: number): boolean {
  return Array.from({ length: transitDays + 1 }, (_, index) => (sendWeekday + index) % 7).includes(0);
}

/** Days when couriers don't collect or deliver in any of our countries. A cook closes other public holidays in their calendar. */
const NO_COURIER = ["12-25", "12-26", "01-01"];

/** True when food sent on this date would wait in a depot over a Sunday or a holiday. */
export function waitsInDepot(date: string, transitDays: number): boolean {
  return sitsOverSunday(weekdayOf(date), transitDays) || Array.from({ length: transitDays + 1 }, (_, index) => addDays(date, index).slice(5)).some((day) => NO_COURIER.includes(day));
}

/** Sending days still open, with the day each parcel arrives. */
export function courierDates(terms: CourierTerms, rules: Map<string, DateRule>, now: Date, timeZone: string): CourierDate[] {
  const today = localDay(now, timeZone);
  const dates: CourierDate[] = [];
  for (let offset = 0; offset <= HORIZON_DAYS; offset += 1) {
    const date = addDays(today, offset);
    if (rules.get(date)?.closed || !terms.sendDays.includes(weekdayOf(date)) || waitsInDepot(date, terms.transitDays)) continue;
    // A closed day also means nobody is there to answer when a parcel goes wrong.
    if (rules.get(addDays(date, terms.transitDays))?.closed) continue;
    const orderBy = momentOf(addDays(date, -terms.cutoffDays), terms.cutoffTime, timeZone);
    if (orderBy > now) dates.push({ date, arriveOn: addDays(date, terms.transitDays), orderBy });
  }
  return dates;
}

/** The first kilogram is in the fixed price; every kilogram started after that adds the extra price. */
export function parcelFee(terms: Pick<CourierTerms, "feeInCents" | "perKgInCents" | "packagingFeeInCents">, grams: number): number {
  return terms.feeInCents + terms.packagingFeeInCents + Math.max(0, Math.ceil(grams / 1000) - 1) * terms.perKgInCents;
}

const UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/;
/** An unfinished code can't be checked against places the cook doesn't send to. */
export function isWholePostcode(postcode: string, countryCode: string): boolean {
  const code = postcode.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return countryCode === "GB" ? UK_POSTCODE.test(code) : code.length >= 3;
}

export function sendsTo(terms: Pick<CourierTerms, "postcodes" | "notPostcodes">, postcode: string, countryCode: string): boolean {
  const covers = (code: string) => coversPostcode(code, postcode, countryCode);
  return (terms.postcodes.length === 0 || terms.postcodes.some(covers)) && !terms.notPostcodes.some(covers);
}

/** Places outside the UK mainland, where next-day parcels usually take longer. The cook can change this list. */
export const OFF_MAINLAND: Record<string, string[]> = {
  GB: ["BT", "GY", "HS", "IM", "IV", "JE", "KW", "PH", "ZE", "PO30", "PO31", "PO32", "PO33", "PO34", "PO35", "PO36", "PO37", "PO38", "PO39", "PO40", "PO41", "TR21", "TR22", "TR23", "TR24", "TR25"],
};
