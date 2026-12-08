import type { PromoType } from "@prisma/client";

export interface StoreScopedPromoInput {
  vendorId?: string;
  storeSlug?: string;
}

export interface CreatePromoCodeInput extends StoreScopedPromoInput {
  code: string;
  type: PromoType;
  value: number;
  minOrderAmount?: number;
  maxUses?: number;
  validFrom?: string;
  validUntil?: string;
}

export interface UpdatePromoCodeInput {
  isActive?: boolean;
  maxUses?: number;
  validUntil?: string | null;
}

export interface ValidatePromoInput extends StoreScopedPromoInput {
  code: string;
  orderAmount: number;
  /**
   * Per-item amounts (native vendor currency, same units as orderAmount) for
   * the cart items actually being charged. Required to correctly compute a
   * product-scoped coupon's discount against only the matching items rather
   * than the whole order — see promos.service.ts's validatePromo().
   */
  items?: { productId: string; amount: number; quantity?: number }[];
}

interface PublicDealBase {
  id: string;
  vendorId: string;
  code: string;
  value: number;
  type: string;
  storeName: string;
  storeSlug?: string;
  currency?: string;
}

/** A bundle on the storefront. Bundles made before 2026-09 carry only the base fields. */
export interface PublicBundleDeal extends PublicDealBase {
  kind: "bundle";
  productIds: string[];
  name?: string;
  bundlePriceMinor?: number;
  regularPriceMinor?: number;
  quantityAvailable?: number | null;
  items?: { productId: string; title: string; priceMinor: number; currency: string; image: string | null }[];
  shareUrl?: string;
}

/** A flash sale on the storefront. Sales made before 2026-09 carry only the base fields. */
export interface PublicFlashDeal extends PublicDealBase {
  kind: "flash";
  productId: string;
  endsAt: string | null;
  startsAt?: string;
  productTitle?: string;
  image?: string | null;
  salePriceMinor?: number;
  regularPriceMinor?: number;
  shareUrl?: string;
}

export interface PromoValidationResult {
  valid: boolean;
  discountAmount: number;
  code: string;
  type: PromoType;
  value: number;
  vendorId: string;
  storeSlug: string;
}

export interface CreateVendorPromoCodeInput extends CreatePromoCodeInput {
  productIds: string[];
  audience: "all" | "repeat" | "new" | "country";
  audienceCountry?: string;
}

export interface VendorPromoCodeView {
  id: string;
  vendorId: string;
  storeSlug: string;
  code: string;
  type: PromoType;
  value: number;
  minOrderAmount?: number | null;
  maxUses?: number | null;
  usedCount: number;
  isActive: boolean;
  validFrom: string;
  validUntil?: string | null;
  createdAt: string;
  productIds: string[];
  audience: "all" | "repeat" | "new" | "country";
  audienceCountry?: string;
  shareUrl: string;
}
