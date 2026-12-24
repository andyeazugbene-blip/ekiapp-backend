/** Sellers of foodstuffs and cooked food: adding the other side, one Today list, and how each side is doing (handbook CX07 and CX09). */
import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { resolveMarketCode } from "../../shared/currency";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { partLine } from "../products/kit-contents";
import { readKitParts } from "../products/kit-stock";
import { packingNote } from "../public-stores/gifts";
import { vendorMarketsService } from "../vendors/vendor-markets.service";
import { BUYER_COUNTED_ORDER_STATUSES } from "../vendors/vendor-offer-audience.service";
import { localDay } from "./home-cook-eligibility";
import { homeCookSetupService, requireKitchen, sellsFoodstuffs } from "./home-cook-setup.service";
import { dateToDay, dayToDate } from "./kitchen-calendar";
import { ordersFor } from "./kitchen-prep.service";
import { shortStockText } from "./kitchen-reminders";
import { shortIngredients } from "./shopping-lists.service";

/** Cooked food, chef visits and events are the Home Cook side. Everything else is foodstuffs. */
const COOKED = { OR: [{ mealMethod: { not: null } }, { bookingId: { not: null } }, { sessionId: { not: null } }] } satisfies Prisma.OrderWhereInput;
const PACKED = { mealMethod: null, bookingId: null, sessionId: null } satisfies Prisma.OrderWhereInput;
const TO_PACK = ["PAID", "CONFIRMED", "PROCESSING", "PAYMENT_SECURED", "VENDOR_CONFIRMED"] as const;
const isCooked = (order: { mealMethod: string | null; bookingId: string | null; sessionId: string | null }) => Boolean(order.mealMethod || order.bookingId || order.sessionId);

export interface TodayItem {
  key: string;
  kind: "PACK" | "COOK" | "VISIT" | "EVENT";
  /** Opens the right screen: an Eki order, an outside order, a booking or an event date. */
  open: { type: "ORDER" | "OUTSIDE_ORDER" | "BOOKING" | "EVENT"; id: string };
  title: string;
  who: string;
  lines: string[];
  /** Local time, "2026-12-22 16:00". The list is in this order. */
  at: string;
  until: string | null;
  ready: boolean;
  /** Handbook D01: what the day can be filtered by. */
  side: "FOODSTUFF" | "MEAL" | "PARTY" | "CHEF" | "EXPERIENCE";
  handover: "COLLECTION" | "DELIVERY" | null;
}

export interface UpcomingItem { key: string; open: TodayItem["open"]; title: string; date: string; from: string; line: string }

/** What is coming up in the next two weeks, and what is waiting for the seller. */
async function aheadOf(vendorId: string, date: string) {
  const after = { gt: dayToDate(date), lte: new Date(dayToDate(date).getTime() + 14 * 86_400_000) };
  const [bookings, sessions, toAccept, mealsToAccept, toQuote, balances] = await Promise.all([
    prisma.serviceBooking.findMany({ where: { vendorId, status: "BOOKED", date: after }, orderBy: [{ date: "asc" }, { fromTime: "asc" }], take: 6, select: { id: true, occasion: true, date: true, fromTime: true, guests: true } }),
    prisma.experienceSession.findMany({ where: { vendorId, status: "OPEN", date: after }, orderBy: [{ date: "asc" }, { fromTime: "asc" }], take: 6, select: { id: true, date: true, fromTime: true, capacity: true, experience: { select: { product: { select: { title: true } } } }, _count: { select: { tickets: { where: { order: { status: { in: BUYER_COUNTED_ORDER_STATUSES } } } } } } } }),
    prisma.order.count({ where: { vendorId, status: { in: ["PAID", "PAYMENT_SECURED"] }, bookingId: null, sessionId: null } }),
    prisma.order.count({ where: { vendorId, status: { in: ["PAID", "PAYMENT_SECURED"] }, bookingId: null, sessionId: null, mealMethod: { not: null } } }),
    prisma.serviceBooking.count({ where: { vendorId, status: "REQUESTED" } }),
    prisma.serviceBooking.count({ where: { vendorId, status: "BOOKED", quotes: { some: { status: "ACCEPTED", depositInCents: { gt: 0 } } }, orders: { none: { bookingPart: "BALANCE", status: { in: BUYER_COUNTED_ORDER_STATUSES } } } } }),
  ]);
  const upcoming: UpcomingItem[] = [
    ...bookings.map((booking): UpcomingItem => ({ key: booking.id, open: { type: "BOOKING", id: booking.id }, title: booking.occasion, date: dateToDay(booking.date), from: booking.fromTime, line: `${booking.guests} guests` })),
    ...sessions.map((session): UpcomingItem => ({ key: session.id, open: { type: "EVENT", id: session.id }, title: session.experience.product.title, date: dateToDay(session.date), from: session.fromTime, line: `${session._count.tickets} of ${session.capacity} seats taken` })),
  ];
  upcoming.sort((a, b) => `${a.date} ${a.from}`.localeCompare(`${b.date} ${b.from}`));
  return { upcoming: upcoming.slice(0, 6), needs: { toAccept, mealsToAccept, toQuote, balances } };
}

