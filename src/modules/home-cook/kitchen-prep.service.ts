import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { firstName, packingNote } from "../public-stores/gifts";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { dayText, optionalText, requiredText, type Input } from "./input";
import { addDays, dateToDay, dayToDate } from "./kitchen-calendar";
import { readLines } from "./kitchen-use";
import { AWAITING_HANDOVER } from "./meal-handover";

const SHEET_LINK = "kitchen-sheets";
const SHEET_MINUTES = 60;

/** One ordered line, whichever way the order came in. */
interface PrepLine {
  productId: string;
  title: string;
  quantity: number;
  portions: number;
  size: string;
  choices: { group: string; label: string }[];
  optionIds: string[];
  allergens: string[];
  mayContain: string[];
  ingredients: string | null;
  prepacked: boolean;
  storage: string | null;
  useBy: string | null;
  note: string | null;
}
export interface PrepOrder {
  id: string;
  kind: "EKI" | "MANUAL";
  number: string;
  buyer: string;
  from: string;
  to: string;
  fulfilment: "COLLECTION" | "LOCAL_DELIVERY" | "COURIER";
  address: string | null;
  /** Where or with whom it goes out when that isn't the buyer alone, such as "St Mary's Church". */
  place: string | null;
  status: "TO_DO" | "READY" | "DONE";
  notes: string | null;
  /** A quoted party order, not one from the menu. */
  party: boolean;
  lines: PrepLine[];
}

interface Snapshot { size?: { label?: string }; choices?: { group: string; label: string; optionId?: string }[]; allergens?: string[]; mayContain?: string[]; ingredients?: string | null; prepacked?: boolean; storage?: string | null; useBy?: string | null }

function lineFrom(productId: string, title: string, quantity: number, portions: number, note: string | null, raw: unknown): PrepLine {
  const snapshot = (raw ?? {}) as Snapshot;
  return {
    productId, title, quantity, portions, note,
    size: snapshot.size?.label ?? "",
    choices: (snapshot.choices ?? []).map(({ group, label }) => ({ group, label })),
    optionIds: (snapshot.choices ?? []).flatMap((choice) => (choice.optionId ? [choice.optionId] : [])),
    allergens: snapshot.allergens ?? [], mayContain: snapshot.mayContain ?? [],
    ingredients: snapshot.ingredients ?? null, prepacked: snapshot.prepacked === true, storage: snapshot.storage ?? null, useBy: snapshot.useBy ?? null,
  };
}

