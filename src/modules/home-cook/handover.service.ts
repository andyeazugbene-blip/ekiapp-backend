import type { Order } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { releaseVendorEarnings } from "../../shared/utils/wallet-release";
import { EVENT_NAMES, eventsService } from "../events/events.service";
import { firstName, giftOfOrder } from "../public-stores/gifts";
import { tellBuyer, tellCook } from "./buyer-messages";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { requiredText, type Input } from "./input";
import { dateToDay, dayToDate, momentOf } from "./kitchen-calendar";
import { AWAITING_HANDOVER, handoverCode, handoverOf, kitchenTimeZone } from "./meal-handover";

const HOUR = 3_600_000;
/** With no code from the buyer, they get this long to say something is wrong before the cook is paid. */
export const REPORT_WINDOW_HOURS = 24;
/** Food the cook marked ready but nobody closed. */
const FORGOTTEN_DAYS = 3;
const LATE_PARCEL_DAYS = 7;
const TRIES_BEFORE_WAIT = 5;
const MOST_TRIES = 15;
const WAIT_MINUTES = 15;

async function cookOrder(userId: string, orderId: string): Promise<{ order: Order; timeZone: string }> {
  const { vendor, profile } = await requireKitchen(userId);
  const order = await prisma.order.findFirst({ where: { id: orderId, vendorId: vendor.id, fulfilment: { not: null } } });
  if (!order) throw new AppError("Order not found", 404);
  if (order.bookingId || order.sessionId) throw new AppError(order.bookingId ? "Manage this from the booking." : "Manage this from the event guest list.", 409, undefined, "MANAGED_ELSEWHERE");
  return { order, timeZone: profile.timeZone };
}

function assertWaiting(order: Order): void {
  if (order.status === "PENDING") throw new AppError("This order hasn't been paid yet.", 409, undefined, "PAYMENT_NOT_CONFIRMED");
  if (order.status === "DELIVERED" || order.status === "COMPLETED") throw new AppError("This order is already handed over.", 409, undefined, "ALREADY_HANDED_OVER");
  if (!AWAITING_HANDOVER.includes(order.status)) throw new AppError("This order is no longer on.", 409, undefined, "ORDER_ENDED");
}

function assertInPerson(order: Order): void {
  if (order.fulfilment === "COURIER") throw new AppError("This order goes by courier. Mark the parcel as sent instead.", 409, undefined, "BY_COURIER");
}

/** Closes the order once. Two taps, or the cook and the buyer at the same moment, change it only one time. */
async function handOver(order: Order, by: { actorId: string; actorType: "vendor" | "user" }, earningsDueAt: Date, note: string | null): Promise<boolean> {
  const closed = await prisma.order.updateMany({
    where: { id: order.id, status: { in: AWAITING_HANDOVER } },
    data: { status: "DELIVERED", deliveredAt: new Date(), earningsDueAt, handoverNote: note, handoverTries: 0, handoverLockedUntil: null, missedAt: null },
  });
  if (closed.count === 0) return false;
  eventsService.emit({
    name: EVENT_NAMES.order_delivered, actorType: by.actorType, actorId: by.actorId, entityType: "Order", entityId: order.id,
    source: "home_cook_handover", secondaryEntities: { buyerId: order.buyerId, vendorId: order.vendorId }, payload: { fromStatus: order.status, withCode: note === null },
  });
  if (earningsDueAt <= new Date()) await payCook(order.id);
  return true;
}