/** One list for the day in time order: foodstuff orders waiting to be packed, then food to cook by its time. */
export async function todayList(userId: string, now = new Date()) {
  const { vendor, profile } = await requireKitchen(userId);
  const date = localDay(now, profile.timeZone);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: profile.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const localTime = (at: Date) => `${localDay(at, profile.timeZone)} ${clock.format(at)}`;
  const [packs, cooked, visits, events, ahead, short] = await Promise.all([
    sellsFoodstuffs(vendor.sellingCategories)
      ? prisma.order.findMany({ where: { vendorId: vendor.id, ...PACKED, status: { in: [...TO_PACK] } }, select: { id: true, orderNumber: true, createdAt: true, buyer: { select: { name: true } }, checkout: { select: { gift: true } }, items: { select: { quantity: true, productTitle: true, kitParts: true } } }, orderBy: { createdAt: "asc" }, take: 200 })
      : [],
    ordersFor(vendor.id, date),
    prisma.serviceBooking.findMany({ where: { vendorId: vendor.id, kind: "PRIVATE_CHEF", status: "BOOKED", date: dayToDate(date) }, select: { id: true, occasion: true, fromTime: true, guests: true, area: true, buyer: { select: { name: true } } } }),
    prisma.experienceSession.findMany({ where: { vendorId: vendor.id, status: "OPEN", date: dayToDate(date) }, select: { id: true, fromTime: true, toTime: true, experience: { select: { product: { select: { title: true } } } }, _count: { select: { tickets: { where: { order: { status: { in: BUYER_COUNTED_ORDER_STATUSES } } } } } } } }),
    aheadOf(vendor.id, date),
    shortIngredients(vendor, profile.timeZone, now),
  ]);
  const first = (name: string) => name.split(" ")[0] || "Buyer";
  const items: TodayItem[] = [
    ...packs.map((order): TodayItem => ({
      key: order.id, kind: "PACK", open: { type: "ORDER", id: order.id }, title: order.orderNumber, who: first(order.checkout?.gift?.recipientName ?? order.buyer.name), at: localTime(order.createdAt), until: null, ready: false, side: "FOODSTUFF", handover: null,
      lines: order.items.flatMap((item) => [`${item.quantity} × ${item.productTitle}`, ...readKitParts(item.kitParts).map((part) => `   ${partLine({ ...part, quantity: part.quantity * item.quantity })}`)]).concat(order.checkout?.gift ? [packingNote(order.checkout.gift)] : []),
    })),
    ...cooked.sure.filter((order) => order.status !== "DONE").map((order): TodayItem => ({
      key: order.id, kind: "COOK", open: { type: order.kind === "EKI" ? "ORDER" : "OUTSIDE_ORDER", id: order.id }, title: order.number, who: order.buyer, at: `${date} ${order.from}`, until: order.to || null, ready: order.status === "READY",
      side: order.party ? "PARTY" : "MEAL", handover: order.fulfilment === "COLLECTION" ? "COLLECTION" : "DELIVERY",
      lines: order.lines.map((line) => `${line.quantity} × ${[line.title, line.size, ...line.choices.map((choice) => choice.label)].filter(Boolean).join(", ")}`).concat(order.kind === "EKI" && order.notes ? [order.notes] : []),
    })),
    ...visits.map((visit): TodayItem => ({ key: visit.id, kind: "VISIT", open: { type: "BOOKING", id: visit.id }, title: visit.occasion, who: first(visit.buyer.name), at: `${date} ${visit.fromTime}`, until: null, ready: false, side: "CHEF", handover: null, lines: [`${visit.guests} guests, ${visit.area}`] })),
    ...events.map((event): TodayItem => ({ key: event.id, kind: "EVENT", open: { type: "EVENT", id: event.id }, title: event.experience.product.title, who: "", at: `${date} ${event.fromTime}`, until: event.toTime, ready: false, side: "EXPERIENCE", handover: null, lines: [`${event._count.tickets} booked`] })),
  ];
  items.sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
  const portions = cooked.sure.filter((order) => order.status !== "DONE" && order.status !== "READY").reduce((sum, order) => sum + order.lines.reduce((count, line) => count + line.portions, 0), 0);
  return { date, toPack: packs.length, toCook: items.length - packs.length, portions, items, ...ahead, shortStock: short ? shortStockText(short) : null };
}

const PERIODS = { "30d": 30, "90d": 90, all: null } as const;