/** Paid orders and the ones the cook recorded as paid are for sure. Unpaid ones stay apart, so nobody cooks for them by mistake. */
export async function ordersFor(vendorId: string, date: string): Promise<{ sure: PrepOrder[]; unpaid: PrepOrder[] }> {
  const [orders, manual] = await Promise.all([
    prisma.order.findMany({
      // A party balance is the same food as its deposit, and chef visits and events are not cooked here.
      where: { vendorId, fulfilOn: dayToDate(date), fulfilment: { in: ["COLLECTION", "LOCAL_DELIVERY", "COURIER"] }, OR: [{ bookingPart: null }, { bookingPart: { notIn: ["BALANCE", "TIP"] } }], status: { in: [...AWAITING_HANDOVER, "DELIVERED", "COMPLETED"] } },
      include: { buyer: { select: { name: true } }, checkout: { select: { gift: true } }, collectionPoint: { select: { name: true } }, stall: { select: { name: true } }, groupOrder: { select: { organiserName: true, deliveryAddress: true } }, items: { include: { product: { select: { title: true } } } } }, orderBy: [{ fulfilFrom: "asc" }, { createdAt: "asc" }], take: 1000,
    }),
    // A payment link that was paid shows as its Eki order, never twice.
    prisma.kitchenManualOrder.findMany({ where: { vendorId, date: dayToDate(date), stallId: null, cancelledAt: null }, orderBy: [{ fromTime: "asc" }, { createdAt: "asc" }], take: 1000 }),
  ]);
  const linked = new Set(orders.map((order) => order.id));
  const sure = orders.map((order): PrepOrder => ({
    id: order.id, kind: "EKI", number: order.orderNumber, buyer: firstName(order.checkout?.gift?.recipientName ?? order.buyer.name) || "Buyer", from: order.fulfilFrom ?? "", to: order.fulfilTo ?? "",
    fulfilment: order.fulfilment === "LOCAL_DELIVERY" || order.fulfilment === "COURIER" ? order.fulfilment : "COLLECTION", address: order.fulfilment !== "COLLECTION" ? (order.groupOrder ? order.groupOrder.deliveryAddress : order.deliveryAddress) : null,
    place: [order.collectionPoint?.name, order.stall?.name, order.groupOrder ? `${order.groupOrder.organiserName}'s group order` : null].filter(Boolean).join(", ") || null,
    status: order.status === "DELIVERED" || order.status === "COMPLETED" ? "DONE" : order.status === "DISPATCHED" ? "READY" : "TO_DO", party: Boolean(order.bookingId), notes: order.checkout?.gift ? packingNote(order.checkout.gift) : null,
    lines: order.items.map((item) => lineFrom(item.productId, order.bookingId ? item.productTitle : item.product.title, item.quantity, item.portions, item.buyerNote, item.mealSnapshot)),
  }));
  const unpaid: PrepOrder[] = [];
  for (const row of manual) {
    if (row.payment === "TAP") continue;
    if (row.payment === "LINK" && ((row.orderId && linked.has(row.orderId)) || !row.linkExpiresAt || row.linkExpiresAt < new Date())) continue;
    (row.payment === "PAID_OUTSIDE" ? sure : unpaid).push({
      id: row.id, kind: "MANUAL", number: row.reference, buyer: row.buyerName, from: row.fromTime, to: row.toTime, fulfilment: row.fulfilment === "LOCAL_DELIVERY" ? "LOCAL_DELIVERY" : "COLLECTION", address: row.deliveryAddress, place: null,
      status: row.doneAt ? "DONE" : "TO_DO", party: false, notes: row.notes,
      lines: readLines(row.lines).map((line) => lineFrom(line.productId, line.title, line.quantity, line.portions, line.note, line.snapshot)),
    });
  }
  // Bags that leave together are listed and labelled together.
  sure.sort((a, b) => a.from.localeCompare(b.from) || (a.place ?? "").localeCompare(b.place ?? ""));
  return { sure, unpaid };
}

const countUp = (rows: [string, number][]) => {
  const totals = new Map<string, number>();
  for (const [label, quantity] of rows) totals.set(label, (totals.get(label) ?? 0) + quantity);
  return [...totals].map(([label, quantity]) => ({ label, quantity })).sort((a, b) => b.quantity - a.quantity || a.label.localeCompare(b.label));
};

/** "24 jollof: 16 large, 8 medium. 12 goat, 8 fish." */
export function prepTotals(orders: PrepOrder[]) {
  const byMeal = new Map<string, PrepLine[]>();
  for (const line of orders.flatMap((order) => order.lines)) byMeal.set(line.productId, [...(byMeal.get(line.productId) ?? []), line]);
  return [...byMeal].map(([mealId, lines]) => {
    const groups = [...new Set(lines.flatMap((line) => line.choices.map((choice) => choice.group)))];
    return {
      mealId,
      title: lines[0].title,
      quantity: lines.reduce((sum, line) => sum + line.quantity, 0),
      sizes: countUp(lines.map((line) => [line.size || "One size", line.quantity])),
      choices: groups.map((group) => ({ group, options: countUp(lines.flatMap((line) => line.choices.filter((choice) => choice.group === group).map((choice): [string, number] => [choice.label, line.quantity]))) })),
      exact: countUp(lines.map((line) => [[line.size, ...line.choices.map((choice) => choice.label)].filter(Boolean).join(", ") || "As listed", line.quantity])),
      allergens: [...new Set(lines.flatMap((line) => line.allergens))].sort(),
      notes: orders.flatMap((order) => order.lines.filter((line) => line.productId === mealId && line.note).map((line) => ({ number: order.number, buyer: order.buyer, note: line.note! }))),
    };
  }).sort((a, b) => b.quantity - a.quantity);
}

