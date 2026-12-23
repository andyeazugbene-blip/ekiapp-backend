/** Regular meal boxes from the cook's side: what is offered, who has one, and what goes in each week. */
import type { MealBox, MealBoxMenu, MealBoxStatus, Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { localDay } from "./home-cook-eligibility";
import { loadKitchen, requireKitchen, type Kitchen } from "./home-cook-setup.service";
import { asList, clockText, dayText, oneOf, optionalText, requiredText, wholeNumber, type Input } from "./input";
import { addDays, dateToDay, dayToDate, weekdayOf } from "./kitchen-calendar";
import { boxesBetween, dayInWeek, menuFixedAt, weekOf } from "./meal-box-dates";
import { contents, contentsText, portionsOf, priceBox, readPicks, type BoxPick } from "./meal-box-picks";
import { mealPlansService, menuFor, stepPlan, takingBoxes, tellPlanBuyer } from "./meal-plans.service";

const MAX_BOXES = 10;
const WEEKS_AHEAD = 5;
type BoxRow = MealBox & { menus: MealBoxMenu[] };

async function own(userId: string, id: string): Promise<{ kitchen: Kitchen; box: BoxRow }> {
  const { vendor } = await requireKitchen(userId);
  const [kitchen, box] = await Promise.all([loadKitchen(vendor.id), prisma.mealBox.findFirst({ where: { id, vendorId: vendor.id }, include: { menus: true } })]);
  if (!kitchen || !box) throw new AppError("Meal box not found", 404);
  return { kitchen, box };
}

const picksOf = (value: Prisma.JsonValue): BoxPick[] => readPicks(value);

/** What a list of picks holds, in words. Empty when a meal has gone or its allergens aren't checked. */
async function describe(kitchen: Kitchen, picks: BoxPick[]) {
  if (picks.length === 0) return { items: [], portions: 0, problem: null as string | null };
  try {
    const lines = await priceBox(kitchen, picks);
    return { items: contents(lines), portions: portionsOf(lines), problem: null };
  } catch (error) {
    if (error instanceof AppError) return { items: [], portions: 0, problem: error.message };
    throw error;
  }
}

async function readBox(kitchen: Kitchen, input: Input, fixedPortions: number | null) {
  const fixedMenu = input.fixedMenu !== false;
  const picks = fixedMenu ? readPicks(input.picks) : [];
  if (fixedMenu && picks.length === 0) throw new AppError("Choose what goes in the box", 400);
  const weekdays = [...new Set(asList(input.weekdays, "Days", 7).map((day) => wholeNumber(day, "Day", 0, 6)))].sort();
  if (weekdays.length === 0) throw new AppError("Choose at least one day", 400);
  const fromTime = clockText(input.fromTime, "Start time");
  const toTime = clockText(input.toTime, "End time");
  if (toTime <= fromTime) throw new AppError("The end time must be after the start time", 400);
  const collectionOn = input.collectionOn === true;
  const deliveryOn = input.deliveryOn === true;
  if (!collectionOn && !deliveryOn) throw new AppError("Choose collection, delivery or both", 400);
  if (deliveryOn && (await prisma.kitchenDeliveryArea.count({ where: { vendorId: kitchen.vendor.id } })) === 0) throw new AppError("Add a delivery area first, or offer collection only.", 409, undefined, "NO_DELIVERY_AREA");
  const portions = fixedMenu ? portionsOf(await priceBox(kitchen, picks)) : fixedPortions ?? wholeNumber(input.portions, "Portions in a box", 1, 100);
  return {
    title: requiredText(input.title, "Box name", 80), description: optionalText(input.description, "Description", 600), fixedMenu, picks: picks as unknown as Prisma.InputJsonValue, portions,
    frequency: oneOf(input.frequency, "how often", ["WEEKLY", "TWO_WEEKLY", "MONTHLY"] as const), priceInCents: wholeNumber(input.priceInCents, "Price", 100, 1_000_000), weekdays, fromTime, toTime, collectionOn, deliveryOn,
    maxSubscribers: wholeNumber(input.maxSubscribers, "Most subscribers", 1, 500),
  };
}

const base = (box: MealBox) => ({
  id: box.id, title: box.title, description: box.description, fixedMenu: box.fixedMenu, picks: picksOf(box.picks), portions: box.portions, frequency: box.frequency, priceInCents: box.priceInCents, currency: box.currency,
  weekdays: box.weekdays, fromTime: box.fromTime, toTime: box.toTime, collectionOn: box.collectionOn, deliveryOn: box.deliveryOn, maxSubscribers: box.maxSubscribers, status: box.status,
});

/** The earliest day anyone gets this box in a week. Its menu is fixed before that. */
const firstDayOf = (week: string, weekdays: number[]): string => weekdays.map((day) => dayInWeek(week, day)).sort()[0];

const tellAll = async (boxId: string, message: { key: string; title: string; body: string }): Promise<void> => {
  const plans = await prisma.mealPlan.findMany({ where: { boxId, status: { in: ["ACTIVE", "PAUSED"] } }, select: { id: true, buyerId: true, vendorId: true, title: true } });
  for (const plan of plans) await tellPlanBuyer(plan, message);
};

export const mealBoxesService = {
  async list(userId: string) {
    const { vendor } = await requireKitchen(userId);
    const [kitchen, boxes, counts] = await Promise.all([
      loadKitchen(vendor.id),
      prisma.mealBox.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" } }),
      prisma.mealPlan.groupBy({ by: ["boxId", "status"], where: { vendorId: vendor.id }, _count: true }),
    ]);
    const count = (boxId: string, status: string): number => counts.find((entry) => entry.boxId === boxId && entry.status === status)?._count ?? 0;
    return { canPublish: takingBoxes(kitchen), items: boxes.map((box) => ({ ...base(box), active: count(box.id, "ACTIVE"), paused: count(box.id, "PAUSED") })) };
  },

  /** U04. Everything the cook needs for the next weeks. Buyers' full names stay out until there is an order. */
  async get(userId: string, id: string, now = new Date()) {
    const { kitchen, box } = await own(userId, id);
    const today = localDay(now, kitchen.profile.timeZone);
    const thisWeek = weekOf(today);
    const lastDay = addDays(thisWeek, WEEKS_AHEAD * 7 - 1);
    const plans = await prisma.mealPlan.findMany({ where: { boxId: id, status: { in: ["ACTIVE", "PAUSED"] } }, include: { boxes: { where: { date: { gte: dayToDate(thisWeek) } }, orderBy: { date: "asc" } } }, orderBy: { startedAt: "asc" } });
    const buyers = new Map((await prisma.user.findMany({ where: { id: { in: plans.map((plan) => plan.buyerId) } }, select: { id: true, name: true } })).map((buyer) => [buyer.id, buyer.name.split(" ")[0]]));

    // One row per box that will be cooked, skipped or missed.
    const expected = plans.flatMap((plan) => {
      const start = dateToDay(plan.nextOn ?? plan.firstOn);
      const planned = plan.status === "ACTIVE" ? boxesBetween(dateToDay(plan.firstOn), plan.frequency, start > thisWeek ? start : thisWeek, lastDay) : [];
      const known = plan.boxes.map((row) => ({ plan, date: dateToDay(row.date), status: row.status as string, orderId: row.orderId, portions: plan.portions }));
      return [...known, ...planned.filter((date) => !known.some((row) => row.date === date)).map((date) => ({ plan, date, status: "PLANNED", orderId: null, portions: plan.portions }))];
    });
    const cooking = (row: { status: string }) => ["PLANNED", "READY", "CHARGING", "PAID"].includes(row.status);
    const inWeek = (week: string) => expected.filter((row) => weekOf(row.date) === week);

    const weeks = await Promise.all(Array.from({ length: WEEKS_AHEAD }, (_, index) => addDays(thisWeek, index * 7)).map(async (week) => {
      const menu = box.menus.find((entry) => dateToDay(entry.date) === week);
      const days = [...new Set([...box.weekdays, ...plans.map((plan) => plan.weekday)])];
      const rows = inWeek(week);
      const fixedAt = menuFixedAt(firstDayOf(week, days), kitchen.profile.timeZone);
      const picks = menu ? picksOf(menu.picks) : box.fixedMenu ? picksOf(box.picks) : [];
      return {
        week, off: menu?.off ?? false, changed: Boolean(menu && !menu.off), picks, ...(await describe(kitchen, picks)),
        fixedAt: fixedAt.toISOString(), canChange: fixedAt > now, canTurnOff: addDays(week, 6) >= today,
        boxes: rows.filter(cooking).length, skipping: rows.filter((row) => row.status === "SKIPPED").length, unpaid: rows.filter((row) => row.status === "FAILED").length,
        days: [...new Set(rows.filter(cooking).map((row) => row.date))].sort().map((date) => {
          const list = rows.filter((row) => row.date === date && cooking(row));
          return { date, boxes: list.length, portions: list.reduce((sum, row) => sum + row.portions, 0), paid: list.filter((row) => row.status === "PAID").length };
        }),
      };
    }));

    return {
      ...base(box), ...(await describe(kitchen, picksOf(box.picks))), canPublish: takingBoxes(kitchen), shareUrl: `${env.frontendUrl}/store/${encodeURIComponent(kitchen.vendor.storeSlug)}/box/${encodeURIComponent(box.id)}`,
      active: plans.filter((plan) => plan.status === "ACTIVE").length, paused: plans.filter((plan) => plan.status === "PAUSED").length,
      weeks,
      subscribers: plans.map((plan) => {
        const next = expected.filter((row) => row.plan.id === plan.id && row.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0];
        return {
          id: plan.id, name: buyers.get(plan.buyerId) ?? "A buyer", status: plan.status, weekday: plan.weekday, fulfilment: plan.fulfilment, priceInCents: plan.priceInCents, deliveryFeeInCents: plan.deliveryFeeInCents, since: plan.startedAt,
          next: next ? { date: next.date, status: next.status, orderId: next.status === "PAID" ? next.orderId : null } : null, needsCard: plan.failedInARow > 0,
        };
      }),
    };
  },

  /** A new price is for new people only. What is in the box is told to everyone who has it. */
  async save(userId: string, id: string | null, input: Input) {
    if (!id) {
      const { vendor } = await requireKitchen(userId);
      const kitchen = await loadKitchen(vendor.id);
      if (!kitchen) throw new AppError("Set up your kitchen first", 409);
      if ((await prisma.mealBox.count({ where: { vendorId: vendor.id, status: { not: "ENDED" } } })) >= MAX_BOXES) throw new AppError(`You can have up to ${MAX_BOXES} meal boxes`, 409);
      const made = await prisma.mealBox.create({ data: { ...(await readBox(kitchen, input, null)), vendorId: vendor.id, currency: vendor.currency } });
      return this.get(userId, made.id);
    }
    const { kitchen, box } = await own(userId, id);
    if (box.status === "ENDED") throw new AppError("This meal box has ended. Make a new one.", 409);
    const people = await prisma.mealPlan.count({ where: { boxId: id, status: { in: ["ACTIVE", "PAUSED", "PENDING"] } } });
    const next = await readBox(kitchen, input, people > 0 && !box.fixedMenu ? box.portions : null);
    if (people > 0 && next.fixedMenu !== box.fixedMenu) throw new AppError("People already have this box, so you can't switch between a fixed menu and cook's choice. Make a new box instead.", 409, undefined, "BOX_IN_USE");
    if (people > 0 && next.frequency !== box.frequency) throw new AppError("People already have this box, so how often it comes can't change. Make a new box instead.", 409, undefined, "BOX_IN_USE");
    const menuChanged = box.fixedMenu && JSON.stringify(next.picks) !== JSON.stringify(picksOf(box.picks));
    await prisma.$transaction([
      prisma.mealBox.update({ where: { id }, data: next }),
      ...(menuChanged ? [prisma.mealPlan.updateMany({ where: { boxId: id, status: { not: "CANCELLED" } }, data: { portions: next.portions } })] : []),
    ]);
    if (menuChanged && people > 0) {
      const lines = await priceBox(kitchen, next.picks as unknown as BoxPick[]);
      await tellAll(id, { key: `menu:${Date.now()}`, title: `What's in your ${next.title} is changing`, body: `From your next box we haven't told you about yet:\n\n${contentsText(lines)}\n\nYour price stays the same. If you don't want it, you can skip a box or cancel.` });
    }
    return this.get(userId, id);
  },

  async setStatus(userId: string, id: string, value: unknown) {
    const { kitchen, box } = await own(userId, id);
    const status = oneOf(value, "status", ["LIVE", "CLOSED", "ENDED"] as const) as MealBoxStatus;
    if (box.status === "ENDED") throw new AppError("This meal box has ended. Make a new one.", 409);
    if (status === box.status) return this.get(userId, id);
    if (status === "LIVE") {
      if (!takingBoxes(kitchen)) throw new AppError("Finish your kitchen checks and choose made to order before you publish a meal box.", 409, undefined, "KITCHEN_CLOSED");
      if (box.fixedMenu) await priceBox(kitchen, picksOf(box.picks));
    }
    if (status === "CLOSED" && box.status === "DRAFT") throw new AppError("This meal box isn't published yet.", 409);
    await prisma.mealBox.update({ where: { id }, data: { status } });
    if (status === "ENDED") {
      const plans = await prisma.mealPlan.findMany({ where: { boxId: id, status: { not: "CANCELLED" } }, select: { id: true } });
      for (const plan of plans) await mealPlansService.cancel(plan.id, "COOK");
    }
    return this.get(userId, id);
  },

  /** Sets what goes in the box for one week, or takes the week off. */
  async setWeek(userId: string, id: string, input: Input, now = new Date()) {
    const { kitchen, box } = await own(userId, id);
    if (box.status === "ENDED") throw new AppError("This meal box has ended.", 409);
    const week = dayText(input.week, "Week");
    if (weekdayOf(week) !== 1) throw new AppError("Choose a week that starts on a Monday", 400);
    const today = localDay(now, kitchen.profile.timeZone);
    if (addDays(week, 6) < today) throw new AppError("That week has passed", 400);
    const date = dayToDate(week);
    const existing = menuFor(box, week);

    if (input.off === true) {
      await prisma.mealBoxMenu.upsert({ where: { boxId_date: { boxId: id, date } }, create: { boxId: id, date, off: true }, update: { off: true } });
      // Buyers already told about a box that week hear at once that it isn't coming. Paid boxes are orders, so the cook cancels those as orders.
      const plans = await prisma.mealPlan.findMany({ where: { boxId: id, boxes: { some: { status: "READY", date: { gte: date, lte: dayToDate(addDays(week, 6)) } } } }, select: { id: true } });
      for (const plan of plans) await stepPlan(plan.id, now).catch((error) => logger.error("A week off could not be passed on", { planId: plan.id, ...serializeError(error) }));
      return this.get(userId, id);
    }

    const weekdays = [...new Set([...box.weekdays, ...(await prisma.mealPlan.findMany({ where: { boxId: id, status: { in: ["ACTIVE", "PAUSED"] } }, select: { weekday: true } })).map((plan) => plan.weekday)])];
    if (menuFixedAt(firstDayOf(week, weekdays), kitchen.profile.timeZone) <= now) throw new AppError("Buyers have already been told what's in this box, so it can't change now.", 409, undefined, "MENU_FIXED");
    if (input.usual === true) {
      if (existing) await prisma.mealBoxMenu.deleteMany({ where: { id: existing.id } });
      return this.get(userId, id);
    }
    const picks = readPicks(input.picks);
    if (picks.length === 0) throw new AppError("Choose what goes in the box", 400);
    const portions = portionsOf(await priceBox(kitchen, picks));
    if (portions < box.portions) throw new AppError(`Buyers were told a box has ${box.portions} portions. This menu has ${portions}.`, 409, undefined, "TOO_FEW_PORTIONS");
    const saved = { picks: picks as unknown as Prisma.InputJsonValue, off: false };
    await prisma.mealBoxMenu.upsert({ where: { boxId_date: { boxId: id, date } }, create: { boxId: id, date, ...saved }, update: saved });
    return this.get(userId, id);
  },
};
