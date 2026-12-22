/** "Your group delivery" (handbook F05): one list for the cook of everything handed over at one place or for one group. */
import type { OrderStatus, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { firstName } from "../public-stores/gifts";
import { groupTitle, isGroupOpen } from "./group-orders.service";
import { isPointOpen, pointUrl } from "./collection-points.service";
import { handoverService } from "./handover.service";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { asList, oneOf, requiredText, type Input } from "./input";
import { addDays, dateToDay, dayToDate } from "./kitchen-calendar";
import { RELEASED } from "./kitchen-use";
import { AWAITING_HANDOVER } from "./meal-handover";

const KINDS = ["POINT", "GROUP"] as const;
type Kind = (typeof KINDS)[number];
const DONE: OrderStatus[] = ["DELIVERED", "COMPLETED"];
const LOOK_BACK_DAYS = 14;
/** Buyers are told in small batches, so a big group doesn't send everything at once. */
const AT_ONCE = 5;

const ORDER = {
  id: true, orderNumber: true, status: true, packedAt: true, missedAt: true, buyerArrivedAt: true, handoverNote: true, fulfilOn: true, fulfilFrom: true, fulfilTo: true,
  buyer: { select: { name: true } },
  checkout: { select: { gift: { select: { recipientName: true } } } },
  groupOrder: { select: { organiserName: true } },
  kitchenChanges: { where: { outcome: { in: ["WAITING", "REFUNDING", "FAILED"] } }, select: { outcome: true } },
  items: { select: { productTitle: true, quantity: true, buyerNote: true } },
} satisfies Prisma.OrderSelect;
type Row = Prisma.OrderGetPayload<{ select: typeof ORDER }>;

/** One word for where each order is, in the order a cook works through them. */
type Step = "TO_PACK" | "PACKED" | "READY" | "MISSED" | "HANDED_OVER" | "REFUNDED";
function stepOf(order: Row): Step {
  if (RELEASED.includes(order.status) || order.kitchenChanges.some((change) => change.outcome !== "WAITING")) return "REFUNDED";
  if (DONE.includes(order.status)) return "HANDED_OVER";
  if (order.missedAt) return "MISSED";
  if (order.status === "DISPATCHED") return "READY";
  return order.packedAt ? "PACKED" : "TO_PACK";
}
/** A payment that never happened is not part of a delivery. A refunded order is, so the cook sees what became of it. */
const REAL: Prisma.OrderWhereInput = { status: { notIn: ["PENDING", "FAILED"] }, payment: { status: { notIn: ["PENDING", "FAILED"] } } };
const linkedTo = (kind: Kind, id: string): Prisma.OrderWhereInput => (kind === "POINT" ? { collectionPointId: id } : { groupOrderId: id });

async function ownGroup(vendorId: string, kindValue: unknown, id: string) {
  const kind = oneOf(kindValue, "group", KINDS);
  if (kind === "POINT") {
    const point = await prisma.collectionPoint.findFirst({ where: { id, vendorId }, include: { cookingDay: true, vendor: { select: { storeSlug: true } } } });
    if (!point) throw new AppError("Group delivery not found", 404);
    return {
      kind, id, title: point.name, date: dateToDay(point.cookingDay.date), from: point.fromTime, to: point.toTime, fulfilment: "COLLECTION" as const,
      address: point.address as string | null, note: point.note, host: { name: point.hostName, contact: point.hostContact } as { name: string; contact: string | null } | null,
      takingOrders: isPointOpen(point, point.cookingDay), closed: point.status, minOrders: point.minOrders, maxOrders: point.maxOrders, goAhead: point.goAhead, shareUrl: pointUrl(point.vendor.storeSlug, id) as string | null,
    };
  }
  const group = await prisma.groupOrder.findFirst({ where: { id, vendorId }, include: { cookingDay: true, collectionPoint: true } });
  if (!group) throw new AppError("Group delivery not found", 404);
  const schedule = group.fulfilment === "COLLECTION" && !group.collectionPoint ? await prisma.kitchenSchedule.findUnique({ where: { vendorId }, select: { collectionAddress: true, collectionNote: true } }) : null;
  return {
    kind, id, title: groupTitle(group), date: dateToDay(group.date), from: group.fromTime, to: group.toTime, fulfilment: group.fulfilment === "LOCAL_DELIVERY" ? ("LOCAL_DELIVERY" as const) : ("COLLECTION" as const),
    address: group.collectionPoint?.address ?? schedule?.collectionAddress ?? group.deliveryAddress, note: group.collectionPoint?.note ?? schedule?.collectionNote ?? null, host: null,
    takingOrders: isGroupOpen(group), closed: group.status, minOrders: null, maxOrders: null, goAhead: null, shareUrl: null,
  };
}

function countUp(orders: Row[]) {
  const packing = new Map<string, number>();
  for (const order of orders) for (const item of order.items) packing.set(item.productTitle, (packing.get(item.productTitle) ?? 0) + item.quantity);
  return [...packing].map(([title, quantity]) => ({ title, quantity })).sort((a, b) => b.quantity - a.quantity || a.title.localeCompare(b.title));
}

export const groupDeliveriesService = {
  async list(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const since = dayToDate(addDays(today, -LOOK_BACK_DAYS));
    const orders = { where: REAL, select: { status: true } };
    const [points, groups] = await Promise.all([
      prisma.collectionPoint.findMany({ where: { vendorId: vendor.id, cookingDay: { date: { gte: since }, status: { not: "DRAFT" } } }, include: { cookingDay: true, orders }, take: 100 }),
      // Anyone can start a group from the store, so the cook hears of it once somebody has paid.
      prisma.groupOrder.findMany({ where: { vendorId: vendor.id, date: { gte: since }, orders: { some: REAL } }, include: { collectionPoint: { select: { name: true } }, orders }, take: 100 }),
    ]);
    const count = (rows: { status: OrderStatus }[]) => ({ orders: rows.filter((row) => !RELEASED.includes(row.status)).length, handedOver: rows.filter((row) => DONE.includes(row.status)).length });
    const items = [
      ...points.map((point) => ({ kind: "POINT" as Kind, id: point.id, title: point.name, date: dateToDay(point.cookingDay.date), from: point.fromTime, to: point.toTime, where: point.area, status: point.status, ...count(point.orders) })),
      ...groups.map((group) => ({ kind: "GROUP" as Kind, id: group.id, title: groupTitle(group), date: dateToDay(group.date), from: group.fromTime, to: group.toTime, where: group.collectionPoint ? `At ${group.collectionPoint.name}` : group.fulfilment === "LOCAL_DELIVERY" ? "One delivery address" : "At your kitchen", status: group.status, ...count(group.orders) })),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.from.localeCompare(b.from));
    return { today, upcoming: items.filter((item) => item.date >= today), past: items.filter((item) => item.date < today).reverse() };
  },

  async get(userId: string, kind: unknown, id: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const group = await ownGroup(vendor.id, kind, id);
    const rows = await prisma.order.findMany({ where: { vendorId: vendor.id, ...linkedTo(group.kind, id), ...REAL }, select: ORDER, orderBy: [{ createdAt: "asc" }], take: 1000 });
    const orders = rows.map((order) => ({
      id: order.id, orderNumber: order.orderNumber,
      buyer: firstName(order.checkout?.gift?.recipientName ?? order.buyer.name) || "Buyer",
      group: group.kind === "POINT" && order.groupOrder ? groupTitle(order.groupOrder) : null,
      items: order.items.map((item) => `${item.quantity} × ${item.productTitle}`),
      notes: order.items.flatMap((item) => item.buyerNote ?? []),
      step: stepOf(order), arrived: order.buyerArrivedAt !== null,
      askedNewDate: order.kitchenChanges.some((change) => change.outcome === "WAITING"),
      // A buyer who agreed to a new date is no longer part of this day's delivery.
      movedTo: order.fulfilOn && dateToDay(order.fulfilOn) !== group.date ? dateToDay(order.fulfilOn) : null,
    }));
    const here = (order: { step: Step; movedTo: string | null }) => order.step !== "REFUNDED" && order.movedTo === null;
    const count = (...steps: Step[]) => orders.filter((order) => here(order) && steps.includes(order.step)).length;
    return {
      ...group, today: localDay(new Date(), profile.timeZone),
      orders,
      packing: countUp(rows.filter((_, index) => here(orders[index]))),
      totals: { orders: orders.filter(here).length, toPack: count("TO_PACK"), packed: count("PACKED"), ready: count("READY"), missed: count("MISSED"), handedOver: count("HANDED_OVER"), refunded: orders.filter((order) => order.step === "REFUNDED").length },
    };
  },

  async setPacked(userId: string, kind: unknown, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const group = await ownGroup(vendor.id, kind, id);
    const orderIds = asList(input.orderIds, "Orders", 1000).map((value) => requiredText(value, "Order", 60));
    await prisma.order.updateMany({ where: { id: { in: orderIds }, vendorId: vendor.id, ...linkedTo(group.kind, id), status: { in: ["PAID", "CONFIRMED", "PROCESSING"] } }, data: { packedAt: input.packed === false ? null : new Date() } });
    return this.get(userId, kind, id);
  },

  /**
   * "Confirm delivery": the packed bags are at the place, or on the way to it,
   * and each buyer is told to come with their own code. Anything not packed is
   * left alone for the cook to refund or move.
   */
  async confirm(userId: string, kind: unknown, id: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const group = await ownGroup(vendor.id, kind, id);
    const today = localDay(new Date(), profile.timeZone);
    if (group.date > today) throw new AppError("You can confirm this on the day itself.", 409, undefined, "TOO_EARLY");
    const ready = await prisma.order.findMany({ where: { vendorId: vendor.id, ...linkedTo(group.kind, id), fulfilOn: dayToDate(group.date), packedAt: { not: null }, status: { in: ["PAID", "CONFIRMED", "PROCESSING"] } }, select: { id: true } });
    if (ready.length === 0) throw new AppError("Tick the orders you have packed first.", 409, undefined, "NOTHING_PACKED");
    for (let start = 0; start < ready.length; start += AT_ONCE) await Promise.all(ready.slice(start, start + AT_ONCE).map((order) => handoverService.markReady(userId, order.id)));
    return this.get(userId, kind, id);
  },

  /** The group delivery can't happen. New orders stop first, then the cook decides between a refund and a new date for the orders returned here. */
  async stop(userId: string, kind: unknown, id: string) {
    const { vendor } = await requireKitchen(userId);
    const group = await ownGroup(vendor.id, kind, id);
    if (group.kind === "POINT") await prisma.collectionPoint.updateMany({ where: { id, status: "OPEN" }, data: { status: "CLOSED" } });
    else await prisma.groupOrder.updateMany({ where: { id, status: "OPEN" }, data: { status: "CLOSED" } });
    const orders = await prisma.order.findMany({ where: { vendorId: vendor.id, ...linkedTo(group.kind, id), fulfilOn: dayToDate(group.date), status: { in: ["PENDING", ...AWAITING_HANDOVER] } }, select: { id: true }, take: 500 });
    return { orderIds: orders.map((order) => order.id) };
  },
};