const STORAGE_WORDS: Record<string, string> = { CHILLED: "Keep in the fridge, below 5°C", FROZEN: "Keep frozen, at -18°C", AMBIENT: "Keep in a cool, dry place" };

/** Words that show an allergen inside an ingredients list. */
const ALLERGEN_WORDS: [RegExp, string[]][] = [
  [/milk/i, ["milk", "butter", "cheese", "cream", "yoghurt", "yogurt", "ghee", "whey"]],
  [/egg/i, ["egg", "eggs", "mayonnaise"]],
  [/crustacean/i, ["prawn", "prawns", "shrimp", "crab", "lobster", "crayfish"]],
  [/mollusc/i, ["mussel", "mussels", "oyster", "squid", "snail", "snails", "clam"]],
  [/^fish/i, ["fish", "stockfish", "mackerel", "cod", "tuna", "salmon", "tilapia", "anchovy", "titus"]],
  [/peanut/i, ["peanut", "peanuts", "groundnut", "groundnuts"]],
  [/tree nut/i, ["almond", "almonds", "cashew", "cashews", "walnut", "walnuts", "hazelnut", "hazelnuts", "pecan", "pistachio", "nuts"]],
  [/gluten|wheat|barley/i, ["wheat", "flour", "semolina", "barley", "rye", "oats", "couscous", "gluten"]],
  [/soy/i, ["soy", "soya", "soybean", "soybeans", "tofu"]],
  [/sesame/i, ["sesame", "tahini"]],
  [/celery/i, ["celery", "celeriac"]],
  [/mustard/i, ["mustard"]],
  [/lupin/i, ["lupin"]],
  [/sulph/i, ["sulphite", "sulphites", "sulphur"]],
];
const wordsFor = (allergen: string): string[] => [allergen.toLowerCase(), ...(ALLERGEN_WORDS.find(([test]) => test.test(allergen))?.[1] ?? [])];
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits the ingredients so allergens can be printed in bold, and says which allergens the list never mentions. */
export function markAllergens(ingredients: string, allergens: string[]): { parts: { text: string; bold: boolean }[]; missing: string[] } {
  const found = (words: string[]) => new RegExp(`(^|[^\\p{L}])(${words.map(escapeRegExp).join("|")})(?![\\p{L}])`, "iu");
  const missing = allergens.filter((allergen) => !found(wordsFor(allergen)).test(ingredients));
  const words = allergens.flatMap(wordsFor).sort((a, b) => b.length - a.length);
  if (words.length === 0) return { parts: [{ text: ingredients, bold: false }], missing };
  const parts: { text: string; bold: boolean }[] = [];
  let at = 0;
  for (const match of ingredients.matchAll(new RegExp(`(?<![\\p{L}])(${words.map(escapeRegExp).join("|")})(?![\\p{L}])`, "giu"))) {
    if (match.index > at) parts.push({ text: ingredients.slice(at, match.index), bold: false });
    parts.push({ text: match[0], bold: true });
    at = match.index + match[0].length;
  }
  if (at < ingredients.length) parts.push({ text: ingredients.slice(at), bold: false });
  return { parts, missing };
}

export interface MealLabel {
  title: string;
  variant: string;
  allergens: string[];
  mayContain: string[];
  ingredients: { text: string; bold: boolean }[] | null;
  batch: string | null;
  madeOn: string | null;
  useBy: string | null;
  storage: string | null;
  heating: string | null;
  kitchen: string;
  address: string | null;
  order: string;
  buyer: string;
  place: string | null;
  position: string;
}

