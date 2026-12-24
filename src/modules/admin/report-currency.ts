import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { getExchangeRates } from "../../shared/exchange-rates";

/** Minor units in any currency, given back as minor units in the reporting currency. */
export type ToReportCurrency = (amount: number | null | undefined, currency?: string | null) => number;

/**
 * Reports show one total, but sellers are paid in their own currencies. Adding pounds to
 * naira gives a number that means nothing, so each amount is converted before it is added.
 */
export async function reportCurrencyConverter(): Promise<ToReportCurrency> {
  const target = env.defaultCurrency.toUpperCase();
  const rates = await getExchangeRates();
  const warned = new Set<string>();

  return (amount, currency) => {
    if (!amount) return 0;
    const from = (currency ?? target).toUpperCase();
    if (from === target) return amount;
    const fromRate = rates[from];
    const targetRate = rates[target];
    if (!fromRate || !targetRate) {
      // Leaving it out is safer than counting 1,000 of an unknown currency as 1,000 of ours.
      if (!warned.has(from)) {
        warned.add(from);
        logger.warn("Report left out amounts with no exchange rate", { currency: from });
      }
      return 0;
    }
    return (amount / fromRate) * targetRate;
  };
}

/** Adds up rows grouped by currency. */
export function sumInReportCurrency<T extends { currency: string }>(
  rows: T[],
  amountOf: (row: T) => number | null | undefined,
  convert: ToReportCurrency,
): number {
  return Math.round(rows.reduce((total, row) => total + convert(amountOf(row), row.currency), 0));
}
