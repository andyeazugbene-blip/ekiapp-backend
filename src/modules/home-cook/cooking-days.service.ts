import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { TOGETHER_ACTIVE } from "./cook-together-notices";
import { decideCookingDays } from "./cooking-day-minimum";
import { localDay } from "./home-cook-eligibility";
import { membershipTrialService } from "../subscriptions/membership-trial.service";
import { earlyAccessService, tellFollowersQuietly } from "../growth/early-access.service";
import { requireKitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, dayText, oneOf, optionalText, optionalWholeNumber, requiredText, type Input } from "./input";
import { addDays, clockAt, dateToDay, dayToDate, emptyUse, left, momentOf, parseWindows } from "./kitchen-calendar";
import { readWindows } from "./kitchen-schedule-rows";
import { loadSchedule, loadUse } from "./kitchen-use";

const INCLUDE = { meals: { include: { meal: { include: { product: { select: { title: true, images: true } } } } } }, points: { where: { status: { not: "CANCELLED" } }, select: { id: true, name: true, fromTime: true, toTime: true, status: true, orderBy: true }, orderBy: { fromTime: "asc" } } } satisfies Prisma.CookingDayInclude;
type CookingDayRow = Prisma.CookingDayGetPayload<{ include: typeof INCLUDE }>;


async function own(vendorId: string, id: string): Promise<CookingDayRow> {
  const row = await prisma.cookingDay.findFirst({ where: { id, vendorId }, include: INCLUDE });
  if (!row) throw new AppError("Cooking day not found", 404);
  return row;
}

/** Another kitchen agreed to this date, so it can't move or go away without telling them. */
async function assertNotShared(id: string): Promise<void> {
  const shared = await prisma.cookTogether.count({ where: { status: { in: [...TOGETHER_ACTIVE] }, OR: [{ hostDayId: id }, { guestDayId: id }] } });
  if (shared > 0) throw new AppError("You're cooking this day together with another kitchen. Stop cooking together first.", 409, undefined, "DAY_SHARED");
}

/** An open day stops by itself when its deadline passes; nobody has to press anything. */
export const isTakingOrders = (day: { status: string; orderBy: Date }, now = new Date()): boolean => day.status === "OPEN" && day.orderBy > now;

async function views(vendorId: string, timeZone: string, rows: CookingDayRow[]) {
  if (rows.length === 0) return [];
  const days = rows.map((row) => dateToDay(row.date)).sort();
  const [use, orders] = await Promise.all([
    loadUse(prisma, vendorId, days[0], days[days.length - 1]),
    prisma.order.groupBy({ by: ["cookingDayId"], where: { cookingDayId: { in: rows.map((row) => row.id) }, status: { notIn: ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] } }, _count: { _all: true } }),
  ]);
  return rows.map((row) => {
    const date = dateToDay(row.date);
    const used = use.get(date) ?? emptyUse();
    return {
      id: row.id,
      date,
      name: row.name,
      orderByDate: localDay(row.orderBy, timeZone),
      orderByTime: clockAt(row.orderBy, timeZone),
      status: row.status === "OPEN" && !isTakingOrders(row) ? ("CLOSED" as const) : row.status,
      maxPortions: row.maxPortions,
      minPortions: row.minPortions,
      goAhead: row.goAhead,
      portions: used.byCookingDay[row.id] ?? 0,
      portionsLeft: left(row.maxPortions, used.byCookingDay[row.id]),
      orders: orders.find((entry) => entry.cookingDayId === row.id)?._count._all ?? 0,
      windows: readWindows(row.windows),
      collection: row.collection,
      delivery: row.delivery,
      points: row.points.map((point) => ({ id: point.id, name: point.name, from: point.fromTime, to: point.toTime, status: point.status })),
      meals: row.meals.map((entry) => ({
        mealId: entry.productId,
        title: entry.meal.product.title,
        image: entry.meal.product.images[0] ?? null,
        live: entry.meal.status === "LIVE",
        maxPortions: entry.maxPortions,
        portions: used.byCookingDayMeal[`${row.id}:${entry.productId}`] ?? 0,
      })),
    };
  });
}

