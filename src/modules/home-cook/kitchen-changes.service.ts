import type { KitchenChange, KitchenChangeOrder, Order, Prisma } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { executeOrderRefund } from "../admin/admin-refunds.controller";
import { cancelUnpaidCheckout } from "../public-stores/unpaid-checkout";
import { tellAdmins, tellBuyer, tellCook } from "./buyer-messages";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { asList, clockText, dayText, oneOf, optionalText, requiredText, type Input } from "./input";
import { endTogetherOn, stillOnText } from "./cook-together-notices";
import { waitsInDepot } from "./courier-rules";
import { addDays, dateToDay, dayToDate, momentOf, weekdayOf } from "./kitchen-calendar";
import { openManual, readLines } from "./kitchen-use";
import { AWAITING_HANDOVER, kitchenTimeZone } from "./meal-handover";
import { mealLineTitle } from "./meal-orders";
import { marketFoodRulesService } from "./market-food-rules.service";

const HOUR = 3_600_000;
export const CHANGE_REASONS = ["UNWELL", "EQUIPMENT", "INGREDIENTS", "EMERGENCY", "TOO_BUSY", "OTHER"] as const;

/** Kept for the kitchen's record; a cook reaches it from the parcel, not from this list of reasons. */
const PARCEL_REFUND = "PARCEL";
/** A cook cancelled a market stall. */
export const STALL_OFF = "STALL_OFF";

const ORDER_SELECT = {
  id: true, orderNumber: true, stallId: true, status: true, totalAmount: true, currency: true, fulfilment: true, fulfilOn: true, arriveOn: true, fulfilFrom: true, fulfilTo: true, checkoutId: true,
  buyer: { select: { name: true } },
  collectionPoint: { select: { name: true } },
  items: { select: { productTitle: true, quantity: true } },
  kitchenChanges: { where: { outcome: "WAITING" as const }, select: { id: true } },
} satisfies Prisma.OrderSelect;
type AffectedOrder = Prisma.OrderGetPayload<{ select: typeof ORDER_SELECT }>;

/** Every order still on for a date, or the ones named. A market stall is cancelled on its own screen. */
async function affected(vendorId: string, date: string, orderIds: string[]) {
  const [orders, manual, finished] = await Promise.all([
    prisma.order.findMany({
      // Bookings and event tickets have their own cancel and refund rules.
      where: { vendorId, fulfilment: { not: null }, bookingId: null, sessionId: null, status: { in: ["PENDING", ...AWAITING_HANDOVER] }, ...(orderIds.length > 0 ? { id: { in: orderIds } } : { fulfilOn: dayToDate(date), stallId: null }) },
      select: ORDER_SELECT, orderBy: [{ fulfilFrom: "asc" }, { createdAt: "asc" }], take: 500,
    }),
    orderIds.length > 0 ? [] : prisma.kitchenManualOrder.findMany({ where: { vendorId, date: dayToDate(date), stallId: null, doneAt: null, ...openManual(new Date()) }, orderBy: { fromTime: "asc" }, take: 500 }),
    orderIds.length > 0 ? 0 : prisma.order.count({ where: { vendorId, fulfilOn: dayToDate(date), stallId: null, status: { in: ["DELIVERED", "COMPLETED"] } } }),
  ]);
  return { orders, manual, finished };
}

const view = (order: AffectedOrder) => ({
  id: order.id,
  orderNumber: order.orderNumber,
  buyer: order.buyer.name.split(" ")[0] || "Buyer",
  items: order.items.map((item) => `${item.quantity} × ${item.productTitle}`),
  time: order.fulfilment === "COURIER" ? "By courier" : `${order.fulfilFrom} to ${order.fulfilTo}`,
  totalInCents: order.totalAmount,
  paid: order.status !== "PENDING",
  askedAlready: order.kitchenChanges.length > 0,
});

async function dayName(vendorId: string, day: string): Promise<string> {
  const profile = await prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { countryCode: true, regionCode: true } });
  const locale = profile ? (await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode)).rules.dateLocale : "en-GB";
  return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(dayToDate(day));
}

