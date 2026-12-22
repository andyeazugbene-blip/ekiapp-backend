import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import type { Kitchen } from "./home-cook-setup.service";
import { asList, asObject, requiredText, wholeNumber } from "./input";
import { priceMealLine, type PricedMealLine } from "./meal-basket.service";
import { mealLineTitle } from "./meal-orders";

/** One thing a cook puts in a box. Its price is only used to share the box price over the lines. */
export interface BoxPick { mealId: string; sizeId: string; optionIds: string[]; quantity: number }

export function readPicks(value: unknown): BoxPick[] {
  return asList(value, "Meals", 20).map((entry) => {
    const pick = asObject(entry, "Meal");
    return {
      mealId: requiredText(pick.mealId, "Meal", 60), sizeId: requiredText(pick.sizeId, "Size", 40),
      optionIds: asList(pick.optionIds, "Choices", 60).map((id) => requiredText(id, "Choice", 40)), quantity: wholeNumber(pick.quantity, "Quantity", 1, 50),
    };
  });
}

/** Reads the meals as they are now, so allergens are never older than the menu the buyer is told about. */
export async function priceBox(kitchen: Kitchen, picks: BoxPick[]): Promise<PricedMealLine[]> {
  const meals = await prisma.meal.findMany({ where: { vendorId: kitchen.vendor.id, productId: { in: picks.map((pick) => pick.mealId) } }, include: { product: { select: { title: true } } } });
  return picks.map((pick) => {
    const meal = meals.find((entry) => entry.productId === pick.mealId);
    if (!meal) throw new AppError("One of these meals no longer exists", 409, undefined, "MEAL_GONE");
    if (!meal.allergensCheckedAt) throw new AppError(`Check the allergens of ${meal.product.title} first`, 409, undefined, "MEAL_NOT_READY");
    return priceMealLine(meal, "MADE_TO_ORDER", kitchen.place.rules.allergenList, { ...pick, note: null });
  });
}

export const portionsOf = (lines: PricedMealLine[]): number => lines.reduce((sum, line) => sum + line.portions, 0);
const listOf = (line: PricedMealLine, key: "allergens" | "mayContain"): string[] => (line.snapshot as Record<string, unknown>)[key] as string[];

export const contents = (lines: PricedMealLine[]) => lines.map((line) => ({ title: mealLineTitle(line), quantity: line.quantity, allergens: listOf(line, "allergens"), mayContain: listOf(line, "mayContain") }));

export function contentsText(lines: PricedMealLine[]): string {
  return contents(lines).map((item) => `${item.quantity} × ${item.title}. ${item.allergens.length ? `Contains: ${item.allergens.join(", ")}.` : "No listed allergens."}${item.mayContain.length ? ` May contain: ${item.mayContain.join(", ")}.` : ""}`).join("\n");
}

/** True when a meal now has an allergen the buyer wasn't told about. */
export function hasNewAllergen(told: PricedMealLine[], now: PricedMealLine[]): boolean {
  return now.some((line, index) => {
    const known = [...listOf(told[index], "allergens"), ...listOf(told[index], "mayContain")];
    return [...listOf(line, "allergens"), ...listOf(line, "mayContain")].some((entry) => !known.includes(entry)) || listOf(line, "allergens").some((entry) => !listOf(told[index], "allergens").includes(entry));
  });
}
