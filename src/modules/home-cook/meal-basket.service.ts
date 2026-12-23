import type { HomeCookMethod, Meal, OrderFulfilment, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { resolveMarketCode } from "../../shared/currency";
import { EVERY } from "./meal-box-dates";
import { AppError } from "../../shared/errors/app-error";
import { isPointOpen, pointUse, publicPoints } from "./collection-points.service";
import { isTakingOrders } from "./cooking-days.service";
import { isWholePostcode, parcelFee, sendsTo } from "./courier-rules";
import { openCourier } from "./courier.service";
import { assertGroupOpen, groupsInBasket, type GroupRow } from "./group-orders.service";
import { homeCookCountry } from "./food-rules";
import { blockersFor, localDay } from "./home-cook-eligibility";
import type { Kitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, dayText, oneOf, optionalText, requiredText, wholeNumber } from "./input";
import { areaClosedText, areaRunsOn, coversPostcode, dateToDay, dayLimit, dayToDate, emptyUse, left, momentOf, openDates, openWindows, tightest, weekdayOf } from "./kitchen-calendar";
import { readWindows } from "./kitchen-schedule-rows";
import { loadDateRules, loadSchedule, loadUse } from "./kitchen-use";
import { fromPrice, priceSelection, readChoices } from "./meal-options";
import { formatWeight } from "./weights";

type Client = Prisma.TransactionClient | typeof prisma;

/** One meal in a basket: what was chosen, when it is for, and how it gets there. */
export interface MealLineInput {
  mealId: string;
  sizeId: string;
  optionIds: string[];
  quantity: number;
  note: string | null;
  cookingDayId: string | null;
  date: string;
  from: string;
  fulfilment: OrderFulfilment;
  /** Collected somewhere other than the kitchen. */
  pointId?: string | null;
  /** The shared link of a group order. Its day, time and place replace whatever the browser sent. */
  group?: string | null;
}

export function parseMealLines(value: unknown): MealLineInput[] {
  return asList(value, "Meals", 50).map((entry) => {
    const line = asObject(entry, "Meal");
    const fulfilment = oneOf(line.fulfilment, "way to get your food", ["COLLECTION", "LOCAL_DELIVERY", "COURIER"] as const);
    return {
      mealId: requiredText(line.mealId, "Meal", 60),
      sizeId: requiredText(line.sizeId, "Size", 40),
      optionIds: asList(line.optionIds, "Choices", 60).map((id) => requiredText(id, "Choice", 40)),
      quantity: wholeNumber(line.quantity, "Quantity", 1, 100),
      note: optionalText(line.note, "Note for the cook", 300),
      cookingDayId: optionalText(line.cookingDayId, "Cooking day", 60),
      date: dayText(line.date, "Date"),
      // A courier brings it at no set time. `date` is then the day it is sent.
      from: fulfilment === "COURIER" ? "" : clockText(line.from, "Time"),
      fulfilment,
      pointId: optionalText(line.pointId, "Collection point", 60),
      group: optionalText(line.group, "Group order", 200),
    };
  });
}

export interface PricedMealLine {
  productId: string;
  title: string;
  quantity: number;
  unitInCents: number;
  totalInCents: number;
  /** Of the day's limit. Zero for ready-made food, which is limited by stock instead. */
  portions: number;
  stock: boolean;
  /** Packed weight of the whole line, for food that can go by courier. */
  grams?: number | null;
  note: string | null;
  snapshot: Prisma.InputJsonObject;
}
/** Everything handed over together becomes one order. */
export interface MealGroup {
  key: string;
  method: HomeCookMethod;
  cookingDayId: string | null;
  cookingDayName: string | null;
  date: string;
  from: string;
  to: string;
  /** The day a courier parcel arrives. */
  arriveOn?: string | null;
  fulfilment: OrderFulfilment;
  lines: PricedMealLine[];
  subtotalInCents: number;
  /** Delivery, or the fee of a collection point. */
  deliveryFeeInCents: number;
  point?: { id: string; name: string } | null;
  groupOrder?: { id: string; organiserName: string } | null;
  /** Sold at a market stall, from what the cook brings there. */
  stallId?: string | null;
  /** Bought on the page this kitchen shares with another one. */
  togetherId?: string | null;
}

type PricedMeal = Pick<Meal, "productId" | "sizes" | "groups" | "allergens" | "mayContain" | "ingredients" | "prepacked" | "storage" | "useBy" | "version"> & Partial<Pick<Meal, "courierGrams">> & { product: { title: string } };

export function priceMealLine(meal: PricedMeal, method: HomeCookMethod, allergenList: string, line: Pick<MealLineInput, "sizeId" | "optionIds" | "quantity" | "note">): PricedMealLine {
  const { title } = meal.product;
  const choices = readChoices(meal);
  const priced = priceSelection(title, choices, line);
  const allergens = [...new Set([...meal.allergens, ...priced.optionAllergens])];
  const stock = method === "READY_MADE";
  return {
    productId: meal.productId,
    title,
    quantity: line.quantity,
    unitInCents: priced.unitInCents,
    totalInCents: priced.unitInCents * line.quantity,
    portions: stock ? 0 : priced.portions * line.quantity,
    stock,
    grams: meal.courierGrams ? meal.courierGrams * (choices.sizes.find((size) => size.id === line.sizeId)?.portions ?? 1) * line.quantity : null,
    note: line.note,
    snapshot: {
      method, size: priced.size, choices: priced.choices, allergens,
      mayContain: meal.mayContain.filter((entry) => !allergens.includes(entry)),
      allergenList, ingredients: meal.ingredients, prepacked: meal.prepacked,
      storage: meal.storage, useBy: meal.useBy ? dateToDay(meal.useBy) : null, version: meal.version,
    },
  };
}

const gone = (message: string, code = "MEAL_UNAVAILABLE") => new AppError(message, 409, undefined, code);
const niceDay = (day: string, locale: string) => new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(dayToDate(day));

/**
 * Prices a basket and splits it into orders. Everything the browser sent is
 * looked up again: prices, choices, dates, times, delivery and allergens.
 */
/** Viewer facts the menu depends on. Early: whether the buyer may order inside a cooking day's early access window. Asked only when a day is in one. */
export interface MenuViewer { early?: () => Promise<boolean> }

const opensAtText = (at: Date, timeZone: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone }).format(at);

