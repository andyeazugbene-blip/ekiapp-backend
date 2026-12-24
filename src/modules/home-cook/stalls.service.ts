/** Selling at a market, festival or pop-up (handbook U05 to U08). One count of food for every way of selling it. */
import crypto from "crypto";
import type { HomeCookMethod, OrderStatus, Prisma, Stall } from "@prisma/client";

import { env } from "../../config/env";
import { retryLostRace } from "../../lib/lost-race";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { LINK_IN_TEXT } from "../growth/link-in-text";
import { agreedAttemptKey, startAgreedPayment, type AgreedBuyer } from "../public-stores/agreed-payment";
import { firstName } from "../public-stores/gifts";
import { cancelUnpaidCheckout } from "../public-stores/unpaid-checkout";
import { blockersFor, localDay } from "./home-cook-eligibility";
import { loadKitchen, requireKitchen, type Kitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, dayText, oneOf, optionalText, requiredText, wholeNumber, type Input } from "./input";
import { addDays, clockAt, dateToDay, dayToDate, momentOf, parseWindows } from "./kitchen-calendar";
import { kitchenChangesService, STALL_OFF } from "./kitchen-changes.service";
import { readWindows } from "./kitchen-schedule-rows";
import { openManual, readLines, RELEASED } from "./kitchen-use";
import { manualPayUrl, orderStatuses, readChosen, stateOf, type ChosenLine } from "./manual-orders.service";
import { marketFoodRulesService } from "./market-food-rules.service";
import { priceMealLine, type MealGroup, type PricedMealLine } from "./meal-basket.service";
import { AWAITING_HANDOVER } from "./meal-handover";
import { readChoices } from "./meal-options";
import { costMealGroups, createMealOrders, mealLineTitle } from "./meal-orders";
import { stallPhase, stallTimes, timeKey } from "./stall-rules";
import { tapCheckout, tapLocation, tapSecret, tapToken, walkInBuyer, whyNoTap } from "./stall-tap";

type Client = Prisma.TransactionClient | typeof prisma;

const MOST_MEALS = 40;
const LINK_MINUTES = 30;
/** A phone that was offline at the stall can still send its cash sales a little later. */
const LATE_SALE_DAYS = 3;
const DONE: OrderStatus[] = ["DELIVERED", "COMPLETED"];

export const stallUrl = (id: string): string => `${env.frontendUrl}/stall/${encodeURIComponent(id)}`;

const WITH_MEALS = { meals: { include: { meal: { include: { product: { select: { title: true, images: true, createdAt: true } } } } } } } satisfies Prisma.StallInclude;
type StallRow = Prisma.StallGetPayload<{ include: typeof WITH_MEALS }>;
type StallMealRow = StallRow["meals"][number];

/** The sizes and choices of a meal at this event's prices. */
function choicesHere(entry: StallMealRow) {
  const prices = entry.prices as Record<string, number>;
  const { sizes, groups } = readChoices(entry.meal);
  return { sizes: sizes.map((size) => ({ ...size, priceInCents: prices[size.id] ?? size.priceInCents })), groups };
}

interface MealUse { paid: number; waiting: number; collected: number; held: number; outside: number }
interface StallUse { byMeal: Map<string, MealUse>; byTime: Record<string, number> }
const taken = (use: MealUse | undefined): number => (use ? use.paid + use.held + use.outside : 0);

/** Everything already taken from the stall, counted from the orders and sales themselves. */
async function loadStallUse(client: Client, stallId: string): Promise<StallUse> {
  const [orders, sales] = await Promise.all([
    client.order.findMany({ where: { stallId, status: { notIn: RELEASED } }, select: { status: true, fulfilFrom: true, fulfilTo: true, items: { select: { productId: true, quantity: true } } } }),
    client.kitchenManualOrder.findMany({ where: { stallId, ...openManual(new Date()) }, select: { payment: true, lines: true } }),
  ]);
  const use: StallUse = { byMeal: new Map(), byTime: {} };
  const add = (productId: string, quantity: number, ...keys: (keyof MealUse)[]) => {
    const row = use.byMeal.get(productId) ?? { paid: 0, waiting: 0, collected: 0, held: 0, outside: 0 };
    use.byMeal.set(productId, row);
    for (const key of keys) row[key] += quantity;
  };
  for (const order of orders) {
    const time = timeKey(order.fulfilFrom ?? "", order.fulfilTo ?? "");
    use.byTime[time] = (use.byTime[time] ?? 0) + 1;
    for (const item of order.items) {
      if (order.status === "PENDING") add(item.productId, item.quantity, "held");
      else add(item.productId, item.quantity, "paid", DONE.includes(order.status) ? "collected" : "waiting");
    }
  }
  for (const sale of sales) for (const line of readLines(sale.lines)) add(line.productId, line.quantity, sale.payment === "LINK" ? "held" : "outside");
  return use;
}

