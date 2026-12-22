import crypto from "crypto";

import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { tradePricesFor, unitPrice, type TradePriceFor } from "../supply/trade-prices";
import { requireKitchen } from "./home-cook-setup.service";
import { asList, asObject, oneOf, optionalText, optionalWholeNumber, requiredText, wholeNumber, type Input } from "./input";
import { amountText, KITCHEN_UNITS, listingPack, measureOf, shownUnit, toBase, type KitchenUnit } from "./kitchen-units";
import { readChoices } from "./meal-options";

/** Handbook I01 and I05: a cook's private recipe, and what one portion costs to make. */
export const LINE_KINDS = ["INGREDIENT", "PACKAGING"] as const;
export type LineKind = (typeof LINE_KINDS)[number];

export interface RecipeLine {
  id: string;
  kind: LineKind;
  name: string;
  amount: number;
  unit: KitchenUnit;
  /** Percent lost when it is peeled, boned or trimmed. */
  loss: number;
  /** Used only when the buyer chose this option, such as goat instead of fish. */
  optionId: string | null;
  /** One of the cook's own foodstuffs, or one from a supplier they saved. */
  productId: string | null;
  packAmount: number | null;
  packUnit: KitchenUnit | null;
  packPrice: number | null;
}
export interface RecipeSnapshot { title: string; version: number; portions: number; lines: RecipeLine[] }

const MAX_MINOR = 100_000_000;
const decimal = (value: unknown, label: string, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > max) throw new AppError(`${label} must be more than 0`, 400);
  return Math.round(value * 1000) / 1000 || 0.001;
};

export function parseRecipe(input: Input, optionIds: string[], listingIds: string[]): { portions: number; note: string | null; lines: RecipeLine[] } {
  const lines = asList(input.lines, "Ingredients", 80).map((entry): RecipeLine => {
    const line = asObject(entry, "Ingredient");
    const name = requiredText(line.name, "Ingredient name", 80);
    const hasPack = line.packAmount !== undefined && line.packAmount !== null;
    const productId = optionalText(line.productId, "Foodstuff", 60);
    if (productId && !listingIds.includes(productId)) throw new AppError(`${name}: choose one of your own foodstuffs or a saved supplier's`, 400);
    const optionId = optionalText(line.optionId, "Choice", 60);
    if (optionId && !optionIds.includes(optionId)) throw new AppError(`${name}: that choice isn't on this meal any more`, 409, undefined, "RECIPE_CHOICE_GONE");
    const unit = oneOf(line.unit, "unit", KITCHEN_UNITS);
    return {
      id: typeof line.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(line.id) ? line.id : crypto.randomBytes(5).toString("hex"),
      kind: oneOf(line.kind ?? "INGREDIENT", "kind of line", LINE_KINDS),
      name, unit, optionId, productId,
      amount: decimal(line.amount, `Amount of ${name}`, 100_000),
      loss: optionalWholeNumber(line.loss, `Lost when you prepare ${name}`, 0, 90) ?? 0,
      packAmount: hasPack ? decimal(line.packAmount, `Pack size of ${name}`, 100_000) : null,
      packUnit: hasPack ? oneOf(line.packUnit ?? unit, "unit", KITCHEN_UNITS) : null,
      packPrice: hasPack ? optionalWholeNumber(line.packPrice, `Price of ${name}`, 0, MAX_MINOR) : null,
    };
  });
  if (!lines.some((line) => line.kind === "INGREDIENT")) throw new AppError("Add at least one ingredient", 400);
  if (new Set(lines.map((line) => line.id)).size !== lines.length) throw new AppError("Two lines are the same. Add them again.", 400);
  return { portions: wholeNumber(input.portions, "Portions in one batch", 1, 10_000), note: optionalText(input.note, "Notes", 1000), lines };
}
export const readRecipeLines = (value: unknown): RecipeLine[] => value as RecipeLine[];

/** A listing the cook can point an ingredient at, with what one pack holds and costs them. */
export interface Listing {
  id: string; title: string; pack: { base: number; unit: KitchenUnit } | null; packMinor: number | null; available: boolean;
  /** Set when the cook buys it from someone else. Their prices are read again every time, never saved with a list. */
  supplier?: { id: string; name: string; shopMinor: number; trade: TradePriceFor | undefined; stock: number; sameCurrency: boolean };
}