export async function priceMealBasket(kitchen: Kitchen, sent: MealLineInput[], postcode: string | null, now = new Date(), viewer: MenuViewer = {}): Promise<MealGroup[]> {
  const { vendor, profile, place } = kitchen;
  const shared = await groupsInBasket(prisma, vendor.id, sent.flatMap((line) => line.group ?? []));
  for (const group of shared.values()) assertGroupOpen(group, now);
  const lines = sent.map((line): MealLineInput => {
    const group = line.group ? shared.get(line.group) : null;
    return group ? { ...line, cookingDayId: group.cookingDayId, date: dateToDay(group.date), from: group.fromTime, fulfilment: group.fulfilment, pointId: group.collectionPointId } : line;
  });
  const pointIds = lines.flatMap((line) => line.pointId ?? []);
  const points = pointIds.length > 0 ? await prisma.collectionPoint.findMany({ where: { vendorId: vendor.id, id: { in: pointIds } } }) : [];
  const meals = await prisma.meal.findMany({
    where: { vendorId: vendor.id, status: "LIVE", productId: { in: lines.map((line) => line.mealId) } },
    include: { product: { select: { title: true, currency: true } }, cookingDays: { select: { cookingDayId: true } } },
  });
  const days = await prisma.cookingDay.findMany({ where: { vendorId: vendor.id, id: { in: lines.map((line) => line.cookingDayId).filter((id): id is string => id !== null) } } });
  const schedule = await loadSchedule(prisma, vendor.id);
  const today = localDay(now, profile.timeZone);
  const courier = lines.some((line) => line.fulfilment === "COURIER") ? await openCourier(kitchen, now) : null;

  const mayOrderEarly = days.some((day) => day.publicFrom && day.publicFrom > now) && viewer.early ? await viewer.early() : false;
  const groups = new Map<string, MealGroup>();
  for (const line of lines) {
    const meal = meals.find((entry) => entry.productId === line.mealId);
    if (!meal) throw gone("One of your meals isn't on the menu any more. Remove it to continue.");
    const title = meal.product.title;
    const day = line.cookingDayId ? days.find((entry) => entry.id === line.cookingDayId) : null;
    if (line.cookingDayId && (!day || dateToDay(day.date) !== line.date || !meal.cookingDays.some((entry) => entry.cookingDayId === day.id))) throw gone(`${title} isn't available on that cooking day any more.`);
    if (day?.publicFrom && day.publicFrom > now && !mayOrderEarly) {
      throw gone(`This cooking day opens to everyone ${opensAtText(day.publicFrom, profile.timeZone)}. ${vendor.storeName}'s followers in the Eki app can order now.`, "EARLY_ACCESS");
    }
    const method: HomeCookMethod = day ? "COOKING_DAY" : meal.soldBy.includes("READY_MADE") ? "READY_MADE" : "MADE_TO_ORDER";
    if (!meal.soldBy.includes(method)) throw gone(`Choose a cooking day for ${title}.`);
    if (blockersFor(method, kitchen.eligibility).length > 0) throw gone("This kitchen isn't taking orders right now.", "KITCHEN_CLOSED");
    if (line.fulfilment === "COURIER") {
      const send = courier?.dates.find((entry) => entry.date === line.date);
      if (!courier || day || line.group || method !== "READY_MADE" || !meal.courierGrams || (meal.storage !== "CHILLED" && meal.storage !== "FROZEN")) throw gone(`${title} can't be sent by courier. Choose another way to get it.`, "FULFILMENT_UNAVAILABLE");
      if (!send) throw gone(`Choose another delivery date for ${title}.`, "MEAL_TIME_UNAVAILABLE");
      if (meal.useBy && dateToDay(meal.useBy) < send.arriveOn) throw gone(`${title} has to arrive by ${niceDay(dateToDay(meal.useBy), place.rules.dateLocale)}, its use-by date. Choose an earlier date.`, "PAST_USE_BY");
      const parcelKey = ["", line.date, "", "COURIER"].join("|");
      const parcel: MealGroup = groups.get(parcelKey) ?? { key: parcelKey, method, cookingDayId: null, cookingDayName: null, date: line.date, from: "", to: "", arriveOn: send.arriveOn, fulfilment: "COURIER", lines: [], subtotalInCents: 0, deliveryFeeInCents: 0, point: null, groupOrder: null };
      const priced = priceMealLine(meal, method, place.rules.allergenList, line);
      parcel.lines.push(priced);
      parcel.subtotalInCents += priced.totalInCents;
      groups.set(parcelKey, parcel);
      continue;
    }
    if (meal.useBy && dateToDay(meal.useBy) < line.date) throw gone(`${title} has to be collected or delivered by ${niceDay(dateToDay(meal.useBy), place.rules.dateLocale)}.`);
    const point = line.pointId ? points.find((entry) => entry.id === line.pointId) : null;
    if (line.pointId && (!point || !day || point.cookingDayId !== day.id || line.fulfilment !== "COLLECTION")) throw gone("That collection point isn't available any more. Choose another way to get your food.", "FULFILMENT_UNAVAILABLE");
    const together = line.group ? shared.get(line.group)! : null;
    const window = point ? { from: point.fromTime, to: point.toTime } : (day ? readWindows(day.windows) : schedule?.input.windows ?? []).find((entry) => entry.from === line.from);
    if (!window || window.from !== line.from) throw gone(`Choose another time for ${title}.`, "MEAL_TIME_UNAVAILABLE");
    if (line.date < today) throw gone(`Choose a new date for ${title}.`, "MEAL_TIME_UNAVAILABLE");

    const priceLine = priceMealLine(meal, method, place.rules.allergenList, line);
    const key = [day?.id ?? "", line.date, line.from, line.fulfilment, ...(point || together ? [point?.id ?? "", together?.id ?? ""] : [])].join("|");
    const group: MealGroup = groups.get(key) ?? { key, method, cookingDayId: day?.id ?? null, cookingDayName: day?.name ?? null, date: line.date, from: window.from, to: window.to, fulfilment: line.fulfilment, lines: [], subtotalInCents: 0, deliveryFeeInCents: 0, point: point ? { id: point.id, name: point.name } : null, groupOrder: together ? { id: together.id, organiserName: together.organiserName } : null };
    // Ready-made food picked up with cooked-to-order food follows the cooking.
    if (group.method === "READY_MADE") group.method = method;
    group.lines.push(priceLine);
    group.subtotalInCents += priceLine.totalInCents;
    groups.set(key, group);
  }

  const result = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
  const areas = result.some((group) => group.fulfilment === "LOCAL_DELIVERY") ? await prisma.kitchenDeliveryArea.findMany({ where: { vendorId: vendor.id }, orderBy: { feeInCents: "asc" } }) : [];
  const money = (cents: number) => new Intl.NumberFormat(place.rules.dateLocale, { style: "currency", currency: vendor.currency.toUpperCase() }).format(cents / 100);
  for (const group of result) {
    const day = days.find((entry) => entry.id === group.cookingDayId);
    if (group.fulfilment === "COURIER" && courier) {
      const terms = courier.courier;
      const word = place.rules.words.postcode.toLowerCase();
      if (!postcode) throw new AppError(`Add your ${word} to check delivery`, 400, undefined, "POSTCODE_NEEDED");
      if (!isWholePostcode(postcode, profile.countryCode)) throw new AppError(`Add your full ${word} to check delivery`, 400, undefined, "POSTCODE_NEEDED");
      if (!sendsTo(terms, postcode, profile.countryCode)) throw gone(`${vendor.storeName} doesn't send meals to ${postcode.toUpperCase()}. Try collection.`, "DELIVERY_AREA_NOT_COVERED");
      const grams = group.lines.reduce((sum, line) => sum + (line.grams ?? 0), 0);
      if (grams > terms.maxGrams) throw gone(`This is too much for one parcel. The most is ${formatWeight(terms.maxGrams, place.rules.units.weight)}, and this is ${formatWeight(grams, place.rules.units.weight)}. Take something out, or choose another date for part of it.`, "PARCEL_TOO_HEAVY");
      if (group.subtotalInCents < terms.minOrderInCents) throw new AppError(`Add ${money(terms.minOrderInCents - group.subtotalInCents)} more for delivery. The smallest order is ${money(terms.minOrderInCents)}.`, 409, { minOrderInCents: terms.minOrderInCents }, "DELIVERY_MINIMUM");
      group.deliveryFeeInCents = parcelFee(terms, grams);
      continue;
    }
    if (group.point) {
      group.deliveryFeeInCents = points.find((entry) => entry.id === group.point?.id)?.feeInCents ?? 0;
      continue;
    }
    if (group.fulfilment === "COLLECTION") {
      if (!schedule?.row.collectionOn || (day && !day.collection)) throw gone("Collection isn't available for this date. Choose delivery.", "FULFILMENT_UNAVAILABLE");
      continue;
    }
    if (!schedule?.row.deliveryOn || (day && !day.delivery)) throw gone("Delivery isn't available for this date. Choose collection.", "FULFILMENT_UNAVAILABLE");
    const together: GroupRow | undefined = group.groupOrder ? [...shared.values()].find((entry) => entry.id === group.groupOrder?.id) : undefined;
    const goesTo = together ? together.postcode : postcode;
    if (!goesTo) throw new AppError(`Add your ${place.rules.words.postcode.toLowerCase()} to check delivery`, 400, undefined, "POSTCODE_NEEDED");
    const covering = areas.filter((area) => area.postcodes.some((code) => coversPostcode(code, goesTo, profile.countryCode)));
    if (covering.length === 0) throw gone(`This kitchen doesn't deliver to ${together ? "this group's address" : goesTo.toUpperCase()}.${schedule.row.collectionOn && !together ? " Try collection." : ""}`, "DELIVERY_AREA_NOT_COVERED");
    const onTheDay = covering.filter((area) => areaRunsOn(area, group.date, now, profile.timeZone));
    if (onTheDay.length === 0) throw gone(areaClosedText(covering, group.date, now, profile.timeZone, place.rules.dateLocale), "FULFILMENT_UNAVAILABLE");
    const area = onTheDay.find((entry) => group.subtotalInCents >= entry.minOrderInCents);
    if (!area) {
      const minOrderInCents = Math.min(...onTheDay.map((entry) => entry.minOrderInCents));
      throw new AppError(`Add ${money(minOrderInCents - group.subtotalInCents)} more for delivery. The smallest order is ${money(minOrderInCents)}.`, 409, { minOrderInCents }, "DELIVERY_MINIMUM");
    }
    group.deliveryFeeInCents = area.feeInCents;
  }
  await assertRoom(prisma, kitchen, result, now);
  return result;
}