/** The words for a new date. A parcel has a day it arrives and no time. */
async function newDateText(vendorId: string, change: Pick<KitchenChange, "newDate" | "newFrom" | "newTo">, courier: boolean): Promise<string> {
  const date = dateToDay(change.newDate!);
  if (!courier) return `${await dayName(vendorId, date)}, ${change.newFrom} to ${change.newTo}`;
  return `sent ${await dayName(vendorId, date)}, arrives ${await dayName(vendorId, addDays(date, await transitDaysOf(vendorId)))}`;
}
async function transitDaysOf(vendorId: string): Promise<number> {
  return (await prisma.kitchenCourier.findUnique({ where: { vendorId }, select: { transitDays: true } }))?.transitDays ?? 1;
}

const refundKey = (rowId: string) => `kitchen-change:${rowId}`;

/** Sends one buyer's money back. The same row always uses the same key, so running it twice pays back once. */
async function refund(row: KitchenChangeOrder & { change: KitchenChange }, actorId: string): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: row.orderId }, select: { status: true, checkoutId: true, payment: { select: { status: true } } } });
  if (!order) return;
  const sent = await prisma.refund.findUnique({ where: { idempotencyKey: refundKey(row.id) } });
  const set = (outcome: KitchenChangeOrder["outcome"], problem: string | null = null) => prisma.kitchenChangeOrder.update({ where: { id: row.id }, data: { outcome, problem } });

  if (sent) {
    if (sent.status === "COMPLETED") return void (await set("REFUNDED"));
    const stuck = sent.status === "REQUESTED" && sent.createdAt.getTime() < Date.now() - HOUR;
    if (sent.status !== "FAILED" && !stuck) return;
    await set("FAILED", sent.failureReason ?? "The refund was started and never confirmed");
    await tellAdmins("A Home Cook refund needs you", "A cook cancelled an order and the refund was never confirmed.", { orderId: row.orderId });
    return;
  }
  if (order.payment?.status !== "SUCCEEDED") {
    if (order.status === "PENDING") {
      // Someone is on the payment page. If they paid a second ago, the next run refunds them.
      const closed = order.checkoutId ? await cancelUnpaidCheckout(order.checkoutId) : false;
      if (closed) await set("RELEASED");
      return;
    }
    await set("RELEASED");
    return;
  }
  if (order.status === "CANCELLED" || order.status === "REFUNDED") return void (await set("REFUNDED"));
  try {
    const done = await executeOrderRefund(row.orderId, actorId, undefined, `cook_changed_plans:${row.change.reason}`, "CANCELLED", false, undefined, refundKey(row.id));
    await set(done.status === "succeeded" || done.status === "completed" || done.status === "reversed" ? "REFUNDED" : "REFUNDING");
  } catch (error) {
    const problem = error instanceof Error ? error.message.slice(0, 300) : "Unknown problem";
    logger.error("A refund for a changed cooking day did not go through", { orderId: row.orderId, problem });
    await set("FAILED", problem);
    await tellAdmins("A Home Cook refund needs you", "A cook cancelled an order and the refund did not go through.", { orderId: row.orderId });
  }
}

/** Brings "on its way" refunds up to date with what the payment provider has confirmed. */
async function syncRefunds(rows: { id: string }[]): Promise<void> {
  if (rows.length === 0) return;
  const refunds = await prisma.refund.findMany({ where: { idempotencyKey: { in: rows.map((row) => refundKey(row.id)) }, status: { in: ["COMPLETED", "FAILED"] } }, select: { idempotencyKey: true, status: true, failureReason: true } });
  for (const entry of refunds) {
    await prisma.kitchenChangeOrder.updateMany({ where: { id: entry.idempotencyKey.slice(refundKey("").length), outcome: "REFUNDING" }, data: entry.status === "COMPLETED" ? { outcome: "REFUNDED" } : { outcome: "FAILED", problem: entry.failureReason } });
  }
}

export interface OpenDateChange { newWhen: string; answerBy: Date; timeZone: string; message: string | null }