/** The cook's own foodstuffs. Meals are never ingredients. The cost is what the cook paid, not the price in their shop. */
export async function ownListings(vendorId: string, currency: string, ids?: string[]): Promise<Listing[]> {
  const rows = await prisma.product.findMany({
    where: { vendorId, offerType: "FOODSTUFF", isKit: false, ...(ids ? { id: { in: ids } } : {}) },
    select: { id: true, title: true, weightGrams: true, weightUnit: true, costAmount: true, costCurrency: true, stock: true, isActive: true }, orderBy: { title: "asc" }, take: 500,
  });
  return rows.map((row) => ({
    id: row.id, title: row.title, pack: listingPack(row), available: row.isActive && row.stock > 0,
    packMinor: row.costAmount && (row.costCurrency ?? currency).toLowerCase() === currency.toLowerCase() ? row.costAmount : null,
  }));
}

/** Foodstuffs from the suppliers this cook saved, at the price this cook pays. */
export async function supplierListings(cook: { id: string; userId: string; currency: string }): Promise<Listing[]> {
  const rows = await prisma.product.findMany({
    where: { offerType: "FOODSTUFF", isKit: false, vendor: { cooksSupplied: { some: { cookId: cook.id, saved: true } } } },
    select: { id: true, title: true, weightGrams: true, weightUnit: true, priceInCents: true, currency: true, stock: true, isActive: true, status: true, vendor: { select: { id: true, storeName: true, isSuspended: true, closedAt: true } } },
    orderBy: [{ vendorId: "asc" }, { title: "asc" }], take: 2000,
  });
  const trade = await tradePricesFor(cook.userId, rows.map((row) => row.id));
  return rows.map((row) => {
    const sameCurrency = row.currency.toLowerCase() === cook.currency.toLowerCase();
    return {
      id: row.id, title: row.title, pack: listingPack(row), available: row.isActive && row.status === "PUBLISHED" && row.stock > 0 && !row.vendor.isSuspended && !row.vendor.closedAt,
      packMinor: sameCurrency ? unitPrice(row.priceInCents, 1, trade.get(row.id)).unitMinor : null,
      supplier: { id: row.vendor.id, name: row.vendor.storeName, shopMinor: row.priceInCents, trade: trade.get(row.id), stock: row.stock, sameCurrency },
    };
  });
}
export const allListings = async (cook: { id: string; userId: string; currency: string }): Promise<Listing[]> => (await Promise.all([ownListings(cook.id, cook.currency), supplierListings(cook)])).flat();

/** The pack a line is bought in: from the linked listing where it has one, otherwise what the cook typed. */
export function packOf(line: Pick<RecipeLine, "productId" | "packAmount" | "packUnit" | "packPrice">, listings: Listing[]): { base: number; unit: KitchenUnit; minor: number | null } | null {
  const listing = line.productId ? listings.find((entry) => entry.id === line.productId) : undefined;
  if (listing?.pack) return { ...listing.pack, minor: listing.packMinor ?? line.packPrice };
  return line.packAmount && line.packUnit ? { base: toBase(line.packAmount, line.packUnit), unit: line.packUnit, minor: line.packPrice } : null;
}

const withLoss = (base: number, loss: number) => base / (1 - loss / 100);

export function costOf(recipe: Pick<RecipeSnapshot, "portions" | "lines">, listings: Listing[], optionLabels: Map<string, string>) {
  const missing: string[] = [];
  let shared = 0;
  const byOption = new Map<string, number>();
  for (const line of recipe.lines) {
    const pack = packOf(line, listings);
    if (!pack || pack.minor === null || measureOf(pack.unit) !== measureOf(line.unit)) { missing.push(line.name); continue; }
    const each = (withLoss(toBase(line.amount, line.unit), line.loss) / pack.base) * pack.minor / recipe.portions;
    if (line.optionId) byOption.set(line.optionId, (byOption.get(line.optionId) ?? 0) + each);
    else shared += each;
  }
  return {
    /** Null until at least one price is known. */
    perPortionMinor: missing.length === recipe.lines.length ? null : Math.round(shared),
    choices: [...byOption].map(([id, minor]) => ({ label: optionLabels.get(id) ?? "Choice", minor: Math.round(minor) })),
    missing,
  };
}