/**
 * Is there still room for these orders? Runs once before payment starts and
 * again inside the saving transaction, where the database refuses two buyers
 * who both saw the last portion.
 */
export async function assertRoom(client: Client, kitchen: Kitchen, groups: MealGroup[], now = new Date()): Promise<void> {
  if (groups.length === 0) return;
  const { vendor, profile, place } = kitchen;
  const dates = groups.map((group) => group.date).sort();
  const [from, to] = [dates[0], dates[dates.length - 1]];
  const schedule = await loadSchedule(client, vendor.id);
  const rules = await loadDateRules(client, vendor.id, from, to);
  const use = await loadUse(client, vendor.id, from, to);
  const days = await client.cookingDay.findMany({ where: { vendorId: vendor.id, id: { in: groups.map((group) => group.cookingDayId).filter((id): id is string => id !== null) } }, include: { meals: true } });
  if (schedule?.input.paused) throw gone("This kitchen has paused new orders.", "KITCHEN_CLOSED");
  const pointIds = groups.flatMap((group) => group.point?.id ?? []);
  const points = pointIds.length > 0 ? await client.collectionPoint.findMany({ where: { vendorId: vendor.id, id: { in: pointIds } } }) : [];
  const placesTaken = await pointUse(client, pointIds);
  const togetherIds = groups.flatMap((group) => group.groupOrder?.id ?? []);
  const shared = togetherIds.length > 0 ? await client.groupOrder.findMany({ where: { vendorId: vendor.id, id: { in: togetherIds } }, include: { cookingDay: true, collectionPoint: true } }) : [];
  for (const group of shared) assertGroupOpen(group, now);

  for (const group of groups) {
    const used = use.get(group.date) ?? emptyUse();
    use.set(group.date, used);
    const when = niceDay(group.date, place.rules.dateLocale);
    const full = () => gone(`${when} is full. Choose another date.`, "DATE_FULL");
    const portions = group.lines.reduce((sum, line) => sum + line.portions, 0);
    let windows;
    if (group.cookingDayId) {
      const day = days.find((entry) => entry.id === group.cookingDayId);
      if (!day || !isTakingOrders(day, now)) throw gone(`Orders for ${when} have closed.`, "DATE_FULL");
      if (group.point) {
        const point = points.find((entry) => entry.id === group.point?.id);
        if (!point || !isPointOpen(point, day, now) || momentOf(group.date, point.fromTime, profile.timeZone) <= now) throw gone(`Orders for ${group.point.name} have closed. Choose another way to get your food.`, "FULFILMENT_UNAVAILABLE");
        const taken = placesTaken.get(point.id) ?? 0;
        if (left(point.maxOrders, taken) === 0) throw gone(`${point.name} is full. Choose another way to get your food.`, "FULFILMENT_UNAVAILABLE");
        placesTaken.set(point.id, taken + 1);
        windows = [{ from: point.fromTime, to: point.toTime }];
      } else windows = openWindows(group.date, readWindows(day.windows), used, now, profile.timeZone);
      const roomForDay = left(day.maxPortions, used.byCookingDay[day.id]);
      if (roomForDay !== null && portions > roomForDay) throw roomForDay === 0 ? full() : gone(`Only ${roomForDay} left for ${when}.`, "NOT_ENOUGH_LEFT");
      const wanted = new Map<string, { title: string; portions: number }>();
      for (const line of group.lines) wanted.set(line.productId, { title: line.title, portions: (wanted.get(line.productId)?.portions ?? 0) + line.portions });
      for (const [productId, want] of wanted) {
        const key = `${day.id}:${productId}`;
        const room = left(day.meals.find((entry) => entry.productId === productId)?.maxPortions, used.byCookingDayMeal[key]);
        if (room !== null && want.portions > room) throw gone(room === 0 ? `${want.title} is sold out for ${when}.` : `Only ${room} of ${want.title} left for ${when}.`, "NOT_ENOUGH_LEFT");
        used.byCookingDayMeal[key] = (used.byCookingDayMeal[key] ?? 0) + want.portions;
      }
      used.byCookingDay[day.id] = (used.byCookingDay[day.id] ?? 0) + portions;
    } else if (group.fulfilment === "COURIER") {
      if (!(await openCourier(kitchen, now))?.dates.some((entry) => entry.date === group.date)) throw gone(`Orders to send on ${when} have closed. Choose another date.`, "MEAL_TIME_UNAVAILABLE");
      continue;
    } else {
      if (!schedule) throw full();
      const noticeHours = group.lines.some((line) => !line.stock) ? schedule.input.noticeHours : 0;
      const open = openDates({ schedule: { ...schedule.input, noticeHours, ...(portions === 0 ? { dailyPortions: null } : {}) }, rules: portions === 0 ? new Map([...rules].map(([date, rule]) => [date, { ...rule, dailyPortions: null }])) : rules, use, now, timeZone: profile.timeZone }).find((entry) => entry.date === group.date);
      if (!open) throw full();
      windows = open.windows;
    }
    if (!windows.some((window) => window.from === group.from)) throw gone(`That time on ${when} isn't available any more. Choose another.`, "MEAL_TIME_UNAVAILABLE");
    // One limit for the whole kitchen, whichever way the food was sold.
    const roomInKitchen = left(dayLimit(schedule?.input ?? null, rules.get(group.date)), used.portions);
    if (portions > 0 && roomInKitchen !== null && portions > roomInKitchen) throw roomInKitchen === 0 ? full() : gone(`Only ${roomInKitchen} left for ${when}.`, "NOT_ENOUGH_LEFT");
    used.portions += portions;
    // A collection point has its own limit and doesn't use up the kitchen's times.
    if (!group.point) used.byWindow[group.from] = (used.byWindow[group.from] ?? 0) + 1;
  }
}

