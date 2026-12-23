import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { tellBuyer, tellCook } from "./buyer-messages";
import { decideCollectionPoints } from "./collection-points.service";
import { endTogetherOn } from "./cook-together-notices";
import { dateToDay } from "./kitchen-calendar";
import { kitchenChangesService } from "./kitchen-changes.service";
import { RELEASED } from "./kitchen-use";
import { AWAITING_HANDOVER } from "./meal-handover";

/** Kept apart from the reasons a cook can pick, so a cook can't use it by hand. */
export const NOT_ENOUGH_ORDERS = "NOT_ENOUGH_ORDERS";
const MESSAGE = "Not enough orders came in by the deadline, so this cooking day won't go ahead.";

/** Paid portions only: a payment page someone left open doesn't count towards the minimum. */
async function paidPortions(cookingDayId: string): Promise<number> {
  const sum = await prisma.orderItem.aggregate({ where: { order: { cookingDayId, status: { notIn: [...RELEASED, "PENDING"] }, payment: { status: "SUCCEEDED" } } }, _sum: { portions: true } });
  return sum._sum.portions ?? 0;
}

/**
 * P05. Once ordering closes on a cooking day with a minimum, it either goes
 * ahead or everyone is refunded in full. Runs on reads and in the daily job;
 * the first to claim the day decides it, so it happens once.
 */
export async function decideCookingDays(where: { vendorId?: string } = {}, now = new Date()): Promise<{ wentAhead: number; cancelled: number }> {
  // Points close first, so a day counts only the orders that are really still on.
  await decideCollectionPoints(where, now);
  const due = await prisma.cookingDay.findMany({
    where: { ...where, status: "OPEN", minPortions: { not: null }, decidedAt: null, orderBy: { lte: now } },
    include: { vendor: { select: { id: true, userId: true, storeName: true } } },
    take: 200,
  });
  let wentAhead = 0;
  let cancelled = 0;
  for (const day of due) {
    try {
      const portions = await paidPortions(day.id);
      const goAhead = portions >= (day.minPortions ?? 0);
      const claimed = await prisma.cookingDay.updateMany({ where: { id: day.id, decidedAt: null }, data: { decidedAt: now, goAhead } });
      if (claimed.count === 0) continue;
      const orders = await prisma.order.findMany({ where: { cookingDayId: day.id, status: { in: ["PENDING", ...AWAITING_HANDOVER] } }, select: { id: true, status: true } });
      if (goAhead) {
        wentAhead += 1;
        await tellCook(day.vendorId, { title: "Your cooking day is going ahead", body: `${portions} portions are paid for ${day.name ?? "your cooking day"}. Time to cook!`, dedupeKey: `cooking-day-go:${day.id}` });
        await Promise.all(orders.filter((order) => order.status !== "PENDING").map((order) => tellBuyer(order.id, { title: "Your cooking day is going ahead", body: "Enough people ordered, so the cook is cooking. See you on the day!", dedupeKey: `cooking-day-go:${order.id}` })));
        continue;
      }
      cancelled += 1;
      const change = await prisma.$transaction(async (tx) => {
        await tx.cookingDay.update({ where: { id: day.id }, data: { status: "CANCELLED" } });
        const saved = await tx.kitchenChange.create({ data: { vendorId: day.vendorId, kind: "CANCEL", date: day.date, reason: NOT_ENOUGH_ORDERS, message: MESSAGE } });
        if (orders.length > 0) await tx.kitchenChangeOrder.createMany({ data: orders.map((order) => ({ changeId: saved.id, orderId: order.id, outcome: "REFUNDING" as const })) });
        return saved;
      });
      await endTogetherOn(day.vendorId, dateToDay(day.date));
      await kitchenChangesService.runRefunds(change.id, day.vendor.userId);
      await tellCook(day.vendorId, { title: "Your cooking day didn't reach its minimum", body: `${portions} of ${day.minPortions} portions were paid by the deadline. Every buyer is getting all their money back. You don't need to do anything.`, dedupeKey: `cooking-day-off:${day.id}` });
    } catch (error) {
      logger.error("Couldn't decide a cooking day with a minimum", { cookingDayId: day.id, errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }
  return { wentAhead, cancelled };
}
