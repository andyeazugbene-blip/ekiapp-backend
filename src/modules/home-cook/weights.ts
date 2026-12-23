/** "2.5 kg" or "5.5 lb", in the unit the seller's country uses. */
export function formatWeight(grams: number, unit: "KG" | "LB"): string {
  const value = unit === "LB" ? grams / 453.592 : grams / 1000;
  return `${Number(value.toFixed(value < 1 ? 2 : 1))} ${unit === "LB" ? "lb" : "kg"}`;
}
