import { readDietary } from "./dietary";
import type { Meal, Prisma, Product } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { nextProductCode } from "../products/products.service";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { ALLERGEN_LISTS } from "./food-rules";
import { hasOpenIncident } from "./food-incidents.service";
import { requireKitchen } from "./home-cook-setup.service";
import { localDay } from "./home-cook-eligibility";
import { asList, dayText, oneOf, optionalText, optionalWholeNumber, requiredText, someOf, type Input } from "./input";
import { dateToDay, dayToDate } from "./kitchen-calendar";
import { RELEASED } from "./kitchen-use";
import { marketFoodRulesService } from "./market-food-rules.service";
import { fromPrice, parseChoices, readChoices } from "./meal-options";

export const MEAL_METHODS = ["COOKING_DAY", "MADE_TO_ORDER", "READY_MADE"] as const;
const STORAGE = ["CHILLED", "FROZEN", "AMBIENT"] as const;

type MealRow = Meal & { product: Product };

/** What still stops a meal going live, in the order the screens ask for it. */
export function missingToPublish(meal: Pick<Meal, "soldBy" | "allergensCheckedAt" | "prepacked" | "ingredients" | "storage" | "useBy">, images: string[], today: string): string[] {
  const missing: string[] = [];
  if (images.length === 0) missing.push("Add a photo");
  if (!meal.allergensCheckedAt) missing.push("Check the allergens");
  if (meal.soldBy.length === 0) missing.push("Choose how you sell this meal");
  if (meal.prepacked && !meal.ingredients) missing.push("Add the ingredients list for prepacked food");
  if (meal.soldBy.includes("READY_MADE")) {
    if (!meal.storage) missing.push("Say how buyers should store it");
    if (!meal.useBy) missing.push("Add the use-by date");
    else if (dateToDay(meal.useBy) < today) missing.push("The use-by date has passed");
  }
  return missing;
}

function view(row: MealRow, today: string) {
  return {
    id: row.productId,
    title: row.product.title,
    description: row.product.description,
    images: row.product.images,
    currency: row.product.currency,
    fromPriceInCents: row.product.priceInCents,
    status: row.status,
    soldBy: row.soldBy,
    ...readChoices(row),
    allergens: row.allergens,
    mayContain: row.mayContain,
    allergensChecked: row.allergensCheckedAt !== null,
    ingredients: row.ingredients,
    dietary: row.dietary,
    careNote: row.careNote,
    prepacked: row.prepacked,
    storage: row.storage,
    useBy: row.useBy ? dateToDay(row.useBy) : null,
    stock: row.soldBy.includes("READY_MADE") ? row.product.stock : null,
    version: row.version,
    missing: missingToPublish(row, row.product.images, today),
  };
}

function parseImages(value: unknown): string[] {
  return asList(value, "Photos", 8).map((entry) => {
    const url = requiredText(entry, "Photo", 1000);
    if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) throw new AppError("That photo can't be used. Add it again.", 400);
    return url;
  });
}

async function own(vendorId: string, productId: string): Promise<MealRow> {
  const row = await prisma.meal.findFirst({ where: { productId, vendorId }, include: { product: true } });
  if (!row) throw new AppError("Meal not found", 404);
  return row;
}

const nameTaken = (error: unknown): boolean => (error as { code?: string })?.code === "P2002" && String((error as { meta?: { target?: unknown } }).meta?.target ?? "").includes("title");