async function own(vendorId: string, id: string): Promise<StallRow> {
  const row = await prisma.stall.findFirst({ where: { id, vendorId }, include: WITH_MEALS });
  if (!row) throw new AppError("Stall not found", 404);
  return row;
}

/** The kitchen's food checks cover the food whichever way it is sold, so one open way of selling is enough. */
function methodFor(kitchen: Kitchen): HomeCookMethod | null {
  return (["COOKING_DAY", "MADE_TO_ORDER", "READY_MADE"] as const).find((method) => blockersFor(method, kitchen.eligibility).length === 0) ?? null;
}

function assertSellable(meals: { status: string; product: { title: string } }[], kitchen: Kitchen | null): void {
  if (meals.length === 0) throw new AppError("Choose at least one meal to sell.", 409, undefined, "STALL_NOT_READY");
  const waiting = meals.find((meal) => meal.status !== "LIVE");
  if (waiting) throw new AppError(`${waiting.product.title} isn't live on your menu. Put it live or take it off this stall.`, 409, undefined, "STALL_NOT_READY");
  if (!kitchen || !methodFor(kitchen)) throw new AppError("Finish your kitchen's food checks before you publish a stall.", 409, undefined, "KITCHEN_CLOSED");
}

function priceHere(stall: StallRow, chosen: ChosenLine[], allergenList: string, atCheckout: boolean): PricedMealLine[] {
  return chosen.map((line) => {
    const entry = stall.meals.find((row) => row.productId === line.mealId);
    if (!entry || (atCheckout && entry.meal.status !== "LIVE")) throw new AppError("One of these meals isn't at the stall any more. Take it out to continue.", 409, undefined, "MEAL_UNAVAILABLE");
    const { sizes, groups } = choicesHere(entry);
    // Never the kitchen's shelf: the stall has its own count.
    return priceMealLine({ ...entry.meal, sizes: sizes as unknown as Prisma.JsonValue, groups: groups as unknown as Prisma.JsonValue }, "COOKING_DAY", allergenList, line);
  });
}

/** Refuses to sell the same food twice. Runs inside the saving transaction. */
async function assertStock(tx: Prisma.TransactionClient, stall: StallRow, lines: PricedMealLine[], use: StallUse): Promise<void> {
  const wanted = new Map<string, { title: string; quantity: number }>();
  for (const line of lines) wanted.set(line.productId, { title: line.title, quantity: (wanted.get(line.productId)?.quantity ?? 0) + line.quantity });
  const rows = await tx.stallMeal.findMany({ where: { stallId: stall.id }, select: { productId: true, stock: true } });
  for (const [productId, want] of wanted) {
    const left = Math.max(0, (rows.find((row) => row.productId === productId)?.stock ?? 0) - taken(use.byMeal.get(productId)));
    if (want.quantity > left) throw new AppError(left === 0 ? `${want.title} is sold out.` : `Only ${left} of ${want.title} left.`, 409, { mealId: productId, left }, "NOT_ENOUGH_LEFT");
  }
}

/** A buyer who has the payment page open can still pay after the link itself ends. */
function saleState(row: Parameters<typeof stateOf>[0], orderStatus: string | undefined, now = new Date()): ReturnType<typeof stateOf> {
  const state = stateOf(row, orderStatus, now);
  return state === "LINK_EXPIRED" && orderStatus === "PENDING" ? "LINK_WAITING" : state;
}

const saleView = (row: { id: string; reference: string; lines: Prisma.JsonValue; subtotalInCents: number; paidHow: string | null; soldAt: Date | null; createdAt: Date; clientKey: string | null; orderId: string | null }, state: ReturnType<typeof stateOf>) => ({
  id: row.id, reference: row.reference, clientKey: row.clientKey,
  items: readLines(row.lines).map((line) => `${line.quantity} × ${mealLineTitle(line)}`),
  totalInCents: row.subtotalInCents,
  // A cash sale is finished the moment it is saved.
  state: state === "DONE" ? ("PAID_OUTSIDE" as const) : state,
  paidHow: row.paidHow, soldAt: row.soldAt ?? row.createdAt,
  payUrl: state === "LINK_WAITING" ? manualPayUrl(row.id) : null,
});

