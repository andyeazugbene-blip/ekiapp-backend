import type { PromoType } from "@prisma/client";

import { AppError } from "../../shared/errors/app-error";

/** What a code covers. The app and the web store both price a code from this, so they can't drift apart. */
export interface PromoRule {
  type: PromoType;
  value: number;
  /** Empty means everything in the store. */
  productIds: string[];
  bundle: { name: string; productIds: string[] } | null;
  flashProductId: string | null;
}

export interface PromoLine {
  productId: string;
  amount: number;
  quantity?: number;
}

/** Relations a caller has to load for `promoRule`. */
export const PROMO_RULE_INCLUDE = {
  bundle: { select: { name: true, isActive: true, items: { select: { productId: true } } } },
  flashSale: { select: { productId: true, isActive: true } },
} as const;

interface PromoRow {
  type: PromoType;
  value: number;
  productIds?: string[] | null;
  bundle?: { name: string; isActive: boolean; items: { productId: string }[] } | null;
  flashSale?: { productId: string; isActive: boolean } | null;
}

export function promoRule(promo: PromoRow): PromoRule {
  if ((promo.bundle && !promo.bundle.isActive) || (promo.flashSale && !promo.flashSale.isActive)) {
    throw new AppError("This deal has ended", 400, null, "DEAL_INACTIVE");
  }
  return {
    type: promo.type,
    value: promo.value,
    productIds: promo.productIds ?? [],
    bundle: promo.bundle ? { name: promo.bundle.name, productIds: promo.bundle.items.map((item) => item.productId) } : null,
    flashProductId: promo.flashSale?.productId ?? null,
  };
}

/** The products a code can come off, or null for every product. */
export const coveredProducts = (rule: PromoRule): Set<string> | null =>
  rule.bundle ? new Set(rule.bundle.productIds)
    : rule.flashProductId ? new Set([rule.flashProductId])
      : rule.productIds.length > 0 ? new Set(rule.productIds) : null;

/** What the code takes off these lines, and the value of the lines it covers. */
export function promoDiscount(rule: PromoRule, lines: PromoLine[]): { off: number; coveredAmount: number } {
  const covered = coveredProducts(rule);
  const hit = covered ? lines.filter((line) => covered.has(line.productId)) : lines;
  const coveredAmount = hit.reduce((sum, line) => sum + line.amount, 0);
  if (rule.bundle) {
    // The code is the bundle price, so every item has to be there.
    const inCart = new Set(hit.map((line) => line.productId));
    if (rule.bundle.productIds.length === 0 || !rule.bundle.productIds.every((id) => inCart.has(id))) {
      throw new AppError(`Add every item in "${rule.bundle.name}" to your cart to get the bundle price.`, 400, null, "BUNDLE_INCOMPLETE");
    }
    return { off: Math.min(rule.value, coveredAmount), coveredAmount };
  }
  if (coveredAmount <= 0) {
    throw new AppError(rule.flashProductId ? "This sale price doesn't apply to any items in your cart" : "This promo code doesn't apply to any items in your cart", 400, null, "PROMO_NOT_APPLICABLE");
  }
  if (rule.flashProductId) {
    // A flash sale cuts the price of each unit of one product.
    const units = hit.reduce((sum, line) => sum + Math.max(1, line.quantity ?? 1), 0);
    return { off: Math.min(rule.value * units, coveredAmount), coveredAmount };
  }
  const off = rule.type === "PERCENTAGE" ? Math.round((coveredAmount * rule.value) / 100) : Math.min(rule.value, coveredAmount);
  return { off, coveredAmount };
}
