import type { Order, OrderStatus } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { shortCode } from "../../shared/utils/signed-id";
import { localDay } from "./home-cook-eligibility";
import { RELEASED } from "./kitchen-use";
import { dateToDay } from "./kitchen-calendar";
import { marketFoodRulesService } from "./market-food-rules.service";

export interface Handover {
  kind: "COLLECTION" | "LOCAL_DELIVERY";
  /** Heading in the kitchen's own words, such as Collection or Pickup. */
  label: string;
  date: string;
  /** Ready to show, such as "Thursday 24 December, 12:00 to 14:00". */
  when: string;
  address: string | null;
  /** The collection point's name, or null when it is the kitchen or the buyer's own address. */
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

type HandoverOrder = Pick<Order, "id" | "vendorId" | "status" | "fulfilment" | "fulfilOn" | "fulfilFrom" | "fulfilTo" | "deliveryAddress" | "buyerArrivedAt" | "missedAt" | "earningsDueAt" | "collectionPointId" | "groupOrderId">;

/** When and where a meal changes hands, or null for foodstuffs. The kitchen's address is given only for an order that is paid and still on. */
export async function handoverOf(order: HandoverOrder): Promise<Handover | null> {
  // Chef visits and dining events have their own page with the details.
  if (!order.vendorId || !order.fulfilment || !order.fulfilOn || order.fulfilment === "AT_EVENT") return null;
  const [profile, schedule, point, group] = await Promise.all([
    prisma.homeCookProfile.findUnique({ where: { vendorId: order.vendorId }, select: { countryCode: true, regionCode: true } }),
    prisma.kitchenSchedule.findUnique({ where: { vendorId: order.vendorId }, select: { collectionAddress: true, collectionNote: true } }),
    order.collectionPointId ? prisma.collectionPoint.findUnique({ where: { id: order.collectionPointId }, select: { name: true, address: true, note: true } }) : null,
    order.groupOrderId ? prisma.groupOrder.findUnique({ where: { id: order.groupOrderId }, select: { organiserName: true, deliveryAddress: true } }) : null,
  ]);
  const rules = profile ? (await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode)).rules : null;
  const day = new Intl.DateTimeFormat(rules?.dateLocale ?? "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(order.fulfilOn);
  const collecting = order.fulfilment === "COLLECTION";
  const settled = order.status !== "PENDING" && !RELEASED.includes(order.status);
  return {
    kind: collecting ? "COLLECTION" : "LOCAL_DELIVERY",
    label: collecting ? rules?.words.collection ?? "Collection" : "Delivery",
    date: dateToDay(order.fulfilOn),
    when: `${day}, ${order.fulfilFrom} to ${order.fulfilTo}`,
    address: collecting ? (settled ? (point ? point.address : schedule?.collectionAddress ?? null) : null) : group ? (settled ? group.deliveryAddress : null) : order.deliveryAddress,
    place: point?.name ?? null,
    group: group ? `${group.organiserName}'s group order` : null,
    note: collecting && settled ? (point ? point.note : schedule?.collectionNote ?? null) : null,
    ready: order.status === "DISPATCHED",
    done: order.status === "DELIVERED" || order.status === "COMPLETED",
    arrivedAt: order.buyerArrivedAt,
    missedAt: order.missedAt,
    paidAfter: order.earningsDueAt,
  };
}

export async function buyerHandoverOf(order: HandoverOrder, now = new Date()): Promise<BuyerHandover | null> {
  const handover = await handoverOf(order);
  if (!handover) return null;
  const waiting = AWAITING_HANDOVER.includes(order.status);
  const today = localDay(now, await kitchenTimeZone(order.vendorId!));
  return {
    ...handover,
    code: waiting ? handoverCode(order.id) : null,
    canArrive: waiting && handover.kind === "COLLECTION" && handover.date === today,
    canReceive: waiting && handover.date <= today,
  };
}

export async function kitchenTimeZone(vendorId: string): Promise<string> {
  const profile = await prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { timeZone: true } });
  return profile?.timeZone ?? "UTC";
}