/** Moves the cook's money to their balance. Safe to repeat; the daily job tries again if it fails here. */
async function payCook(orderId: string): Promise<boolean> {
  try {
    return (await releaseVendorEarnings(orderId)).released;
  } catch (error) {
    logger.error("Could not release a cook's earnings yet", { orderId, errorMessage: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

export const handoverService = {
  /** The food is ready to collect, or the cook is on the way with it. */
  async markReady(userId: string, orderId: string) {
    const { order } = await cookOrder(userId, orderId);
    assertInPerson(order);
    assertWaiting(order);
    const marked = await prisma.order.updateMany({ where: { id: order.id, status: { in: ["PAID", "CONFIRMED", "PROCESSING"] } }, data: { status: "DISPATCHED", ...(order.vendorConfirmedAt ? {} : { vendorConfirmedAt: new Date() }) } });
    const handover = await handoverOf({ ...order, status: "DISPATCHED" });
    if (marked.count === 1 && handover) {
      const collecting = handover.kind === "COLLECTION";
      await tellBuyer(order.id, {
        title: collecting ? "Your food is ready" : "Your food is on its way",
        body: collecting ? `${handover.label}: ${handover.when}.${handover.place ? `\n${handover.place}` : ""}${handover.address ? `\n${handover.address}` : ""}${handover.note ? `\n${handover.note}` : ""}\n\nShow the code on your order page when you get there.` : `Expected ${handover.when}. Have the code on your order page ready.`,
        button: "See my order and code",
      });
    }
    return handover;
  },

  /** K04. The buyer's code proves the food changed hands, so the cook is paid at once. */
  async confirm(userId: string, orderId: string, input: Input) {
    const { order, timeZone } = await cookOrder(userId, orderId);
    assertInPerson(order);
    assertWaiting(order);
    const now = new Date();
    if (input.withoutCode === true) {
      if (order.fulfilOn && dateToDay(order.fulfilOn) > localDay(now, timeZone)) throw new AppError("Without the code, you can confirm this on the day itself.", 409, undefined, "TOO_EARLY");
      const note = requiredText(input.note, "What happened", 300);
      const done = await handOver(order, { actorId: userId, actorType: "vendor" }, new Date(now.getTime() + REPORT_WINDOW_HOURS * HOUR), note);
      if (done) await tellBuyer(order.id, { title: "Did you get your food?", body: `The cook marked your order as handed over without your code. If you didn't get it, tell us within ${REPORT_WINDOW_HOURS} hours from your order page.`, button: "Check my order" });
      return { confirmed: true, paidNow: false };
    }

    if (order.handoverTries >= MOST_TRIES) throw new AppError("Too many wrong codes. Use “I don’t have the code” instead.", 429, undefined, "CODE_OFF");
    if (order.handoverLockedUntil && order.handoverLockedUntil > now) throw new AppError(`Too many wrong codes. Try again in ${WAIT_MINUTES} minutes, or use “I don’t have the code”.`, 429, undefined, "CODE_WAIT");
    const given = typeof input.code === "string" ? input.code.replace(/\D/g, "") : "";
    if (given.length !== 4) throw new AppError("Enter the 4 numbers the buyer shows you.", 400, undefined, "CODE_WRONG");
    // Counted before it is checked, so tries sent at the same moment can't slip through.
    const counted = await prisma.order.update({ where: { id: order.id }, data: { handoverTries: { increment: 1 } }, select: { handoverTries: true } });
    if (counted.handoverTries > MOST_TRIES) throw new AppError("Too many wrong codes. Use “I don’t have the code” instead.", 429, undefined, "CODE_OFF");
    if (given !== handoverCode(order.id)) {
      if (counted.handoverTries % TRIES_BEFORE_WAIT === 0) await prisma.order.update({ where: { id: order.id }, data: { handoverLockedUntil: new Date(now.getTime() + WAIT_MINUTES * 60_000) } });
      throw new AppError("That code doesn't match this order. Ask the buyer to open their order page and check the order number.", 409, undefined, "CODE_WRONG");
    }
    const done = await handOver(order, { actorId: userId, actorType: "vendor" }, now, null);
    if (done) await tellBuyer(order.id, { title: "Enjoy your meal", body: "Your order was handed over.", emailToo: false });
    return { confirmed: true, paidNow: true };
  },

  /** The buyer never came. Their time to object runs before the cook is paid. */
  async markMissed(userId: string, orderId: string) {
    const { order, timeZone } = await cookOrder(userId, orderId);
    assertWaiting(order);
    if (order.fulfilment !== "COLLECTION") throw new AppError("This is only for orders the buyer collects.", 409);
    if (order.fulfilOn && order.fulfilTo && momentOf(dateToDay(order.fulfilOn), order.fulfilTo, timeZone) > new Date()) throw new AppError(`Wait until ${order.fulfilTo}, when the collection time ends.`, 409, undefined, "TOO_EARLY");
    const marked = await prisma.order.updateMany({ where: { id: order.id, status: { in: AWAITING_HANDOVER }, missedAt: null }, data: { status: "DISPATCHED", missedAt: new Date(), earningsDueAt: new Date(Date.now() + REPORT_WINDOW_HOURS * HOUR) } });
    if (marked.count === 1) await tellBuyer(order.id, { title: "You missed your collection", body: `The cook had your food ready and didn't see you. Message the cook now to arrange another time. If this is wrong, tell us within ${REPORT_WINDOW_HOURS} hours from your order page.`, button: "See my order" });
    return { missed: true };
  },

  /** K03. "I'm outside." */
  async buyerArrived(order: Order) {
    assertWaiting(order);
    const today = localDay(new Date(), await kitchenTimeZone(order.vendorId!));
    if (order.fulfilment !== "COLLECTION" || !order.fulfilOn || dateToDay(order.fulfilOn) !== today) throw new AppError("You can use this on your collection day.", 409, undefined, "TOO_EARLY");
    const told = await prisma.order.updateMany({ where: { id: order.id, OR: [{ buyerArrivedAt: null }, { buyerArrivedAt: { lt: new Date(Date.now() - 5 * 60_000) } }] }, data: { buyerArrivedAt: new Date() } });
    if (told.count === 1) {
      const [gift, buyer] = await Promise.all([giftOfOrder(order.id), prisma.user.findUnique({ where: { id: order.buyerId }, select: { name: true } })]);
      await tellCook(order.vendorId!, { title: `${firstName(gift?.recipientName ?? buyer?.name ?? "") || "Your buyer"} is outside`, body: `Collecting order ${order.orderNumber}.`, orderId: order.id });
    }
    return { told: true };
  },

  /** "I've got my food." */
  async buyerReceived(order: Order, actorId: string) {
    if (order.status === "DELIVERED" || order.status === "COMPLETED") return { received: true };
    assertWaiting(order);
    if (order.fulfilment === "COURIER" ? order.status !== "DISPATCHED" : !order.fulfilOn || dateToDay(order.fulfilOn) > localDay(new Date(), await kitchenTimeZone(order.vendorId!))) throw new AppError("You can use this on the day you get your food.", 409, undefined, "TOO_EARLY");
    if (order.fulfilment === "COURIER" && (await prisma.mealParcel.count({ where: { orderId: order.id, outcome: "SEND_AGAIN" } })) > 0) throw new AppError("The kitchen is sending you a new parcel. Tell us when that one comes.", 409, undefined, "TOO_EARLY");
    const done = await handOver(order, { actorId, actorType: "user" }, new Date(), null);
    if (done) await tellCook(order.vendorId!, { title: "Your buyer has their food", body: `Order ${order.orderNumber} is complete. Your earnings are in your balance.`, orderId: order.id });
    return { received: true };
  },

  /** Daily job: pays cooks whose wait is over, closes missed collections, and reminds cooks who forgot. */
  async settle(now = new Date()) {
    const notHeld = { payment: { status: "SUCCEEDED" as const }, walletTransactions: { none: { type: "PENDING_TO_AVAILABLE" as const } } };
    const forgottenBefore = dayToDate(dateToDay(new Date(now.getTime() - FORGOTTEN_DAYS * 24 * HOUR)));
    // A late parcel gets longer to turn up before the cook is paid.
    const lateSince = new Date(now.getTime() - LATE_PARCEL_DAYS * 24 * HOUR);
    // A dispute settled for the cook, or by a part refund, leaves the order complete with nothing scheduled.
    await prisma.order.updateMany({ where: { fulfilment: { not: null }, status: "COMPLETED", earningsDueAt: null }, data: { earningsDueAt: now } });
    await prisma.order.updateMany({
      where: { status: "DISPATCHED", earningsDueAt: null,
        // A parcel counts from the day it should arrive, and never while the cook owes a new one or a refund.
        OR: [{ fulfilment: { notIn: ["COURIER"] }, fulfilOn: { lt: forgottenBefore } }, { fulfilment: "COURIER", arriveOn: { lt: forgottenBefore }, parcels: { none: { OR: [{ outcome: { in: ["SEND_AGAIN", "REFUND"] } }, { outcome: "WAIT", problemAt: { gt: lateSince } }] } } }],
      },
      data: { earningsDueAt: now },
    });
    const due = await prisma.order.findMany({ where: { fulfilment: { not: null }, earningsDueAt: { lte: now }, status: { in: ["DISPATCHED", "DELIVERED", "COMPLETED"] }, ...notHeld }, select: { id: true, status: true }, take: 500 });
    let paid = 0;
    for (const order of due) {
      if (!(await payCook(order.id))) continue;
      paid += 1;
      if (order.status === "DISPATCHED") await prisma.order.updateMany({ where: { id: order.id, status: "DISPATCHED" }, data: { status: "COMPLETED", deliveredAt: now } });
    }
    const forgotten = await prisma.order.findMany({
      where: { fulfilment: { not: null }, status: { in: AWAITING_HANDOVER }, missedAt: null, earningsDueAt: null, fulfilOn: { lt: dayToDate(dateToDay(now)), gte: dayToDate(dateToDay(new Date(now.getTime() - 14 * 24 * HOUR))) } },
      select: { id: true, orderNumber: true, vendorId: true, fulfilment: true, status: true }, take: 500,
    });
    for (const order of forgotten.filter((entry) => entry.fulfilment !== "COURIER" || entry.status !== "DISPATCHED")) await tellCook(order.vendorId!, { title: order.fulfilment === "COURIER" ? "Did you send this parcel?" : "Did you hand this order over?", body: order.fulfilment === "COURIER" ? `Mark order ${order.orderNumber} as sent, or refund the buyer.` : `Confirm order ${order.orderNumber} so you can be paid.`, orderId: order.id, dedupeKey: `handover-forgotten:${order.id}` });
    const owed = await prisma.mealParcel.findMany({ where: { outcome: "SEND_AGAIN", problemAt: { lt: new Date(now.getTime() - 48 * HOUR) }, order: { status: "DISPATCHED" } }, select: { id: true, vendorId: true, order: { select: { id: true, orderNumber: true } } }, take: 500 });
    for (const parcel of owed) await tellCook(parcel.vendorId, { title: "Send the new parcel", body: `The buyer of order ${parcel.order.orderNumber} is waiting for it. Send it, or refund them.`, orderId: parcel.order.id, dedupeKey: `parcel-owed:${parcel.id}` });
    return { due: due.length, paid, reminded: forgotten.length };
  },
};