/** A courier only carries parcels inside the kitchen's own country. */
export function assertCourierCountry(kitchen: Kitchen, groups: MealGroup[], country: string): void {
  if (!groups.some((group) => group.fulfilment === "COURIER")) return;
  const own = homeCookCountry(kitchen.profile.countryCode);
  const given = country.trim().toLowerCase();
  if (given !== own?.name.toLowerCase() && given !== kitchen.profile.countryCode.toLowerCase() && resolveMarketCode(country) !== kitchen.profile.countryCode) throw gone(`${kitchen.vendor.storeName} sends meals only inside ${own?.name ?? "its own country"}.`, "DELIVERY_AREA_NOT_COVERED");
}

/** Inside the saving transaction: check room once more and take ready-made stock. */
export async function reserveMeals(tx: Prisma.TransactionClient, kitchen: Kitchen, groups: MealGroup[]): Promise<void> {
  await assertRoom(tx, kitchen, groups);
  await takeReadyMade(tx, groups.flatMap((group) => group.lines));
}

export async function takeReadyMade(tx: Prisma.TransactionClient, lines: PricedMealLine[]): Promise<void> {
  for (const line of lines) {
    if (!line.stock) continue;
    const taken = await tx.product.updateMany({ where: { id: line.productId, stock: { gte: line.quantity } }, data: { stock: { decrement: line.quantity }, stockVersion: { increment: 1 } } });
    if (taken.count !== 1) throw gone(`There isn't enough ${line.title} left.`, "NOT_ENOUGH_LEFT");
  }
}

