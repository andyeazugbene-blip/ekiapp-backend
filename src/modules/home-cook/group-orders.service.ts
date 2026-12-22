/**
 * Order together (handbook GL08 to GL10). A buyer picks the day, the time and
 * the place once and shares a link. Everyone chooses and pays alone, so the
 * organiser never pays for anyone else and nobody sees anyone else's food.
 */
import type { CollectionPoint, CookingDay, GroupOrder, OrderFulfilment, OrderStatus, Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { LINK_IN_TEXT } from "../growth/link-in-text";
import { firstName } from "../public-stores/gifts";
import { isPointOpen } from "./collection-points.service";
import type { Kitchen } from "./home-cook-setup.service";
import { clockText, dayText, oneOf, optionalText, requiredText, type Input } from "./input";
import { coversPostcode, dateToDay, dayToDate, momentOf } from "./kitchen-calendar";
import { loadSchedule } from "./kitchen-use";
import type { PublicMenu } from "./meal-basket.service";

type Client = Prisma.TransactionClient | typeof prisma;
/** Two links, two purposes: the one that is shared can't open the organiser's page. */
const JOIN = "group-order";
const ORGANISER = "group-organiser";
const HOUR = 3_600_000;
/** Names and addresses are cleared this long after the food was handed over. */
const KEEP_DAYS = 60;

export const joinUrl = (id: string): string => `${env.frontendUrl}/group/${signId(JOIN, id)}`;
export const organiserUrl = (id: string): string => `${env.frontendUrl}/group-organiser/${signId(ORGANISER, id)}`;
export const joinToken = (id: string): string => signId(JOIN, id);
export const readJoinToken = (token: string): string | null => readSignedId(JOIN, token);
export const readOrganiserToken = (token: string): string | null => readSignedId(ORGANISER, token);
export const groupTitle = (group: Pick<GroupOrder, "organiserName">): string => `${group.organiserName}'s group order`;

export type GroupRow = GroupOrder & { cookingDay: CookingDay | null; collectionPoint: CollectionPoint | null };
const INCLUDE = { cookingDay: true, collectionPoint: true } satisfies Prisma.GroupOrderInclude;

export function isGroupOpen(group: GroupRow, now = new Date()): boolean {
  if (group.status !== "OPEN" || group.joinBy <= now) return false;
  if (group.cookingDay && !(group.cookingDay.status === "OPEN" && group.cookingDay.orderBy > now)) return false;
  return !group.collectionPoint || (group.cookingDay !== null && isPointOpen(group.collectionPoint, group.cookingDay, now));
}

/** The groups named in a basket. A link that isn't real, or belongs to another kitchen, stops the order. */
export async function groupsInBasket(client: Client, vendorId: string, tokens: string[]): Promise<Map<string, GroupRow>> {
  const wanted = new Map([...new Set(tokens)].map((token) => [token, readJoinToken(token)]));
  const ids = [...wanted.values()].filter((id): id is string => id !== null);
  const rows = ids.length > 0 ? await client.groupOrder.findMany({ where: { id: { in: ids }, vendorId }, include: INCLUDE }) : [];
  const found = new Map<string, GroupRow>();
  for (const [token, id] of wanted) {
    const row = rows.find((entry) => entry.id === id);
    if (!row) throw new AppError("This group order link doesn't work. Ask for it again.", 409, undefined, "GROUP_NOT_FOUND");
    found.set(token, row);
  }
  return found;
}

export function assertGroupOpen(group: GroupRow, now = new Date()): void {
  if (!isGroupOpen(group, now)) throw new AppError(`${groupTitle(group)} has closed. Remove those meals, or order on your own.`, 409, undefined, "GROUP_CLOSED");
}

export interface DeliveryArea { feeInCents: number; minOrderInCents: number }
export async function areasFor(kitchen: Kitchen, postcode: string): Promise<DeliveryArea[]> {
  const areas = await prisma.kitchenDeliveryArea.findMany({ where: { vendorId: kitchen.vendor.id }, orderBy: { feeInCents: "asc" } });
  return areas.filter((area) => area.postcodes.some((code) => coversPostcode(code, postcode, kitchen.profile.countryCode)));
}

export interface GroupChoice { cookingDayId: string | null; pointId: string | null; date: string; from: string; to: string; fulfilment: OrderFulfilment; closesAt: Date }

/** Everything a group can be started for, each with the moment the kitchen itself stops taking orders. */
export async function groupChoices(kitchen: Kitchen, menu: PublicMenu): Promise<GroupChoice[]> {
  const { timeZone } = kitchen.profile;
  const schedule = await loadSchedule(prisma, kitchen.vendor.id);
  const ways = (collection: boolean, delivery: boolean): OrderFulfilment[] => [...(collection ? (["COLLECTION"] as const) : []), ...(delivery ? (["LOCAL_DELIVERY"] as const) : [])];
  const choices: GroupChoice[] = [];
  for (const day of menu.cookingDays) {
    // A shared link has to work for everyone, so not while only followers can order.
    if (day.earlyUntil) continue;
    for (const window of day.windows) for (const fulfilment of ways(day.collection, day.delivery)) choices.push({ cookingDayId: day.id, pointId: null, date: day.date, from: window.from, to: window.to, fulfilment, closesAt: day.orderBy });
    for (const point of day.points) choices.push({ cookingDayId: day.id, pointId: point.id, date: day.date, from: point.from, to: point.to, fulfilment: "COLLECTION", closesAt: point.orderBy < day.orderBy ? point.orderBy : day.orderBy });
  }
  const regular = new Map(menu.readyDates.map((entry) => [entry.date, { ...entry, notice: 0 }]));
  // Food cooked to order needs the cook's notice, so that deadline wins when a date offers both.
  for (const entry of menu.orderDates) regular.set(entry.date, { ...entry, notice: schedule?.input.noticeHours ?? 0 });
  for (const entry of regular.values()) {
    for (const window of entry.windows) for (const fulfilment of ways(menu.collection !== null, menu.delivery !== null)) choices.push({ cookingDayId: null, pointId: null, date: entry.date, from: window.from, to: window.to, fulfilment, closesAt: new Date(momentOf(entry.date, window.from, timeZone).getTime() - entry.notice * HOUR) });
  }
  return choices.sort((a, b) => a.date.localeCompare(b.date) || a.from.localeCompare(b.from));
}

const PAID: OrderStatus[] = ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "DELIVERED", "COMPLETED"];

