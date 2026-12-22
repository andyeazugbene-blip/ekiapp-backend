/**
 * Two kitchens cooking on the same day, sold from one page (handbook GL11 and GL12).
 *
 * Each kitchen keeps its own cooking day: its dishes, limits, times and food
 * information. The buyer pays once and gets one order per kitchen, so each
 * kitchen's money, fee, refund and payout follow the same path as any order.
 */
import crypto from "crypto";
import type { Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { retryLostRace } from "../../lib/lost-race";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { earlyAccessService } from "../growth/early-access.service";
import { agreedAttemptKey, startAgreedPayment, type AgreedBuyer } from "../public-stores/agreed-payment";
import { tellCook } from "./buyer-messages";
import { TOGETHER_ACTIVE } from "./cook-together-notices";
import { blockersFor, localDay } from "./home-cook-eligibility";
import { loadKitchen, requireKitchen, type Kitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, oneOf, optionalText, requiredText, wholeNumber, type Input } from "./input";
import { clockAt, dateToDay, dayToDate } from "./kitchen-calendar";
import { readWindows } from "./kitchen-schedule-rows";
import { RELEASED } from "./kitchen-use";
import { priceMealBasket, publicMenu, type MealGroup, type MealLineInput } from "./meal-basket.service";
import { fromPrice, readChoices } from "./meal-options";
import { costMealGroups, createMealOrders, mealLineTitle } from "./meal-orders";

export const togetherUrl = (id: string): string => `${env.frontendUrl}/together/${encodeURIComponent(id)}`;
/** Invites one kitchen can have waiting at once, so it can't be used to bother people. */
const MOST_WAITING = 5;

const STORE = { select: { id: true, storeName: true, storeSlug: true, city: true, currency: true } } as const;
const DAY = { include: { meals: { include: { meal: { include: { product: { select: { title: true } } } } } }, points: { where: { status: "OPEN" }, select: { name: true, fromTime: true, toTime: true } } } } satisfies { include: Prisma.CookingDayInclude };
const WITH = { host: STORE, guest: STORE, hostDay: DAY, guestDay: DAY } satisfies Prisma.CookTogetherInclude;
type Row = Prisma.CookTogetherGetPayload<{ include: typeof WITH }>;
type DayRow = NonNullable<Row["guestDay"]>;

async function assertOn(): Promise<void> {
  if (!(await launchSettingsService.isOn("COOK_TOGETHER"))) throw new AppError("Cooking together isn't available right now.", 409, undefined, "COOK_TOGETHER_OFF");
}

/** Why this kitchen can't sell a cooking day, in its own words, or null. */
const problemOf = (kitchen: Pick<Kitchen, "eligibility">): string | null => blockersFor("COOKING_DAY", kitchen.eligibility)[0]?.message ?? null;

async function own(vendorId: string, id: string): Promise<Row> {
  const row = await prisma.cookTogether.findFirst({ where: { id, OR: [{ hostId: vendorId }, { guestId: vendorId }] }, include: WITH });
  if (!row) throw new AppError("We can't find this invite", 404);
  return row;
}

/** A store link, its short name, or the exact name on the store. */
async function findStore(value: string): Promise<{ id: string } | null> {
  const text = value.trim();
  const slug = (/\/store\/([a-z0-9-]+)/i.exec(text)?.[1] ?? text).toLowerCase();
  if (/^[a-z0-9-]+$/.test(slug)) {
    const bySlug = await prisma.vendor.findFirst({ where: { storeSlug: slug }, select: { id: true } });
    if (bySlug) return bySlug;
  }
  const byName = await prisma.vendor.findMany({ where: { storeName: { equals: text, mode: "insensitive" } }, select: { id: true }, take: 2 });
  if (byName.length > 1) throw new AppError("More than one store has that name. Paste their store link instead.", 409, undefined, "STORE_NOT_CLEAR");
  return byName[0] ?? null;
}

/** A cooking day of this kitchen that can be shared: still to come, and not shared already. */
async function pickDay(tx: Prisma.TransactionClient, vendorId: string, dayId: string, today: string, exceptId = "") {
  const day = await tx.cookingDay.findFirst({ where: { id: dayId, vendorId } });
  if (!day || day.status === "CANCELLED") throw new AppError("Choose one of your cooking days", 400);
  if (dateToDay(day.date) < today || day.orderBy <= new Date()) throw new AppError("Ordering for that cooking day has closed. Choose another.", 409, undefined, "DAY_CLOSED");
  const busy = await tx.cookTogether.count({ where: { id: { not: exceptId }, status: { in: [...TOGETHER_ACTIVE] }, OR: [{ hostDayId: day.id }, { guestDayId: day.id }] } });
  if (busy > 0) throw new AppError("That cooking day is already shared with another kitchen.", 409, undefined, "DAY_SHARED");
  return day;
}

function describeDay(day: DayRow | null, timeZone: string) {
  if (!day) return null;
  return {
    id: day.id, name: day.name, date: dateToDay(day.date),
    status: day.status === "OPEN" && day.orderBy <= new Date() ? ("CLOSED" as const) : day.status,
    orderByDate: localDay(day.orderBy, timeZone), orderByTime: clockAt(day.orderBy, timeZone),
    windows: readWindows(day.windows).map(({ from, to }) => ({ from, to })), collection: day.collection, delivery: day.delivery,
    points: day.points.map((point) => ({ name: point.name, from: point.fromTime, to: point.toTime })),
    meals: day.meals.filter((entry) => entry.meal.status === "LIVE").map((entry) => ({ title: entry.meal.product.title, fromPriceInCents: fromPrice(readChoices(entry.meal).sizes), allergens: entry.meal.allergens })),
  };
}

async function describe(row: Row, vendorId: string, timeZone: string) {
  const hosting = row.hostId === vendorId;
  const other = hosting ? row.guest : row.host;
  // Each kitchen sees its own orders only.
  const orders = await prisma.order.findMany({ where: { togetherId: row.id, vendorId, status: { notIn: [...RELEASED, "PENDING"] } }, select: { totalAmount: true, items: { select: { portions: true } } } });
  const closed = row.status !== "ENDED" && row.status !== "DECLINED" && dateToDay(row.date) < localDay(new Date(), timeZone);
  return {
    id: row.id, status: row.status, hosting, over: closed, date: dateToDay(row.date), message: row.message,
    other: { storeName: other.storeName, storeSlug: other.storeSlug, city: other.city },
    endedByYou: row.endedById === vendorId,
    currency: hosting ? row.host.currency : row.guest.currency,
    yours: describeDay(hosting ? row.hostDay : row.guestDay, timeZone),
    // Once it is over, the other kitchen's plans are their own again.
    theirs: row.status === "DECLINED" || row.status === "ENDED" ? null : describeDay(hosting ? row.guestDay : row.hostDay, timeZone),
    orders: orders.length, portions: orders.reduce((sum, order) => sum + order.items.reduce((count, item) => count + (item.portions ?? 0), 0), 0), salesInCents: orders.reduce((sum, order) => sum + order.totalAmount, 0),
    shareUrl: togetherUrl(row.id),
  };
}

const niceDate = (date: Date): string => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(date);
const tell = (vendorId: string, row: { id: string }, what: string, title: string, body: string) => tellCook(vendorId, { title, body, data: { type: "home_cook", togetherId: row.id }, dedupeKey: `together-${what}:${row.id}:${vendorId}` });

export const cookTogetherService = {
  /** GL11. Everything shared, and the cooking days that could be. */
  async list(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const [on, rows, days] = await Promise.all([
      launchSettingsService.isOn("COOK_TOGETHER"),
      prisma.cookTogether.findMany({ where: { OR: [{ hostId: vendor.id }, { guestId: vendor.id }] }, include: { host: STORE, guest: STORE }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 100 }),
      prisma.cookingDay.findMany({
        where: {
          vendorId: vendor.id, status: { in: ["DRAFT", "OPEN"] }, date: { gte: dayToDate(today) }, orderBy: { gt: new Date() },
          togetherHosting: { none: { status: { in: [...TOGETHER_ACTIVE] } } }, togetherJoining: { none: { status: { in: [...TOGETHER_ACTIVE] } } },
        },
        select: { id: true, date: true, name: true, status: true, _count: { select: { meals: true } } }, orderBy: { date: "asc" }, take: 60,
      }),
    ]);
    return {
      on,
      items: rows.map((row) => ({
        id: row.id, status: row.status, hosting: row.hostId === vendor.id, date: dateToDay(row.date), over: dateToDay(row.date) < today,
        with: row.hostId === vendor.id ? row.guest.storeName : row.host.storeName,
      })),
      days: days.map((day) => ({ id: day.id, date: dateToDay(day.date), name: day.name, status: day.status, meals: day._count.meals })),
    };
  },

  async get(userId: string, id: string) {
    const { vendor, profile } = await requireKitchen(userId);
    return describe(await own(vendor.id, id), vendor.id, profile.timeZone);
  },

  async invite(userId: string, input: Input) {
    await assertOn();
    const { vendor, profile } = await requireKitchen(userId);
    if (input.agree !== true) throw new AppError("Confirm that each of you is paid for the food you make.", 400);
    const kitchen = await loadKitchen(vendor.id);
    const problem = kitchen ? problemOf(kitchen) : "Finish setting up your kitchen first";
    if (problem) throw new AppError(problem, 409, undefined, "KITCHEN_NOT_READY");
    const found = await findStore(requiredText(input.store, "Store link or name", 300));
    if (found?.id === vendor.id) throw new AppError("That's your own store. Add the other kitchen's link.", 400);
    const guest = found ? await loadKitchen(found.id) : null;
    // One answer for every reason, so nobody learns another store's private status.
    if (!guest || problemOf(guest) || guest.vendor.isTest !== vendor.isTest) throw new AppError("We can't find a kitchen with that link or name that takes cooking day orders. Check it with them.", 404, undefined, "STORE_NOT_FOUND");
    if (guest.vendor.currency !== vendor.currency || guest.profile.countryCode !== profile.countryCode) throw new AppError("You can only cook together with a kitchen in your own country.", 409, undefined, "DIFFERENT_COUNTRY");
    const message = optionalText(input.message, "Message", 300);
    const dayId = requiredText(input.dayId, "Cooking day", 60);

    const saved = await retryLostRace(() => prisma.$transaction(async (tx) => {
      const day = await pickDay(tx, vendor.id, dayId, localDay(new Date(), profile.timeZone));
      if ((await tx.cookTogether.count({ where: { hostId: vendor.id, status: "INVITED", date: { gte: dayToDate(localDay(new Date(), profile.timeZone)) } } })) >= MOST_WAITING) throw new AppError(`You have ${MOST_WAITING} invites waiting for an answer. Wait for one, or take one back.`, 409, undefined, "TOO_MANY_INVITES");
      if ((await tx.cookTogether.count({ where: { hostId: vendor.id, guestId: guest.vendor.id, date: day.date, status: "DECLINED" } })) > 0) throw new AppError(`${guest.vendor.storeName} already said no to this date. Try another one.`, 409, undefined, "ALREADY_DECLINED");
      return tx.cookTogether.create({ data: { hostId: vendor.id, guestId: guest.vendor.id, hostDayId: day.id, date: day.date, message, hostAgreedAt: new Date() } });
    }, { isolationLevel: "Serializable" }));
    await tell(guest.vendor.id, saved, "invite", `${vendor.storeName} wants to cook together`, `On ${niceDate(saved.date)}. Look at the date, menu and pickup before you answer.`);
    return this.get(userId, saved.id);
  },

  /** The guest says yes with a cooking day of their own. Nothing is public yet. */
  async accept(userId: string, id: string, input: Input) {
    await assertOn();
    const { vendor, profile } = await requireKitchen(userId);
    const row = await own(vendor.id, id);
    if (row.guestId !== vendor.id) throw new AppError("Only the invited kitchen can accept this.", 403);
    if (input.agree !== true) throw new AppError("Confirm that each of you is paid for the food you make.", 400);
    const kitchen = await loadKitchen(vendor.id);
    const problem = kitchen ? problemOf(kitchen) : "Finish setting up your kitchen first";
    if (problem) throw new AppError(problem, 409, undefined, "KITCHEN_NOT_READY");
    await retryLostRace(() => prisma.$transaction(async (tx) => {
      const day = await pickDay(tx, vendor.id, requiredText(input.dayId, "Cooking day", 60), localDay(new Date(), profile.timeZone), id);
      if (day.date.getTime() !== row.date.getTime()) throw new AppError(`Choose a cooking day on ${niceDate(row.date)}.`, 400);
      const moved = await tx.cookTogether.updateMany({ where: { id, status: "INVITED" }, data: { status: "ACCEPTED", guestDayId: day.id, guestAgreedAt: new Date() } });
      if (moved.count === 0) throw new AppError("This invite has already been answered or taken back.", 409, undefined, "INVITE_ANSWERED");
    }, { isolationLevel: "Serializable" }));
    await tell(row.hostId, row, "accepted", `${vendor.storeName} said yes`, `Look at their menu for ${niceDate(row.date)}, then open your page to buyers.`);
    return this.get(userId, id);
  },

  /** The host has seen the guest's menu. Both cooking days must be open before buyers see one page. */
  async open(userId: string, id: string) {
    await assertOn();
    const { vendor } = await requireKitchen(userId);
    const row = await own(vendor.id, id);
    if (row.hostId !== vendor.id) throw new AppError("The kitchen that sent the invite opens the page.", 403);
    if (row.status === "LIVE") return this.get(userId, id);
    if (row.status !== "ACCEPTED" || !row.guestDay) throw new AppError("The other kitchen hasn't accepted yet.", 409, undefined, "NOT_ACCEPTED");
    if (row.hostDay.status !== "OPEN") throw new AppError("Open your own cooking day for orders first.", 409, undefined, "YOUR_DAY_NOT_OPEN");
    if (row.guestDay.status !== "OPEN") throw new AppError(`${row.guest.storeName} hasn't opened their cooking day for orders yet.`, 409, undefined, "THEIR_DAY_NOT_OPEN");
    const guest = await loadKitchen(row.guestId);
    if (!guest || problemOf(guest)) throw new AppError(`${row.guest.storeName} can't take orders right now.`, 409, undefined, "THEIR_KITCHEN_CLOSED");
    const moved = await prisma.cookTogether.updateMany({ where: { id, status: "ACCEPTED" }, data: { status: "LIVE", liveAt: new Date() } });
    if (moved.count > 0) await tell(row.guestId, row, "live", `Your page with ${vendor.storeName} is open`, "Share it with your own buyers. Each of you gets paid for the food you make.");
    return this.get(userId, id);
  },

  /** The guest says no, the host takes an invite back, or either one stops sharing. Paid orders stay on. */
  async end(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const row = await own(vendor.id, id);
    const guest = row.guestId === vendor.id;
    const declined = guest && row.status === "INVITED";
    const moved = await prisma.cookTogether.updateMany({ where: { id, status: row.status === "INVITED" ? "INVITED" : { in: ["ACCEPTED", "LIVE"] } }, data: { status: declined ? "DECLINED" : "ENDED", endedAt: new Date(), endedById: vendor.id } });
    if (moved.count > 0) {
      await tell(guest ? row.hostId : row.guestId, row, "ended", declined ? `${vendor.storeName} can't this time` : `${vendor.storeName} stopped cooking together`,
        declined ? `They said no to ${niceDate(row.date)}. Your own cooking day hasn't changed.` : row.status === "INVITED" ? `They took back the invite for ${niceDate(row.date)}.` : "The shared page is closed. Your own cooking day and orders stay as they are.");
    }
    return this.get(userId, id);
  },

  /** GL12: both menus. Null when there is nothing a buyer may see. */
  async forBuyers(id: string, who: { userId?: string; cookie?: string } = {}, now = new Date()) {
    const row = await prisma.cookTogether.findUnique({ where: { id }, include: { host: STORE, guest: STORE } });
    if (!row || row.liveAt === null || !row.guestDayId) return null;
    const on = row.status === "LIVE" && (await launchSettingsService.isOn("COOK_TOGETHER"));
    const side = async (vendorId: string, dayId: string) => {
      const kitchen = await loadKitchen(vendorId);
      if (!kitchen || !kitchen.eligibility.featureOn || kitchen.vendor.isSuspended || kitchen.vendor.closedAt) return null;
      const early = () => earlyAccessService.isFollower(who.userId ?? earlyAccessService.userFromCookie(who.cookie, vendorId), vendorId);
      const [menu, row] = await Promise.all([on ? publicMenu(kitchen, now, { early }) : null, prisma.cookingDay.findUnique({ where: { id: dayId } })]);
      const day = menu?.paused ? null : menu?.cookingDays.find((entry) => entry.id === dayId) ?? null;
      const opensAt = !day && row?.status === "OPEN" && row.publicFrom && row.publicFrom > now ? row.publicFrom : null;
      const meals = day ? day.meals.flatMap((entry) => { const meal = menu!.meals.find((item) => item.id === entry.mealId); return meal ? [{ ...meal, left: entry.portionsLeft }] : []; }) : [];
      return { kitchen, menu, day, meals, opensAt, early, minPortions: row?.minPortions ?? null };
    };
    const sides = [await side(row.hostId, row.hostDayId), await side(row.guestId, row.guestDayId)] as const;
    return { row, on, sides };
  },

  /** Works out what a basket from both kitchens costs. The browser's prices are never used. */
  async price(id: string, input: Input, who: { userId?: string; cookie?: string }) {
    const found = await this.forBuyers(id, who);
    if (!found) throw new AppError("This page isn't open.", 404, undefined, "TOGETHER_NOT_OPEN");
    if (!found.on) throw new AppError("These kitchens aren't cooking together any more. You can still order from each of them.", 409, undefined, "TOGETHER_ENDED");
    const items = asList(input.items, "Meals", 40).map((entry) => {
      const line = asObject(entry, "Meal");
      return { side: wholeNumber(line.side, "Kitchen", 0, 1), mealId: requiredText(line.mealId, "Meal", 60), sizeId: requiredText(line.sizeId, "Size", 40), optionIds: asList(line.optionIds, "Choices", 60).map((option) => requiredText(option, "Choice", 40)), quantity: wholeNumber(line.quantity, "Quantity", 1, 100) };
    });
    if (items.length === 0) throw new AppError("Add at least one meal", 400);
    const ways = asList(input.ways, "Ways to get your food", 2).map((entry) => {
      const way = asObject(entry, "Way to get your food");
      return { side: wholeNumber(way.side, "Kitchen", 0, 1), from: clockText(way.from, "Time"), fulfilment: oneOf(way.fulfilment, "way to get your food", ["COLLECTION", "LOCAL_DELIVERY"] as const), pointId: optionalText(way.pointId, "Collection point", 60) };
    });
    const postcode = optionalText(input.postcode, "Postcode", 20);
    const parts: { kitchen: Kitchen; groups: MealGroup[] }[] = [];
    for (const at of [0, 1]) {
      const chosen = items.filter((item) => item.side === at);
      if (chosen.length === 0) continue;
      const side = found.sides[at];
      const name = (at === 0 ? found.row.host : found.row.guest).storeName;
      if (!side?.day) throw new AppError(`${name} isn't taking orders for this day any more. Remove their food to continue.`, 409, undefined, "KITCHEN_CLOSED");
      const way = ways.find((entry) => entry.side === at);
      if (!way) throw new AppError(`Choose how to get your food from ${name}.`, 400);
      const { day } = side;
      const lines = chosen.map((item): MealLineInput => ({ mealId: item.mealId, sizeId: item.sizeId, optionIds: item.optionIds, quantity: item.quantity, note: null, cookingDayId: day.id, date: day.date, from: way.from, fulfilment: way.fulfilment, pointId: way.pointId, group: null }));
      const groups = await priceMealBasket(side.kitchen, lines, postcode, new Date(), { early: side.early }).catch((error: unknown) => {
        // With two kitchens on the page, "this kitchen" needs a name.
        if (error instanceof AppError) throw new AppError(error.message.replace(/^This kitchen\b/, name), error.statusCode, error.details, error.code);
        throw error;
      });
      parts.push({ kitchen: side.kitchen, groups: groups.map((group) => ({ ...group, togetherId: id })) });
    }
    const delivers = parts.some((part) => part.groups.some((group) => group.fulfilment === "LOCAL_DELIVERY"));
    return {
      found, parts, delivers, postcode, items, ways,
      fees: parts.flatMap((part) => part.groups.filter((group) => group.deliveryFeeInCents > 0).map((group) => ({ name: `${group.point ? "Collection point" : "Delivery"}, ${part.kitchen.vendor.storeName}`, amountInCents: group.deliveryFeeInCents }))),
      totalInCents: parts.reduce((sum, part) => sum + part.groups.reduce((all, group) => all + group.subtotalInCents + group.deliveryFeeInCents, 0), 0),
    };
  },

  async start(id: string, input: Input, buyer: AgreedBuyer, who: { userId?: string; cookie?: string }) {
    const { found, parts, delivers, postcode, items, ways, fees, totalInCents } = await this.price(id, input, who);
    if (parts.some((part) => part.kitchen.vendor.isTest)) throw new AppError("This is a demo store and can't take real orders.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    if (input.totalInCents !== totalInCents) throw new AppError("A price changed. Check the new total and pay again.", 409, { totalInCents, fees }, "PRICE_CHANGED");
    const address = delivers ? requiredText(input.address, "Address", 300) : "";
    const attempt = requiredText(input.attemptKey, "Attempt", 64);
    if (!/^[a-f0-9]{32}$/.test(attempt)) throw new AppError("Reload the page and try again", 400);
    const contents = crypto.createHash("sha256").update(JSON.stringify([items, ways, postcode, address, buyer.email])).digest("hex");
    // The "thank you" page belongs to a store that is part of this order.
    const host = parts[0].kitchen.vendor;
    const costed = await Promise.all(parts.map(async (part) => ({ ...part, groups: await costMealGroups(part.kitchen.vendor.id, part.groups) })));
    return startAgreedPayment({
      vendor: host, vendorIds: parts.map((part) => part.kitchen.vendor.id), buyer, currency: host.currency, source: "together", returnPath: `/together/${id}`,
      deliveryAddress: [address, postcode].filter(Boolean).join(", "),
      attemptKey: agreedAttemptKey("together", id, `${attempt}:${contents}`),
      lines: [
        ...parts.flatMap((part) => part.groups.flatMap((group) => group.lines.map((line) => ({ name: `${mealLineTitle(line)} x ${line.quantity}`, description: `Made by ${part.kitchen.vendor.storeName}. ${group.date}, ${group.from} to ${group.to}`, amountInCents: line.totalInCents })))),
        ...fees,
      ],
      place: async (tx, context) => {
        // Taking the row as part of this transaction means a page that closes now can't sell any more.
        const live = await tx.cookTogether.count({ where: { id, status: "LIVE" } });
        if (live === 0) throw new AppError("These kitchens aren't cooking together any more. You can still order from each of them.", 409, undefined, "TOGETHER_ENDED");
        const orders: { id: string; orderNumber: string }[] = [];
        for (const part of costed) orders.push(...(await createMealOrders(tx, { kitchen: part.kitchen, groups: part.groups, checkoutId: context.checkoutId, buyer: context.buyer, currency: host.currency, deliveryAddress: [address, postcode].filter(Boolean).join(", ") })));
        return orders;
      },
    });
  },
};

export interface PublicTogether { id: string; with: string; date: string; dateLocale: string }

/** The days this kitchen cooks with another one, for its store page. */
export async function publicTogether(vendorId: string, now = new Date()): Promise<PublicTogether[]> {
  if (!(await launchSettingsService.isOn("COOK_TOGETHER"))) return [];
  const kitchen = await loadKitchen(vendorId);
  if (!kitchen || problemOf(kitchen)) return [];
  const rows = await prisma.cookTogether.findMany({
    where: { status: "LIVE", date: { gte: dayToDate(localDay(now, kitchen.profile.timeZone)) }, OR: [{ hostId: vendorId }, { guestId: vendorId }], hostDay: { status: "OPEN", orderBy: { gt: now } }, guestDay: { status: "OPEN", orderBy: { gt: now } } },
    include: { host: STORE, guest: STORE }, orderBy: { date: "asc" }, take: 5,
  });
  return rows.map((row) => ({ id: row.id, with: row.hostId === vendorId ? row.guest.storeName : row.host.storeName, date: dateToDay(row.date), dateLocale: kitchen.place.rules.dateLocale }));
}