export const cookingDaysService = {
  async list(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    await decideCookingDays({ vendorId: vendor.id });
    const today = dayToDate(localDay(new Date(), profile.timeZone));
    const [upcoming, past] = await Promise.all([
      prisma.cookingDay.findMany({ where: { vendorId: vendor.id, date: { gte: today } }, include: INCLUDE, orderBy: [{ date: "asc" }, { createdAt: "asc" }], take: 100 }),
      prisma.cookingDay.findMany({ where: { vendorId: vendor.id, date: { lt: today } }, include: INCLUDE, orderBy: { date: "desc" }, take: 20 }),
    ]);
    const [next, before] = await Promise.all([views(vendor.id, profile.timeZone, upcoming), views(vendor.id, profile.timeZone, past)]);
    return { upcoming: next, past: before };
  },

  async get(userId: string, id: string) {
    const { vendor, profile } = await requireKitchen(userId);
    return (await views(vendor.id, profile.timeZone, [await own(vendor.id, id)]))[0];
  },

  /** S04. */
  async save(userId: string, id: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const existing = id ? await own(vendor.id, id) : null;
    if (existing?.status === "CANCELLED") throw new AppError("This cooking day was cancelled", 409);
    if (!profile.methods.includes("COOKING_DAY")) throw new AppError("Add cooking days to your kitchen first", 409, undefined, "METHOD_NOT_CHOSEN");
    const today = localDay(new Date(), profile.timeZone);
    const date = dayText(input.date, "Cooking day");
    if (date < today) throw new AppError("Choose today or a later date", 400);
    const orderBy = momentOf(dayText(input.orderByDate, "Order deadline"), clockText(input.orderByTime, "Order deadline"), profile.timeZone);
    const windows = parseWindows(input.windows);
    if (windows.length > 0 && orderBy > momentOf(date, windows[0].from, profile.timeZone)) throw new AppError("The order deadline must be before the first collection or delivery time", 400);

    const meals = asList(input.meals, "Meals", 40).map((entry) => {
      const meal = asObject(entry, "Meal");
      return { productId: requiredText(meal.mealId, "Meal", 60), maxPortions: optionalWholeNumber(meal.maxPortions, "Limit for a meal", 1, 100_000) };
    });
    if (new Set(meals.map((meal) => meal.productId)).size !== meals.length) throw new AppError("A meal is on this day twice", 400);
    const known = await prisma.meal.findMany({ where: { vendorId: vendor.id, productId: { in: meals.map((meal) => meal.productId) } }, select: { productId: true, soldBy: true, product: { select: { title: true } } } });
    if (known.length !== meals.length) throw new AppError("One of these meals no longer exists", 400);
    const wrong = known.find((meal) => !meal.soldBy.includes("COOKING_DAY"));
    if (wrong) throw new AppError(`Turn on cooking days for "${wrong.product.title}" first`, 409);

    if (existing && dateToDay(existing.date) !== date) await assertNotShared(existing.id);
    const maxPortions = optionalWholeNumber(input.maxPortions, "Most portions", 1, 100_000);
    // P05: cook only if enough people order. Fixed once ordering has closed.
    const minPortions = optionalWholeNumber(input.minPortions, "Fewest portions to cook", 1, 100_000);
    if (minPortions !== null && maxPortions !== null && minPortions > maxPortions) throw new AppError("The minimum can't be more than the most portions", 400);
    if (existing?.decidedAt && minPortions !== existing.minPortions) throw new AppError("Ordering has closed, so the minimum can't change now.", 409, undefined, "MINIMUM_DECIDED");
    if (existing) {
      const [current] = await views(vendor.id, profile.timeZone, [existing]);
      if (current.portions > 0) {
        if (current.date !== date) throw new AppError("People have ordered for this day, so the date can't change here.", 409, undefined, "COOKING_DAY_HAS_ORDERS");
        if (maxPortions !== null && maxPortions < current.portions) throw new AppError(`${current.portions} portions are already ordered. Choose ${current.portions} or more.`, 409);
        const removed = current.meals.find((meal) => meal.portions > 0 && !meals.some((entry) => entry.productId === meal.mealId));
        if (removed) throw new AppError(`"${removed.title}" has orders, so it has to stay on this day`, 409);
      }
    }
    const data = { date: dayToDate(date), name: optionalText(input.name, "Name", 80), orderBy, maxPortions, minPortions, windows: windows as unknown as Prisma.InputJsonValue, collection: input.collection === true, delivery: input.delivery === true };
    const saved = await prisma.$transaction(async (tx) => {
      const day = existing ? await tx.cookingDay.update({ where: { id: existing.id }, data }) : await tx.cookingDay.create({ data: { ...data, vendorId: vendor.id } });
      await tx.cookingDayMeal.deleteMany({ where: { cookingDayId: day.id } });
      await tx.cookingDayMeal.createMany({ data: meals.map((meal) => ({ ...meal, cookingDayId: day.id })) });
      // Nobody has ordered when a day moves, so its collection points move with it.
      const moved = existing ? Math.round((day.date.getTime() - existing.date.getTime()) / 86_400_000) : 0;
      for (const point of moved === 0 ? [] : existing?.points ?? []) {
        const orderBy = momentOf(addDays(localDay(point.orderBy, profile.timeZone), moved), clockAt(point.orderBy, profile.timeZone), profile.timeZone);
        await tx.collectionPoint.update({ where: { id: point.id }, data: { orderBy } });
      }
      return day;
    });
    if (existing?.status === "OPEN") await this.assertReady(vendor.id, saved.id);
    return this.get(userId, saved.id);
  },

  async assertReady(vendorId: string, id: string): Promise<void> {
    const day = await own(vendorId, id);
    const schedule = await loadSchedule(prisma, vendorId);
    const missing: string[] = [];
    if (!day.meals.some((entry) => entry.meal.status === "LIVE")) missing.push("Add a meal that is live");
    // A day can be handed over only at collection points, away from the kitchen.
    const elsewhere = day.points.some((point) => point.status === "OPEN");
    if (readWindows(day.windows).length === 0 && !elsewhere) missing.push("Add a collection or delivery time");
    if (!day.collection && !day.delivery && !elsewhere) missing.push("Choose collection, delivery or a group collection point");
    if (day.collection && !schedule?.row.collectionOn) missing.push("Set up collection");
    if (day.delivery && !schedule?.row.deliveryOn) missing.push("Set up delivery");
    if (day.orderBy <= new Date()) missing.push("Choose an order deadline that hasn't passed");
    if (missing.length > 0) throw new AppError(`Finish these first: ${missing.join(", ")}`, 409, { missing }, "COOKING_DAY_NOT_READY");
  },

  async setStatus(userId: string, id: string, value: unknown) {
    const { vendor } = await requireKitchen(userId);
    const day = await own(vendor.id, id);
    const status = oneOf(value, "status", ["OPEN", "CLOSED", "DRAFT"] as const);
    if (day.status === "CANCELLED") throw new AppError("This cooking day was cancelled", 409);
    if (status === "OPEN") await this.assertReady(vendor.id, id);
    if (status === "DRAFT" && (await prisma.order.count({ where: { cookingDayId: id } })) > 0) {
      throw new AppError("People have ordered for this day. Stop new orders instead.", 409, undefined, "COOKING_DAY_HAS_ORDERS");
    }
    // A first publish without a membership or trial uses one of the free monthly cooking days.
    const firstPublish = status === "OPEN" && !day.publishedAt;
    const freeDrop = firstPublish ? await membershipTrialService.claimCookingDrop(vendor.id) : false;
    // Handbook AD09: the early access window is fixed at first publish.
    const now = new Date();
    const publicFrom = firstPublish ? await earlyAccessService.publicFromFor(vendor.id, now) : null;
    const saved = await prisma.cookingDay.update({ where: { id }, data: { status, ...(firstPublish ? { publishedAt: now, freeDrop, publicFrom } : {}) } });
    if (firstPublish) await tellFollowersQuietly(saved);
    return this.get(userId, id);
  },

  /** Copies meals, limits and times to a new date. Orders are never copied. */
  async duplicate(userId: string, id: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const day = await own(vendor.id, id);
    const date = dayText(input.date, "New date");
    const gap = day.orderBy.getTime() - momentOf(dateToDay(day.date), "00:00", profile.timeZone).getTime();
    const orderBy = new Date(momentOf(date, "00:00", profile.timeZone).getTime() + gap);
    return this.save(userId, null, {
      date,
      orderByDate: localDay(orderBy, profile.timeZone),
      orderByTime: clockAt(orderBy, profile.timeZone),
      name: day.name,
      maxPortions: day.maxPortions,
      windows: readWindows(day.windows),
      collection: day.collection,
      delivery: day.delivery,
      meals: day.meals.filter((entry) => entry.meal.soldBy.includes("COOKING_DAY")).map((entry) => ({ mealId: entry.productId, maxPortions: entry.maxPortions })),
    });
  },

  async remove(userId: string, id: string): Promise<void> {
    const { vendor } = await requireKitchen(userId);
    const day = await own(vendor.id, id);
    if (day.status !== "DRAFT" || (await prisma.order.count({ where: { cookingDayId: id } })) > 0) throw new AppError("Only a draft with no orders can be deleted", 409);
    await assertNotShared(id);
    await prisma.cookingDay.delete({ where: { id } });
  },
};
