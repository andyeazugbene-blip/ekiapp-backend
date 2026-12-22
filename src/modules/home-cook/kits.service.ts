/**
 * Ingredient kits (handbook CX01 and CX02): the foodstuffs for one dish, sold
 * as one listing. A kit holds only this seller's own foodstuffs. Its stock,
 * weight and cost come from its parts and are kept right by the database.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";
import { enqueueProductPublished } from "../products/product-publication-events";
import { sizeText } from "../products/kit-stock";
import { nextProductCode } from "../products/products.service";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { requireKitchen, sellsFoodstuffs } from "./home-cook-setup.service";
import { asList, asObject, optionalText, requiredText, wholeNumber, type Input } from "./input";
import { listingPack, measureOf, toBase } from "./kitchen-units";
import { readRecipeLines, type RecipeLine } from "./recipes.service";

const MAX_PARTS = 30;
const DEFAULT_SERVES = 4;

type PackListing = { id: string; title: string; weightGrams: number | null; weightUnit: string };
const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * How many of each listing one serving needs, read from the dish's recipe.
 * A line linked to a listing uses it. A line that isn't linked matches a
 * listing with the same words in its name.
 */
export function packsPerServing(recipe: { portions: number; lines: RecipeLine[] }, listings: PackListing[]): Map<string, number> {
  const need = new Map<string, number>();
  for (const line of recipe.lines) {
    // Extras a buyer can choose are not part of the basic dish.
    if (line.kind !== "INGREDIENT" || line.optionId) continue;
    const name = words(line.name);
    const listing = listings.find((entry) => entry.id === line.productId) ?? (name.length >= 3 ? listings.find((entry) => ` ${words(entry.title)} `.includes(` ${name} `)) : undefined);
    if (!listing) continue;
    const pack = listingPack(listing);
    const fits = pack && measureOf(pack.unit) === measureOf(line.unit);
    // Without a size to compare, one pack for the whole kit is a fair start.
    const each = fits ? toBase(line.amount, line.unit) / (1 - line.loss / 100) / pack.base / recipe.portions : 0.0001;
    need.set(listing.id, (need.get(listing.id) ?? 0) + each);
  }
  return need;
}

const nameTaken = (error: unknown): boolean => (error as { code?: string })?.code === "P2002" && String((error as { meta?: { target?: unknown } }).meta?.target ?? "").includes("title");
const KIT = { product: true, parts: true } satisfies Prisma.KitInclude;

async function seller(userId: string) {
  const { vendor } = await requireKitchen(userId);
  return vendor;
}

async function ownMeal(vendorId: string, mealId: string) {
  const meal = await prisma.meal.findFirst({ where: { productId: mealId, vendorId }, include: { recipe: true, product: { select: { title: true, images: true } }, kit: { include: KIT } } });
  if (!meal) throw new AppError("Meal not found", 404);
  return meal;
}

async function view(vendor: { id: string; currency: string; sellingCategories: { category: string }[] }, meal: Awaited<ReturnType<typeof ownMeal>> | null, kit: Prisma.KitGetPayload<{ include: typeof KIT }> | null) {
  const listings = await prisma.product.findMany({
    where: { vendorId: vendor.id, offerType: "FOODSTUFF", isKit: false, OR: [{ isActive: true, status: "PUBLISHED" }, { id: { in: kit?.parts.map((part) => part.productId) ?? [] } }] },
    select: { id: true, title: true, images: true, priceInCents: true, stock: true, isActive: true, status: true, weightGrams: true, weightUnit: true }, orderBy: { title: "asc" }, take: 500,
  });
  const need = meal?.recipe ? packsPerServing({ portions: meal.recipe.portions, lines: readRecipeLines(meal.recipe.lines) }, listings) : new Map<string, number>();
  return {
    meal: meal ? { id: meal.productId, title: meal.product.title, live: meal.status === "LIVE", hasRecipe: Boolean(meal.recipe) } : null,
    sellsFoodstuffs: sellsFoodstuffs(vendor.sellingCategories),
    currency: vendor.currency,
    defaultServes: meal?.recipe && meal.recipe.portions <= 8 ? meal.recipe.portions : DEFAULT_SERVES,
    listings: listings.map((row) => ({
      id: row.id, title: row.title, image: row.images[0] ?? null, size: sizeText(row), priceMinor: row.priceInCents, stock: row.stock,
      onSale: row.isActive && row.status === "PUBLISHED", packsPerServing: need.get(row.id) ?? null,
    })),
    kit: kit ? {
      id: kit.productId, name: kit.product.title, note: kit.product.description, serves: kit.serves, priceMinor: kit.product.priceInCents, stock: kit.product.stock,
      live: kit.product.isActive, hiddenByEki: kit.product.adminUnpublishedAt !== null,
      parts: kit.parts.map((part) => ({ productId: part.productId, quantity: part.quantity })),
    } : null,
  };
}

