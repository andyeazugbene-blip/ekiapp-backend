/** What an offer on meals takes off a basket (handbook M11 "Create an offer"). The seller pays for it. */
import type { CostedMealGroup } from "./meal-orders";

export const MEAL_OFFER_KINDS = ["PERCENT", "AMOUNT", "DELIVERY", "BUNDLE", "MORE"] as const;
export type MealOfferKind = (typeof MEAL_OFFER_KINDS)[number];

export interface MealOfferRule {
  kind: MealOfferKind;
  /** A percentage for PERCENT and MORE, minor units for AMOUNT and BUNDLE, unused for DELIVERY. */
  value: number;
  /** Empty means every meal. A bundle always lists its meals. */
  productIds: string[];
  minOrderMinor: number | null;
  minMeals: number | null;
}
type Group = Pick<CostedMealGroup, "fulfilment" | "groupOrder" | "subtotalInCents" | "deliveryFeeInCents"> & { lines: { productId: string; totalInCents: number; quantity: number }[] };

export interface PlacedMealOffer { meal: number; offMinor: number; delivery: boolean }

const isKind = (value: string): value is MealOfferKind => (MEAL_OFFER_KINDS as readonly string[]).includes(value);

/** Null for a foodstuff code. */
export function mealRule(promo: { mealKind?: string | null; value: number; productIds: string[]; minOrderAmount: number | null; minMeals?: number | null }): MealOfferRule | null {
  if (!promo.mealKind || !isKind(promo.mealKind)) return null;
  return { kind: promo.mealKind, value: promo.value, productIds: promo.productIds, minOrderMinor: promo.minOrderAmount, minMeals: promo.minMeals ?? null };
}

/** Why one order gets nothing, or what it gets. */
function onGroup(rule: MealOfferRule, group: Group, money: (minor: number) => string): { off: number; why: string } {
  const hit = rule.productIds.length === 0 ? group.lines : group.lines.filter((line) => rule.productIds.includes(line.productId));
  if (hit.length === 0) return { off: 0, why: "This offer doesn't cover the meals in your order." };
  if (rule.kind === "BUNDLE" && !rule.productIds.every((id) => hit.some((line) => line.productId === id))) return { off: 0, why: "Add every meal in this bundle, for the same day, to get the offer." };
  if (rule.minMeals !== null) {
    const meals = hit.reduce((sum, line) => sum + line.quantity, 0);
    if (meals < rule.minMeals) return { off: 0, why: `Add ${rule.minMeals - meals} more ${rule.minMeals - meals === 1 ? "meal" : "meals"} to get this offer.` };
  }
  const base = hit.reduce((sum, line) => sum + line.totalInCents, 0);
  if (rule.minOrderMinor !== null && base < rule.minOrderMinor) return { off: 0, why: `Spend at least ${money(rule.minOrderMinor)} on these meals to get this offer.` };
  if (rule.kind === "DELIVERY") {
    // Only the cook's own delivery. A courier or a neighbour's shared address is not theirs to give away.
    if (group.fulfilment !== "LOCAL_DELIVERY" || group.groupOrder) return { off: 0, why: "This offer is for delivery by the kitchen." };
    return group.deliveryFeeInCents > 0 ? { off: group.deliveryFeeInCents, why: "" } : { off: 0, why: "Delivery is already free." };
  }
  const off = rule.kind === "AMOUNT" || rule.kind === "BUNDLE" ? Math.min(rule.value, base) : Math.round((base * rule.value) / 100);
  return { off, why: "" };
}

/** One order gets the offer: the one where it takes off the most. */
export function placeMealOffer(rule: MealOfferRule, groups: Group[], money: (minor: number) => string): { placed: PlacedMealOffer | null; why: string } {
  const rows = groups.map((group, meal) => ({ meal, ...onGroup(rule, group, money) }));
  const best = rows.filter((row) => row.off > 0).sort((a, b) => b.off - a.off)[0];
  if (best) return { placed: { meal: best.meal, offMinor: best.off, delivery: rule.kind === "DELIVERY" }, why: "" };
  return { placed: null, why: rows[0]?.why ?? "This offer is for this kitchen's meals. Add a meal to use it." };
}

export function describeMealOffer(rule: MealOfferRule, money: (minor: number) => string): string {
  if (rule.kind === "DELIVERY") return "Free delivery";
  if (rule.kind === "BUNDLE") return `${money(rule.value)} off when bought together`;
  if (rule.kind === "MORE") return `${rule.value}% off ${rule.minMeals ?? 2} meals or more`;
  return rule.kind === "AMOUNT" ? `${money(rule.value)} off` : `${rule.value}% off`;
}