/** The menu buyers see. Null while there is nothing a buyer could order here. */
export async function publicMenu(kitchen: Kitchen, now = new Date(), viewer: MenuViewer = {}) {
  const { vendor, profile, place, eligibility } = kitchen;
  const methods = (["COOKING_DAY", "MADE_TO_ORDER", "READY_MADE"] as const).filter((method) => blockersFor(method, eligibility).length === 0);
  if (methods.length === 0) return null;
  const today = localDay(now, profile.timeZone);
  const [rows, schedule, areas, dayRows] = await Promise.all([
    prisma.meal.findMany({ where: { vendorId: vendor.id, status: "LIVE", soldBy: { hasSome: [...methods] } }, include: { product: true }, orderBy: { createdAt: "asc" }, take: 200 }),
    loadSchedule(prisma, vendor.id),
    prisma.kitchenDeliveryArea.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "asc" } }),
    prisma.cookingDay.findMany({ where: { vendorId: vendor.id, status: "OPEN", orderBy: { gt: now }, date: { gte: dayToDate(today) } }, include: { meals: true }, orderBy: { date: "asc" }, take: 30 }),
  ]);
  if (rows.length === 0 || !schedule) return null;
  const lastDay = [today, ...dayRows.map((day) => dateToDay(day.date)), dateToDay(new Date(now.getTime() + (schedule.input.horizonDays + 1) * 86_400_000))].sort().pop()!;
  const [rules, use] = await Promise.all([loadDateRules(prisma, vendor.id, today, lastDay), loadUse(prisma, vendor.id, today, lastDay)]);
  const { paused } = schedule.input;
  const courier = paused || !methods.includes("READY_MADE") ? null : await openCourier(kitchen, now);
  const open = { rules, use, now, timeZone: profile.timeZone };

  // Handbook AD09: inside the early access window only followers see the day; everyone else is told when it opens.
  const inWindow = dayRows.filter((day) => day.publicFrom && day.publicFrom > now);
  const hidden = inWindow.length > 0 && !(viewer.early && (await viewer.early())) ? inWindow : [];
  const earlyAccess = methods.includes("COOKING_DAY") && !paused && hidden.length > 0
    ? { opensAt: new Date(Math.min(...hidden.map((day) => (day.publicFrom as Date).getTime()))).toISOString(), opensAtText: opensAtText(new Date(Math.min(...hidden.map((day) => (day.publicFrom as Date).getTime()))), profile.timeZone) }
    : null;
  const shownDays = methods.includes("COOKING_DAY") && !paused ? dayRows.filter((day) => !hidden.includes(day)) : [];
  const pointsByDay = await publicPoints(shownDays, profile.timeZone, now);
  const cookingDays = shownDays.length > 0
    ? shownDays.flatMap((day) => {
        const date = dateToDay(day.date);
        const used = use.get(date) ?? emptyUse();
        const room = tightest(left(day.maxPortions, used.byCookingDay[day.id]), left(dayLimit(schedule.input, rules.get(date)), used.portions));
        const windows = openWindows(date, readWindows(day.windows), used, now, profile.timeZone);
        const meals = day.meals
          .filter((entry) => rows.some((row) => row.productId === entry.productId && row.soldBy.includes("COOKING_DAY")))
          .map((entry) => ({ mealId: entry.productId, portionsLeft: tightest(room, left(entry.maxPortions, used.byCookingDayMeal[`${day.id}:${entry.productId}`])) }));
        const collection = day.collection && schedule.row.collectionOn;
        const delivery = day.delivery && schedule.row.deliveryOn;
        const points = pointsByDay.get(day.id) ?? [];
        const atKitchen = windows.length > 0 && (collection || delivery);
        if (meals.length === 0 || (!atKitchen && points.length === 0)) return [];
        const earlyUntil = day.publicFrom && day.publicFrom > now ? day.publicFrom : null;
        return [{ id: day.id, date, name: day.name, orderBy: day.orderBy, windows: atKitchen ? windows : [], collection: atKitchen && collection, delivery: atKitchen && delivery, points, portionsLeft: room, maxPortions: day.maxPortions, meals, minPortions: day.minPortions, portionsOrdered: used.byCookingDay[day.id] ?? 0, earlyUntil }];
      })
    : [];
  const orderDates = methods.includes("MADE_TO_ORDER") ? openDates({ schedule: schedule.input, ...open }) : [];
  const withoutLimits = new Map([...rules].map(([date, rule]) => [date, { ...rule, dailyPortions: null }]));
  const readyDates = methods.includes("READY_MADE") ? openDates({ schedule: { ...schedule.input, noticeHours: 0, dailyPortions: null }, ...open, rules: withoutLimits }) : [];

  return {
    paused,
    earlyAccess,
    currency: vendor.currency,
    kitchen: {
      name: vendor.storeName,
      cuisines: profile.cuisines,
      cookingStyle: profile.cookingStyle,
      serviceArea: profile.serviceArea,
      businessAddress: profile.buyerFacingAddress,
      registered: eligibility.checks.some((check) => check.key === "FOOD_REGISTRATION" && check.status === "APPROVED"),
      ratingUrl: profile.hygieneRatingUrl,
      timeZone: profile.timeZone,
      dateLocale: place.rules.dateLocale,
      words: place.rules.words,
      tax: place.rules.tax,
      prepacked: rows.some((row) => row.prepacked),
    },
    collection: schedule.row.collectionOn ? { area: schedule.row.collectionArea } : null,
    delivery: schedule.row.deliveryOn ? { areas: areas.map(({ name, feeInCents, minOrderInCents, weekdays, orderByTime }) => ({ name, feeInCents, minOrderInCents, weekdays, orderByTime })) } : null,
    courier: courier && courier.dates.length > 0
      ? { carrier: courier.courier.carrier, transitDays: courier.courier.transitDays, fromFeeInCents: parcelFee(courier.courier, 1), minOrderInCents: courier.courier.minOrderInCents, everywhere: courier.courier.postcodes.length === 0, dates: courier.dates }
      : null,
    meals: rows.map((row) => {
      const choices = readChoices(row);
      return {
        id: row.productId,
        createdAt: row.createdAt,
        title: row.product.title,
        description: row.product.description,
        images: row.product.images,
        fromPriceInCents: fromPrice(choices.sizes),
        ...choices,
        allergens: row.allergens,
        mayContain: row.mayContain,
        ingredients: row.ingredients,
        dietary: row.dietary,
        careNote: row.careNote,
        prepacked: row.prepacked,
        storage: row.storage,
        useBy: row.useBy ? dateToDay(row.useBy) : null,
        madeToOrder: row.soldBy.includes("MADE_TO_ORDER") && methods.includes("MADE_TO_ORDER"),
        readyMade: row.soldBy.includes("READY_MADE"),
        byCourier: courier !== null && row.courierGrams !== null && row.soldBy.includes("READY_MADE") && (row.storage === "CHILLED" || row.storage === "FROZEN"),
        stock: row.soldBy.includes("READY_MADE") ? row.product.stock : null,
        soldOut: row.soldBy.includes("READY_MADE")
          ? row.product.stock === 0 || (readyDates.length === 0 && !(row.courierGrams !== null && courier !== null && courier.dates.length > 0)) || (row.useBy !== null && dateToDay(row.useBy) < today)
          : !(row.soldBy.includes("MADE_TO_ORDER") && orderDates.length > 0) && !cookingDays.some((day) => day.meals.some((entry) => entry.mealId === row.productId && entry.portionsLeft !== 0)),
      };
    }),
    cookingDays,
    orderDates,
    readyDates,
    boxes: paused || !methods.includes("MADE_TO_ORDER") ? [] : (await prisma.mealBox.findMany({ where: { vendorId: vendor.id, status: "LIVE" }, orderBy: { createdAt: "asc" }, take: 10 }))
      .map((box) => ({ id: box.id, title: box.title, portions: box.portions, priceInCents: box.priceInCents, currency: box.currency, every: EVERY[box.frequency] })),
  };
}
export type PublicMenu = NonNullable<Awaited<ReturnType<typeof publicMenu>>>;

