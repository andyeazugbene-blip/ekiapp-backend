import { AppError } from "../../shared/errors/app-error";
import { asList, asObject, clockText, optionalWholeNumber } from "./input";
import { localDay } from "./home-cook-eligibility";

/** Dates, collection times and what is left on a day. No database here, so every rule can be tested alone. */
export interface TimeWindow { from: string; to: string; maxOrders: number | null }

/** "18:00", as a clock in the kitchen shows it. */
export const clockAt = (moment: Date, timeZone: string): string => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(moment);
export const addDays = (day: string, count: number): string => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
};
export const weekdayOf = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();
export const dayToDate = (day: string): Date => new Date(`${day}T00:00:00Z`);
export const dateToDay = (date: Date): string => date.toISOString().slice(0, 10);

/** The moment a clock in the kitchen's time zone shows this day and time. */
export function momentOf(day: string, clock: string, timeZone: string): Date {
  const wanted = Date.parse(`${day}T${clock}:00Z`);
  const shownAt = (utc: number): number => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        .formatToParts(new Date(utc)).map((part) => [part.type, part.value]),
    );
    return Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`);
  };
  // Two passes settle the days when the clocks change.
  let utc = wanted;
  for (let pass = 0; pass < 2; pass += 1) utc += wanted - shownAt(utc);
  return new Date(utc);
}

export function parseWindows(value: unknown): TimeWindow[] {
  const windows = asList(value, "Times", 12).map((entry): TimeWindow => {
    const window = asObject(entry, "Time");
    const from = clockText(window.from, "Start time");
    const to = clockText(window.to, "End time");
    if (to <= from) throw new AppError("The end time must be after the start time", 400);
    return { from, to, maxOrders: optionalWholeNumber(window.maxOrders, "Orders per time", 1, 1000) };
  });
  windows.sort((a, b) => a.from.localeCompare(b.from));
  if (windows.some((window, index) => index > 0 && window.from < windows[index - 1].to)) throw new AppError("Two times overlap", 400);
  return windows;
}

/** What paid and still-paying orders already use on one day. */
export interface DayUse {
  portions: number;
  byCookingDay: Record<string, number>;
  /** Key: `${cookingDayId}:${productId}` */
  byCookingDayMeal: Record<string, number>;
  /** Orders per start time. */
  byWindow: Record<string, number>;
}
export const emptyUse = (): DayUse => ({ portions: 0, byCookingDay: {}, byCookingDayMeal: {}, byWindow: {} });

export const left = (limit: number | null | undefined, used: number | undefined): number | null =>
  limit === null || limit === undefined ? null : Math.max(0, limit - (used ?? 0));
/** The tightest of several limits; null when none is set. */
export const tightest = (...limits: Array<number | null>): number | null => {
  const set = limits.filter((limit): limit is number => limit !== null);
  return set.length > 0 ? Math.min(...set) : null;
};

export interface ScheduleInput {
  weekdays: number[];
  windows: TimeWindow[];
  noticeHours: number;
  horizonDays: number;
  dailyPortions: number | null;
  paused: boolean;
}
export interface DateRule { closed: boolean; dailyPortions: number | null }
export interface OpenWindow { from: string; to: string }
export interface OpenDate { date: string; portionsLeft: number | null; windows: OpenWindow[] }

export const dayLimit = (schedule: Pick<ScheduleInput, "dailyPortions"> | null, rule: DateRule | undefined): number | null =>
  rule?.dailyPortions ?? schedule?.dailyPortions ?? null;

export function openWindows(day: string, windows: TimeWindow[], use: DayUse, notBefore: Date, timeZone: string): OpenWindow[] {
  return windows
    .filter((window) => (window.maxOrders === null || (use.byWindow[window.from] ?? 0) < window.maxOrders) && momentOf(day, window.from, timeZone) >= notBefore)
    .map(({ from, to }) => ({ from, to }));
}

/** Days a buyer can choose for made-to-order food, or for ready-made food when noticeHours is 0. */
export function openDates(input: { schedule: ScheduleInput; rules: Map<string, DateRule>; use: Map<string, DayUse>; now: Date; timeZone: string }): OpenDate[] {
  const { schedule, rules, use, now, timeZone } = input;
  if (schedule.paused || schedule.windows.length === 0) return [];
  const notBefore = new Date(now.getTime() + schedule.noticeHours * 3_600_000);
  const today = localDay(now, timeZone);
  const dates: OpenDate[] = [];
  for (let offset = 0; offset <= schedule.horizonDays; offset += 1) {
    const date = addDays(today, offset);
    const rule = rules.get(date);
    if (rule?.closed || !schedule.weekdays.includes(weekdayOf(date))) continue;
    const used = use.get(date) ?? emptyUse();
    const portionsLeft = left(dayLimit(schedule, rule), used.portions);
    if (portionsLeft === 0) continue;
    const windows = openWindows(date, schedule.windows, used, notBefore, timeZone);
    if (windows.length > 0) dates.push({ date, portionsLeft, windows });
  }
  return dates;
}

type AreaTimes = { weekdays: number[]; orderByTime: string | null };
/** Does the cook deliver to this area on this day, and is there still time to order for it? */
export function areaRunsOn(area: AreaTimes, day: string, now: Date, timeZone: string): boolean {
  if (area.weekdays.length > 0 && !area.weekdays.includes(weekdayOf(day))) return false;
  return !area.orderByTime || momentOf(day, area.orderByTime, timeZone) > now;
}
export const mondayFirst = (weekdays: number[]): number[] => [...weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
// 4 January 1970 was a Sunday.
export const weekdayName = (day: number, locale: string, weekday: "long" | "short" = "long"): string => new Intl.DateTimeFormat(locale, { weekday, timeZone: "UTC" }).format(new Date(Date.UTC(1970, 0, 4 + day)));
export const weekdayNames = (weekdays: number[], locale: string): string => mondayFirst(weekdays).map((day) => weekdayName(day, locale, "short")).join(", ");
export function areaClosedText(areas: AreaTimes[], day: string, now: Date, timeZone: string, locale: string): string {
  const late = areas.find((area) => area.weekdays.length === 0 || area.weekdays.includes(weekdayOf(day)));
  if (late) return `For delivery on this day, orders close at ${late.orderByTime}. Choose another date.`;
  return `This kitchen delivers there on ${weekdayNames([...new Set(areas.flatMap((area) => area.weekdays))], locale)}. Choose one of those days.`;
}

const compact = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Does a delivery area written as "LS1" or "LS" cover this postcode?
 * UK codes are matched by their first half, so LS1 never covers LS10 or LS11.
 * "LS1 1" with a space means part of LS1; "LS11" without one is its own area.
 */
export function coversPostcode(area: string, postcode: string, countryCode: string): boolean {
  const wanted = compact(area);
  const given = compact(postcode);
  if (!wanted || !given) return false;
  if (countryCode !== "GB") return given.startsWith(wanted);
  const outward = given.length > 4 ? given.slice(0, -3) : given;
  if (/^[A-Z]{1,2}$/.test(wanted)) return outward.replace(/\d.*$/, "") === wanted;
  // Central London writes SW1 as SW1A, SW1V and so on.
  if (/\d[A-Z]$/.test(outward) && outward.slice(0, -1) === wanted) return true;
  if (wanted === outward) return true;
  const [first, second] = area.trim().toUpperCase().split(/\s+/);
  return wanted === given || (Boolean(second) && compact(first) === outward && given.startsWith(wanted));
}