/** Every part must be one of this seller's own foodstuffs, on sale now. Never a meal, a kit or another seller's listing. */
async function readParts(vendorId: string, raw: unknown) {
  const parts = asList(raw, "Kit", MAX_PARTS).map((entry) => {
    const part = asObject(entry, "Kit item");
    return { productId: requiredText(part.productId, "Kit item", 60), quantity: wholeNumber(part.quantity, "How many", 1, 100) };
  });
  if (parts.length === 0) throw new AppError("Pick at least one foodstuff for the kit", 400);
  if (new Set(parts.map((part) => part.productId)).size !== parts.length) throw new AppError("The same foodstuff is in the kit twice", 400);
  const own = await prisma.product.findMany({ where: { id: { in: parts.map((part) => part.productId) }, vendorId, offerType: "FOODSTUFF", isKit: false }, select: { id: true, title: true, images: true, isActive: true, status: true } });
  if (own.length !== parts.length) throw new AppError("A kit can only hold your own foodstuff listings", 409, undefined, "KIT_PART_NOT_ALLOWED");
  const off = own.find((row) => !row.isActive || row.status !== "PUBLISHED");
  if (off) throw new AppError(`${off.title} isn't on sale. Put it back on sale or take it out of the kit.`, 409, undefined, "KIT_PART_OFF_SALE");
  return { parts, images: own.flatMap((row) => row.images.slice(0, 1)) };
}

