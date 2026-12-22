import type { Prisma, ShoppingList } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { asList, asObject, dayText, optionalWholeNumber, wholeNumber, type Input } from "./input";
import { addDays, dateToDay, dayToDate } from "./kitchen-calendar";
import { ordersFor } from "./kitchen-prep.service";
import { amountText, inUnit, measureOf, shownUnit, toBase, type KitchenUnit } from "./kitchen-units";
import { AWAITING_HANDOVER } from "./meal-handover";
import { needOf, ownListings, packOf, readRecipeLines, type LineKind, type RecipeLine, type RecipeSnapshot } from "./recipes.service";

/** Handbook I02, I03, I06 and I07: what to buy for a day's orders, what arrived, and what the day really cost. */
interface ListLine {
  key: string;
  kind: LineKind;
  name: string;
  unit: KitchenUnit;
  need: number;
  meals: string[];
  productId: string | null;
  pack: { base: number; unit: KitchenUnit; minor: number | null } | null;
  /** What the cook said they have. Null until they answer, and never filled in for them. */
  have: number | null;
  got: number | null;
  paid: number | null;
}
type Recipes = Record<string, RecipeSnapshot>;
type Extra = Record<string, number>;

const MAX_DATES = 7;
const MAX_MINOR = 100_000_000;
const linesOf = (list: Pick<ShoppingList, "lines">) => list.lines as unknown as ListLine[];
const json = (value: unknown) => value as Prisma.InputJsonValue;
const PAID = [...AWAITING_HANDOVER, "DELIVERED", "COMPLETED"] as const;

const keyOf = (line: Pick<RecipeLine, "kind" | "name" | "unit" | "productId">): string =>
  line.productId ? `p:${line.productId}:${measureOf(line.unit)}` : `n:${line.kind}:${line.name.trim().toLowerCase().replace(/\s+/g, " ")}:${measureOf(line.unit)}`;

export interface Portions { all: number; byOption: Map<string, number> }
/** Portions ordered of each meal. Ready-made meals are already cooked, so they need nothing. */
export function portionsOrdered(orders: { lines: { productId: string; portions: number; optionIds: string[] }[] }[]): Map<string, Portions> {
  const out = new Map<string, Portions>();
  for (const line of orders.flatMap((order) => order.lines)) {
    if (line.portions <= 0) continue;
    const row = out.get(line.productId) ?? { all: 0, byOption: new Map<string, number>() };
    row.all += line.portions;
    for (const id of line.optionIds) row.byOption.set(id, (row.byOption.get(id) ?? 0) + line.portions);
    out.set(line.productId, row);
  }
  return out;
}

