import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";

/**
 * Handbook CX04. The prices a supplier gives the cooks they approved. This is
 * the only place that hands one out, and it always starts from the signed-in
 * account, so a public page, a guest or another cook can never be given one.
 */
export interface TradePriceFor { supplierId: string; priceMinor: number; minQuantity: number }
type Db = Prisma.TransactionClient | typeof prisma;

export async function tradePricesFor(userId: string, productIds: string[], db: Db = prisma): Promise<Map<string, TradePriceFor>> {
  if (productIds.length === 0 || !(await launchSettingsService.isOn("HOME_COOK"))) return new Map();
  const rows = await db.tradePrice.findMany({
    where: {
      productId: { in: [...new Set(productIds)] },
      product: { offerType: "FOODSTUFF", isKit: false },
      vendor: { cooksSupplied: { some: { status: "ACTIVE", saved: true, cook: { userId, isSuspended: false, closedAt: null, homeCookProfile: { isNot: null } } } } },
    },
    select: { productId: true, vendorId: true, priceMinor: true, minQuantity: true },
  });
  return new Map(rows.map((row) => [row.productId, { supplierId: row.vendorId, priceMinor: row.priceMinor, minQuantity: row.minQuantity }]));
}

/** What one unit costs this buyer. The shop price wins when it is lower or when too few are bought. */
export function unitPrice(shopMinor: number, quantity: number, trade: TradePriceFor | undefined): { unitMinor: number; atTrade: boolean } {
  const atTrade = trade !== undefined && quantity >= trade.minQuantity && trade.priceMinor < shopMinor;
  return { unitMinor: atTrade ? trade.priceMinor : shopMinor, atTrade };
}

interface BasketLine { productId: string; quantity: number; product: { priceInCents: number } }

/** Every basket line with the price this account pays. Used wherever a signed-in basket is added up. */
export async function priceBasket<T extends BasketLine>(userId: string, items: T[], db: Db = prisma): Promise<Map<string, { unitMinor: number; atTrade: boolean; trade: TradePriceFor | undefined }>> {
  const trade = await tradePricesFor(userId, items.map((item) => item.productId), db);
  return new Map(items.map((item) => [item.productId, { ...unitPrice(item.product.priceInCents, item.quantity, trade.get(item.productId)), trade: trade.get(item.productId) }]));
}

/** Stops a payment when a trade price the buyer was shown is not the one they would pay now. */
export function assertShownTradePrices(shown: Record<string, number> | undefined, priced: Map<string, { unitMinor: number; atTrade: boolean }>): void {
  if (!shown) return;
  for (const [productId, minor] of Object.entries(shown)) {
    const now = priced.get(productId);
    if (now && now.unitMinor !== minor) throw new AppError("A trade price in your basket changed. Check the new total, then pay.", 409, undefined, "TRADE_PRICE_CHANGED");
  }
}

/** The kitchen a trade order is for, printed on its business receipt. Null when the buyer is not this supplier's cook. */
export async function businessBuyer(userId: string, supplierIds: string[], db: Db = prisma): Promise<{ id: string; name: string; suppliers: Set<string> } | null> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) return null;
  const cook = await db.vendor.findUnique({ where: { userId }, select: { id: true, storeName: true, homeCookProfile: { select: { id: true } }, suppliers: { where: { supplierId: { in: supplierIds }, saved: true }, select: { supplierId: true } } } });
  if (!cook?.homeCookProfile || cook.suppliers.length === 0) return null;
  return { id: cook.id, name: cook.storeName, suppliers: new Set(cook.suppliers.map((link) => link.supplierId)) };
}

/** The basket as this account sees it: a trade price replaces the shop price, so every total built from it is right. */
export async function basketFor<T extends { items: (BasketLine & { product: object })[] }>(userId: string, cart: T): Promise<T> {
  const priced = await priceBasket(userId, cart.items);
  return {
    ...cart,
    items: cart.items.map((item) => {
      const { unitMinor, atTrade, trade } = priced.get(item.productId)!;
      if (!trade || trade.priceMinor >= item.product.priceInCents) return item;
      return { ...item, product: { ...item.product, priceInCents: unitMinor }, trade: { shopMinor: item.product.priceInCents, tradeMinor: trade.priceMinor, minQuantity: trade.minQuantity, atTrade } };
    }),
  };
}

/** Ties an order to the cook's own shopping lists, so what they bought can fill the list in. */
export async function linkShoppingLists(tx: Prisma.TransactionClient, cookId: string, orderId: string, listIds: (string | null)[]): Promise<void> {
  const ids = [...new Set(listIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return;
  const own = await tx.shoppingList.findMany({ where: { id: { in: ids }, vendorId: cookId }, select: { id: true } });
  await tx.shoppingListOrder.createMany({ data: own.map((list) => ({ listId: list.id, orderId })), skipDuplicates: true });
}