/** Labels for every container on one day, and what is missing for the ones that can't be printed yet. */
export async function labelsFor(vendorId: string, date: string): Promise<{ labels: MealLabel[]; missing: { mealId: string; title: string; problems: string[]; labels: number }[] }> {
  const { sure } = await ordersFor(vendorId, date);
  const [recipes, batches, vendor, profile] = await Promise.all([
    prisma.meal.findMany({ where: { vendorId, productId: { in: [...new Set(sure.flatMap((order) => order.lines.map((line) => line.productId)))] } }, select: { productId: true, ingredients: true, allergens: true, mayContain: true, prepacked: true, storage: true } }),
    prisma.mealBatch.findMany({ where: { vendorId, date: dayToDate(date) } }),
    prisma.vendor.findUniqueOrThrow({ where: { id: vendorId }, select: { storeName: true } }),
    prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { buyerFacingAddress: true } }),
  ]);
  const labels: MealLabel[] = [];
  const missing = new Map<string, { mealId: string; title: string; problems: Set<string>; labels: number }>();
  for (const order of sure.filter((entry) => entry.status !== "DONE")) {
    const total = order.lines.reduce((sum, line) => sum + line.quantity, 0);
    let position = 0;
    for (const ordered of order.lines) {
      // Labels describe the food as it is cooked today, so a cook can correct the recipe after orders are in.
      const recipe = recipes.find((entry) => entry.productId === ordered.productId);
      const line = recipe ? {
        ...ordered,
        ingredients: recipe.ingredients ?? ordered.ingredients, prepacked: recipe.prepacked || ordered.prepacked, storage: recipe.storage ?? ordered.storage,
        allergens: [...new Set([...ordered.allergens, ...recipe.allergens])], mayContain: [...new Set([...ordered.mayContain, ...recipe.mayContain])],
      } : ordered;
      const batch = batches.find((entry) => entry.productId === line.productId) ?? null;
      const useBy = batch?.useBy ? dateToDay(batch.useBy) : line.useBy;
      const storage = batch?.storage ?? (line.storage ? STORAGE_WORDS[line.storage] ?? null : null);
      // What this buyer chose is part of what is in the box.
      const contents = line.ingredients ? [line.ingredients.trim().replace(/[.,;]+$/, ""), ...line.choices.map((choice) => choice.label)].join(", ") : null;
      const marked = contents ? markAllergens(contents, line.allergens) : null;
      const problems: string[] = [];
      if (line.prepacked) {
        if (!line.ingredients) problems.push("Add the ingredients list");
        for (const allergen of marked?.missing ?? []) problems.push(`Name ${allergen} in the ingredients, or in the name of the choice that has it`);
        if (!useBy) problems.push("Add the use-by date");
        if (!storage) problems.push("Say how to store it");
        if (!profile?.buyerFacingAddress) problems.push("Add your business address");
      }
      if (useBy && useBy < date) problems.push("The use-by date is before the day buyers get it");
      if (problems.length > 0) {
        const entry = missing.get(line.productId) ?? { mealId: line.productId, title: line.title, problems: new Set<string>(), labels: 0 };
        problems.forEach((problem) => entry.problems.add(problem));
        entry.labels += line.quantity;
        missing.set(line.productId, entry);
        position += line.quantity;
        continue;
      }
      for (let copy = 0; copy < line.quantity; copy += 1) {
        position += 1;
        labels.push({
          title: line.title, variant: [line.size, ...line.choices.map((choice) => choice.label)].filter(Boolean).join(", "),
          allergens: line.allergens, mayContain: line.mayContain, ingredients: marked?.parts ?? null,
          batch: batch?.code ?? null, madeOn: batch ? dateToDay(batch.madeOn) : null, useBy, storage, heating: batch?.heating ?? null,
          kitchen: vendor.storeName, address: profile?.buyerFacingAddress ?? null, order: order.number, buyer: order.buyer, place: order.place, position: `${position} of ${total}`,
        });
      }
    }
  }
  return { labels, missing: [...missing.values()].map((entry) => ({ ...entry, problems: [...entry.problems] })) };
}