/** CX09. Earnings are what this seller keeps from paid orders, before any withdrawal fee. */
export async function sidesReport(userId: string, rawPeriod: unknown, now = new Date()) {
  const { vendor } = await requireKitchen(userId);
  const period = typeof rawPeriod === "string" && rawPeriod in PERIODS ? (rawPeriod as keyof typeof PERIODS) : "30d";
  const days = PERIODS[period];
  const counted = { vendorId: vendor.id, status: { in: BUYER_COUNTED_ORDER_STATUSES }, ...(days ? { createdAt: { gte: new Date(now.getTime() - days * 86_400_000) } } : {}) } satisfies Prisma.OrderWhereInput;
  const [orders, kits, other] = await Promise.all([
    prisma.order.findMany({ where: { ...counted, currency: { equals: vendor.currency, mode: "insensitive" } }, select: { id: true, buyerId: true, vendorEarnings: true, mealMethod: true, bookingId: true, sessionId: true } }),
    prisma.kit.findMany({ where: { vendorId: vendor.id }, select: { productId: true, mealId: true, product: { select: { title: true } }, meal: { select: { product: { select: { title: true } } } } } }),
    prisma.order.count({ where: { ...counted, NOT: { currency: { equals: vendor.currency, mode: "insensitive" } } } }),
  ]);
  const side = (rows: typeof orders) => ({
    earningsMinor: rows.reduce((sum, order) => sum + order.vendorEarnings, 0),
    // A deposit and its balance are one booking.
    orders: new Set(rows.map((order) => order.bookingId ?? order.id)).size,
    buyers: new Set(rows.map((order) => order.buyerId)).size,
  });
  const cooked = orders.filter(isCooked);
  const packed = orders.filter((order) => !isCooked(order));
  const packedBuyers = new Set(packed.map((order) => order.buyerId));
  const sold = kits.length === 0 ? [] : await prisma.orderItem.findMany({
    where: { productId: { in: kits.flatMap((kit) => [kit.productId, ...(kit.mealId ? [kit.mealId] : [])]) }, order: counted }, select: { productId: true, orderId: true }, distinct: ["productId", "orderId"],
  });
  const ordersOf = (productId: string | null) => sold.filter((line) => line.productId === productId).length;
  return {
    period, currency: vendor.currency, otherCurrencyOrders: other,
    foodstuffs: side(packed), homeCook: side(cooked),
    both: { ...side(orders), buyersOfBoth: new Set(cooked.map((order) => order.buyerId).filter((id) => packedBuyers.has(id))).size },
    kits: kits.map((kit) => ({ id: kit.productId, name: kit.product.title, dish: kit.meal?.product.title ?? null, kitOrders: ordersOf(kit.productId), dishOrders: kit.mealId ? ordersOf(kit.mealId) : null })),
  };
}

/** CX07 for a cook. The store, its link, buyers, reviews, earnings and membership are untouched. */
export async function addFoodstuffs(userId: string) {
  const { vendor } = await requireKitchen(userId);
  if (!sellsFoodstuffs(vendor.sellingCategories)) {
    if (!vendor.country || !resolveMarketCode(vendor.country)) throw new AppError(`Foodstuffs isn't open in ${vendor.country ?? "your country"} yet. Your kitchen stays as it is.`, 409, undefined, "FOODSTUFFS_NOT_OPEN_HERE");
    const country = vendor.country;
    await prisma.$transaction(async (tx) => {
      // A second tap waits here for the first one, then finds everything done.
      await tx.vendorSellingCategory.createMany({ data: { vendorId: vendor.id, category: "FOODSTUFFS", status: "APPROVED" }, skipDuplicates: true });
      await vendorMarketsService.ensureInitialAssignment(vendor.id, country, tx);
    });
    await recordAudit({ actorId: userId, action: "vendor.category.added", entityType: "Vendor", entityId: vendor.id, metadata: { category: "FOODSTUFFS" } });
  }
  return homeCookSetupService.getState(userId);
}

/** Admin: how sellers and buyers use both sides, over a period. */
export async function bothSidesTotals(rawDays: unknown, now = new Date()) {
  const days = [7, 30, 90, 365].includes(Number(rawDays)) ? Number(rawDays) : 30;
  const since = new Date(now.getTime() - days * 86_400_000);
  const counted = { isTest: false, status: { in: BUYER_COUNTED_ORDER_STATUSES }, createdAt: { gte: since } } satisfies Prisma.OrderWhereInput;
  const realSeller = { isTest: false, isSuspended: false, closedAt: null } satisfies Prisma.VendorWhereInput;
  const [cooks, both, checkouts, kitsOnSale, kitOrders, dishOrders] = await Promise.all([
    prisma.vendor.count({ where: { ...realSeller, sellingCategories: { some: { category: "HOME_COOK", status: "APPROVED" } } } }),
    prisma.vendor.count({ where: { ...realSeller, AND: [{ sellingCategories: { some: { category: "HOME_COOK", status: "APPROVED" } } }, { sellingCategories: { some: { category: "FOODSTUFFS" } } }] } }),
    prisma.checkout.count({ where: { AND: [{ orders: { some: { ...counted, ...COOKED } } }, { orders: { some: { ...counted, ...PACKED } } }] } }),
    prisma.kit.count({ where: { product: { isActive: true }, vendor: realSeller } }),
    prisma.order.count({ where: { ...counted, items: { some: { product: { isKit: true } } } } }),
    prisma.order.count({ where: { ...counted, items: { some: { product: { meal: { kit: { isNot: null } } } } } } }),
  ]);
  return { days, approvedCooks: cooks, sellersOfBoth: both, ordersWithBoth: checkouts, kitsOnSale, kitOrders, dishOrders };
}
