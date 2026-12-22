import { AppError } from "../../shared/errors/app-error";
import { someOf } from "./input";

export const DIETARY = ["VEGETARIAN", "VEGAN", "HALAL", "KOSHER", "GLUTEN_FREE", "DAIRY_FREE", "NUT_FREE", "PESCATARIAN"] as const;
export type Dietary = (typeof DIETARY)[number];

export const DIETARY_WORDS: Record<string, string> = { VEGETARIAN: "Vegetarian", VEGAN: "Vegan", HALAL: "Halal", KOSHER: "Kosher", GLUTEN_FREE: "Gluten-free", DAIRY_FREE: "Dairy-free", NUT_FREE: "Nut-free", PESCATARIAN: "Pescatarian" };

/** Allergens, as every country's list names them, that make a label untrue. */
const RULED_OUT: Partial<Record<Dietary, RegExp>> = {
  VEGETARIAN: /fish|crustacean|mollusc/i,
  VEGAN: /fish|crustacean|mollusc|milk|egg/i,
  GLUTEN_FREE: /gluten|wheat/i,
  DAIRY_FREE: /milk/i,
  NUT_FREE: /nut/i,
};

/** The allergen that contradicts this label, if there is one. */
export const dietaryClash = (label: string, allergens: string[]): string | null => allergens.find((entry) => RULED_OUT[label as Dietary]?.test(entry)) ?? null;

/**
 * What the seller says a meal suits. A label that its own allergens contradict
 * is refused. An older app sends no labels: those that still hold are kept.
 */
export function readDietary(value: unknown, before: string[], allergens: string[]): string[] {
  if (value === undefined) return before.filter((label) => dietaryClash(label, allergens) === null);
  const labels = someOf(value ?? [], "dietary option", DIETARY);
  for (const label of labels) {
    const clash = dietaryClash(label, allergens);
    if (clash) throw new AppError(`This meal can't be ${DIETARY_WORDS[label]?.toLowerCase()}: you listed ${clash.toLowerCase()} as an allergen, in the meal or one of its choices.`, 400, undefined, "DIETARY_CLASH");
  }
  return labels;
}
