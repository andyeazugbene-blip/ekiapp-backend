import type { DateRule, TimeWindow } from "./kitchen-calendar";

/** Windows saved by parseWindows, read back. */
export const readWindows = (value: unknown): TimeWindow[] => (Array.isArray(value) ? (value as TimeWindow[]) : []);
export const asDateRule = (row: { closed: boolean; dailyPortions: number | null }): DateRule => ({ closed: row.closed, dailyPortions: row.dailyPortions });
