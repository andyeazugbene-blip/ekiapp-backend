/**
 * Amounts in a recipe. Everything is added up in thousandths of a gram,
 * a millilitre or one piece, so 500 g and 0.5 kg are the same thing.
 * Weight, volume and counts are never turned into each other.
 */
export const KITCHEN_UNITS = ["g", "kg", "ml", "litre", "tsp", "tbsp", "cup", "piece", "bunch", "pack", "oz", "lb"] as const;
export type KitchenUnit = (typeof KITCHEN_UNITS)[number];
export type Measure = "WEIGHT" | "VOLUME" | "PIECE" | "BUNCH" | "PACK";

const TABLE: Record<KitchenUnit, [Measure, number]> = {
  g: ["WEIGHT", 1_000], kg: ["WEIGHT", 1_000_000], oz: ["WEIGHT", 28_350], lb: ["WEIGHT", 453_592],
  ml: ["VOLUME", 1_000], litre: ["VOLUME", 1_000_000], tsp: ["VOLUME", 5_000], tbsp: ["VOLUME", 15_000], cup: ["VOLUME", 250_000],
  piece: ["PIECE", 1_000], bunch: ["BUNCH", 1_000], pack: ["PACK", 1_000],
};

export const isKitchenUnit = (value: unknown): value is KitchenUnit => typeof value === "string" && (KITCHEN_UNITS as readonly string[]).includes(value);
export const measureOf = (unit: KitchenUnit): Measure => TABLE[unit][0];
export const toBase = (amount: number, unit: KitchenUnit): number => Math.round(amount * TABLE[unit][1]);

/** The unit to count a line in: big weights in kg, spoons and cups in ml or litres. Pounds and ounces stay as the cook wrote them. */
export function shownUnit(base: number, unit: KitchenUnit): KitchenUnit {
  if (unit === "oz" || unit === "lb") return base >= TABLE.lb[1] ? "lb" : "oz";
  if (TABLE[unit][0] === "WEIGHT") return base >= TABLE.kg[1] ? "kg" : "g";
  if (TABLE[unit][0] === "VOLUME") return base >= TABLE.litre[1] ? "litre" : "ml";
  return unit;
}

const plural: Partial<Record<KitchenUnit, string>> = { piece: "pieces", bunch: "bunches", pack: "packs", litre: "litres", cup: "cups" };
/** The amount as a number the cook can edit. */
export const inUnit = (base: number, unit: KitchenUnit): number => Math.round((base / TABLE[unit][1]) * 1000) / 1000;
/** Rounded up, so a list never asks for less than the recipe needs. */
export function amountText(base: number, unit: KitchenUnit): string {
  const step = unit === "g" || unit === "ml" ? 1 : ["kg", "litre", "lb", "oz"].includes(unit) ? 100 : 10;
  const amount = Math.ceil(Math.round((base / TABLE[unit][1]) * step * 1000) / 1000) / step;
  return `${amount} ${amount === 1 ? unit : plural[unit] ?? unit}`;
}

/** How much one pack of a foodstuff listing holds. Null when the seller used their own word for the unit. */
export function listingPack(product: { weightGrams: number | null; weightUnit: string }): { base: number; unit: KitchenUnit } | null {
  const { weightGrams: size, weightUnit } = product;
  if (!size || size <= 0) return null;
  // Listings keep real weights in grams; everything else is the number the seller typed.
  if (["kg", "g", "lb", "oz"].includes(weightUnit)) return { base: size * 1_000, unit: weightUnit as KitchenUnit };
  return isKitchenUnit(weightUnit) ? { base: toBase(size, weightUnit), unit: weightUnit } : null;
}
