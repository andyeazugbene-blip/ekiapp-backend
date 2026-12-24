import type { KitContents } from "../products/kit-contents";
/**
 * Shape of a publicly-exposed vendor storefront. Strictly excludes any
 * private/PII data: no email, phone, wallet, payouts, KYC documents, Stripe
 * account details, internal user data, or admin metadata.
 */
export interface PublicStore {
  vendorId: string;
  storeName: string;
  storeSlug: string;
  shareUrl: string;
  description: string | null;
  avatar: string | null;
  coverImage: string | null;
  city: string | null;
  country: string | null;
  verificationStatus: "PENDING" | "VERIFIED" | "REJECTED";
  /** Average of approved reviews, or null while there are none. */
  rating: number | null;
  reviewCount: number;
  totalProducts: number;
  deliveryCountries: string[];
  /** How long the seller says delivery takes; null when they haven't said. */
  deliveryTime?: string | null;
  createdAt: Date;
  /** Said to buyers while the seller is on a break; null when the store is open. */
  awayText?: string | null;
  /** The section the seller wants a shared link to open on: meals or foodstuffs. */
  firstSection?: string | null;
  /** Set only for demo stores, which stay out of search engines. */
  isTest?: true;
}

/**
 * Public product shape — same fields as Product but stripped of any internal
 * vendor relations / cost data we don't want to expose.
 */
export interface PublicProduct {
  id: string;
  vendorId: string;
  title: string;
  description: string | null;
  priceInCents: number;
  currency: string;
  images: string[];
  category: string | null;
  stock: number;
  weightGrams: number | null;
  createdAt: Date;
  /** Set when the listing is an ingredient kit. */
  kit?: KitContents | null;
}

export interface PublicStorePromo {
  code: string;
  type: "PERCENTAGE" | "FIXED_AMOUNT";
  value: number;
  /** Every product the code covers; empty when it covers the whole store. */
  productIds: string[];
  appliesToAllProducts: boolean;
  minOrderAmount?: number | null;
  /** A bundle needs all its items in the basket; a flash sale cuts the price of each unit. */
  deal?: { kind: "BUNDLE"; name: string } | { kind: "FLASH" } | null;
  /** Set when the code is an offer on meals: the server works out what it takes off. */
  mealOffer?: { label: string } | null;
}

export interface ListPublicProductsQuery {
  limit: number;
  cursor?: string;
  category?: string;
}

export type PublicStoreSourceKey = "instagram" | "whatsapp" | "sms" | "direct" | "tiktok" | "more" | "unknown";

export type PublicStoreEventType =
  | "open"
  | "add_to_cart"
  | "start_checkout"
  | "place_order"
  | "track_order"
  | "reorder"
  | "open_in_app"
  | "save_vendor"
  // Notification Orchestration Spec v2, R10: the vendor's own app reports
  // this after their native Share sheet completes — see
  // app/(vendor)/share-store-link.tsx. On iOS this only fires when the
  // share sheet reports `Share.sharedAction` (the user actually picked an
  // app); on Android the OS Share API cannot distinguish "picked an app"
  // from "dismissed the sheet", so it fires on sheet completion either
  // way — a known, documented platform limitation, not treated as more
  // certain than it is.
  | "share";

export interface PublicStoreEventItemInput {
  productId: string;
  name: string;
  image?: string;
  quantity: number;
  price: number;
  unitLabel?: string;
  etaLabel?: string;
}

export interface TrackPublicStoreEventInput {
  event: PublicStoreEventType;
  source?: string;
  productId?: string;
  productName?: string;
  quantity?: number;
  orderTotal?: number;
  orderIds?: string[];
  items?: PublicStoreEventItemInput[];
}

export interface PublicStoreAnalyticsSummary {
  storeSlug: string;
  opens: number;
  cartAdds: number;
  checkoutStarts: number;
  ordersPlaced: number;
  trackRequests: number;
  reorders: number;
  appLaunches: number;
  saveVendorCount: number;
  sourceBreakdown: Record<PublicStoreSourceKey, number>;
  sourceOrders: Record<PublicStoreSourceKey, number>;
  sourceRevenue: Record<PublicStoreSourceKey, number>;
  lastOpenedAt?: string;
  lastOrderAt?: string;
}

export interface PublicStoreSourcePerformance {
  source: PublicStoreSourceKey;
  label: string;
  clicks: number;
  orders: number;
  revenue: number;
}

export interface PublicStoreTopProduct {
  productId: string;
  name: string;
  cartAdds: number;
  unitsSold: number;
  revenue: number;
}

export interface PublicStoreAnalyticsDetail extends PublicStoreAnalyticsSummary {
  weeklyOpens: number;
  weeklyOrders: number;
  conversionRate: number;
  totalRevenue: number;
  pendingRevenue: number;
  completedOrders: number;
  repeatRevenue: number;
  sourcePerformance: PublicStoreSourcePerformance[];
  topProducts: PublicStoreTopProduct[];
}

export type PublicStoreTrackedOrderStatus =
  | "placed"
  | "accepted"
  | "preparing"
  | "dispatched"
  | "in_transit"
  | "delivered";

export interface PublicStoreTrackedOrderContact {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  addressLine1: string;
  city: string;
  postcode: string;
  country: string;
}

export interface PublicStoreTrackedOrder {
  /** Home Cook: when and where the food changes hands. Null for foodstuffs. */
  handover: import("../home-cook/meal-handover").BuyerHandover | null;
  id: string;
  orderNumber: string;
  vendorId: string;
  vendorName: string;
  vendorCity: string;
  vendorSlug: string;
  currency: string;
  subtotal: number;
  delivery: number;
  platformFee: number;
  total: number;
  /** The part of the total a gift card paid. */
  giftCardPaid?: number;
  createdAt: string;
  estimatedDeliveryLabel: string;
  items: PublicStoreEventItemInput[];
  contact: PublicStoreTrackedOrderContact;
  status: PublicStoreTrackedOrderStatus;
  source: "backend";
  /** Private tracking page. Only given to someone who has proved the order is theirs. */
  trackUrl?: string;
  backendOrderId: string;
  backendOrderIds: string[];
}
