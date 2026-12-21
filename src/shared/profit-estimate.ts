/**
 * The 10a profit formula, the same as app/utils/profitCalculator.ts in the app.
 * The public calculator page runs ESTIMATE_JS; a test checks both give the same answers.
 * All money is in minor units (pence, cents).
 */
export type ProfitInput = { fixedCosts: number; perPortionCost: number; portions: number; pricePerPortion: number };
export type ProfitResult = { totalCosts: number; revenue: number; costPerPortion: number | null; surplus: number; breakEven: number | null; shortOfBreakEven: boolean };

export function estimateProfit(input: ProfitInput): ProfitResult {
  const fixed = Math.max(0, Math.round(input.fixedCosts));
  const variable = Math.max(0, Math.round(input.perPortionCost));
  const portions = Math.max(0, Math.floor(input.portions));
  const price = Math.max(0, Math.round(input.pricePerPortion));
  const totalCosts = fixed + variable * portions;
  const revenue = price * portions;
  const margin = price - variable;
  const breakEven = margin > 0 ? Math.max(fixed === 0 ? 0 : 1, Math.ceil(fixed / margin)) : null;
  return {
    totalCosts,
    revenue,
    costPerPortion: portions > 0 ? Math.round(totalCosts / portions) : null,
    surplus: revenue - totalCosts,
    breakEven,
    shortOfBreakEven: breakEven === null || breakEven > portions,
  };
}