async function view(stall: StallRow, timeZone: string, now = new Date()) {
  const [use, orders, sales] = await Promise.all([
    loadStallUse(prisma, stall.id),
    prisma.order.findMany({
      where: { stallId: stall.id, status: { notIn: ["PENDING", "FAILED"] }, payment: { status: { notIn: ["PENDING", "FAILED"] } } },
      select: { id: true, orderNumber: true, status: true, totalAmount: true, fulfilFrom: true, fulfilTo: true, buyerArrivedAt: true, missedAt: true, createdAt: true, buyer: { select: { name: true } }, items: { select: { productTitle: true, quantity: true, buyerNote: true } } },
      orderBy: [{ fulfilFrom: "asc" }, { createdAt: "asc" }], take: 1000,
    }),
    prisma.kitchenManualOrder.findMany({ where: { stallId: stall.id }, orderBy: { createdAt: "desc" }, take: 1000 }),
  ]);
  const statuses = await orderStatuses(sales);
  const opens = momentOf(dateToDay(stall.date), stall.fromTime, timeZone);
  // A payment link the buyer paid is an Eki order, and shows as one.
  const shownSales = sales.map((row) => saleView(row, saleState(row, statuses.get(row.orderId ?? ""), now))).filter((sale) => sale.state !== "PAID_ON_EKI" && sale.state !== "CANCELLED");
  const kept = orders.filter((order) => !RELEASED.includes(order.status));
  const meals = stall.meals.map((entry) => {
    const used = use.byMeal.get(entry.productId);
    return {
      mealId: entry.productId, title: entry.meal.product.title, image: entry.meal.product.images[0] ?? null, live: entry.meal.status === "LIVE",
      stock: entry.stock, prices: entry.prices as Record<string, number>, ...choicesHere(entry),
      sold: (used?.paid ?? 0) + (used?.outside ?? 0), reserved: used?.waiting ?? 0, collected: used?.collected ?? 0, outside: used?.outside ?? 0, paying: used?.held ?? 0,
      left: Math.max(0, entry.stock - taken(used)), over: Math.max(0, taken(used) - entry.stock),
    };
  });
  const sum = (pick: (meal: (typeof meals)[number]) => number) => meals.reduce((total, meal) => total + pick(meal), 0);
  return {
    id: stall.id, name: stall.name, area: stall.area, address: stall.address, note: stall.note, date: dateToDay(stall.date), from: stall.fromTime, to: stall.toTime,
    preorders: stall.preorderBy !== null, preorderByDate: stall.preorderBy ? localDay(stall.preorderBy, timeZone) : null, preorderByTime: stall.preorderBy ? clockAt(stall.preorderBy, timeZone) : null,
    slots: readWindows(stall.slots), phase: stallPhase(stall, now, timeZone), shareUrl: stallUrl(stall.id), meals,
    totals: { brought: sum((meal) => meal.stock), sold: sum((meal) => meal.sold), reserved: sum((meal) => meal.reserved), collected: sum((meal) => meal.collected), outside: sum((meal) => meal.outside), left: sum((meal) => meal.left) },
    money: { onEkiInCents: kept.reduce((total, order) => total + order.totalAmount, 0), outsideInCents: shownSales.filter((sale) => sale.state === "PAID_OUTSIDE").reduce((total, sale) => total + sale.totalInCents, 0) },
    orders: orders.map((order) => ({
      id: order.id, orderNumber: order.orderNumber, buyer: firstName(order.buyer.name) || "Buyer", totalInCents: order.totalAmount,
      from: order.fulfilFrom, to: order.fulfilTo, atStall: order.createdAt >= opens,
      items: order.items.map((item) => `${item.quantity} × ${item.productTitle}`), notes: order.items.flatMap((item) => item.buyerNote ?? []),
      step: RELEASED.includes(order.status) ? ("REFUNDED" as const) : DONE.includes(order.status) ? ("COLLECTED" as const) : order.missedAt ? ("MISSED" as const) : ("WAITING" as const), here: order.buyerArrivedAt !== null,
    })),
    sales: shownSales,
  };
}

