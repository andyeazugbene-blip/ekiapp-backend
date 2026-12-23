import type { GiftInput } from "../public-stores/gifts";
import type { KitPartSnapshot } from "../products/kit-stock";

export type CreatePaymentIntentItemInput = {
  productId: string;
  quantity: number;
};

export type CreatePaymentIntentInput = {
  buyerId: string;
  items: CreatePaymentIntentItemInput[];
};

export type CreatePaymentIntentFromCartInput = {
  cartId: string;
  destinationZoneId?: string;
  deliveryAddress?: string;
  deliveryCountry?: string;
  walletAmount?: number;
  /** Stores whose own discount was in the total the buyer saw. If one has ended since, the checkout says so. */
  sellerDiscountStores?: string[];
  /** Trade prices the buyer was shown, in minor units, by product. */
  shownTradePrices?: Record<string, number>;
  /** Set when the food is for someone else. */
  gift?: GiftInput | null;
  promoCode?: string;
  promoVendorId?: string;
  /** Buyer's chosen checkout currency. A cart may hold products in
   * different native currencies — every line item, delivery fee, and
   * discount is normalized into this ONE currency before Stripe ever sees
   * an amount. Defaults to the cart's first item's native currency when
   * omitted (see payments.service.ts). */
  checkoutCurrency?: string;
};

export type NormalizedPaymentItem = CreatePaymentIntentItemInput;

export type PricedOrderItem = {
  productId: string;
  vendorId: string;
  quantity: number;
  unitAmount: number;
  totalAmount: number;
  costAmount?: number | null;
  costCurrency?: string | null;
  currency: string;
  productTitle: string;
  atTradePrice: boolean;
  shoppingListId: string | null;
  weightGrams: number;
  isKit: boolean;
  /** What a kit took from its parts, set when the stock is reserved. */
  kitParts?: KitPartSnapshot[];
};

export type CreatePaymentIntentResponse = {
  /** Stripe PaymentIntent id (`pi_...`). Empty string when fully wallet-paid. */
  paymentIntentId: string;
  /** Stripe PaymentIntent client_secret. The literal string "wallet_paid" when no Stripe call was made. */
  clientSecret: string;
  checkoutId: string;
  orderIds: string[];
  amount: number;
  currency: string;
  discountAmount?: number;
  promoCode?: string;
  campaignId?: string;
  campaignTitle?: string;
  campaignDiscount?: number;
  /** Taken off by the app welcome offer; the seller pays it. */
  welcomeDiscount?: number;
  /** Present only when at least one vendor's native currency differed from
   * the checkout currency — lets the buyer see that a conversion happened. */
  conversionApplied?: boolean;
};
