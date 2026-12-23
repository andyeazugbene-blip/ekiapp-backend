import type { BuyerWallet, BuyerWalletTxType, Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { currencyFromCountry } from "../../shared/currency";
import { getFxRate, isFxRateSupported, normalizeMoneyMinor } from "../../shared/fx-normalizer";

type Credit = { buyerId: string; amount: number; currency: string; type: BuyerWalletTxType; description: string; paymentIntentId?: string };

/** The currency a new wallet opens in: the buyer's own country's, when Eki has a reviewed rate for it. */
export function walletCurrencyFor(country: string | null | undefined): string {
  if (!country?.trim()) return env.defaultCurrency;
  const currency = currencyFromCountry(country);
  return isFxRateSupported(currency) ? currency.toLowerCase() : env.defaultCurrency;
}

/**
 * Adds money to a buyer's wallet and writes the matching line of history, in one
 * currency. A wallet holds a single currency, so 500 pence added to a dollar wallet
 * as "500" would quietly become five dollars. An empty wallet takes the currency of
 * the money coming in; one with money in it keeps its own and the credit is converted.
 */
export async function creditWallet(tx: Prisma.TransactionClient, credit: Credit): Promise<BuyerWallet> {
  let amount = credit.amount, currency = credit.currency.toLowerCase();
  const wallet = await tx.buyerWallet.upsert({ where: { buyerId: credit.buyerId }, create: { buyerId: credit.buyerId, currency }, update: {} });
  const switches = wallet.currency.toLowerCase() !== currency && wallet.balance === 0;
  if (wallet.currency.toLowerCase() !== currency && !switches) {
    amount = normalizeMoneyMinor(amount, currency, wallet.currency, getFxRate(currency, wallet.currency));
    currency = wallet.currency.toLowerCase();
  }
  // History first: its unique payment id is what stops one payment from being added twice.
  await tx.buyerWalletTransaction.create({
    data: { walletId: wallet.id, buyerId: credit.buyerId, type: credit.type, amount, currency, description: credit.description, ...(credit.paymentIntentId ? { paymentIntentId: credit.paymentIntentId } : {}) },
  });
  return tx.buyerWallet.update({ where: { id: wallet.id }, data: { balance: { increment: amount }, ...(switches ? { currency } : {}) } });
}
