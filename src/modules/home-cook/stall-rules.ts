import type { Stall } from "@prisma/client";

import { dateToDay, momentOf } from "./kitchen-calendar";
import { readWindows } from "./kitchen-schedule-rows";

/** When a stall takes orders, and for which times. No database here, so every rule can be tested alone. */
export type StallPhase = "DRAFT" | "PREORDER" | "WAITING" | "OPEN" | "ENDED" | "CLOSED" | "CANCELLED";
export interface StallTime { from: string; to: string; /** At the stall right now, rather than ahead of time. */ now: boolean; left: number | null }
type StallTimes = Pick<Stall, "status" | "date" | "fromTime" | "toTime" | "preorderBy" | "slots">;

export const timeKey = (from: string, to: string): string => `${from}-${to}`;

export function stallPhase(stall: StallTimes, now: Date, timeZone: string): StallPhase {
  if (stall.status !== "OPEN") return stall.status;
  const day = dateToDay(stall.date);
  if (momentOf(day, stall.toTime, timeZone) <= now) return "ENDED";
  if (momentOf(day, stall.fromTime, timeZone) <= now) return "OPEN";
  return stall.preorderBy && stall.preorderBy > now ? "PREORDER" : "WAITING";
}

/** The times someone can order for at this moment. Once the stall is open, "now" comes first. */
export function stallTimes(stall: StallTimes, usedByTime: Record<string, number>, now: Date, timeZone: string): StallTime[] {
  const phase = stallPhase(stall, now, timeZone);
  if (phase !== "OPEN" && phase !== "PREORDER") return [];
  const day = dateToDay(stall.date);
  const times: StallTime[] = phase === "OPEN" ? [{ from: stall.fromTime, to: stall.toTime, now: true, left: null }] : [];
  if (!stall.preorderBy || stall.preorderBy <= now) return times;
  const slots = readWindows(stall.slots);
  if (slots.length === 0) return phase === "OPEN" ? times : [{ from: stall.fromTime, to: stall.toTime, now: false, left: null }];
  for (const slot of slots) {
    const left = slot.maxOrders === null ? null : Math.max(0, slot.maxOrders - (usedByTime[timeKey(slot.from, slot.to)] ?? 0));
    if (left !== 0 && momentOf(day, slot.from, timeZone) > now) times.push({ from: slot.from, to: slot.to, now: false, left });
  }
  return times;
}
