import type { Order, OrderStatus } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { shortCode } from "../../shared/utils/signed-id";
import { localDay } from "./home-cook-eligibility";
import { RELEASED } from "./kitchen-use";
import { dateToDay } from "./kitchen-calendar";
import { marketFoodRulesService } from "./market-food-rules.service";

/** With no code from the buyer, they get this long to say something is wrong before the cook is paid. */
export const REPORT_WINDOW_HOURS = 24;

/** Someone who tapped their card at a stall has their food in their hand, so the order is done as it is paid. */
export const handedOverAtStall = (now = new Date()) => ({ status: "DELIVERED" as const, deliveredAt: now, earningsDueAt: new Date(now.getTime() + REPORT_WINDOW_HOURS * 3_600_000) });

export interface ParcelView {
  carrier: string;
  tracking: string | null;
  sentAt: Date;
  problem: string | null;
  outcome: string | null;
  /** How many parcels went out for this order. */
  sent: number;
}
export interface Handover {
  kind: "COLLECTION" | "LOCAL_DELIVERY" | "COURIER";
  /** Heading in the kitchen's own words, such as Collection or Pickup. */
  label: string;
  date: string;
  /** Ready to show, such as "Thursday 24 December, 12:00 to 14:00". */
  when: string;
  address: string | null;
  /** The collection point's or market stall's name, or null when it is the kitchen or the buyer's own address. */
  place: string | null;
  /** Such as "Ada's group order". */
  group: string | null;
  note: string | null;
  /** The cook has it ready, or is on the way with it. */
  ready: boolean;
  done: boolean;
  arrivedAt: Date | null;
  missedAt: Date | null;
  /** When the cook is paid, once it is handed over. */
  paidAfter: Date | null;
  /** The courier this kitchen usually uses, for an order that goes by courier. */
  carrier: string | null;
  /** The latest parcel, once a courier order was sent. */
  parcel: ParcelView | null;
}
/** What only the buyer may see and do. */
export interface BuyerHandover extends Handover {
  /** Read out to the cook, who types it in. Null until paid and after the food has changed hands. */
  code: string | null;
  canArrive: boolean;
  canReceive: boolean;
}

export const handoverCode = (orderId: string): string => shortCode("handover", orderId);
/** Paid, still on, and the food hasn't changed hands. */
export const AWAITING_HANDOVER: OrderStatus[] = ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED"];

type HandoverOrder = Pick<Order, "id" | "vendorId" | "status" | "fulfilment" | "fulfilOn" | "fulfilFrom" | "fulfilTo" | "deliveryAddress" | "buyerArrivedAt" | "missedAt" | "earningsDueAt" | "collectionPointId" | "groupOrderId" | "arriveOn" | "stallId">;

/** When and where a meal changes hands, or null for foodstuffs. The kitchen's address is given only for an order that is paid and still on. */
export async function handoverOf(order: HandoverOrder): Promise<Handover | null> {
  // Chef visits and dining events have their own page with the details.
  if (!order.vendorId || !order.fulfilment || !order.fulfilOn || order.fulfilment === "AT_EVENT") return null;
  const byCourier = order.fulfilment === "COURIER";
  const [profile, schedule, point, group, parcels, courier] = await Promise.all([
    prisma.homeCookProfile.findUnique({ where: { vendorId: order.vendorId }, select: { countryCode: true, regionCode: true } }),
    prisma.kitchenSchedule.findUnique({ where: { vendorId: order.vendorId }, select: { collectionAddress: true, collectionNote: true } }),
    order.collectionPointId ? prisma.collectionPoint.findUnique({ where: { id: order.collectionPointId }, select: { name: true, address: true, note: true } }) : order.stallId ? prisma.stall.findUnique({ where: { id: order.stallId }, select: { name: true, address: true, note: true } }) : null,
    order.groupOrderId ? prisma.groupOrder.findUnique({ where: { id: order.groupOrderId }, select: { organiserName: true, deliveryAddress: true } }) : null,
    byCourier ? prisma.mealParcel.findMany({ where: { orderId: order.id }, orderBy: { sentAt: "desc" } }) : [],
    byCourier ? prisma.kitchenCourier.findUnique({ where: { vendorId: order.vendorId }, select: { carrier: true } }) : null,
  ]);
  const rules = profile ? (await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode)).rules : null;
  const longDay = (date: Date) => new Intl.DateTimeFormat(rules?.dateLocale ?? "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(date);
  const day = longDay(order.fulfilOn);
  const collecting = order.fulfilment === "COLLECTION";
  const settled = order.status !== "PENDING" && !RELEASED.includes(order.status);
  return {
    kind: collecting ? "COLLECTION" : byCourier ? "COURIER" : "LOCAL_DELIVERY",
    label: collecting ? rules?.words.collection ?? "Collection" : byCourier ? "Delivery by courier" : "Delivery",
    date: dateToDay(order.fulfilOn),
    when: byCourier ? `${parcels.length > 0 ? "Sent" : "Goes out"} ${longDay(parcels[0]?.sentAt ?? order.fulfilOn)}, arrives ${longDay(order.arriveOn ?? order.fulfilOn)}` : `${day}, ${order.fulfilFrom} to ${order.fulfilTo}`,
    address: collecting ? (settled ? (point ? point.address : schedule?.collectionAddress ?? null) : null) : group ? (settled ? group.deliveryAddress : null) : order.deliveryAddress,
    place: point?.name ?? null,
    group: group ? `${group.organiserName}'s group order` : null,
    note: collecting && settled ? (point ? point.note : schedule?.collectionNote ?? null) : null,
    ready: order.status === "DISPATCHED",
    done: order.status === "DELIVERED" || order.status === "COMPLETED",
    arrivedAt: order.buyerArrivedAt,
    missedAt: order.missedAt,
    paidAfter: order.earningsDueAt,
    carrier: courier?.carrier ?? null,
    parcel: parcels[0] ? { carrier: parcels[0].carrier, tracking: parcels[0].tracking, sentAt: parcels[0].sentAt, problem: parcels[0].problem, outcome: parcels[0].outcome, sent: parcels.length } : null,
  };
}

export async function buyerHandoverOf(order: HandoverOrder, now = new Date()): Promise<BuyerHandover | null> {
  const handover = await handoverOf(order);
  if (!handover) return null;
  const waiting = AWAITING_HANDOVER.includes(order.status);
  const today = localDay(now, await kitchenTimeZone(order.vendorId!));
  return {
    ...handover,
    // A courier has no code to ask for; the buyer says when it came.
    code: waiting && handover.kind !== "COURIER" ? handoverCode(order.id) : null,
    canArrive: waiting && handover.kind === "COLLECTION" && handover.date === today,
    canReceive: waiting && (handover.kind === "COURIER" ? handover.parcel !== null && handover.parcel.outcome !== "SEND_AGAIN" : handover.date <= today),
  };
}

export async function kitchenTimeZone(vendorId: string): Promise<string> {
  const profile = await prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { timeZone: true } });
  return profile?.timeZone ?? "UTC";
}