export const kitsService = {
  async forMeal(userId: string, mealId: string) {
    const vendor = await seller(userId);
    const meal = await ownMeal(vendor.id, mealId);
    return view(vendor, meal, meal.kit);
  },

  async get(userId: string, kitId: string) {
    const vendor = await seller(userId);
    const kit = await prisma.kit.findFirst({ where: { productId: kitId, vendorId: vendor.id }, include: KIT });
    if (!kit) throw new AppError("Kit not found", 404);
    return view(vendor, kit.mealId ? await ownMeal(vendor.id, kit.mealId) : null, kit);
  },

  /** CX01 "Publish kit". It is a foodstuff listing from here on: one listing, foodstuff delivery and refunds. */
  async create(userId: string, input: Input) {
    const vendor = await seller(userId);
    if (!sellsFoodstuffs(vendor.sellingCategories)) throw new AppError("Add Foodstuffs to your store before you sell a kit", 403, undefined, "FOODSTUFFS_NOT_ADDED");
    const meal = await ownMeal(vendor.id, requiredText(input.mealId, "Meal", 60));
    if (meal.kit) throw new AppError("This dish already has a kit. Open it to change it.", 409, undefined, "KIT_EXISTS");
    const data = this.read(input);
    const { parts, images } = await readParts(vendor.id, input.parts);
    const photo = [...meal.product.images.slice(0, 1), ...images].slice(0, 5);
    if (photo.length === 0) throw new AppError("Add a photo to the dish or to one of these foodstuffs first", 409, undefined, "PRODUCT_INCOMPLETE");
    await subscriptionsService.enforceProductLimit(vendor.id);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const code = await nextProductCode();
        const created = await prisma.$transaction(async (tx) => {
          const product = await tx.product.create({
            data: {
              vendorId: vendor.id, productCode: code, title: data.name, description: data.note, priceInCents: data.priceMinor, currency: vendor.currency,
              images: photo, category: "Meal kits", isKit: true, isActive: true, status: "PUBLISHED", publishedAt: new Date(),
              kit: { create: { vendorId: vendor.id, mealId: meal.productId, serves: data.serves, parts: { create: parts } } },
            },
          });
          await enqueueProductPublished(tx, product, { actorType: "vendor", actorId: userId, source: "vendor_app" });
          return product;
        });
        void dispatchNotificationsAfterCommit();
        return this.get(userId, created.id);
      } catch (error) {
        const text = String((error as { meta?: { target?: unknown } })?.meta?.target ?? "");
        if (nameTaken(error)) throw new AppError(`You already have an item called "${data.name}"`, 409, undefined, "NAME_TAKEN");
        if ((error as { code?: string })?.code === "P2002" && text.includes("mealId")) throw new AppError("This dish already has a kit. Open it to change it.", 409, undefined, "KIT_EXISTS");
        if ((error as { code?: string })?.code !== "P2002") throw error;
      }
    }
    throw new AppError("We couldn't save this kit. Try again.", 409);
  },

  read(input: Input) {
    return {
      name: requiredText(input.name, "Kit name", 80),
      note: optionalText(input.note, "About this kit", 1000),
      serves: wholeNumber(input.serves, "Serves", 1, 100),
      priceMinor: wholeNumber(input.priceMinor, "Price", 1, 10_000_000),
    };
  },

  /** Orders already placed keep the parts they were sold with. */
  async update(userId: string, kitId: string, input: Input) {
    const vendor = await seller(userId);
    const kit = await prisma.kit.findFirst({ where: { productId: kitId, vendorId: vendor.id }, include: KIT });
    if (!kit) throw new AppError("Kit not found", 404);
    const data = this.read(input);
    const { parts } = await readParts(vendor.id, input.parts);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.product.update({ where: { id: kitId }, data: { title: data.name, description: data.note, priceInCents: data.priceMinor } });
        await tx.kitPart.deleteMany({ where: { kitId } });
        await tx.kitPart.createMany({ data: parts.map((part) => ({ kitId, ...part })) });
        await tx.kit.update({ where: { productId: kitId }, data: { serves: data.serves } });
      });
    } catch (error) {
      if (nameTaken(error)) throw new AppError(`You already have an item called "${data.name}"`, 409, undefined, "NAME_TAKEN");
      throw error;
    }
    return this.get(userId, kitId);
  },

  async setOnSale(userId: string, kitId: string, input: Input) {
    const vendor = await seller(userId);
    const kit = await prisma.kit.findFirst({ where: { productId: kitId, vendorId: vendor.id }, include: KIT });
    if (!kit) throw new AppError("Kit not found", 404);
    if (typeof input.on !== "boolean") throw new AppError("Choose on or off", 400);
    if (input.on === kit.product.isActive) return this.get(userId, kitId);
    if (input.on) {
      if (kit.product.adminUnpublishedAt) throw new AppError("Eki took this kit off sale. Contact Eki support.", 409, undefined, "HIDDEN_BY_EKI");
      await readParts(vendor.id, kit.parts.map(({ productId, quantity }) => ({ productId, quantity })));
      await subscriptionsService.enforceProductLimit(vendor.id);
    }
    await prisma.product.update({ where: { id: kitId }, data: input.on ? { isActive: true, status: "PUBLISHED", publishedAt: new Date(), membershipPausedAt: null } : { isActive: false, status: "PAUSED" } });
    return this.get(userId, kitId);
  },

  async remove(userId: string, kitId: string): Promise<void> {
    const vendor = await seller(userId);
    const kit = await prisma.kit.findFirst({ where: { productId: kitId, vendorId: vendor.id }, select: { productId: true } });
    if (!kit) throw new AppError("Kit not found", 404);
    if ((await prisma.orderItem.count({ where: { productId: kitId } })) > 0) throw new AppError("This kit has orders, so it can't be deleted. Take it off sale instead.", 409, undefined, "KIT_HAS_ORDERS");
    await prisma.product.delete({ where: { id: kitId } });
  },
};

/** CX02: the kit offered on a dish's page, only while it can really be bought. */
export async function kitForDish(vendorId: string, mealId: string) {
  const kit = await prisma.kit.findFirst({ where: { mealId, vendorId, product: { isActive: true, stock: { gt: 0 } } }, select: { serves: true, product: { select: { id: true, title: true, priceInCents: true, stock: true } } } });
  return kit ? { id: kit.product.id, name: kit.product.title, serves: kit.serves, priceInCents: kit.product.priceInCents, stock: kit.product.stock } : null;
}
export type DishKit = NonNullable<Awaited<ReturnType<typeof kitForDish>>>;