type Way = "COLLECTION" | "LOCAL_DELIVERY" | "COURIER";
/** Every day this meal can be had, with the ways to get it that day. Used by the store's filters; the basket checks again. */
export function mealDays(menu: PublicMenu, meal: PublicMenu["meals"][number]): { date: string; ways: Way[] }[] {
  if (menu.paused || meal.soldOut) return [];
  const days = new Map<string, Set<Way>>();
  const put = (date: string, ways: (Way | false)[]) => {
    const all = days.get(date) ?? new Set<Way>();
    ways.forEach((way) => way && all.add(way));
    if (all.size > 0) days.set(date, all);
  };
  const delivers = (date: string) => menu.delivery?.areas.some((area) => area.weekdays.length === 0 || area.weekdays.includes(weekdayOf(date))) ?? false;
  for (const day of menu.cookingDays) {
    if (!day.meals.some((entry) => entry.mealId === meal.id && entry.portionsLeft !== 0)) continue;
    put(day.date, [(day.collection || day.points.length > 0) && "COLLECTION", day.delivery && delivers(day.date) && "LOCAL_DELIVERY"]);
  }
  for (const { date } of [...(meal.madeToOrder ? menu.orderDates : []), ...(meal.readyMade ? menu.readyDates.filter((entry) => meal.useBy === null || entry.date <= meal.useBy) : [])]) {
    put(date, [menu.collection !== null && "COLLECTION", delivers(date) && "LOCAL_DELIVERY"]);
  }
  if (meal.byCourier) for (const entry of menu.courier?.dates ?? []) put(entry.date, ["COURIER"]);
  return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, ways]) => ({ date, ways: [...ways] }));
}