/** What a number of portions needs, in thousandths. `byOption` counts only portions where the buyer made that choice. */
export function needOf(recipe: Pick<RecipeSnapshot, "portions" | "lines">, portions: number, byOption: Map<string, number>): { line: RecipeLine; need: number }[] {
  return recipe.lines.flatMap((line) => {
    const count = line.optionId ? byOption.get(line.optionId) ?? 0 : portions;
    const need = Math.ceil(Number((withLoss(toBase(line.amount, line.unit), line.loss) * count / recipe.portions).toFixed(3)));
    return need > 0 ? [{ line, need }] : [];
  });
}

const optionsOf = (meal: { sizes: Prisma.JsonValue; groups: Prisma.JsonValue }) => readChoices(meal).groups.flatMap((group) => group.options.map((option) => ({ id: option.id, label: option.label, group: group.name })));

export const recipesService = {
  /** Every meal, whether it has a recipe, and what a portion costs. */
  async list(userId: string) {
    const { vendor } = await requireKitchen(userId);
    const [meals, listings] = await Promise.all([
      prisma.meal.findMany({ where: { vendorId: vendor.id }, include: { recipe: true, product: { select: { title: true, priceInCents: true } } }, orderBy: [{ status: "asc" }, { updatedAt: "desc" }], take: 200 }),
      allListings(vendor),
    ]);
    return {
      currency: vendor.currency,
      items: meals.map((meal) => ({
        mealId: meal.productId, title: meal.product.title, fromPriceMinor: meal.product.priceInCents,
        cost: meal.recipe ? costOf({ portions: meal.recipe.portions, lines: readRecipeLines(meal.recipe.lines) }, listings, new Map(optionsOf(meal).map((option) => [option.id, option.label]))) : null,
      })),
    };
  },

  async get(userId: string, mealId: string) {
    const { vendor } = await requireKitchen(userId);
    const meal = await prisma.meal.findFirst({ where: { productId: mealId, vendorId: vendor.id }, include: { recipe: true, product: { select: { title: true, priceInCents: true } } } });
    if (!meal) throw new AppError("Meal not found", 404);
    const listings = await allListings(vendor);
    const options = optionsOf(meal);
    const recipe = meal.recipe ? { portions: meal.recipe.portions, note: meal.recipe.note, version: meal.recipe.version, lines: readRecipeLines(meal.recipe.lines).map((line) => (line.productId && !listings.some((entry) => entry.id === line.productId) ? { ...line, productId: null } : line)) } : null;
    return {
      mealId, title: meal.product.title, fromPriceMinor: meal.product.priceInCents, currency: vendor.currency, units: KITCHEN_UNITS, options,
      listings: listings.map((entry) => ({ id: entry.id, title: entry.title, pack: entry.pack ? amountText(entry.pack.base, shownUnit(entry.pack.base, entry.pack.unit)) : null, packUnit: entry.pack?.unit ?? null, packMinor: entry.packMinor, supplier: entry.supplier?.name ?? null })),
      recipe,
      cost: recipe ? costOf(recipe, listings, new Map(options.map((option) => [option.id, option.label]))) : null,
    };
  },

  async save(userId: string, mealId: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const meal = await prisma.meal.findFirst({ where: { productId: mealId, vendorId: vendor.id } });
    if (!meal) throw new AppError("Meal not found", 404);
    const listings = await allListings(vendor);
    const data = parseRecipe(input, optionsOf(meal).map((option) => option.id), listings.map((entry) => entry.id));
    const lines = data.lines as unknown as Prisma.InputJsonValue;
    await prisma.recipe.upsert({
      where: { mealId },
      create: { mealId, vendorId: vendor.id, portions: data.portions, note: data.note, lines },
      update: { portions: data.portions, note: data.note, lines, version: { increment: 1 } },
    });
    return this.get(userId, mealId);
  },

  async remove(userId: string, mealId: string) {
    const { vendor } = await requireKitchen(userId);
    await prisma.recipe.deleteMany({ where: { mealId, vendorId: vendor.id } });
    return this.get(userId, mealId);
  },
};
