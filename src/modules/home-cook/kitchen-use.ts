import type { OrderStatus, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { asDateRule, readWindows } from "./kitchen-schedule-rows";
import { dateToDay, dayToDate, emptyUse, type DateRule, type DayUse, type ScheduleInput } from "./kitchen-calendar";

type Client = Prisma.TransactionClient | typeof prisma;

/** An order in any other state holds its place, including one still being paid. */
export const RELEASED: OrderStatus[] = ["CANCELLED", "FAILED", "REFUNDED"];

/**
 * What is already taken on each day, counted from the orders themselves. A
 * payment that fails or an order that is cancelled frees its place at once,
 * with no counter to put right.
 */
export async function loadUse(client: Client, vendorId: string, from: string, to: string): Promise<Map<string, DayUse>> {
  const orders = await client.order.findMany({
    where: { vendorId, fulfilOn: { gte: dayToDate(from), lte: dayToDate(to) }, status: { notIn: RELEASED } },
    select: { fulfilOn: true, fulfilFrom: true, cookingDayId: true, items: { select: { productId: true, portions: true } } },
  });
  const byDay = new Map<string, DayUse>();
  for (const order of orders) {
    if (!order.fulfilOn) continue;
    const day = dateToDay(order.fulfilOn);
    const use = byDay.get(day) ?? emptyUse();
    byDay.set(day, use);
    const portions = order.items.reduce((sum, item) => sum + item.portions, 0);
    use.portions += portions;
    if (order.fulfilFrom) use.byWindow[order.fulfilFrom] = (use.byWindow[order.fulfilFrom] ?? 0) + 1;
    if (!order.cookingDayId) continue;
    use.byCookingDay[order.cookingDayId] = (use.byCookingDay[order.cookingDayId] ?? 0) + portions;
    for (const item of order.items) {
      const key = `${order.cookingDayId}:${item.productId}`;
      use.byCookingDayMeal[key] = (use.byCookingDayMeal[key] ?? 0) + item.portions;
    }
  }
  return byDay;
}

export async function loadDateRules(client: Client, vendorId: string, from: string, to: string): Promise<Map<string, DateRule>> {
  const rows = await client.kitchenDateRule.findMany({ where: { vendorId, date: { gte: dayToDate(from), lte: dayToDate(to) } } });
  return new Map(rows.map((row) => [dateToDay(row.date), asDateRule(row)]));
}

export async function loadSchedule(client: Client, vendorId: string) {
  const row = await client.kitchenSchedule.findUnique({ where: { vendorId } });
  if (!row) return null;
  const input: ScheduleInput = { weekdays: row.weekdays, windows: readWindows(row.windows), noticeHours: row.noticeHours, horizonDays: row.horizonDays, dailyPortions: row.dailyPortions, paused: row.pausedAt !== null };
  return { row, input };
}