export function readSheetToken(token: string): { vendorId: string; date: string } | null {
  const [vendorId, date, until] = (readSignedId(SHEET_LINK, token) ?? "").split("|");
  return vendorId && date && Number(until) > Date.now() ? { vendorId, date } : null;
}

export const kitchenPrepService = {
  /** K01. */
  async prep(userId: string, value: unknown) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const to = dayToDate(addDays(today, 60));
    const [orderDays, manualDays] = await Promise.all([
      prisma.order.groupBy({ by: ["fulfilOn"], where: { vendorId: vendor.id, fulfilOn: { gte: dayToDate(today), lte: to }, status: { in: [...AWAITING_HANDOVER, "DELIVERED", "COMPLETED"] } }, _count: { _all: true } }),
      prisma.kitchenManualOrder.groupBy({ by: ["date"], where: { vendorId: vendor.id, date: { gte: dayToDate(today), lte: to }, cancelledAt: null, payment: { notIn: ["LINK", "TAP"] } }, _count: { _all: true } }),
    ]);
    const counts = new Map<string, number>();
    for (const row of orderDays) if (row.fulfilOn) counts.set(dateToDay(row.fulfilOn), row._count._all);
    for (const row of manualDays) counts.set(dateToDay(row.date), (counts.get(dateToDay(row.date)) ?? 0) + row._count._all);
    const days = [...counts].map(([date, orders]) => ({ date, orders })).sort((a, b) => a.date.localeCompare(b.date));
    const date = value === undefined || value === "" ? days[0]?.date ?? today : dayText(value, "Date");

    const [{ sure, unpaid }, batches, sheets] = await Promise.all([ordersFor(vendor.id, date), prisma.mealBatch.findMany({ where: { vendorId: vendor.id, date: dayToDate(date) } }), labelsFor(vendor.id, date)]);
    const toCook = sure.filter((order) => order.status !== "DONE");
    const until = Date.now() + SHEET_MINUTES * 60_000;
    return {
      today, date, days,
      orders: sure,
      unpaid,
      containers: toCook.reduce((sum, order) => sum + order.lines.reduce((count, line) => count + line.quantity, 0), 0),
      totals: prepTotals(toCook),
      unpaidTotals: prepTotals(unpaid),
      batches: batches.map((batch) => ({ mealId: batch.productId, code: batch.code, madeOn: dateToDay(batch.madeOn), useBy: batch.useBy ? dateToDay(batch.useBy) : null, storage: batch.storage, heating: batch.heating })),
      labels: { ready: sheets.labels.length, missing: sheets.missing },
      sheetsUrl: `${env.frontendUrl}/kitchen-sheets/${signId(SHEET_LINK, `${vendor.id}|${date}|${until}`)}`,
    };
  },

  /** What the cook made, typed by the cook. Eki never fills in a date by itself. */
  async saveBatch(userId: string, mealId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const date = dayText(input.date, "Date");
    const madeOn = dayText(input.madeOn, "Made on");
    const useBy = input.useBy ? dayText(input.useBy, "Use-by date") : null;
    if ((await prisma.meal.count({ where: { productId: mealId, vendorId: vendor.id } })) === 0) throw new AppError("Meal not found", 404);
    if (madeOn > date) throw new AppError("The food has to be made on or before the day buyers get it", 400);
    if (madeOn > localDay(new Date(), profile.timeZone) && useBy) throw new AppError("Add the use-by date once the food is made", 400);
    if (useBy && useBy < date) throw new AppError("The use-by date is before the day buyers get it", 400);
    const data = { code: requiredText(input.code, "Batch name", 30), madeOn: dayToDate(madeOn), useBy: useBy ? dayToDate(useBy) : null, storage: optionalText(input.storage, "How to store it", 160), heating: optionalText(input.heating, "How to heat it", 200) };
    await prisma.mealBatch.upsert({ where: { vendorId_productId_date: { vendorId: vendor.id, productId: mealId, date: dayToDate(date) } }, create: { ...data, vendorId: vendor.id, productId: mealId, date: dayToDate(date) }, update: data });
    return this.prep(userId, date);
  },
};