/** Adds the same ingredient up across meals. Answers the cook already gave are kept. */
export function mergeNeeds(needs: { mealTitle: string; line: RecipeLine; need: number }[], before: ListLine[], packs: (line: RecipeLine) => ListLine["pack"]): ListLine[] {
  const out = new Map<string, ListLine>();
  for (const { mealTitle, line, need } of needs) {
    const key = keyOf(line);
    const row = out.get(key);
    if (row) {
      row.need += need;
      if (!row.meals.includes(mealTitle)) row.meals.push(mealTitle);
      row.pack ??= packs(line);
      continue;
    }
    const old = before.find((entry) => entry.key === key);
    out.set(key, { key, kind: line.kind, name: line.name, unit: line.unit, need, meals: [mealTitle], productId: line.productId, pack: packs(line), have: old?.have ?? null, got: old?.got ?? null, paid: old?.paid ?? null });
  }
  // Something already bought stays on the list even when nobody needs it any more.
  for (const old of before) if (!out.has(old.key) && ((old.got ?? 0) > 0 || (old.paid ?? 0) > 0)) out.set(old.key, { ...old, need: 0, meals: [] });
  return [...out.values()].map((row) => ({ ...row, unit: shownUnit(row.need, row.unit) })).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

/** How many whole packs cover what is still needed, and what they cost. */
export function buyOf(line: Pick<ListLine, "need" | "have" | "pack" | "unit">) {
  const short = Math.max(0, line.need - (line.have ?? 0));
  const fits = line.pack !== null && measureOf(line.pack.unit) === measureOf(line.unit);
  const packs = fits ? Math.ceil(short / line.pack!.base) : null;
  return { short, packs, minor: packs === null || line.pack!.minor === null ? null : packs * line.pack!.minor, unitsDiffer: line.pack !== null && !fits };
}

async function own(vendorId: string, id: string): Promise<ShoppingList> {
  const list = await prisma.shoppingList.findFirst({ where: { id, vendorId } });
  if (!list) throw new AppError("Shopping list not found", 404);
  return list;
}

/** Saves only when nobody changed the list since this phone opened it. */
async function save(list: ShoppingList, version: unknown, data: Prisma.ShoppingListUpdateManyMutationInput): Promise<void> {
  const { count } = await prisma.shoppingList.updateMany({ where: { id: list.id, version: version === undefined ? list.version : wholeNumber(version, "Version", 1, 1e9) }, data: { ...data, version: { increment: 1 } } });
  if (count === 0) throw new AppError("This list changed on another device. Check it, then save again.", 409, undefined, "LIST_CHANGED");
}

function parseExtra(value: unknown, mealIds: string[]): Extra {
  return Object.fromEntries(Object.entries(asObject(value ?? {}, "Extra portions")).flatMap(([id, count]) => {
    const portions = wholeNumber(count, "Extra portions", 0, 100_000);
    if (portions > 0 && !mealIds.includes(id)) throw new AppError("Choose one of your meals", 400);
    return portions > 0 ? [[id, portions]] : [];
  }));
}

/** Everything the days need, from paid orders plus what the cook adds on top. */
async function workOut(vendorId: string, currency: string, dates: string[], extra: Extra, kept: Recipes, before: ListLine[]) {
  const days = await Promise.all(dates.map((date) => ordersFor(vendorId, date)));
  const sure = days.flatMap((day) => day.sure);
  const ordered = portionsOrdered(sure);
  const mealIds = [...new Set([...ordered.keys(), ...Object.keys(extra)])];
  const [meals, listings] = await Promise.all([
    prisma.meal.findMany({ where: { vendorId, productId: { in: mealIds } }, include: { recipe: true, product: { select: { title: true } } } }),
    ownListings(vendorId, currency),
  ]);
  const recipes: Recipes = {};
  const needs: { mealTitle: string; line: RecipeLine; need: number }[] = [];
  for (const meal of meals) {
    const title = meal.product.title;
    // A list keeps the recipe it started with, so a later change can't move amounts already bought.
    const recipe: RecipeSnapshot | null = kept[meal.productId] ?? (meal.recipe ? { title, version: meal.recipe.version, portions: meal.recipe.portions, lines: readRecipeLines(meal.recipe.lines) } : null);
    if (!recipe) continue;
    recipes[meal.productId] = recipe;
    const count = ordered.get(meal.productId);
    needs.push(...needOf(recipe, (count?.all ?? 0) + (extra[meal.productId] ?? 0), count?.byOption ?? new Map()).map((entry) => ({ mealTitle: title, ...entry })));
  }
  return {
    recipes,
    lines: mergeNeeds(needs, before, (line) => packOf(line, listings)),
    meals: meals.map((meal) => ({ mealId: meal.productId, title: meal.product.title, ordered: ordered.get(meal.productId)?.all ?? 0, extra: extra[meal.productId] ?? 0, hasRecipe: Boolean(recipes[meal.productId]), hasChoices: (recipes[meal.productId]?.lines ?? []).some((line) => line.optionId), recipeChanged: Boolean(meal.recipe && kept[meal.productId] && meal.recipe.version !== kept[meal.productId].version) })),
    // Party orders are cooked to a quote, not to a meal on the menu.
    other: sure.flatMap((order) => order.lines.filter((line) => line.portions > 0 && !meals.some((meal) => meal.productId === line.productId)).map((line) => ({ title: line.title, portions: line.portions }))),
    unpaid: days.reduce((sum, day) => sum + day.unpaid.length, 0),
    orders: sure.length,
    cooked: [...ordered.values()].reduce((sum, row) => sum + row.all, 0) + Object.values(extra).reduce((sum, count) => sum + count, 0),
  };
}
const totalsOf = (lines: ListLine[]) => JSON.stringify(lines.filter((line) => line.need > 0).map((line) => [line.key, line.need]).sort());

/** Money that came in for the days: Eki orders after refunds, and orders the cook was paid for directly. */
async function takingsOf(vendorId: string, currency: string, dates: Date[]) {
  const [orders, manual] = await Promise.all([
    prisma.order.findMany({ where: { vendorId, fulfilOn: { in: dates }, fulfilment: { in: ["COLLECTION", "LOCAL_DELIVERY"] }, status: { in: [...PAID] }, currency: { equals: currency, mode: "insensitive" } }, select: { id: true, totalAmount: true, platformFeeAmount: true } }),
    prisma.kitchenManualOrder.findMany({ where: { vendorId, date: { in: dates }, cancelledAt: null, payment: "PAID_OUTSIDE" }, select: { subtotalInCents: true, deliveryFeeInCents: true } }),
  ]);
  const refunds = orders.length === 0 ? null : await prisma.refund.aggregate({ where: { orderId: { in: orders.map((order) => order.id) }, status: "COMPLETED" }, _sum: { amountMinor: true } });
  return {
    onEkiMinor: orders.reduce((sum, order) => sum + order.totalAmount, 0) - (refunds?._sum.amountMinor ?? 0),
    outsideMinor: manual.reduce((sum, order) => sum + order.subtotalInCents + order.deliveryFeeInCents, 0),
    orderFeesMinor: orders.reduce((sum, order) => sum + order.platformFeeAmount, 0),
  };
}

async function view(list: ShoppingList, today: string) {
  const dates = list.dates.map(dateToDay);
  const [now, stock, takings] = await Promise.all([
    workOut(list.vendorId, list.currency, dates, list.extra as Extra, list.recipes as unknown as Recipes, linesOf(list)),
    prisma.kitchenStock.findMany({ where: { vendorId: list.vendorId, key: { in: linesOf(list).map((line) => line.key) } } }),
    takingsOf(list.vendorId, list.currency, list.dates),
  ]);
  const lines = linesOf(list).map((line) => {
    const buy = buyOf(line);
    const known = stock.find((entry) => entry.key === line.key);
    const inLine = (base: number | null) => (base === null ? null : inUnit(base, line.unit));
    return {
      key: line.key, kind: line.kind, name: line.name, unit: line.unit, meals: line.meals, ownListing: line.productId !== null, productId: line.productId,
      need: inLine(line.need)!, needText: amountText(line.need, line.unit), have: inLine(line.have), got: inLine(line.got), paidMinor: line.paid,
      buy: inLine(buy.short)!, buyText: buy.short > 0 ? amountText(buy.short, line.unit) : null, packs: buy.packs,
      /** What comes home when whole packs are bought, which can be more than was needed. */
      bring: inLine(buy.packs === null ? buy.short : Math.max(buy.short, buy.packs * line.pack!.base))!, packText: line.pack ? amountText(line.pack.base, shownUnit(line.pack.base, line.pack.unit)) : null,
      costMinor: buy.minor, unitsDiffer: buy.unitsDiffer,
      // Only offered to the cook to tap, with the day it was written down.
      recorded: known ? { amount: inUnit(known.amount, line.unit), text: amountText(known.amount, line.unit), on: dateToDay(known.recordedAt) } : null,
      stillMissing: list.receivedAt && line.got !== null && line.got < buy.short ? amountText(buy.short - line.got, line.unit) : null,
    };
  });
  const spent = (kind: LineKind) => linesOf(list).filter((line) => line.kind === kind).reduce((sum, line) => sum + (line.paid ?? 0), 0);
  const buying = lines.filter((line) => line.buy > 0);
  const costs = { ingredientsMinor: spent("INGREDIENT"), packagingMinor: spent("PACKAGING"), labourMinor: list.labourMinor, transportMinor: list.transportMinor, feesMinor: list.feesMinor, otherMinor: list.otherMinor };
  const totalCosts = Object.values(costs).reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const taken = takings.onEkiMinor + takings.outsideMinor - takings.orderFeesMinor;
  return {
    id: list.id, version: list.version, dates, currency: list.currency, neededBy: dates[0], past: dates[dates.length - 1] < today,
    step: list.costedAt ? "DONE" : list.receivedAt ? "COSTS" : list.checkedAt ? "BUY" : "CHECK",
    lines,
    estimate: { minor: buying.reduce((sum, line) => sum + (line.costMinor ?? 0), 0), noPrice: buying.filter((line) => line.costMinor === null).map((line) => line.name) },
    meals: now.meals, other: now.other, unpaid: now.unpaid, orders: now.orders,
    /** Orders or cancellations since the list was last worked out. */
    outOfDate: totalsOf(now.lines) !== totalsOf(linesOf(list)),
    costs: { ...costs, totalMinor: totalCosts, notPriced: linesOf(list).filter((line) => (line.got ?? 0) > 0 && line.paid === null).map((line) => line.name) }, takings, portions: now.cooked,
    result: { leftMinor: taken - totalCosts, perPortionMinor: now.cooked > 0 ? Math.round(totalCosts / now.cooked) : null },
  };
}

export const shoppingListsService = {
  /** I02. The days with something to cook, and the lists already made. */
  async home(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const range = { gte: dayToDate(today), lte: dayToDate(addDays(today, 60)) };
    const [orders, manual, cookingDays, lists, meals] = await Promise.all([
      prisma.order.groupBy({ by: ["fulfilOn"], where: { vendorId: vendor.id, fulfilOn: range, fulfilment: { in: ["COLLECTION", "LOCAL_DELIVERY"] }, status: { in: [...AWAITING_HANDOVER] } }, _count: { _all: true } }),
      prisma.kitchenManualOrder.groupBy({ by: ["date"], where: { vendorId: vendor.id, date: range, cancelledAt: null, payment: "PAID_OUTSIDE" }, _count: { _all: true } }),
      prisma.cookingDay.findMany({ where: { vendorId: vendor.id, date: range, status: { in: ["DRAFT", "OPEN", "CLOSED"] } }, select: { date: true, name: true }, take: 60 }),
      prisma.shoppingList.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" }, take: 30 }),
      prisma.meal.findMany({ where: { vendorId: vendor.id }, select: { productId: true, product: { select: { title: true } }, recipe: { select: { version: true } } }, orderBy: [{ status: "asc" }, { updatedAt: "desc" }], take: 200 }),
    ]);
    const days = new Map<string, { date: string; name: string | null; orders: number }>();
    const at = (date: Date) => { const key = dateToDay(date); const row = days.get(key) ?? { date: key, name: null, orders: 0 }; days.set(key, row); return row; };
    for (const row of cookingDays) at(row.date).name = row.name;
    for (const row of orders) if (row.fulfilOn) at(row.fulfilOn).orders += row._count._all;
    for (const row of manual) at(row.date).orders += row._count._all;
    return {
      today, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
      lists: lists.map((list) => ({ id: list.id, dates: list.dates.map(dateToDay), step: list.costedAt ? "DONE" : list.receivedAt ? "COSTS" : list.checkedAt ? "BUY" : "CHECK", items: linesOf(list).filter((line) => buyOf(line).short > 0).length })),
      meals: meals.map((meal) => ({ mealId: meal.productId, title: meal.product.title, hasRecipe: meal.recipe !== null })),
    };
  },

  async create(userId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const dates = [...new Set(asList(input.dates, "Days", MAX_DATES).map((entry) => dayText(entry, "Day")))].sort();
    if (dates.length === 0) throw new AppError("Choose the day you're shopping for", 400);
    if (dates[0] < today) throw new AppError("Choose today or a later day", 400);
    if (dates[dates.length - 1] > addDays(today, 365)) throw new AppError("Choose a day in the next year", 400);
    const mealIds = (await prisma.meal.findMany({ where: { vendorId: vendor.id }, select: { productId: true } })).map((meal) => meal.productId);
    const extra = parseExtra(input.extra, mealIds);
    const result = await workOut(vendor.id, vendor.currency, dates, extra, {}, []);
    const without = result.meals.filter((meal) => !meal.hasRecipe);
    if (result.lines.length === 0) {
      if (without.length > 0) throw new AppError(`Add a recipe for ${without.map((meal) => meal.title).join(" and ")} first, so we know what goes in it.`, 409, { mealId: without[0].mealId }, "RECIPE_NEEDED");
      throw new AppError("There are no paid orders for this day yet. Say how many portions you plan to make.", 409, undefined, "NOTHING_TO_COOK");
    }
    const list = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`shopping:${vendor.id}`}))`;
      const same = await tx.shoppingList.findFirst({ where: { vendorId: vendor.id, costedAt: null, dates: { hasSome: dates.map(dayToDate) } }, select: { id: true } });
      if (same) throw new AppError("You already have a list for one of these days.", 409, { listId: same.id }, "LIST_EXISTS");
      return tx.shoppingList.create({ data: { vendorId: vendor.id, dates: dates.map(dayToDate), currency: vendor.currency, recipes: json(result.recipes), extra: json(extra), lines: json(result.lines) } });
    });
    return view(list, today);
  },

  async get(userId: string, id: string) {
    const { vendor, profile } = await requireKitchen(userId);
    return view(await own(vendor.id, id), localDay(new Date(), profile.timeZone));
  },

  /** Works the amounts out again from today's orders. What the cook has, got and paid stays. */
  async refresh(userId: string, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const list = await own(vendor.id, id);
    if (list.costedAt) throw new AppError("This list is finished.", 409);
    const mealIds = (await prisma.meal.findMany({ where: { vendorId: vendor.id }, select: { productId: true } })).map((meal) => meal.productId);
    const extra = input.extra === undefined ? (list.extra as Extra) : parseExtra(input.extra, mealIds);
    const result = await workOut(vendor.id, list.currency, list.dates.map(dateToDay), extra, list.recipes as unknown as Recipes, linesOf(list));
    await save(list, input.version, { extra: json(extra), recipes: json({ ...(list.recipes as object), ...result.recipes }), lines: json(result.lines) });
    return this.get(userId, id);
  },

  /** I03. The cook says what is on the shelf; an empty answer means none. */
  async saveHave(userId: string, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const list = await own(vendor.id, id);
    const answers = readAmounts(input.lines, linesOf(list), "have");
    const lines = linesOf(list).map((line) => ({ ...line, have: answers.get(line.key)?.amount ?? 0 }));
    await save(list, input.version, { lines: json(lines), checkedAt: list.checkedAt ?? new Date() });
    await rememberStock(vendor.id, lines.filter((line) => answers.get(line.key)?.amount !== undefined).map((line) => ({ line, amount: line.have })));
    return this.get(userId, id);
  },

  /** I06. What arrived and what it cost. */
  async saveReceived(userId: string, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const list = await own(vendor.id, id);
    if (!list.checkedAt) throw new AppError("Check what you already have first.", 409);
    const answers = readAmounts(input.lines, linesOf(list), "got");
    const lines = linesOf(list).map((line) => ({ ...line, got: answers.get(line.key)?.amount ?? 0, paid: answers.get(line.key)?.paid ?? null }));
    await save(list, input.version, { lines: json(lines), receivedAt: list.receivedAt ?? new Date() });
    await rememberStock(vendor.id, lines.filter((line) => line.got > 0).map((line) => ({ line, amount: (line.have ?? 0) + line.got })));
    return this.get(userId, id);
  },

  /** I07. The other costs, typed by the cook, and what is left on the shelf if they want to note it. */
  async saveCosts(userId: string, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const list = await own(vendor.id, id);
    if (!list.receivedAt) throw new AppError("Say what you bought first.", 409);
    const cost = (key: string, label: string) => optionalWholeNumber(input[key], label, 0, MAX_MINOR);
    const left = readAmounts(input.left, linesOf(list), "left");
    await save(list, input.version, { labourMinor: cost("labourMinor", "Your time"), transportMinor: cost("transportMinor", "Transport"), feesMinor: cost("feesMinor", "Fees"), otherMinor: cost("otherMinor", "Other costs"), costedAt: list.costedAt ?? new Date() });
    await rememberStock(vendor.id, linesOf(list).flatMap((line) => (left.get(line.key)?.amount === undefined ? [] : [{ line, amount: left.get(line.key)!.amount! }])));
    return this.get(userId, id);
  },

  async remove(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const { count } = await prisma.shoppingList.deleteMany({ where: { id, vendorId: vendor.id } });
    if (count === 0) throw new AppError("Shopping list not found", 404);
  },
};

/** Amounts come back in the unit the line was shown in. */
function readAmounts(value: unknown, lines: ListLine[], field: "have" | "got" | "left"): Map<string, { amount?: number; paid?: number | null }> {
  const out = new Map<string, { amount?: number; paid?: number | null }>();
  for (const entry of asList(value, "Amounts", 400)) {
    const row = asObject(entry, "Amount");
    const line = lines.find((item) => item.key === row.key);
    if (!line) throw new AppError("This list changed. Open it again.", 409, undefined, "LIST_CHANGED");
    const amount = row[field];
    if (amount !== undefined && amount !== null && (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 1_000_000)) throw new AppError(`Check the amount of ${line.name}`, 400);
    out.set(line.key, { ...(typeof amount === "number" ? { amount: toBase(amount, line.unit) } : {}), paid: optionalWholeNumber(row.paidMinor, `Price of ${line.name}`, 0, MAX_MINOR) });
  }
  return out;
}

async function rememberStock(vendorId: string, rows: { line: ListLine; amount: number }[]): Promise<void> {
  const recordedAt = new Date();
  await prisma.$transaction(rows.map(({ line, amount }) => {
    const data = { name: line.name, amount, unit: line.unit, recordedAt };
    return prisma.kitchenStock.upsert({ where: { vendorId_key: { vendorId, key: line.key } }, create: { ...data, vendorId, key: line.key }, update: data });
  }));
}