export const groupOrdersService = {
  /** GL08. */
  async start(kitchen: Kitchen, menu: PublicMenu, input: Input): Promise<{ joinUrl: string; organiserUrl: string }> {
    const now = new Date();
    const organiserName = requiredText(input.name, "Your first name", 40);
    if (LINK_IN_TEXT.test(organiserName)) throw new AppError("Use only your first name.", 400);
    const wanted = {
      cookingDayId: optionalText(input.cookingDayId, "Cooking day", 60),
      pointId: optionalText(input.pointId, "Collection point", 60),
      date: dayText(input.date, "Date"),
      from: clockText(input.from, "Time"),
      fulfilment: oneOf(input.fulfilment, "way to get the food", ["COLLECTION", "LOCAL_DELIVERY"] as const),
    };
    const choice = (await groupChoices(kitchen, menu)).find((entry) => entry.cookingDayId === wanted.cookingDayId && entry.pointId === wanted.pointId && entry.date === wanted.date && entry.from === wanted.from && entry.fulfilment === wanted.fulfilment);
    if (menu.paused || !choice) throw new AppError("That day or time isn't open any more. Choose another.", 409, undefined, "MEAL_TIME_UNAVAILABLE");

    const joinBy = momentOf(dayText(input.joinByDate, "Join deadline"), clockText(input.joinByTime, "Join deadline"), kitchen.profile.timeZone);
    if (joinBy < new Date(now.getTime() + 15 * 60_000)) throw new AppError("Give people at least 15 minutes to join.", 400, undefined, "DEADLINE_TOO_SOON");
    if (joinBy >= choice.closesAt) throw new AppError("The join deadline has to be before the kitchen stops taking orders.", 400, undefined, "AFTER_KITCHEN_DEADLINE");

    let deliveryAddress: string | null = null;
    let postcode: string | null = null;
    if (choice.fulfilment === "LOCAL_DELIVERY") {
      postcode = requiredText(input.postcode, kitchen.place.rules.words.postcode, 12).toUpperCase();
      deliveryAddress = [requiredText(input.streetAddress, "Street address", 160), requiredText(input.city, "Town or city", 80), postcode].join(", ");
      if ((await areasFor(kitchen, postcode)).length === 0) throw new AppError(`This kitchen doesn't deliver to ${postcode}.`, 409, undefined, "DELIVERY_AREA_NOT_COVERED");
    }
    const saved = await prisma.groupOrder.create({
      data: { vendorId: kitchen.vendor.id, cookingDayId: choice.cookingDayId, collectionPointId: choice.pointId, organiserName, date: dayToDate(choice.date), fromTime: choice.from, toTime: choice.to, fulfilment: choice.fulfilment, deliveryAddress, postcode, joinBy },
    });
    return { joinUrl: joinUrl(saved.id), organiserUrl: organiserUrl(saved.id) };
  },

  async find(id: string | null): Promise<GroupRow | null> {
    return id ? prisma.groupOrder.findUnique({ where: { id }, include: INCLUDE }) : null;
  },

  /** GL10: first names and whether they paid. Never what they chose, what it cost or how to reach them. */
  async people(groupId: string): Promise<{ name: string; paid: boolean }[]> {
    const orders = await prisma.order.findMany({ where: { groupOrderId: groupId, status: { in: ["PENDING", ...PAID] } }, select: { buyerId: true, status: true, buyer: { select: { name: true } } }, orderBy: { createdAt: "asc" }, take: 500 });
    const people = new Map<string, { name: string; paid: boolean }>();
    for (const order of orders) {
      const known = people.get(order.buyerId);
      people.set(order.buyerId, { name: firstName(order.buyer.name) || "Someone", paid: (known?.paid ?? false) || PAID.includes(order.status) });
    }
    return [...people.values()];
  },

  /** The organiser stops new people joining. Orders already paid stay exactly as they are. */
  async close(token: string): Promise<{ closed: true }> {
    const id = readOrganiserToken(token);
    const row = await this.find(id);
    if (!row) throw new AppError("Group order not found", 404);
    await prisma.groupOrder.updateMany({ where: { id: row.id, status: "OPEN" }, data: { status: "CLOSED" } });
    return { closed: true };
  },

  /** Daily job: an old group keeps its orders but not who started it or where it went. */
  async forget(now = new Date()): Promise<{ cleared: number }> {
    const done = await prisma.groupOrder.updateMany({ where: { date: { lt: new Date(now.getTime() - KEEP_DAYS * 24 * HOUR) }, OR: [{ deliveryAddress: { not: null } }, { organiserName: { not: "A buyer" } }] }, data: { organiserName: "A buyer", deliveryAddress: null, postcode: null, status: "CLOSED" } });
    return { cleared: done.count };
  },
};