/** The new date this buyer still has to answer, if there is one. */
export async function openChangeFor(order: Pick<Order, "id" | "vendorId" | "fulfilment">): Promise<OpenDateChange | null> {
  if (!order.fulfilment || !order.vendorId) return null;
  const row = await prisma.kitchenChangeOrder.findFirst({ where: { orderId: order.id, outcome: "WAITING", change: { answerBy: { gt: new Date() } } }, include: { change: true }, orderBy: { createdAt: "desc" } });
  if (!row?.change.newDate || !row.change.answerBy) return null;
  return { newWhen: await newDateText(order.vendorId, row.change, order.fulfilment === "COURIER"), answerBy: row.change.answerBy, timeZone: await kitchenTimeZone(order.vendorId), message: row.change.message };
}

export const kitchenChangesService = {
  /** K05, first half: who this touches and what goes back. Nothing changes here. */
  async preview(userId: string, query: { date?: unknown; orderId?: unknown; orderIds?: unknown }) {
    const { vendor } = await requireKitchen(userId);
    // One order, or the orders of a whole group delivery.
    const asked = typeof query.orderIds === "string" ? query.orderIds : typeof query.orderId === "string" ? query.orderId : "";
    const orderIds = asList(asked.split(",").filter(Boolean), "Orders", 500).map((id) => requiredText(id, "Order", 60));
    const date = orderIds.length > 0 ? "" : dayText(query.date, "Date");
    const { orders, manual, finished } = await affected(vendor.id, date, orderIds);
    if (orderIds.length > 0 && orders.length === 0) throw new AppError(orderIds.length === 1 ? "This order can't be changed any more." : "There are no orders left to change.", 409, undefined, "ORDER_ENDED");
    const day = date || dateToDay(orders[0].fulfilOn!);
    const paid = orders.filter((order) => order.status !== "PENDING");
    return {
      date: day,
      dayName: await dayName(vendor.id, day),
      currency: vendor.currency,
      wholeDay: orderIds.length === 0,
      orders: orders.map(view),
      refundInCents: paid.reduce((sum, order) => sum + order.totalAmount, 0),
      paidOrders: paid.length,
      finished,
      manual: manual.map((row) => ({ id: row.id, reference: row.reference, buyer: row.buyerName, contact: row.buyerContact, items: readLines(row.lines).map((line) => `${line.quantity} × ${mealLineTitle(line)}`), time: `${row.fromTime} to ${row.toTime}`, payment: row.payment })),
    };
  },

  /** K05, second half. The date closes first, so nobody can order while buyers are being told. */
  async apply(userId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const kind = oneOf(input.kind, "change", ["CANCEL", "MOVE"] as const);
    const orderIds = asList(input.orderIds, "Orders", 500).map((id) => requiredText(id, "Order", 60));
    const { orders, manual } = await affected(vendor.id, orderIds.length > 0 ? "" : dayText(input.date, "Date"), orderIds);
    const shown = new Set(asList(input.seen, "Orders", 1000).map(String));
    if ([...orders, ...manual].some((row) => !shown.has(row.id))) throw new AppError("A new order came in while you were deciding. Look at the list again.", 409, undefined, "ORDERS_CHANGED");
    if (orders.length + manual.length === 0 && orderIds.length > 0) throw new AppError("This order can't be changed any more.", 409, undefined, "ORDER_ENDED");
    if (kind === "MOVE" && orders.some((order) => order.kitchenChanges.length > 0)) throw new AppError("You already offered some of these buyers a new date. Wait for their answer.", 409, undefined, "ALREADY_ASKED");
    if (kind === "MOVE" && orders.some((order) => order.stallId)) throw new AppError("An order for your stall can't move to another day. Refund it instead.", 409, undefined, "AT_A_STALL");
    const date = orderIds.length > 0 ? dateToDay(orders[0].fulfilOn!) : dayText(input.date, "Date");
    const reason = oneOf(input.reason, "reason", CHANGE_REASONS);
    const message = optionalText(input.message, "Message to buyers", 500);

    const now = new Date();
    let move: { newDate: Date; newFrom: string; newTo: string; answerBy: Date } | null = null;
    if (kind === "MOVE") {
      const newDate = dayText(input.newDate, "New date");
      const newFrom = clockText(input.newFrom, "Start time");
      const newTo = clockText(input.newTo, "End time");
      if (newTo <= newFrom) throw new AppError("The end time must be after the start time", 400);
      const start = momentOf(newDate, newFrom, profile.timeZone);
      if (start.getTime() < now.getTime() + 4 * HOUR) throw new AppError("Choose a new time at least 4 hours from now, so buyers can answer.", 400);
      if (newDate === date && orders.every((order) => order.fulfilFrom === newFrom)) throw new AppError("Choose a different date or time", 400);
      if (orders.some((order) => order.fulfilment === "COURIER")) {
        if (orders.some((order) => order.status === "DISPATCHED" && order.fulfilment === "COURIER")) throw new AppError("A parcel is already on its way. Tell us what went wrong from that order instead.", 409, undefined, "ALREADY_SENT");
        if (waitsInDepot(newDate, await transitDaysOf(vendor.id))) throw new AppError("Some of these go by courier, and food sent that day would sit in a depot over a Sunday or holiday. Choose another day.", 400);
      }
      // Two days to answer, and always closed half a day before the new time when there is room for that.
      const answerBy = new Date(Math.max(now.getTime() + 2 * HOUR, Math.min(now.getTime() + 48 * HOUR, start.getTime() - 12 * HOUR)));
      move = { newDate: dayToDate(newDate), newFrom, newTo, answerBy };
    }

    const change = await prisma.$transaction(async (tx) => {
      if (orderIds.length === 0 && date >= localDay(now, profile.timeZone)) {
        const where = { vendorId_date: { vendorId: vendor.id, date: dayToDate(date) } };
        await tx.kitchenDateRule.upsert({ where, create: { vendorId: vendor.id, date: dayToDate(date), closed: true }, update: { closed: true } });
        await tx.cookingDay.updateMany({ where: { vendorId: vendor.id, date: dayToDate(date), status: { in: ["OPEN", "DRAFT"] } }, data: { status: "CANCELLED" } });
      }
      const saved = await tx.kitchenChange.create({ data: { vendorId: vendor.id, kind, date: dayToDate(date), reason, message, ...(move ?? {}) } });
      if (orders.length > 0) await tx.kitchenChangeOrder.createMany({ data: orders.map((order) => ({ changeId: saved.id, orderId: order.id, outcome: kind === "MOVE" && order.status !== "PENDING" ? ("WAITING" as const) : ("REFUNDING" as const) })) });
      // Cancelling after offering a date settles the open question too.
      await tx.kitchenChangeOrder.updateMany({ where: { orderId: { in: orders.map((order) => order.id) }, outcome: "WAITING", changeId: { not: saved.id } }, data: { outcome: "RELEASED", problem: "Cancelled afterwards" } });
      if (manual.length > 0) await tx.kitchenManualOrder.updateMany({ where: { id: { in: manual.map((row) => row.id) } }, data: move ? { date: move.newDate, fromTime: move.newFrom, toTime: move.newTo, cookingDayId: null } : { cancelledAt: now } });
      return saved;
    });

    if (orderIds.length === 0) await endTogetherOn(vendor.id, date, move !== null);
    const from = await dayName(vendor.id, date);
    const words = message ? `\n\nFrom the cook: ${message}` : "";
    if (move) {
      const change = move;
      const [to, toByCourier] = await Promise.all([newDateText(vendor.id, change, false), orders.some((order) => order.fulfilment === "COURIER") ? newDateText(vendor.id, change, true) : ""]);
      const until = new Intl.DateTimeFormat("en-GB", { weekday: "long", hour: "2-digit", minute: "2-digit", timeZone: profile.timeZone }).format(move.answerBy);
      await Promise.all(orders.filter((order) => order.status !== "PENDING").map((order) => tellBuyer(order.id, {
        title: `${vendor.storeName} needs to change your date`, button: "Choose what to do",
        body: `The cook can't make your order for ${from}.\n\nNew date offered: ${order.fulfilment === "COURIER" ? toByCourier : to}.${order.collectionPoint ? ` The place stays the same: ${order.collectionPoint.name}.` : ""}${words}\n\nSay yes, or get all your money back. If you don't answer by ${until}, we refund you automatically.`,
      })));
    }
    await this.runRefunds(change.id, userId);
    return this.get(userId, change.id);
  },

  /** One parcel that can't be put right. The buyer gets everything back. */
  async refundParcel(userId: string, order: Pick<Order, "id" | "vendorId" | "fulfilOn">, message: string) {
    const change = await prisma.kitchenChange.create({ data: { vendorId: order.vendorId!, kind: "CANCEL", date: order.fulfilOn!, reason: PARCEL_REFUND, message, orders: { create: { orderId: order.id, outcome: "REFUNDING" } } } });
    await this.runRefunds(change.id, userId);
  },

  /** Works through the refunds of one change. The daily job calls it again for anything left. */
  async runRefunds(changeId: string, actorId: string): Promise<void> {
    const rows = await prisma.kitchenChangeOrder.findMany({ where: { changeId, outcome: "REFUNDING" }, include: { change: true } });
    const from = rows.length > 0 ? await dayName(rows[0].change.vendorId, dateToDay(rows[0].change.date)) : "";
    for (const row of rows) {
      await refund(row, actorId);
      const after = await prisma.kitchenChangeOrder.findUniqueOrThrow({ where: { id: row.id } });
      if (after.outcome !== "REFUNDED" && after.outcome !== "REFUNDING") continue;
      await tellBuyer(row.orderId, {
        title: "Your order was cancelled", status: "CANCELLED", dedupeKey: `kitchen-change-told:${row.id}`,
        body: `${row.change.reason === "NOT_ENOUGH_ORDERS"
          ? `Not enough orders came in for ${from}, so this cooking day won't go ahead. We're sending all your money back to the card you paid with. Banks usually take 5 to 10 days to show it.`
          : row.change.reason === "NOT_ENOUGH_AT_POINT" || row.change.reason === STALL_OFF || row.change.reason === PARCEL_REFUND
          ? `${row.change.message ?? "Your order can't go ahead."} We're sending all your money back to the card you paid with. Banks usually take 5 to 10 days to show it.`
          : `The cook can't make your order for ${from}. We're sending all your money back to the card you paid with. Banks usually take 5 to 10 days to show it.${row.change.message ? `\n\nFrom the cook: ${row.change.message}` : ""}`}${await stillOnText(row.orderId)}`,
      });
    }
  },

  /** The buyer's answer to a new date. */
  async answer(order: Order, accept: boolean) {
    const row = await prisma.kitchenChangeOrder.findFirst({ where: { orderId: order.id, outcome: "WAITING" }, include: { change: { include: { vendor: { select: { userId: true } } } } }, orderBy: { createdAt: "desc" } });
    if (!row) throw new AppError("There is nothing to answer for this order.", 409, undefined, "NOTHING_TO_ANSWER");
    if (accept && row.change.answerBy && row.change.answerBy < new Date()) throw new AppError("The time to accept has passed. You're getting your money back.", 409, undefined, "ANSWER_TOO_LATE");
    // Whichever answer lands first counts.
    const claimed = await prisma.$transaction(async (tx) => {
      const claim = await tx.kitchenChangeOrder.updateMany({ where: { id: row.id, outcome: "WAITING" }, data: { outcome: accept ? "MOVED" : "REFUNDING", answeredAt: new Date() } });
      if (claim.count === 1 && accept) {
        const moved = await tx.order.updateMany({ where: { id: order.id, status: { in: AWAITING_HANDOVER } }, data: { fulfilOn: row.change.newDate, ...(order.fulfilment === "COURIER" ? { arriveOn: dayToDate(addDays(dateToDay(row.change.newDate!), await transitDaysOf(row.change.vendorId))) } : { fulfilFrom: row.change.newFrom, fulfilTo: row.change.newTo }), cookingDayId: null, missedAt: null, earningsDueAt: null, buyerArrivedAt: null, ...(order.status === "DISPATCHED" ? { status: "CONFIRMED" as const } : {}) } });
        if (moved.count === 0) throw new AppError("This order is no longer on.", 409, undefined, "ORDER_ENDED");
      }
      return claim.count === 1;
    });
    if (!claimed) return { accepted: null };
    await tellCook(row.change.vendorId, accept
      ? { title: "New date accepted", body: `Order ${order.orderNumber} moves to ${await dayName(row.change.vendorId, dateToDay(row.change.newDate!))}.`, orderId: order.id }
      : { title: "New date declined", body: `The buyer of order ${order.orderNumber} is getting their money back.`, orderId: order.id });
    if (!accept) await this.runRefunds(row.changeId, row.change.vendor.userId);
    return { accepted: accept };
  },

  async list(userId: string) {
    const { vendor } = await requireKitchen(userId);
    await syncRefunds(await prisma.kitchenChangeOrder.findMany({ where: { outcome: "REFUNDING", change: { vendorId: vendor.id } }, select: { id: true } }));
    const rows = await prisma.kitchenChange.findMany({ where: { vendorId: vendor.id }, include: { orders: { include: { order: { select: ORDER_SELECT } } } }, orderBy: { createdAt: "desc" }, take: 50 });
    return { items: await Promise.all(rows.map((row) => this.describe(row))) };
  },

  async get(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const row = await prisma.kitchenChange.findFirst({ where: { id, vendorId: vendor.id }, include: { orders: { include: { order: { select: ORDER_SELECT } } } } });
    if (!row) throw new AppError("Not found", 404);
    return this.describe(row);
  },

  async describe(row: KitchenChange & { orders: (KitchenChangeOrder & { order: AffectedOrder })[] }) {
    return {
      id: row.id, kind: row.kind, createdAt: row.createdAt, reason: row.reason, message: row.message, answerBy: row.answerBy,
      dayName: await dayName(row.vendorId, dateToDay(row.date)),
      newWhen: row.newDate ? `${await dayName(row.vendorId, dateToDay(row.newDate))}, ${row.newFrom} to ${row.newTo}` : null,
      orders: row.orders.map((entry) => ({ id: entry.orderId, orderNumber: entry.order.orderNumber, buyer: entry.order.buyer.name.split(" ")[0] || "Buyer", totalInCents: entry.order.totalAmount, currency: entry.order.currency, outcome: entry.outcome })),
    };
  },

  /** Refunds an admin has to finish by hand. One they already paid back drops off the list. */
  async stuckRefunds() {
    await prisma.kitchenChangeOrder.updateMany({ where: { outcome: "FAILED", order: { status: { in: ["CANCELLED", "REFUNDED"] } } }, data: { outcome: "REFUNDED" } });
    const rows = await prisma.kitchenChangeOrder.findMany({ where: { outcome: "FAILED" }, include: { order: { select: { orderNumber: true } }, change: { select: { vendorId: true } } }, orderBy: { updatedAt: "asc" }, take: 100 });
    const stores = await prisma.vendor.findMany({ where: { id: { in: rows.map((row) => row.change.vendorId) } }, select: { id: true, storeName: true } });
    return rows.map((row) => ({ orderId: row.orderId, orderNumber: row.order.orderNumber, storeName: stores.find((store) => store.id === row.change.vendorId)?.storeName ?? "", problem: row.problem }));
  },

  /** Daily job: no answer means a refund, and refunds cut off half way are finished. */
  async sweep(now = new Date()) {
    const silent = await prisma.kitchenChangeOrder.updateMany({ where: { outcome: "WAITING", change: { answerBy: { lt: now } } }, data: { outcome: "REFUNDING" } });
    const open = await prisma.kitchenChangeOrder.findMany({ where: { outcome: "REFUNDING" }, select: { id: true, changeId: true, change: { select: { vendor: { select: { userId: true } } } } }, take: 500 });
    await syncRefunds(open);
    for (const [changeId, userId] of new Map(open.map((row) => [row.changeId, row.change.vendor.userId]))) await this.runRefunds(changeId, userId);
    return { silent: silent.count, open: open.length };
  },
};