export const stallsService = {
  async list(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const now = new Date();
    const today = localDay(now, profile.timeZone);
    const rows = await prisma.stall.findMany({ where: { vendorId: vendor.id }, include: { meals: { select: { stock: true } }, _count: { select: { orders: { where: { status: { notIn: [...RELEASED, "PENDING"] } } } } } }, orderBy: [{ date: "desc" }, { fromTime: "asc" }], take: 100 });
    const items = rows.map((row) => ({ id: row.id, name: row.name, area: row.area, date: dateToDay(row.date), from: row.fromTime, to: row.toTime, phase: stallPhase(row, now, profile.timeZone), orders: row._count.orders, brought: row.meals.reduce((sum, meal) => sum + meal.stock, 0) }));
    return { today, upcoming: items.filter((item) => item.date >= today).reverse(), past: items.filter((item) => item.date < today) };
  },

  async get(userId: string, id: string) {
    const { vendor, profile } = await requireKitchen(userId);
    return { currency: vendor.currency, today: localDay(new Date(), profile.timeZone), ...(await view(await own(vendor.id, id), profile.timeZone)) };
  },

  /** U05. */
  async save(userId: string, id: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const existing = id ? await own(vendor.id, id) : null;
    if (existing && existing.status !== "DRAFT" && existing.status !== "OPEN") throw new AppError("This stall is finished, so it can't change now.", 409, undefined, "STALL_FINISHED");
    const name = requiredText(input.name, "Event name", 80);
    const area = optionalText(input.area, "Area", 80);
    const note = optionalText(input.note, "How to find you", 300);
    // Shown on Eki's own pages, so it can't send buyers anywhere else.
    if ([name, area ?? "", note ?? ""].some((text) => LINK_IN_TEXT.test(text))) throw new AppError("Take the web link out of the event name, area and note.", 400);
    const date = dayText(input.date, "Date");
    const fromTime = clockText(input.from, "Opening time");
    const toTime = clockText(input.to, "Closing time");
    if (toTime <= fromTime) throw new AppError("The closing time must be after the opening time", 400);
    if (momentOf(date, toTime, profile.timeZone) <= new Date()) throw new AppError("Choose a day and time that hasn't passed", 400);
    const preorderBy = input.preorders === true ? momentOf(dayText(input.preorderByDate, "Pre-order closing date"), clockText(input.preorderByTime, "Pre-order closing time"), profile.timeZone) : null;
    if (preorderBy && preorderBy > momentOf(date, toTime, profile.timeZone)) throw new AppError("Pre-orders must close before the stall does", 400);
    const slots = preorderBy ? parseWindows(input.slots) : [];
    if (slots.some((slot) => slot.from < fromTime || slot.to > toTime)) throw new AppError("Each collection time must be while the stall is open", 400);
    const meals = asList(input.meals, "Meals", MOST_MEALS).map((entry) => {
      const meal = asObject(entry, "Meal");
      const prices = Object.entries(asObject(meal.prices ?? {}, "Prices")).map(([sizeId, price]) => [sizeId, wholeNumber(price, "Price", 1, 100_000_000)] as const);
      return { productId: requiredText(meal.mealId, "Meal", 60), stock: wholeNumber(meal.stock, "How many you're bringing", 1, 100_000), prices };
    });
    if (new Set(meals.map((meal) => meal.productId)).size !== meals.length) throw new AppError("A meal is on this stall twice", 400);
    const known = await prisma.meal.findMany({ where: { vendorId: vendor.id, productId: { in: meals.map((meal) => meal.productId) } }, include: { product: { select: { title: true } } } });
    if (known.length !== meals.length) throw new AppError("One of these meals no longer exists", 400);
    if (input.permission !== true) throw new AppError("Confirm that you're allowed to sell food here.", 400, undefined, "PERMISSION_NEEDED");
    const address = requiredText(input.address, "Address", 300);
    // Checked before anything is saved, so a refused publish never leaves a second draft behind.
    if (existing?.status === "OPEN" || input.publish === true) assertSellable(known, await loadKitchen(vendor.id));

    const saved = await retryLostRace(() => prisma.$transaction(async (tx) => {
      const data = { name, area, address, note, date: dayToDate(date), fromTime, toTime, preorderBy, slots: slots as unknown as Prisma.InputJsonValue };
      if (existing) {
        const use = await loadStallUse(tx, existing.id);
        for (const [productId, row] of use.byMeal) {
          const used = taken(row);
          const next = meals.find((meal) => meal.productId === productId);
          const title = existing.meals.find((meal) => meal.productId === productId)?.meal.product.title ?? "This meal";
          if (used > 0 && !next) throw new AppError(`${title} has been sold, so it has to stay on this stall.`, 409, undefined, "MEAL_SOLD");
          if (next && next.stock < used) throw new AppError(`${used} of ${title} are already sold. Choose ${used} or more.`, 409, undefined, "MEAL_SOLD");
        }
        if ((await tx.order.count({ where: { stallId: existing.id, status: { notIn: RELEASED } } })) > 0) {
          const same = existing.name === name && existing.address === address && dateToDay(existing.date) === date && existing.fromTime === fromTime && existing.toTime === toTime;
          if (!same) throw new AppError("People have ordered, so the name, address, day and opening times can't change here.", 409, undefined, "STALL_HAS_ORDERS");
          const gone = readWindows(existing.slots).find((slot) => (use.byTime[timeKey(slot.from, slot.to)] ?? 0) > 0 && !slots.some((entry) => entry.from === slot.from && entry.to === slot.to));
          if (gone) throw new AppError(`People are collecting at ${gone.from} to ${gone.to}, so keep that time.`, 409, undefined, "STALL_HAS_ORDERS");
        }
      }
      const row = existing ? await tx.stall.update({ where: { id: existing.id }, data }) : await tx.stall.create({ data: { ...data, vendorId: vendor.id, permissionAt: new Date() } });
      await tx.stallMeal.deleteMany({ where: { stallId: row.id } });
      await tx.stallMeal.createMany({ data: meals.map((meal) => {
        const sizes = readChoices(known.find((entry) => entry.productId === meal.productId)!).sizes;
        // Only prices that differ from the menu are kept, so a later menu price still counts for the others.
        return { stallId: row.id, productId: meal.productId, stock: meal.stock, prices: Object.fromEntries(meal.prices.filter(([sizeId, price]) => sizes.some((size) => size.id === sizeId && size.priceInCents !== price))) };
      }) });
      return row;
    }, { isolationLevel: "Serializable" }));
    if (input.publish === true && saved.status === "DRAFT") await prisma.stall.updateMany({ where: { id: saved.id, status: "DRAFT" }, data: { status: "OPEN", publishedAt: new Date() } });
    return this.get(userId, saved.id);
  },

  /** "Close event" stops new orders. Orders already paid can still be collected. */
  async setStatus(userId: string, id: string, value: unknown) {
    const { vendor, profile } = await requireKitchen(userId);
    const stall = await own(vendor.id, id);
    const status = oneOf(value, "status", ["OPEN", "CLOSED"] as const);
    if (stall.status === "CANCELLED") throw new AppError("This stall was cancelled.", 409, undefined, "STALL_FINISHED");
    if (status === "CLOSED" && stall.status === "DRAFT") throw new AppError("This stall isn't published yet.", 409);
    if (status === "OPEN") {
      if (momentOf(dateToDay(stall.date), stall.toTime, profile.timeZone) <= new Date()) throw new AppError("This event has ended.", 409, undefined, "STALL_FINISHED");
      assertSellable(stall.meals.map((entry) => entry.meal), await loadKitchen(vendor.id));
    }
    await prisma.stall.update({ where: { id }, data: { status, closedAt: status === "CLOSED" ? new Date() : null, ...(status === "OPEN" && !stall.publishedAt ? { publishedAt: new Date() } : {}) } });
    return this.get(userId, id);
  },

  /** The whole stall is off. Everyone who paid on Eki and hasn't collected gets all their money back. */
  async cancel(userId: string, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const stall = await own(vendor.id, id);
    if (stall.status === "CANCELLED") return this.get(userId, id);
    if (input.confirm !== true) throw new AppError("Confirm that you want to cancel this stall.", 400);
    const message = optionalText(input.message, "Message to buyers", 500);
    const change = await retryLostRace(() => prisma.$transaction(async (tx) => {
      await tx.stall.update({ where: { id }, data: { status: "CANCELLED", closedAt: new Date() } });
      await tx.kitchenManualOrder.updateMany({ where: { stallId: id, payment: "LINK", orderId: null, cancelledAt: null }, data: { cancelledAt: new Date() } });
      const waiting = await tx.order.findMany({ where: { stallId: id, status: { in: ["PENDING", ...AWAITING_HANDOVER] } }, select: { id: true } });
      if (waiting.length === 0) return null;
      return tx.kitchenChange.create({ data: {
        vendorId: vendor.id, kind: "CANCEL", date: stall.date, reason: STALL_OFF,
        message: `${vendor.storeName} won't be at ${stall.name}.${message ? ` From the cook: ${message}` : ""}`,
        orders: { create: waiting.map((order) => ({ orderId: order.id, outcome: "REFUNDING" as const })) },
      } });
    }, { isolationLevel: "Serializable" }));
    if (change) await kitchenChangesService.runRefunds(change.id, userId);
    return this.get(userId, id);
  },

  async remove(userId: string, id: string): Promise<void> {
    const { vendor } = await requireKitchen(userId);
    const stall = await own(vendor.id, id);
    if (stall.status !== "DRAFT") throw new AppError("Only a stall you haven't published can be deleted.", 409, undefined, "STALL_FINISHED");
    await prisma.stall.delete({ where: { id: stall.id } });
  },

  /**
   * U07 "Add a sale". Cash and other card machines are only a record and never
   * become a balance. A link is paid on Eki like any order.
   */
  async addSale(userId: string, id: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const stall = await own(vendor.id, id);
    const clientKey = requiredText(input.clientKey, "Sale key", 64);
    if (!/^[A-Za-z0-9-]{16,64}$/.test(clientKey)) throw new AppError("This sale is not valid. Add it again.", 400);
    const before = await prisma.kitchenManualOrder.findUnique({ where: { vendorId_clientKey: { vendorId: vendor.id, clientKey } } });
    if (before) return this.saleOf(before.id, true);
    const payment = oneOf(input.payment, "payment", ["CASH", "OTHER_CARD", "LINK", "TAP"] as const);
    const onEki = payment === "LINK" || payment === "TAP";
    const now = new Date();
    const day = dateToDay(stall.date);
    const today = localDay(now, profile.timeZone);
    if (stall.status === "DRAFT" || stall.status === "CANCELLED") throw new AppError("Publish this stall before you add sales.", 409, undefined, "STALL_NOT_OPEN");
    if (today < day) throw new AppError("You can add sales on the day of the event.", 409, undefined, "TOO_EARLY");
    if (today > addDays(day, LATE_SALE_DAYS)) throw new AppError("This event is over, so sales can't be added any more.", 409, undefined, "STALL_FINISHED");
    if (payment === "LINK" && (stall.status !== "OPEN" || today !== day)) throw new AppError("A payment link works only while your stall is open.", 409, undefined, "STALL_NOT_OPEN");
    const kitchen = await loadKitchen(vendor.id);
    const method = kitchen ? methodFor(kitchen) : null;
    if (payment === "TAP") {
      if (stall.status !== "OPEN" || today !== day) throw new AppError("You can tap cards only while your stall is open.", 409, undefined, "STALL_NOT_OPEN");
      const why = kitchen ? await whyNoTap(kitchen) : "Your kitchen can't take payments on Eki yet.";
      if (why) throw new AppError(why, 409, undefined, "TAP_OFF");
    }
    if (onEki && !method) throw new AppError("Your kitchen can't take payments on Eki yet. Record it as cash instead.", 409, undefined, "KITCHEN_CLOSED");
    const place = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const lines = priceHere(stall, readChosen(input.items), place.rules.allergenList, false);
    // The moment on the phone, when the sale waited for a connection.
    const given = typeof input.soldAt === "string" ? new Date(input.soldAt) : now;
    const soldAt = Number.isNaN(given.getTime()) || given > now || given < momentOf(dateToDay(stall.date), "00:00", profile.timeZone) ? now : given;

    const subtotalInCents = lines.reduce((sum, line) => sum + line.totalInCents, 0);
    if (payment === "TAP" && subtotalInCents <= 0) throw new AppError("The total must be more than zero", 400);
    const walkIn = payment === "TAP" ? await walkInBuyer(vendor.id, profile.countryCode) : null;
    const reference = `S-${crypto.randomBytes(4).toString("hex").slice(0, 6).toUpperCase()}`;
    /** A tapped card has its Eki order from the start. Only Stripe can mark it paid. */
    const placeTap = async (tx: Prisma.TransactionClient, buyerId: string) => {
      const checkout = await tx.checkout.create({ data: tapCheckout({ buyerId, totalAmount: subtotalInCents, currency: vendor.currency, attemptKey: agreedAttemptKey("tap", vendor.id, clientKey), storeSlug: vendor.storeSlug }), select: { id: true } });
      const group: MealGroup = { key: stall.id, method: method!, cookingDayId: null, cookingDayName: null, date: day, from: stall.fromTime, to: stall.toTime, fulfilment: "COLLECTION", lines, subtotalInCents, deliveryFeeInCents: 0, stallId: stall.id };
      const [order] = await createMealOrders(tx, { kitchen: kitchen!, groups: await costMealGroups(vendor.id, [group]), checkoutId: checkout.id, buyer: { id: buyerId, guestLinkPending: false }, currency: vendor.currency, deliveryAddress: "", placesHeld: true });
      return { payment: "TAP" as const, orderId: order.id };
    };

    const saveSale = () => prisma.$transaction(async (tx) => {
      // Money already in the cook's hand is written down even when the count disagrees. The screen shows the difference.
      if (onEki || input.goOver !== true) await assertStock(tx, stall, lines, await loadStallUse(tx, stall.id));
      return tx.kitchenManualOrder.create({ data: {
        vendorId: vendor.id, stallId: stall.id, clientKey, soldAt, reference,
        buyerName: "", method: method ?? "COOKING_DAY", date: stall.date, fromTime: stall.fromTime, toTime: stall.toTime, fulfilment: "COLLECTION",
        lines: lines as unknown as Prisma.InputJsonValue, portions: lines.reduce((sum, line) => sum + line.portions, 0), subtotalInCents, currency: vendor.currency,
        ...(walkIn ? await placeTap(tx, walkIn.id) : payment === "LINK" ? { payment: "LINK" as const, linkExpiresAt: new Date(now.getTime() + LINK_MINUTES * 60_000) } : { payment: "PAID_OUTSIDE" as const, paidHow: payment === "CASH" ? "Cash" : "Your own card machine", doneAt: soldAt }),
      } });
    }, { isolationLevel: "Serializable" });
    const saved = await retryLostRace(saveSale).catch(async (error) => {
      // The same sale sent twice at once: the second finds the first.
      const twin = await prisma.kitchenManualOrder.findUnique({ where: { vendorId_clientKey: { vendorId: vendor.id, clientKey } } });
      if (twin) return twin;
      throw error;
    });
    return this.saleOf(saved.id, true);
  },

  /** Whether this phone may offer "Tap card" here, and where the card reader belongs. */
  async tapState(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const stall = await own(vendor.id, id);
    const kitchen = await loadKitchen(vendor.id);
    const why = !kitchen || !methodFor(kitchen) ? "Your kitchen can't take payments on Eki yet." : await whyNoTap(kitchen);
    if (why) return { available: false as const, why };
    return { available: true as const, locationId: await tapLocation(kitchen!, stall.address), storeName: vendor.storeName };
  },

  async tapKey(userId: string, id: string) {
    const state = await this.tapState(userId, id);
    if (!state.available) throw new AppError(state.why, 409, undefined, "TAP_OFF");
    return { secret: await tapToken(state.locationId) };
  },

  /** Watched while a buyer pays by link or card. */
  async getSale(userId: string, id: string, saleId: string) {
    const { vendor } = await requireKitchen(userId);
    const row = await prisma.kitchenManualOrder.findFirst({ where: { id: saleId, vendorId: vendor.id, stallId: id }, select: { id: true } });
    if (!row) throw new AppError("Sale not found", 404);
    return this.saleOf(row.id);
  },

  /** `toPay` adds what the cook's phone needs to charge a tapped card. */
  async saleOf(saleId: string, toPay = false) {
    const row = await prisma.kitchenManualOrder.findUniqueOrThrow({ where: { id: saleId } });
    const sale = saleView(row, saleState(row, (await orderStatuses([row])).get(row.orderId ?? "")));
    return toPay && sale.state === "TAP_WAITING" ? { ...sale, tapSecret: await tapSecret(row.orderId!) } : sale;
  },

  /** Takes back a sale added by mistake. Its food can be sold again. */
  async removeSale(userId: string, id: string, saleId: string) {
    const { vendor } = await requireKitchen(userId);
    const row = await prisma.kitchenManualOrder.findFirst({ where: { id: saleId, vendorId: vendor.id, stallId: id } });
    if (!row) throw new AppError("Sale not found", 404);
    const order = row.orderId ? await prisma.order.findUnique({ where: { id: row.orderId }, select: { status: true, checkoutId: true } }) : null;
    if (order?.status === "PENDING" && row.payment === "TAP") {
      if (!order.checkoutId || !(await cancelUnpaidCheckout(order.checkoutId))) throw new AppError("The card is being charged right now. Wait a moment and look again.", 409, undefined, "BUYER_PAYING");
    } else if (order?.status === "PENDING") throw new AppError("The buyer has the payment page open right now. Try again in 30 minutes.", 409, undefined, "BUYER_PAYING");
    if (order && order.status !== "PENDING" && !RELEASED.includes(order.status)) throw new AppError("This was paid on Eki. Refund it from the order instead.", 409, undefined, "PAID_ON_EKI");
    const changed = await prisma.kitchenManualOrder.updateMany({ where: { id: row.id, updatedAt: row.updatedAt }, data: { cancelledAt: new Date() } });
    if (changed.count !== 1) throw new AppError("This sale changed. Look again.", 409, undefined, "ORDER_CHANGED");
    return this.get(userId, id);
  },

  // ---------- The buyer's side ----------

  /** What anyone holding the link sees. Null when there is nothing to show. */
  async forBuyers(id: string, now = new Date()) {
    const stall = await prisma.stall.findUnique({ where: { id }, include: WITH_MEALS });
    if (!stall || stall.status === "DRAFT") return null;
    const kitchen = await loadKitchen(stall.vendorId);
    if (!kitchen || kitchen.vendor.isSuspended || kitchen.vendor.closedAt || !kitchen.eligibility.featureOn) return null;
    const use = await loadStallUse(prisma, stall.id);
    const { timeZone } = kitchen.profile;
    return {
      stall, kitchen, phase: stallPhase(stall, now, timeZone), times: methodFor(kitchen) ? stallTimes(stall, use.byTime, now, timeZone) : [],
      meals: stall.meals.filter((entry) => entry.meal.status === "LIVE").map((entry) => ({
        id: entry.productId, title: entry.meal.product.title, image: entry.meal.product.images[0] ?? null, ...choicesHere(entry),
        allergens: entry.meal.allergens, mayContain: entry.meal.mayContain, left: Math.max(0, entry.stock - taken(use.byMeal.get(entry.productId))),
      })),
    };
  },

  /** U06: pay for food at, or ahead of, the stall. */
  async start(id: string, input: Input, buyer: AgreedBuyer) {
    const found = await this.forBuyers(id);
    if (!found) throw new AppError("This stall isn't open.", 404, undefined, "STALL_NOT_OPEN");
    const { stall, kitchen } = found;
    if (kitchen.vendor.isTest) throw new AppError("This is a demo store and can't take real orders.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    const method = methodFor(kitchen);
    if (!method) throw new AppError("This kitchen isn't taking orders right now.", 409, undefined, "KITCHEN_CLOSED");
    const from = clockText(input.from, "Time");
    const to = clockText(input.to, "Time");
    const chosen = readChosen(input.items);
    if (chosen.reduce((sum, line) => sum + line.quantity, 0) > 100) throw new AppError("That's a big order. Ask the cook at the stall.", 400);
    const lines = priceHere(stall, chosen, kitchen.place.rules.allergenList, true);
    const subtotalInCents = lines.reduce((sum, line) => sum + line.totalInCents, 0);
    if (input.totalInCents !== subtotalInCents) throw new AppError("A price changed. Check the new total and pay again.", 409, undefined, "PRICE_CHANGED");
    const attempt = requiredText(input.attemptKey, "Attempt", 64);
    if (!/^[a-f0-9]{32}$/.test(attempt)) throw new AppError("Reload the page and try again", 400);

    const day = dateToDay(stall.date);
    const when = `${stall.name}, ${day}, ${from} to ${to}`;
    const group: MealGroup = { key: stall.id, method, cookingDayId: null, cookingDayName: null, date: day, from, to, fulfilment: "COLLECTION", lines, subtotalInCents, deliveryFeeInCents: 0, stallId: stall.id };
    // The same person changing their mind gets a new page; a second tap gets the same one.
    const contents = crypto.createHash("sha256").update(JSON.stringify([from, to, chosen, buyer.email])).digest("hex");
    return startAgreedPayment({
      vendor: kitchen.vendor, buyer, currency: kitchen.vendor.currency, source: "stall", returnPath: `/stall/${stall.id}`,
      attemptKey: agreedAttemptKey("stall", stall.id, `${attempt}:${contents}`),
      lines: lines.map((line) => ({ name: `${mealLineTitle(line)} x ${line.quantity}`, description: when, amountInCents: line.totalInCents })),
      place: async (tx, context) => {
        const now: Stall | null = await tx.stall.findUnique({ where: { id: stall.id } });
        const use = await loadStallUse(tx, stall.id);
        if (!now || !stallTimes(now, use.byTime, new Date(), kitchen.profile.timeZone).some((time) => time.from === from && time.to === to)) throw new AppError("That time isn't available any more. Choose another.", 409, undefined, "MEAL_TIME_UNAVAILABLE");
        await assertStock(tx, stall, lines, use);
        return createMealOrders(tx, { kitchen, groups: await costMealGroups(kitchen.vendor.id, [group]), checkoutId: context.checkoutId, buyer: context.buyer, currency: kitchen.vendor.currency, deliveryAddress: "", placesHeld: true });
      },
    });
  },
};

export interface PublicStall { id: string; name: string; area: string | null; date: string; from: string; to: string; phase: "PREORDER" | "WAITING" | "OPEN"; dateLocale: string }

/** The next places this kitchen is selling, for its store page. */
export async function publicStalls(vendorId: string, now = new Date()): Promise<PublicStall[]> {
  const kitchen = await loadKitchen(vendorId);
  if (!kitchen || !methodFor(kitchen)) return [];
  const { timeZone } = kitchen.profile;
  const rows = await prisma.stall.findMany({ where: { vendorId, status: "OPEN", date: { gte: dayToDate(localDay(now, timeZone)) } }, orderBy: [{ date: "asc" }, { fromTime: "asc" }], take: 10 });
  return rows.flatMap((row) => {
    const phase = stallPhase(row, now, timeZone);
    return phase === "PREORDER" || phase === "WAITING" || phase === "OPEN" ? [{ id: row.id, name: row.name, area: row.area, date: dateToDay(row.date), from: row.fromTime, to: row.toTime, phase, dateLocale: kitchen.place.rules.dateLocale }] : [];
  });
}