export const mealsService = {
  async list(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const rows = await prisma.meal.findMany({ where: { vendorId: vendor.id }, include: { product: true }, orderBy: [{ status: "asc" }, { updatedAt: "desc" }], take: 200 });
    return { items: rows.map((row) => view(row, today)) };
  },

  async get(userId: string, productId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    return view(await own(vendor.id, productId), localDay(new Date(), profile.timeZone));
  },

  /** S01 and S02. Saves a draft at any point; only publishing needs everything filled in. */
  async save(userId: string, productId: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const allergenKeys: readonly string[] = ALLERGEN_LISTS[rules.allergenList].items;
    const existing = productId ? await own(vendor.id, productId) : null;
    const today = localDay(new Date(), profile.timeZone);

    const title = requiredText(input.title, "Meal name", 80);
    const choices = parseChoices({ sizes: input.sizes, groups: input.groups }, allergenKeys);
    const images = parseImages(input.images);
    const soldBy = someOf(input.soldBy, "way of selling", MEAL_METHODS);
    const notChosen = soldBy.find((method) => !profile.methods.includes(method));
    if (notChosen) throw new AppError("Add this way of selling to your kitchen first", 409, undefined, "METHOD_NOT_CHOSEN");
    const readyMade = soldBy.includes("READY_MADE");
    if (readyMade && soldBy.length > 1) throw new AppError("Ready-made meals have their own stock. Add a separate meal for cooking days or made to order.", 400);
    const allergens = someOf(input.allergens, "allergen", allergenKeys);
    const useBy = input.useBy === undefined || input.useBy === null || input.useBy === "" ? null : dayText(input.useBy, "Use-by date");
    const stock = readyMade ? optionalWholeNumber(input.stock, "Number ready", 0, 100_000) ?? 0 : 0;

    const meal = {
      soldBy,
      sizes: choices.sizes as unknown as Prisma.InputJsonValue,
      groups: choices.groups as unknown as Prisma.InputJsonValue,
      allergens,
      mayContain: someOf(input.mayContain, "allergen", allergenKeys).filter((entry) => !allergens.includes(entry)),
      allergensCheckedAt: input.allergensChecked === true ? existing?.allergensCheckedAt ?? new Date() : null,
      ingredients: optionalText(input.ingredients, "Ingredients", 3000),
      dietary: readDietary(input.dietary, existing?.dietary ?? [], [...allergens, ...choices.groups.flatMap((group) => group.options.flatMap((option) => option.allergens))]),
      careNote: input.careNote === undefined ? existing?.careNote ?? null : optionalText(input.careNote, "Storage and reheating", 300),
      prepacked: readyMade || input.prepacked === true,
      storage: readyMade && input.storage ? oneOf(input.storage, "storage", STORAGE) : null,
      useBy: readyMade && useBy ? dayToDate(useBy) : null,
    };
    if (existing?.status === "LIVE") {
      const missing = missingToPublish(meal, images, today);
      if (missing.length > 0) throw new AppError(`This meal is live. ${missing[0]}, or pause it first.`, 409, { missing }, "MEAL_NOT_READY");
    }
    if (existing && existing.soldBy.includes("READY_MADE") !== readyMade) {
      const open = await prisma.orderItem.count({ where: { productId: existing.productId, order: { status: { notIn: [...RELEASED, "DELIVERED", "COMPLETED"] } } } });
      if (open > 0) throw new AppError("Finish this meal's open orders before changing how it is sold.", 409, undefined, "MEAL_HAS_ORDERS");
    }
    const product = { title, description: optionalText(input.description, "Description", 1000), images, priceInCents: fromPrice(choices.sizes), currency: vendor.currency };

    try {
      if (existing) {
        // Buyers may be paying right now, so stock moves only by the difference the seller typed.
        const change = stock - (typeof input.stockBefore === "number" ? input.stockBefore : existing.product.stock);
        await prisma.$transaction(async (tx) => {
          await tx.product.update({ where: { id: existing.productId }, data: product });
          if (readyMade && change !== 0) {
            const moved = await tx.product.updateMany({ where: { id: existing.productId, stock: { gte: -change } }, data: { stock: { increment: change }, stockVersion: { increment: 1 } } });
            if (moved.count === 0) throw new AppError("Some were sold while you were editing. Open the meal again.", 409, undefined, "STOCK_CHANGED");
          }
          await tx.meal.update({ where: { productId: existing.productId }, data: { ...meal, version: { increment: 1 } } });
        });
        return this.get(userId, existing.productId);
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const created = await prisma.product.create({
            data: { ...product, vendorId: vendor.id, productCode: await nextProductCode(), offerType: "MEAL", isActive: false, status: "DRAFT", stock, category: "Home Cook", meal: { create: { ...meal, vendorId: vendor.id } } },
          });
          return this.get(userId, created.id);
        } catch (error) {
          if ((error as { code?: string })?.code !== "P2002" || nameTaken(error)) throw error;
        }
      }
      throw new AppError("We couldn't save this meal. Try again.", 409);
    } catch (error) {
      if (nameTaken(error)) throw new AppError(`You already have an item called "${title}"`, 409, undefined, "NAME_TAKEN");
      throw error;
    }
  },

  /** S03. A meal can be live before the kitchen is approved; checkout asks for the kitchen separately. */
  async setStatus(userId: string, productId: string, value: unknown) {
    const { vendor, profile } = await requireKitchen(userId);
    const row = await own(vendor.id, productId);
    const status = oneOf(value, "status", ["LIVE", "PAUSED"] as const);
    if (status === "LIVE") {
      if (await hasOpenIncident(productId)) throw new AppError("Eki is looking into a food safety report about this meal. You can put it back once that's closed.", 409, undefined, "MEAL_UNDER_REVIEW");
      const missing = missingToPublish(row, row.product.images, localDay(new Date(), profile.timeZone));
      if (missing.length > 0) throw new AppError(`Finish these first: ${missing.join(", ")}`, 409, { missing }, "MEAL_NOT_READY");
      if (row.status !== "LIVE") await subscriptionsService.enforceProductLimit(vendor.id);
    }
    if (status === "PAUSED" && row.status === "DRAFT") throw new AppError("This meal isn't live yet", 409);
    await prisma.meal.update({ where: { productId }, data: { status } });
    return this.get(userId, productId);
  },

  async remove(userId: string, productId: string): Promise<void> {
    const { vendor } = await requireKitchen(userId);
    await own(vendor.id, productId);
    const [orders, days] = await Promise.all([
      prisma.orderItem.count({ where: { productId } }),
      prisma.cookingDayMeal.count({ where: { productId, cookingDay: { status: "OPEN" } } }),
    ]);
    if (days > 0) throw new AppError("This meal is on an open cooking day. Take it off that day first.", 409, undefined, "MEAL_ON_COOKING_DAY");
    // Past orders keep pointing at the meal, so it can only be hidden.
    if (orders > 0) throw new AppError("This meal has orders, so it can't be deleted. Pause it to hide it from buyers.", 409, undefined, "MEAL_HAS_ORDERS");
    await prisma.product.delete({ where: { id: productId } });
  },
};
