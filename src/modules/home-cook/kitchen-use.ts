import type { OrderStatus, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import type { PricedMealLine } from "./meal-basket.service";
import { asDateRule, readWindows } from "./kitchen-schedule-rows";
import { dateToDay, dayToDate, emptyUse, type DateRule, type DayUse, type ScheduleInput } from "./kitchen-calendar";

type Client = Prisma.TransactionClient | typeof prisma;

/** An order in any other state holds its place, including one still being paid. */
export const RELEASED: OrderStatus[] = ["CANCELLED", "FAILED", "REFUNDED"];

/**
 * Orders the cook added that still hold a place. An unanswered payment link
 * lets go when it expires; once it is opened, the Eki order holds the place.
 */
export function openManual(now: Date): Prisma.KitchenManualOrderWhereInput {
  return { cancelledAt: null, OR: [{ payment: { not: "LINK" } }, { orderId: null, linkExpiresAt: { gt: now } }] };
}
export const readLines = (value: Prisma.JsonValue): PricedMealLine[] => value as unknown as PricedMealLine[];

/**
 * What is already taken on each day, counted from the orders themselves. A
 * payment that fails or an order that is cancelled frees its place at once,
 * with no counter to put right.
 */
export async function loadUse(client: Client, vendorId: string, from: string, to: string): Promise<Map<string, DayUse>> {
  const orders = await client.order.findMany({
    where: { vendorId, fulfilOn: { gte: dayToDate(from), lte: dayToDate(to) }, status: { notIn: RELEASED } },
    select: { fulfilOn: true, fulfilFrom: true, cookingDayId: true, collectionPointId: true, items: { select: { productId: true, portions: true } } },
  });
  const manual = await client.kitchenManualOrder.findMany({
    where: { vendorId, date: { gte: dayToDate(from), lte: dayToDate(to) }, ...openManual(new Date()) },
    select: { date: true, fromTime: true, cookingDayId: true, lines: true },
  });
  const byDay = new Map<string, DayUse>();
  const taken = [...orders, ...manual.map((row) => ({ fulfilOn: row.date, fulfilFrom: row.fromTime, cookingDayId: row.cookingDayId, collectionPointId: null, items: readLines(row.lines) }))];
  for (const order of taken) {
    if (!order.fulfilOn) continue;
    const day = dateToDay(order.fulfilOn);
    const use = byDay.get(day) ?? emptyUse();
    byDay.set(day, use);
    const portions = order.items.reduce((sum, item) => sum + item.portions, 0);
    use.portions += portions;
    if (order.fulfilFrom && !order.collectionPointId) use.byWindow[order.fulfilFrom] = (use.byWindow[order.fulfilFrom] ?? 0) + 1;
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
