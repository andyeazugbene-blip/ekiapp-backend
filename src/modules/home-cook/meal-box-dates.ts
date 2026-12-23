import type { MealBoxFrequency } from "@prisma/client";

import { addDays, momentOf, weekdayOf } from "./kitchen-calendar";

/** When a regular meal box is planned, charged and handed over. No database here, so every rule can be tested alone. */

const EVENING = "18:00";
const MORNING = "06:00";

/** The menu is fixed and the buyer is told what is in the box. A full day before the last moment to skip it. */
export const menuFixedAt = (date: string, timeZone: string): Date => momentOf(addDays(date, -3), EVENING, timeZone);
/** The last moment to skip or change a box. */
export const skipBy = (date: string, timeZone: string): Date => momentOf(addDays(date, -2), EVENING, timeZone);
/** The card is charged the day before the box. */
export const chargeDay = (date: string): string => addDays(date, -1);
export const chargeAt = (date: string, timeZone: string): Date => momentOf(chargeDay(date), MORNING, timeZone);
/** A new card added before this still gets the box. After it, the cook leaves that box out. */
export const lastTryAt = (date: string, timeZone: string): Date => momentOf(chargeDay(date), EVENING, timeZone);

/** Menus are set for a week, Monday to Sunday, whichever day each buyer gets their box. */
export const weekOf = (date: string): string => addDays(date, -((weekdayOf(date) + 6) % 7));
export const dayInWeek = (week: string, weekday: number): string => addDays(week, (weekday + 6) % 7);

/** The first Friday, the second Friday and so on. A fifth one becomes the fourth, which every month has. */
export function monthlyDate(first: string, monthsLater: number): string {
  const day = Number(first.slice(8));
  const nth = Math.min(4, Math.ceil(day / 7));
  const start = new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)) - 1 + monthsLater, 1)).toISOString().slice(0, 10);
  const firstOne = addDays(start, (weekdayOf(first) - weekdayOf(start) + 7) % 7);
  return addDays(firstOne, (nth - 1) * 7);
}

/** The next box after a day, counted from the buyer's first one. */
export function boxAfter(first: string, frequency: MealBoxFrequency, after: string): string {
  if (first > after) return first;
  if (frequency === "MONTHLY") {
    for (let months = 1; ; months += 1) {
      const date = monthlyDate(first, months);
      if (date > after) return date;
    }
  }
  const step = frequency === "WEEKLY" ? 7 : 14;
  const passed = Math.round((Date.parse(after) - Date.parse(first)) / 86_400_000);
  return addDays(first, (Math.floor(passed / step) + 1) * step);
}

export function boxesBetween(first: string, frequency: MealBoxFrequency, from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = boxAfter(first, frequency, addDays(from, -1)); date <= to; date = boxAfter(first, frequency, date)) dates.push(date);
  return dates;
}

export const EVERY: Record<MealBoxFrequency, string> = { WEEKLY: "every week", TWO_WEEKLY: "every 2 weeks", MONTHLY: "every month" };
