import type { OrderStatus, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { BREAK_SELECT, isAway } from "../vendors/store-break";
import type { PricedMealLine } from "./meal-basket.service";
import { boxesBetween } from "./meal-box-dates";
import { asDateRule, readWindows } from "./kitchen-schedule-rows";
import { dateToDay, dayToDate, emptyUse, type DateRule, type DayUse, type ScheduleInput } from "./kitchen-calendar";

/** How long someone on the card page keeps their place on a meal box. */
export const CARD_PAGE_MS = 45 * 60_000;

type Client = Prisma.TransactionClient | typeof prisma;

/** An order in any other state holds its place, including one still being paid. */
export const RELEASED: OrderStatus[] = ["CANCELLED", "FAILED", "REFUNDED"];

/**
 * Orders the cook added that still hold a place. An unanswered payment link
 * lets go when it expires; once it is opened, the Eki order holds the place.
 * A tapped card has its Eki order from the start.
 */
export function openManual(now: Date): Prisma.KitchenManualOrderWhereInput {
  return { cancelledAt: null, OR: [{ payment: { notIn: ["LINK", "TAP"] } }, { payment: "LINK", orderId: null, linkExpiresAt: { gt: now } }] };
}
export const readLines = (value: Prisma.JsonValue): PricedMealLine[] => value as unknown as PricedMealLine[];

/**
 * What is already taken on each day, counted from the orders themselves. A
 * payment that fails or an order that is cancelled frees its place at once,
 * with no counter to put right. Food for a market stall has its own count.
 */
export async function loadUse(client: Client, vendorId: string, from: string, to: string): Promise<Map<string, DayUse>> {
  const orders = await client.order.findMany({
    where: { vendorId, fulfilOn: { gte: dayToDate(from), lte: dayToDate(to) }, status: { notIn: RELEASED }, stallId: null },
    select: { fulfilOn: true, fulfilFrom: true, cookingDayId: true, collectionPointId: true, items: { select: { productId: true, portions: true } } },
  });
  const manual = await client.kitchenManualOrder.findMany({
    where: { vendorId, date: { gte: dayToDate(from), lte: dayToDate(to) }, stallId: null, ...openManual(new Date()) },
    select: { date: true, fromTime: true, cookingDayId: true, lines: true },
  });
  const byDay = new Map<string, DayUse>();
  // Regular boxes hold their portions before they are charged. Once an order exists, the order holds them.
  const plans = await client.mealPlan.findMany({
    where: { vendorId, firstOn: { lte: dayToDate(to) }, OR: [{ status: { in: ["ACTIVE", "PAUSED"] } }, { status: "PENDING", createdAt: { gt: new Date(Date.now() - CARD_PAGE_MS) } }] },
    select: { status: true, firstOn: true, nextOn: true, frequency: true, portions: true, boxes: { where: { date: { gte: dayToDate(from), lte: dayToDate(to) } }, select: { date: true, status: true, orderId: true } } },
  });
  for (const plan of plans) {
    const start = dateToDay(plan.nextOn ?? plan.firstOn);
    for (const day of boxesBetween(dateToDay(plan.firstOn), plan.frequency, start > from ? start : from, to)) {
      const box = plan.boxes.find((entry) => dateToDay(entry.date) === day);
      const held = box ? box.orderId === null && ["READY", "FAILED"].includes(box.status) : plan.status !== "PAUSED";
      if (!held) continue;
      const use = byDay.get(day) ?? emptyUse();
      byDay.set(day, use);
      use.portions += plan.portions;
    }
  }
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
  const row = await client.kitchenSchedule.findUnique({ where: { vendorId }, include: { vendor: { select: BREAK_SELECT } } });
  if (!row) return null;
  const input: ScheduleInput = { weekdays: row.weekdays, windows: readWindows(row.windows), noticeHours: row.noticeHours, horizonDays: row.horizonDays, dailyPortions: row.dailyPortions, paused: row.pausedAt !== null || isAway(row.vendor) };
  return { row, input };
}
