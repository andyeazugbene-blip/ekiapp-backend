import { takePage } from "../../shared/constants";
import crypto from "crypto";
import { shareForStore } from "./share-results";
import { giftCardPaidOn, holdGiftCard } from "../gift-cards/gift-card-payment";
import { giftCardPaidUrl, readGiftCardPaid, remainderLine, settleWithGiftCard } from "./gift-card-settle";
import { PROMO_HOLD_MINUTES, releaseStaleRedemptions, releaseUnusedRedemption } from "../promos/promos.service";

import { eventsService, EVENT_NAMES } from "../events/events.service";
import { Prisma } from "@prisma/client";

import { inTurn, lostRace, waitAfterLostRace } from "../../lib/lost-race";
import { prisma } from "../../lib/prisma";
import { assertNoBreak, awayNotice, BREAK_SELECT } from "../vendors/store-break";
import { logger } from "../../lib/logger";
import { stripe } from "../../lib/stripe";
import { deliveryCharge, deliveryCountryNames } from "../delivery/delivery-charge";
import { CURSOR_ORDER_BY, MAX_VENDOR_WEIGHT_GRAMS } from "../../shared/constants";
import { deliveryTimeText } from "../delivery/delivery-time";
import { AppError } from "../../shared/errors/app-error";
import { CARD_DECLINED_MESSAGE } from "../../shared/errors/messages";
import { calculatePlatformFee as calcPlatformFee } from "../../shared/pricing";
import { otpService } from "../auth/otp.service";
import { allowCode } from "../../shared/utils/shared-count";
import { resolveVendorCommission } from "../subscriptions/subscription-plan-utils";
import { buildVendorShareUrl } from "../vendors/vendors.service";
import { vendorMilestoneNotificationsService } from "../vendors/vendor-milestone-notifications.service";
import { loadKitchen } from "../home-cook/home-cook-setup.service";
import { openChangeFor, type OpenDateChange } from "../home-cook/kitchen-changes.service";
import { buyerHandoverOf, type BuyerHandover } from "../home-cook/meal-handover";
import { publicStalls, type PublicStall } from "../home-cook/stalls.service";
import { publicTogether, type PublicTogether } from "../home-cook/cook-together.service";
import { assertCourierCountry, priceMealBasket, publicMenu, type MealLineInput, type PublicMenu } from "../home-cook/meal-basket.service";
import { costMealGroups, createMealOrders, mealLineCharges, mealLineTitle } from "../home-cook/meal-orders";
import { appWelcomeService } from "../growth/app-welcome.service";
import { earlyAccessService } from "../growth/early-access.service";
import { newBuyerOfferService, placeOffer, type BasketPart, type NewBuyerPick } from "../growth/new-buyer-offer.service";
import { contactKeyOf } from "../growth/new-buyer-claims";
import { discountOn, holdSellerDiscount, moneyText } from "../growth/seller-discounts";
import { describeMealOffer, mealRule, placeMealOffer, type MealOfferRule } from "../home-cook/meal-offers";
import { PROMO_RULE_INCLUDE, coveredProducts, promoDiscount, promoRule, type PromoRule } from "../promos/promo-discount";
import { sellerPermissionService } from "../communications/seller-permission.service";
import { launchSettingsService } from "../admin/launch-settings.service";
import { whatsAppNumber } from "../../lib/whatsapp";
import { resolveMarketCode } from "../../shared/currency";
import { whatsAppOn } from "../growth/whatsapp-allowance";
import { createGuestAccount } from "./guest-account";
import { assertGiftsOn, saveGift, type GiftInput } from "./gifts";
import { orderTrackPath, orderTrackUrl } from "./order-track-link";
import { cancelUnpaidCheckout, releaseUnpaidCheckout } from "./unpaid-checkout";
import { kitContents } from "../products/kit-contents";
import { takeStock, type KitPartSnapshot } from "../products/kit-stock";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";
import { recordNotificationTaskCompletion } from "../notifications/notification-outcomes";
import type {
  ListPublicProductsQuery,
  PublicProduct,
  PublicStore,
  PublicStoreAnalyticsDetail,
  PublicStoreAnalyticsSummary,
  PublicStoreEventItemInput,
  PublicStoreEventType,
  PublicStorePromo,
  PublicStoreSourceKey,
  PublicStoreTrackedOrder,
  PublicStoreTrackedOrderStatus,
  TrackPublicStoreEventInput,
} from "./public-stores.types";

const SOURCE_KEYS: PublicStoreSourceKey[] = ["instagram", "whatsapp", "sms", "direct", "tiktok", "more", "unknown"];
const TRACKABLE_ORDER_STATUSES = ["PAID", "PAYMENT_SECURED", "CONFIRMED", "VENDOR_CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED"] as const;

type VendorStoreRecord = {
  id: string;
  isTest?: boolean;
  userId?: string;
  storeName: string;
  storeSlug: string;
  city: string | null;
  country: string | null;
  isSuspended: boolean;
};

type ParsedStoreEvent = {
  event: PublicStoreEventType;
  occurredAt: Date;
  source: PublicStoreSourceKey;
  productId?: string;
  productName?: string;
  quantity?: number;
  orderTotal?: number;
  orderIds?: string[];
  items?: PublicStoreEventItemInput[];
};

interface PublicStoreCheckoutItemInput {
  productId: string;
  quantity: number;
}

export interface PublicStoreCheckoutInput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  streetAddress: string;
  city: string;
  postcode: string;
  country: string;
  promoCode?: string;
  items: PublicStoreCheckoutItemInput[];
  /** Home Cook meals. Each date and way of getting them becomes its own order in the same payment. */
  meals?: MealLineInput[];
  /** Set only from a verified sign-in, never from the request body. */
  signedInUserId?: string;
  /** One key per "Pay" attempt, made by the browser. Repeating it never makes a second order. */
  attemptKey?: string;
  /** The buyer ticked the box to get emails from this store. */
  sellerEmailOptIn?: boolean;
  sellerWhatsAppOptIn?: boolean;
  /** The attempt this one replaces, because the buyer went back and changed something. */
  previousAttemptKey?: string;
  /** The app's short-lived pass, when the app opened this page. Lets the app welcome offer apply. */
  appToken?: string;
  /** Handbook M06: the buyer proved this email with a code to get the first-order offer. */
  newBuyerProof?: string;
  /** The page showed the first-order offer in the total, so the checkout must not quietly charge more. */
  newBuyerShown?: boolean;
  /** Set when the food is for someone else. */
  gift?: GiftInput | null;
  /** Pays for the meals in this basket, never for foodstuff. */
  giftCardCode?: string;
  /** Where the link the buyer opened was shared. */
  share?: { place: string; stores: string[] } | null;
}

function normalizeStoreSlugKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeText(value: string): string {
  return value.trim();
}

function normalizeSource(value?: string): PublicStoreSourceKey {
  const input = (value ?? "").trim().toLowerCase();
  if (input.includes("instagram")) return "instagram";
  if (input.includes("whatsapp")) return "whatsapp";
  if (input === "sms" || input.includes("message")) return "sms";
  if (input.includes("tiktok")) return "tiktok";
  if (input.includes("more")) return "more";
  if (input.includes("direct") || input.includes("copy") || input.includes("link")) return "direct";
  return input ? "unknown" : "direct";
}

function buildEmptySourceMap(): Record<PublicStoreSourceKey, number> {
  return SOURCE_KEYS.reduce((acc, key) => {
    acc[key] = 0;
    return acc;
  }, {} as Record<PublicStoreSourceKey, number>);
}

function sourceLabel(source: PublicStoreSourceKey): string {
  switch (source) {
    case "instagram":
      return "Instagram";
    case "whatsapp":
      return "WhatsApp";
    case "sms":
      return "SMS";
    case "tiktok":
      return "TikTok";
    case "more":
      return "More";
    case "unknown":
      return "Unknown";
    default:
      return "Direct";
  }
}

function moneyFromCents(value: number | null | undefined): number {
  return typeof value === "number" ? value / 100 : 0;
}

function splitName(name: string | null | undefined): { firstName: string; lastName: string } {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { firstName: "", lastName: "" };
  }
  return {
    firstName: parts[0] ?? "",
    lastName: parts.slice(1).join(" "),
  };
}

function estimatedDeliveryLabelForOrder(status: string): string {
  if (status === "DELIVERED" || status === "COMPLETED") {
    return "Delivered";
  }
  if (status === "DISPATCHED" || status === "IN_TRANSIT") {
    return "In transit";
  }
  return "Waiting to be sent";
}

function mapOrderStatus(status: string): PublicStoreTrackedOrderStatus {
  switch (status) {
    case "CONFIRMED":
    case "VENDOR_CONFIRMED":
      return "accepted";
    case "PROCESSING":
      return "preparing";
    case "DISPATCHED":
      return "dispatched";
    case "IN_TRANSIT":
      return "in_transit";
    case "DELIVERED":
    case "COMPLETED":
      return "delivered";
    default:
      return "placed";
  }
}

function parseEventMetadata(metadata: Prisma.JsonValue | null): Omit<ParsedStoreEvent, "event" | "occurredAt"> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return { source: "direct" };
  }

  const raw = metadata as Record<string, unknown>;
  const parsedItems: PublicStoreEventItemInput[] | undefined = Array.isArray(raw.items)
    ? raw.items.reduce<PublicStoreEventItemInput[]>((items, item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return items;
        }

        const entry = item as Record<string, unknown>;
        if (typeof entry.productId !== "string" || typeof entry.name !== "string") {
          return items;
        }

        items.push({
          productId: entry.productId,
          name: entry.name,
          image: typeof entry.image === "string" ? entry.image : undefined,
          quantity: typeof entry.quantity === "number" ? entry.quantity : Number(entry.quantity ?? 0),
          price: typeof entry.price === "number" ? entry.price : Number(entry.price ?? 0),
          unitLabel: typeof entry.unitLabel === "string" ? entry.unitLabel : undefined,
          etaLabel: typeof entry.etaLabel === "string" ? entry.etaLabel : undefined,
        });

        return items;
      }, [])
    : undefined;

  return {
    source: normalizeSource(typeof raw.source === "string" ? raw.source : undefined),
    productId: typeof raw.productId === "string" ? raw.productId : undefined,
    productName: typeof raw.productName === "string" ? raw.productName : undefined,
    quantity: typeof raw.quantity === "number" ? raw.quantity : raw.quantity != null ? Number(raw.quantity) : undefined,
    orderTotal: typeof raw.orderTotal === "number" ? raw.orderTotal : raw.orderTotal != null ? Number(raw.orderTotal) : undefined,
    orderIds: Array.isArray(raw.orderIds) ? raw.orderIds.filter((value): value is string => typeof value === "string") : undefined,
    items: parsedItems,
  };
}

export async function findVendorBySlug(slug: string): Promise<VendorStoreRecord> {
  const exactVendor = await prisma.vendor.findUnique({
    where: { storeSlug: slug },
    select: {
      id: true,
      userId: true,
      storeName: true,
      storeSlug: true,
      city: true,
      country: true,
      isSuspended: true,
      isTest: true,
    },
  });

  if (exactVendor?.isSuspended) {
    throw new AppError("Store not found", 404);
  }

  if (exactVendor) {
    return exactVendor;
  }

  if (typeof prisma.vendor.findMany !== "function") {
    throw new AppError("Store not found", 404);
  }

  const normalizedSlug = normalizeStoreSlugKey(slug);
  const candidates = await prisma.vendor.findMany({
    where: { isSuspended: false },
    select: {
      id: true,
      userId: true,
      storeName: true,
      storeSlug: true,
      city: true,
      country: true,
      isSuspended: true,
      isTest: true,
    },
  });

  const matchedVendor = candidates.find((candidate) => normalizeStoreSlugKey(candidate.storeSlug) === normalizedSlug);
  if (!matchedVendor) {
    throw new AppError("Store not found", 404);
  }

  return matchedVendor;
}

async function findVendorByUserId(userId: string): Promise<VendorStoreRecord> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: {
      id: true,
      userId: true,
      storeName: true,
      storeSlug: true,
      city: true,
      country: true,
      isSuspended: true,
    },
  });

  if (!vendor || vendor.isSuspended) {
    throw new AppError("Vendor profile not found", 404);
  }

  return vendor;
}

function buildSummary(storeSlug: string, events: ParsedStoreEvent[]): PublicStoreAnalyticsSummary {
  const summary: PublicStoreAnalyticsSummary = {
    storeSlug,
    opens: 0,
    cartAdds: 0,
    checkoutStarts: 0,
    ordersPlaced: 0,
    trackRequests: 0,
    reorders: 0,
    appLaunches: 0,
    saveVendorCount: 0,
    sourceBreakdown: buildEmptySourceMap(),
    sourceOrders: buildEmptySourceMap(),
    sourceRevenue: buildEmptySourceMap(),
  };

  for (const event of events) {
    if (event.event === "open") {
      summary.opens += 1;
      if (!summary.lastOpenedAt) {
        summary.lastOpenedAt = event.occurredAt.toISOString();
      }
      summary.sourceBreakdown[event.source] += 1;
    }
    if (event.event === "add_to_cart") summary.cartAdds += 1;
    if (event.event === "start_checkout") summary.checkoutStarts += 1;
    if (event.event === "place_order") {
      summary.ordersPlaced += 1;
      if (!summary.lastOrderAt) {
        summary.lastOrderAt = event.occurredAt.toISOString();
      }
      summary.sourceOrders[event.source] += 1;
      summary.sourceRevenue[event.source] += event.orderTotal ?? 0;
    }
    if (event.event === "track_order") summary.trackRequests += 1;
    if (event.event === "reorder") summary.reorders += 1;
    if (event.event === "open_in_app") summary.appLaunches += 1;
    if (event.event === "save_vendor") summary.saveVendorCount += 1;
  }

  return summary;
}

function parseEvents(rows: { action: string; createdAt: Date; metadata: Prisma.JsonValue | null }[]): ParsedStoreEvent[] {
  return rows
    .map((row) => {
      const action = row.action.replace(/^public_store\./, "") as PublicStoreEventType;
      if (![
        "open",
        "add_to_cart",
        "start_checkout",
        "place_order",
        "track_order",
        "reorder",
        "open_in_app",
        "save_vendor",
      ].includes(action)) {
        return null;
      }

      return {
        event: action,
        occurredAt: row.createdAt,
        ...parseEventMetadata(row.metadata),
      } satisfies ParsedStoreEvent;
    })
    .filter((event): event is ParsedStoreEvent => Boolean(event));
}

function mapTrackedOrder(
  order: {
    id: string;
    orderNumber: string;
    subtotalAmount: number;
    deliveryFeeAmount: number;
    platformFeeAmount: number;
    totalAmount: number;
    currency: string;
    createdAt: Date;
    status: string;
    deliveryAddress: string | null;
    buyer: { name: string; email: string; phone: string | null };
    items: { productId: string; productTitle: string; quantity: number; unitAmount: number; totalAmount: number }[];
  },
  vendor: VendorStoreRecord,
  handover: BuyerHandover | null,
): PublicStoreTrackedOrder {
  const name = splitName(order.buyer.name);

  return {
    handover,
    id: order.id,
    orderNumber: order.orderNumber,
    vendorId: vendor.id,
    vendorName: vendor.storeName,
    vendorCity: vendor.city || vendor.country || "",
    vendorSlug: vendor.storeSlug,
    currency: order.currency,
    subtotal: moneyFromCents(order.subtotalAmount),
    delivery: moneyFromCents(order.deliveryFeeAmount),
    platformFee: moneyFromCents(order.platformFeeAmount),
    total: moneyFromCents(order.totalAmount),
    createdAt: order.createdAt.toISOString(),
    estimatedDeliveryLabel: estimatedDeliveryLabelForOrder(order.status),
    items: order.items.map((item) => ({
      productId: item.productId,
      name: item.productTitle,
      quantity: item.quantity,
      price: moneyFromCents(item.unitAmount),
      etaLabel: estimatedDeliveryLabelForOrder(order.status),
    })),
    contact: {
      firstName: name.firstName,
      lastName: name.lastName,
      email: order.buyer.email,
      phone: order.buyer.phone ?? "",
      addressLine1: order.deliveryAddress ?? "",
      city: "",
      postcode: "",
      country: vendor.country ?? "",
    },
    status: mapOrderStatus(order.status),
    source: "backend",
    backendOrderId: order.id,
    backendOrderIds: [order.id],
  };
}

async function listStoreEvents(vendorId: string, storeSlug: string): Promise<ParsedStoreEvent[]> {
  const rows = await prisma.auditLog.findMany({
    where: {
      actorId: vendorId,
      entityType: "PUBLIC_STORE_EVENT",
      entityId: storeSlug,
    },
    orderBy: CURSOR_ORDER_BY,
    take: 5000,
    select: {
      action: true,
      createdAt: true,
      metadata: true,
    },
  });

  return parseEvents(rows);
}

async function listTrackedOrdersForVendor(vendor: VendorStoreRecord, orderIds: string[]): Promise<PublicStoreTrackedOrder[]> {
  if (orderIds.length === 0) return [];
  const orders = await prisma.order.findMany({
    where: {
      id: { in: orderIds },
      vendorId: vendor.id,
      status: { in: [...TRACKABLE_ORDER_STATUSES] },
    },
    include: {
      buyer: {
        select: {
          name: true,
          email: true,
          phone: true,
          id: true,
        },
      },
      items: {
        select: {
          productId: true,
          productTitle: true,
          quantity: true,
          unitAmount: true,
          totalAmount: true,
        },
      },
    },
    orderBy: CURSOR_ORDER_BY,
  });

  return Promise.all(orders.map(async (order) => mapTrackedOrder(order, vendor, await buyerHandoverOf(order))));
}

async function listPublicStoreOrdersForContact(vendor: VendorStoreRecord, email: string): Promise<PublicStoreTrackedOrder[]> {
  const normalizedEmail = email.trim().toLowerCase();
  const orders = await prisma.order.findMany({
    where: {
      vendorId: vendor.id,
      status: { in: [...TRACKABLE_ORDER_STATUSES] },
      buyer: {
        email: normalizedEmail,
      },
    },
    include: {
      buyer: {
        select: {
          name: true,
          email: true,
          phone: true,
          id: true,
        },
      },
      items: {
        select: {
          productId: true,
          productTitle: true,
          quantity: true,
          unitAmount: true,
          totalAmount: true,
        },
      },
    },
    orderBy: CURSOR_ORDER_BY,
  });

  return Promise.all(orders.map(async (order) => mapTrackedOrder(order, vendor, await buyerHandoverOf(order))));
}

async function listPublicStoreOrdersForEmail(email: string): Promise<PublicStoreTrackedOrder[]> {
  const normalizedEmail = normalizeEmail(email);
  const orders = await prisma.order.findMany({
    where: {
      vendorId: { not: null },
      status: { in: [...TRACKABLE_ORDER_STATUSES] },
      buyer: { email: normalizedEmail },
    },
    include: {
      buyer: { select: { name: true, email: true, phone: true, id: true } },
      items: {
        select: {
          productId: true,
          productTitle: true,
          quantity: true,
          unitAmount: true,
          totalAmount: true,
        },
      },
    },
    orderBy: CURSOR_ORDER_BY,
  });

  const vendors = await prisma.vendor.findMany({
    where: {
      id: { in: orders.map((order) => order.vendorId).filter((value): value is string => Boolean(value)) },
      isSuspended: false,
    },
    select: { id: true, storeName: true, storeSlug: true, city: true, country: true, isSuspended: true },
  });
  const vendorMap = new Map(vendors.map((vendor) => [vendor.id, vendor]));

  const tracked = await Promise.all(orders.map(async (order) => {
    const vendor = order.vendorId ? vendorMap.get(order.vendorId) : undefined;
    return vendor ? [mapTrackedOrder(order, vendor, await buyerHandoverOf(order))] : [];
  }));
  return tracked.flat();
}

/** Coupons made before this day kept their product list only in the log written when they were made. */
const PRODUCT_LIST_SINCE = new Date("2026-10-20T00:00:00Z");

const storeMoney = async (vendorId: string) => {
  const { currency } = await prisma.vendor.findUniqueOrThrow({ where: { id: vendorId }, select: { currency: true } });
  return (minor: number): string => moneyText(minor, currency);
};

async function getPublicPromoForVendor(vendorId: string, code: string): Promise<{ promo: PublicStorePromo; rule: PromoRule; meals: MealOfferRule | null; id: string; minOrderAmount: number | null; maxUses: number | null }> {
  const byCode = await prisma.promoCode.findFirst({
    where: { vendorId, code: code.trim().toUpperCase(), isActive: true },
    include: PROMO_RULE_INCLUDE,
  });
  // Bundle links shared from the app before 23 Dec 2026 carry the bundle's name instead of its code.
  const promo = byCode ?? await prisma.promoCode.findFirst({
    where: { vendorId, isActive: true, bundle: { name: { equals: code.trim(), mode: "insensitive" }, isActive: true } },
    include: PROMO_RULE_INCLUDE,
    orderBy: { createdAt: "desc" },
  });
  if (!promo) throw new AppError("Invalid promo code for this store", 400);
  const rule = promoRule(promo);

  const now = new Date();
  if (promo.validFrom > now) throw new AppError("Promo code is not yet active", 400);
  if (promo.validUntil && promo.validUntil < now) throw new AppError("Promo code has expired", 400);
  if (promo.maxUses && promo.usedCount >= promo.maxUses && promo.usedCount - await releaseStaleRedemptions(promo.id, now) >= promo.maxUses) throw new AppError("Promo code usage limit reached", 400);
  const meals = mealRule(promo);

  if (!meals && coveredProducts(rule) === null && promo.createdAt < PRODUCT_LIST_SINCE) {
    const log = await prisma.auditLog.findFirst({
      where: { actorId: vendorId, action: "vendor.promo.created", entityType: "PROMO_CODE", entityId: promo.id },
      orderBy: CURSOR_ORDER_BY,
      select: { metadata: true },
    });
    const listed = (log?.metadata as { productIds?: unknown } | null)?.productIds;
    if (Array.isArray(listed)) rule.productIds = listed.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  }

  const covered = coveredProducts(rule);
  return {
    promo: {
      code: promo.code,
      type: promo.type,
      value: promo.value,
      productIds: covered && !meals ? [...covered] : [],
      appliesToAllProducts: covered === null && !meals,
      minOrderAmount: promo.minOrderAmount,
      deal: rule.bundle ? { kind: "BUNDLE", name: rule.bundle.name } : rule.flashProductId ? { kind: "FLASH" } : null,
      mealOffer: meals ? { label: describeMealOffer(meals, await storeMoney(vendorId)) } : null,
    },
    rule,
    meals,
    id: promo.id,
    minOrderAmount: promo.minOrderAmount,
    maxUses: promo.maxUses,
  };
}

function withTrackLinks(orders: PublicStoreTrackedOrder[]): PublicStoreTrackedOrder[] {
  return orders.map((order) => ({ ...order, trackUrl: orderTrackUrl(order.id) }));
}

async function findPublicProductForVendor(vendorId: string, productId: string): Promise<PublicProduct> {
  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      vendorId,
      isActive: true,
    },
    select: {
      id: true,
      vendorId: true,
      title: true,
      description: true,
      priceInCents: true,
      currency: true,
      images: true,
      category: true,
      stock: true,
      weightGrams: true,
      createdAt: true,
      isKit: true,
    },
  });

  if (!product) {
    throw new AppError("Product not found", 404);
  }

  const { isKit, ...shown } = product;
  return isKit ? { ...shown, kit: await kitContents(product.id) } : shown;
}

async function findTrackedOrderByNumber(vendor: VendorStoreRecord, orderNumber: string): Promise<PublicStoreTrackedOrder> {
  const order = await prisma.order.findFirst({
    where: {
      vendorId: vendor.id,
      orderNumber,
    },
    include: {
      buyer: {
        select: {
          name: true,
          email: true,
          phone: true,
          id: true,
        },
      },
      items: {
        select: {
          productId: true,
          productTitle: true,
          quantity: true,
          unitAmount: true,
          totalAmount: true,
        },
      },
    },
  });

  if (!order) {
    throw new AppError("Order not found", 404);
  }

  return mapTrackedOrder(order, vendor, await buyerHandoverOf(order));
}

/** An order on the "thank you" page. */
export type PlacedOrder = PublicStoreTrackedOrder & { trackPath: string; madeBy: string | null };

/** Who is looking at a menu: a signed-in app account, or the early access cookie the store page set. */
export interface MenuWho { userId?: string | null; cookie?: string }

/** What the payment page shows under each meal. */
const mealGroupWhen = (group: { date: string; from: string; to: string; arriveOn?: string | null }): string => (group.arriveOn ? `Sent ${group.date}, arrives ${group.arriveOn}` : `${group.date}, ${group.from} to ${group.to}`);

async function earlyFor(vendorId: string, who: MenuWho): Promise<boolean> {
  const userId = who.userId ?? earlyAccessService.userFromCookie(who.cookie, vendorId);
  return earlyAccessService.isFollower(userId, vendorId);
}

export async function ensureGuestBuyer(input: Pick<PublicStoreCheckoutInput, "signedInUserId" | "email" | "phone" | "firstName" | "lastName" | "country">) {
  if (input.signedInUserId) {
    const user = await prisma.user.findUnique({ where: { id: input.signedInUserId }, select: { id: true, email: true } });
    if (!user) throw new AppError("Sign in again to continue", 401);
    return { ...user, guestLinkPending: false };
  }
  const email = normalizeEmail(input.email);
  const phone = normalizeText(input.phone);
  const name = `${normalizeText(input.firstName)} ${normalizeText(input.lastName)}`.trim() || email.split("@")[0] || "Guest buyer";

  // Whoever is at the checkout hasn't proved this email is theirs, so nothing
  // on an existing account is read back or changed. If that account hasn't
  // proved it either, the order waits until its owner does.
  const findExisting = async () => {
    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true, emailVerifiedAt: true } });
    return existing && { id: existing.id, email, guestLinkPending: existing.emailVerifiedAt === null };
  };
  const existing = await findExisting();
  if (existing) return existing;

  const created = await createGuestAccount({ email, name, phone, country: normalizeText(input.country) });
  if (created) return { ...created, guestLinkPending: false };
  const taken = await findExisting();
  if (!taken) throw new AppError("Could not start checkout. Please try again.", 409);
  return taken;
}

/** How long a request that lost a double tap waits for the winner's payment page. */
const ATTEMPT_WAIT_MS = 6_000;
const ATTEMPT_POLL_MS = 400;
/** An attempt with no payment page after this long was cut off, not slow. */
const ATTEMPT_STUCK_MS = 60_000;

export type CheckoutSessionResult = { checkoutUrl: string; orderNumber: string; checkoutId: string };

function attemptClosed(): AppError {
  return new AppError("That payment page has expired. Please try again.", 409, undefined, "CHECKOUT_ATTEMPT_CLOSED");
}

/** Closes a payment page the buyer walked away from, so only the new one can be paid. */
async function closeCheckoutAttempt(attemptKey: string, vendorId: string): Promise<void> {
  const checkout = await prisma.checkout.findUnique({
    where: { attemptKey },
    select: { id: true, status: true, stripeSessionId: true, orders: { select: { vendorId: true } } },
  });
  if (!checkout?.stripeSessionId || checkout.status !== "PENDING" || checkout.orders[0]?.vendorId !== vendorId) return;
  // Stripe refuses once the page has been paid, and then the order must stay.
  await cancelUnpaidCheckout(checkout.id);
}

/**
 * The payment page an earlier request with this key already made, or null if
 * the key is new. Two orders can't come from one attempt: the key is unique
 * in the database, and this is what every repeat gets instead.
 */
export async function resumeCheckoutAttempt(attemptKey: string, vendorId: string | string[], publicBaseUrl: string, storeSlug: string): Promise<CheckoutSessionResult | null> {
  const read = () => prisma.checkout.findUnique({
    where: { attemptKey },
    select: { id: true, status: true, stripeSessionId: true, createdAt: true, orders: { select: { orderNumber: true, vendorId: true, status: true } } },
  });

  let checkout = await read();
  if (!checkout) return null;
  const sellers = [vendorId].flat();
  if (!checkout.orders[0]?.vendorId || !sellers.includes(checkout.orders[0].vendorId)) throw attemptClosed();

  const deadline = Date.now() + ATTEMPT_WAIT_MS;
  while (!checkout.stripeSessionId && checkout.orders[0]?.status === "PENDING" && Date.now() < deadline) {
    if (Date.now() - checkout.createdAt.getTime() > ATTEMPT_STUCK_MS) {
      await releaseUnpaidCheckout(checkout.id);
      throw attemptClosed();
    }
    await new Promise((resolve) => setTimeout(resolve, ATTEMPT_POLL_MS));
    checkout = await read();
    if (!checkout) throw attemptClosed();
  }

  const order = checkout.orders[0];
  if (!checkout.stripeSessionId) {
    // A gift card covered all of it, so there never was a payment page.
    if (checkout.status === "SUCCEEDED") return { checkoutUrl: giftCardPaidUrl(publicBaseUrl, storeSlug, checkout.id), orderNumber: order.orderNumber, checkoutId: checkout.id };
    if (order?.status !== "PENDING") throw attemptClosed();
    throw new AppError("Your payment page is still opening. Please wait a moment and try again.", 409, undefined, "CHECKOUT_IN_PROGRESS");
  }

  const session = await stripe.checkout.sessions.retrieve(checkout.stripeSessionId);
  if (session.status === "complete") {
    // Already paid: show the order rather than a second payment page.
    return { checkoutUrl: `${publicBaseUrl}/store/${storeSlug}/confirmed?session_id=${encodeURIComponent(session.id)}`, orderNumber: order.orderNumber, checkoutId: checkout.id };
  }
  if (session.status === "open" && session.url && order.status === "PENDING") {
    return { checkoutUrl: session.url, orderNumber: order.orderNumber, checkoutId: checkout.id };
  }
  // The order was let go while its payment page stayed open. Close the page
  // too, so the old and the new one can't both be paid.
  if (session.status === "open") await stripe.checkout.sessions.expire(session.id).catch(() => undefined);
  throw attemptClosed();
}

/** Only approved reviews count, and a store without any shows no rating. */
function reviewSummary(row: { _avg: { rating: number | null }; _count: number } | undefined): Pick<PublicStore, "rating" | "reviewCount"> {
  const average = row?._avg.rating ?? null;
  return { rating: average === null ? null : Math.round(average * 10) / 10, reviewCount: row?._count ?? 0 };
}

const mealPart = (group: { cookingDayId: string | null; lines: { productId: string; totalInCents: number }[] }): BasketPart => ({ cookingDayId: group.cookingDayId, lines: group.lines.map((line) => ({ productId: line.productId, totalMinor: line.totalInCents })) });

/** The first-order offer for this checkout, only for a proven email that is also the one on the order. */
async function newBuyerFor(vendorId: string, currency: string, input: PublicStoreCheckoutInput, appUserId: string | null, buyer: { id: string }): Promise<NewBuyerPick | null> {
  if (appUserId) return newBuyerOfferService.pickForAccount(appUserId, vendorId, currency);
  const email = input.newBuyerProof ? newBuyerOfferService.readProof(input.newBuyerProof, vendorId) : null;
  if (!input.newBuyerProof) return null;
  const gone = (message: string) => new AppError(message, 409, undefined, "NEW_BUYER_OFFER_GONE");
  if (!email) throw gone("Your code for the first-order offer has run out. Ask for a new one, or pay without it.");
  if (contactKeyOf(email) !== contactKeyOf(input.email)) throw gone("The first-order offer is for the email you confirmed. Use that email, or pay without the offer.");
  const found = await newBuyerOfferService.pickFor({ userId: buyer.id, email, phone: input.phone }, vendorId, currency);
  if (!found.pick) throw gone(`${found.reason} Check your new total before you pay.`);
  return found.pick;
}

async function foodstuffDelivery(vendorId: string, country: string, weightGrams: number, currency: string) {
  const delivery = await deliveryCharge({ vendorId, country, weightGrams, currency });
  if (delivery.ok) return delivery;
  throw new AppError(
    delivery.reason === "OVER_MAX_WEIGHT"
      ? `This basket is too heavy to deliver to ${country}. Remove some items and try again.`
      : `This store doesn't deliver to ${country}. Choose another country.`,
    400, undefined, "DELIVERY_NOT_AVAILABLE",
  );
}

export const publicStoresService = {
  /** One page of the public shop list, and how many shops there are in all. */
  async listPublicStores(page = 1, perPage = 48): Promise<{ stores: PublicStore[]; total: number; page: number; pages: number }> {
    // Demo stores stay off the public directory.
    const where = { isSuspended: false, isTest: false };
    const total = await prisma.vendor.count({ where });
    const pages = Math.max(1, Math.ceil(total / perPage));
    const at = Math.min(Math.max(1, page), pages);
    const vendors = await prisma.vendor.findMany({
      where,
      orderBy: [{ verificationStatus: "asc" }, { createdAt: "desc" }, { id: "asc" }],
      skip: (at - 1) * perPage,
      take: perPage,
      select: {
        id: true,
        storeName: true,
        storeSlug: true,
        description: true,
        avatar: true,
        coverImage: true,
        city: true,
        country: true,
        verificationStatus: true,
        createdAt: true,
      },
    });

    const vendorId = { in: vendors.map((vendor) => vendor.id) };
    const [reviewRows, productRows, zones] = await Promise.all([
      prisma.review.groupBy({ by: ["vendorId"], where: { status: "APPROVED", vendorId }, _avg: { rating: true }, _count: true }),
      prisma.product.groupBy({ by: ["vendorId"], where: { isActive: true, vendorId }, _count: true }),
      prisma.deliveryZone.findMany({ where: { isActive: true, vendorId }, select: { vendorId: true, country: true } }),
    ]);
    const reviews = new Map(reviewRows.map((row) => [row.vendorId, row]));
    const onSale = new Map(productRows.map((row) => [row.vendorId, row._count]));

    const stores = vendors.map(({ id, ...vendor }) => ({
      vendorId: id,
      ...vendor,
      shareUrl: buildVendorShareUrl(vendor.storeSlug),
      ...reviewSummary(reviews.get(id)),
      totalProducts: onSale.get(id) ?? 0,
      deliveryCountries: [...new Set(zones.filter((zone) => zone.vendorId === id).map((zone) => zone.country))].filter(Boolean),
    } satisfies PublicStore));

    return { stores, total, page: at, pages };
  },

  async getStoreBySlug(slug: string): Promise<PublicStore> {
    const vendorRecord = await findVendorBySlug(slug);
    const vendor = await prisma.vendor.findUnique({
      where: { id: vendorRecord.id },
      select: {
        id: true,
        storeName: true,
        storeSlug: true,
        description: true,
        avatar: true,
        coverImage: true,
        city: true,
        country: true,
        verificationStatus: true,
        isSuspended: true,
        createdAt: true,
        firstSection: true,
        ...BREAK_SELECT, awayNote: true,
      },
    });

    if (!vendor || vendor.isSuspended) {
      throw new AppError("Store not found", 404);
    }

    const [reviews, totalProducts, deliveryZones] = await Promise.all([
      prisma.review.aggregate({ where: { vendorId: vendor.id, status: "APPROVED" }, _avg: { rating: true }, _count: true }),
      prisma.product.count({
        where: { vendorId: vendor.id, isActive: true },
      }),
      prisma.deliveryZone.findMany({
        where: { vendorId: vendor.id, isActive: true },
        select: { country: true, estimatedDays: true, deliveryMethods: { where: { isActive: true }, select: { minDays: true, maxDays: true } } },
      }),
    ]);

    const deliveryCountries = [...new Set(deliveryZones.map((zone) => zone.country))].filter(Boolean);

    return {
      vendorId: vendor.id,
      storeName: vendor.storeName,
      storeSlug: vendor.storeSlug,
      shareUrl: buildVendorShareUrl(vendor.storeSlug),
      description: vendor.description,
      avatar: vendor.avatar,
      coverImage: vendor.coverImage,
      city: vendor.city,
      country: vendor.country,
      verificationStatus: vendor.verificationStatus,
      ...reviewSummary(reviews),
      totalProducts,
      deliveryCountries,
      deliveryTime: deliveryTimeText(deliveryZones),
      createdAt: vendor.createdAt,
      awayText: awayNotice(vendor),
      firstSection: vendor.firstSection,
      ...(vendorRecord.isTest ? { isTest: true as const } : {}),
    };
  },

  async listStoreProducts(
    slug: string,
    query: ListPublicProductsQuery,
  ): Promise<{ items: PublicProduct[]; nextCursor: string | null }> {
    const vendor = await findVendorBySlug(slug);

    const items = await prisma.product.findMany({
      where: {
        vendorId: vendor.id,
        isActive: true,
        ...(query.category ? { category: query.category } : {}),
      },
      orderBy: CURSOR_ORDER_BY,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        vendorId: true,
        title: true,
        description: true,
        priceInCents: true,
        currency: true,
        images: true,
        category: true,
        stock: true,
        weightGrams: true,
        createdAt: true,
      },
    });

    const nextCursor = takePage(items, query.limit);

    return { items, nextCursor };
  },

  async getStoreProductById(slug: string, productId: string): Promise<PublicProduct> {
    const vendor = await findVendorBySlug(slug);
    return findPublicProductForVendor(vendor.id, productId);
  },

  async getPublicPromo(slug: string, code: string): Promise<PublicStorePromo> {
    const vendor = await findVendorBySlug(slug);
    return (await getPublicPromoForVendor(vendor.id, code)).promo;
  },

  /** Home Cook menu, or null when this store has none. */
  async getMenu(slug: string, who: MenuWho = {}): Promise<PublicMenu | null> {
    const vendor = await findVendorBySlug(slug);
    const kitchen = await loadKitchen(vendor.id);
    return kitchen ? publicMenu(kitchen, new Date(), { early: () => earlyFor(vendor.id, who) }) : null;
  },

  /** Markets and pop-ups coming up. A cook can sell only there, so this doesn't need a menu. */
  async getStalls(slug: string): Promise<PublicStall[]> {
    return publicStalls((await findVendorBySlug(slug)).id);
  },

  /** Days this kitchen cooks with another one. */
  async getTogether(slug: string): Promise<PublicTogether[]> {
    return publicTogether((await findVendorBySlug(slug)).id);
  },

  /** The delivery price for foodstuffs, shown before paying. Checkout works it out again the same way. */
  async quoteDelivery(slug: string, input: { country?: unknown; items?: unknown }) {
    const vendor = await findVendorBySlug(slug);
    const country = typeof input.country === "string" ? input.country.trim().slice(0, 80) : "";
    const wanted = new Map<string, number>();
    for (const row of Array.isArray(input.items) ? input.items.slice(0, 200) : []) {
      const quantity = Number(row?.quantity);
      if (typeof row?.productId === "string" && Number.isInteger(quantity) && quantity > 0 && quantity <= 10_000) wanted.set(row.productId, quantity);
    }
    if (!country) throw new AppError("Delivery country is required", 400);
    if (wanted.size === 0) throw new AppError("Your cart is empty", 400);
    const products = await prisma.product.findMany({ where: { vendorId: vendor.id, isActive: true, id: { in: [...wanted.keys()] } }, select: { id: true, weightGrams: true, currency: true } });
    if (products.length !== wanted.size) throw new AppError("Some products are no longer available", 400);
    const weight = products.reduce((sum, product) => sum + (product.weightGrams ?? 0) * wanted.get(product.id)!, 0);
    const { feeMinor } = await foodstuffDelivery(vendor.id, country, weight, products[0].currency);
    return { feeInCents: feeMinor, currency: products[0].currency.toUpperCase() };
  },

  deliveryCountryNames,

  /** Prices a basket for the screen. Checkout works everything out again. */
  async quoteMeals(slug: string, lines: MealLineInput[], postcode: string | null, who: MenuWho = {}, code: string | null = null) {
    const vendor = await findVendorBySlug(slug);
    if (lines.length === 0) return { currency: null, groups: [], totalInCents: 0 };
    const kitchen = await loadKitchen(vendor.id);
    if (!kitchen) throw new AppError("This kitchen isn't taking orders right now.", 409, undefined, "KITCHEN_CLOSED");
    const groups = await priceMealBasket(kitchen, lines, postcode, new Date(), { early: () => earlyFor(vendor.id, who) });
    const { meals } = code ? await getPublicPromoForVendor(vendor.id, code).catch(() => ({ meals: null })) : { meals: null };
    const answer = meals ? placeMealOffer(meals, groups, (minor) => moneyText(minor, kitchen.vendor.currency)) : null;
    return {
      currency: kitchen.vendor.currency,
      offer: answer ? { offInCents: answer.placed?.offMinor ?? 0, delivery: answer.placed?.delivery ?? false, why: answer.why } : null,
      groups: groups.map(({ key, cookingDayName, date, from, to, arriveOn, fulfilment, subtotalInCents, deliveryFeeInCents, point, lines: priced }) => ({
        key, cookingDayName, date, from, to, arriveOn: arriveOn ?? null, fulfilment, subtotalInCents, deliveryFeeInCents, pointName: point?.name ?? null,
        lines: priced.map((line) => ({ mealId: line.productId, title: mealLineTitle(line), quantity: line.quantity, unitInCents: line.unitInCents, totalInCents: line.totalInCents })),
      })),
      totalInCents: groups.reduce((sum, group) => sum + group.subtotalInCents + group.deliveryFeeInCents, 0),
    };
  },

  /**
   * Handbook M06: what the first-order offer takes off this basket, for the
   * checkout page. It uses the same rules as the checkout, which decides again.
   */
  async quoteNewBuyer(slug: string, input: { proof?: string; appToken?: string; items: PublicStoreCheckoutItemInput[]; meals: MealLineInput[]; postcode: string | null; phone: string | null }, who: MenuWho = {}) {
    const vendor = await findVendorBySlug(slug);
    const { currency } = await prisma.vendor.findUniqueOrThrow({ where: { id: vendor.id }, select: { currency: true } });
    const email = newBuyerOfferService.readProof(input.proof, vendor.id);
    const appUserId = email ? null : appWelcomeService.readHandoff(input.appToken);
    const none = (reason: string | null) => ({ off: null, reason });
    if (!email && !appUserId) return none(input.proof ? "Your code has run out. Ask for a new one." : null);
    const found = email
      ? await newBuyerOfferService.pickFor({ userId: "", email, phone: input.phone }, vendor.id, currency, { ownHold: true })
      : { pick: await newBuyerOfferService.pickForAccount(appUserId!, vendor.id, currency, { ownHold: true }), reason: null };
    if (!found.pick) return none(found.reason ?? null);
    const kitchen = input.meals.length > 0 ? await loadKitchen(vendor.id) : null;
    const groups = kitchen ? await priceMealBasket(kitchen, input.meals, input.postcode, new Date(), { early: () => earlyFor(vendor.id, who) }) : [];
    const products = input.items.length ? await prisma.product.findMany({ where: { vendorId: vendor.id, isActive: true, id: { in: input.items.map((item) => item.productId) } }, select: { id: true, priceInCents: true } }) : [];
    const lines = input.items.flatMap((item) => products.filter((product) => product.id === item.productId).map((product) => ({ productId: product.id, totalMinor: product.priceInCents * item.quantity })));
    const placed = placeOffer(found.pick, groups.map(mealPart), lines.length ? { cookingDayId: null, lines } : null);
    return placed
      ? { off: { minor: placed.offMinor, label: found.pick.label, currency: found.pick.currency }, reason: null }
      : none(await newBuyerOfferService.whyNot(found.pick));
  },

  async createGuestCheckoutSession(
    slug: string,
    input: PublicStoreCheckoutInput,
  ): Promise<{ checkoutUrl: string; orderNumber: string; checkoutId: string }> {
    const vendor = await findVendorBySlug(slug);
    if (vendor.isTest) throw new AppError("This is a demo store and can't take real orders.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    const publicBaseUrl = process.env.FRONTEND_URL ?? "https://www.culinarytales.app";
    if (input.attemptKey) {
      const earlier = await resumeCheckoutAttempt(input.attemptKey, vendor.id, publicBaseUrl, vendor.storeSlug);
      if (earlier) return earlier;
      if (input.previousAttemptKey) await closeCheckoutAttempt(input.previousAttemptKey, vendor.id);
    }
    await assertNoBreak([vendor.id]);
    if (input.items.some((item) => Number(item.quantity) > 0 && !Number.isInteger(Number(item.quantity)))) throw new AppError("Choose a whole number of each item.", 400);
    const itemsInput = input.items
      .map((item) => ({
        productId: normalizeText(item.productId),
        quantity: Number(item.quantity),
      }))
      .filter((item) => item.productId && Number.isInteger(item.quantity) && item.quantity > 0);

    const mealLines = input.meals ?? [];
    const hasFoodstuff = itemsInput.length > 0;
    if (!hasFoodstuff && mealLines.length === 0) {
      throw new AppError("Your cart is empty", 400);
    }
    const kitchen = mealLines.length > 0 ? await loadKitchen(vendor.id) : null;
    if (mealLines.length > 0 && !kitchen) throw new AppError("This kitchen isn't taking orders right now.", 409, undefined, "KITCHEN_CLOSED");
    // Inside a cooking day's early access window only an app account that follows the store can order.
    const early = () => earlyAccessService.isFollower(input.signedInUserId, vendor.id);
    let mealGroups = kitchen ? await costMealGroups(vendor.id, await priceMealBasket(kitchen, mealLines, normalizeText(input.postcode) || null, new Date(), { early })) : [];
    if (kitchen) assertCourierCountry(kitchen, mealGroups, normalizeText(input.country));
    let mealsTotalAmount = mealGroups.reduce((sum, group) => sum + group.totalInCents, 0);

    const products = await prisma.product.findMany({
      where: {
        vendorId: vendor.id,
        isActive: true,
        id: { in: itemsInput.map((item) => item.productId) },
      },
      select: {
        id: true,
        vendorId: true,
        title: true,
        priceInCents: true,
        costAmount: true,
        costCurrency: true,
        currency: true,
        stock: true,
        weightGrams: true,
        isKit: true,
      },
    });

    if (products.length !== itemsInput.length) {
      throw new AppError("Some products are no longer available", 400);
    }

    const productMap = new Map(products.map((product) => [product.id, product]));
    const currencySet = new Set(products.map((product) => product.currency.toLowerCase()));
    if (kitchen) currencySet.add(kitchen.vendor.currency.toLowerCase());
    if (currencySet.size !== 1) {
      throw new AppError("All products in this checkout must use the same currency", 400);
    }
    const currency = [...currencySet][0];

    const normalizedCountry = normalizeText(input.country);
    if (hasFoodstuff && !normalizedCountry) {
      throw new AppError("Delivery country is required", 400);
    }

    const pricedItems = itemsInput.map((item) => {
      const product = productMap.get(item.productId);
      if (!product) {
        throw new AppError("Some products are no longer available", 400);
      }
      if (product.stock < item.quantity) {
        throw new AppError(`Insufficient stock for "${product.title}"`, 409);
      }
      return {
        productId: product.id,
        vendorId: product.vendorId,
        productTitle: product.title,
        quantity: item.quantity,
        unitAmount: product.priceInCents,
        totalAmount: product.priceInCents * item.quantity,
        costAmount: product.costAmount,
        costCurrency: product.costCurrency ?? product.currency,
        currency: product.currency,
        weightGrams: (product.weightGrams ?? 0) * item.quantity,
        isKit: product.isKit,
        kitParts: undefined as KitPartSnapshot[] | undefined,
      };
    });

    const originalSubtotalAmount = pricedItems.reduce((sum, item) => sum + item.totalAmount, 0);
    const totalWeight = pricedItems.reduce((sum, item) => sum + item.weightGrams, 0);
    if (totalWeight > MAX_VENDOR_WEIGHT_GRAMS) {
      throw new AppError(
        `Order weight exceeds the maximum of ${MAX_VENDOR_WEIGHT_GRAMS / 1000}kg. Please reduce items.`,
        400,
      );
    }

    // Meals use the kitchen's own delivery areas instead.
    const delivery = hasFoodstuff ? await foodstuffDelivery(vendor.id, normalizedCountry, totalWeight, currency) : null;
    const deliveryFeeAmount = delivery?.feeMinor ?? 0;
    const buyer = await ensureGuestBuyer(input);
    const promo = input.promoCode ? await getPublicPromoForVendor(vendor.id, input.promoCode) : null;
    const promoCovers = promo ? coveredProducts(promo.rule) : null;
    const mealOffer = promo?.meals ? placeMealOffer(promo.meals, mealGroups, (minor) => moneyText(minor, currency)) : null;
    if (mealOffer && !mealOffer.placed) throw new AppError(mealOffer.why, 400, null, "PROMO_NOT_APPLICABLE");
    const priced = promo && !promo.meals ? promoDiscount(promo.rule, pricedItems.map((item) => ({ productId: item.productId, amount: item.totalAmount, quantity: item.quantity }))) : null;
    // The minimum is on the whole order, as in the app.
    if (promo?.minOrderAmount && !promo.meals && originalSubtotalAmount < promo.minOrderAmount) {
      throw new AppError(`Spend at least ${moneyText(promo.minOrderAmount, currency)} to use this code`, 400, null, "PROMO_MIN_ORDER");
    }
    if (promo) {
      // Same rule as the app's checkout: an order that never went through gives the code back.
      const previousRedemption = await releaseUnusedRedemption(promo.id, buyer.id);
      if (previousRedemption === "held") {
        throw new AppError(`This code is held for an order you haven't paid for yet. Try again in ${PROMO_HOLD_MINUTES} minutes.`, 400, null, "PROMO_HELD");
      }
      if (previousRedemption === "used") {
        throw new AppError("You have already used this promo code", 400);
      }
    }

    // App welcome offer or loyalty reward (handbook AD07, M15): only when the
    // app opened this page for the same buyer, never with a promo code. Meals come first.
    const appUserId = input.appToken ? appWelcomeService.readHandoff(input.appToken) : null;
    const welcomeGrant = appUserId && appUserId === buyer.id && !promo ? await appWelcomeService.pick(buyer.id, vendor.id, currency) : null;
    // First-order offer (handbook M06): the app's own buyer, or a guest who proved this email with a code.
    const newBuyer = !welcomeGrant && !promo ? await newBuyerFor(vendor.id, currency, input, appUserId === buyer.id ? buyer.id : null, buyer) : null;
    const sellerDiscount = welcomeGrant ?? newBuyer;
    const mealParts = mealGroups.map(mealPart);
    const foodstuffPart: BasketPart | null = hasFoodstuff ? { cookingDayId: null, lines: pricedItems.map((item) => ({ productId: item.productId, totalMinor: item.totalAmount })) } : null;
    const placement = newBuyer ? placeOffer(newBuyer, mealParts, foodstuffPart) : null;
    if ((input.newBuyerProof || input.newBuyerShown) && !welcomeGrant && !promo && !placement) {
      // The buyer was shown a lower price. Say so instead of charging more.
      throw new AppError("The first-order offer doesn't apply to this basket any more. Check your new total before you pay.", 409, undefined, "NEW_BUYER_OFFER_GONE");
    }
    const discountedMeal = placement ? placement.meal : welcomeGrant && mealGroups.length > 0 ? 0 : null;
    let welcomeMealDiscount = 0;
    if (sellerDiscount && discountedMeal !== null) {
      const target = mealGroups[discountedMeal];
      welcomeMealDiscount = placement ? placement.offMinor : discountOn(sellerDiscount.terms, target.subtotalInCents);
      if (welcomeMealDiscount > 0) {
        const [costed] = await costMealGroups(vendor.id, [{ ...target, subtotalInCents: target.subtotalInCents - welcomeMealDiscount }]);
        mealGroups = mealGroups.map((group, index) => (index === discountedMeal ? { ...costed, sellerDiscountInCents: welcomeMealDiscount, sellerDiscountLabel: sellerDiscount.label } : group));
        mealsTotalAmount = mealGroups.reduce((sum, group) => sum + group.totalInCents, 0);
      }
    }
    if (promo && mealOffer?.placed) {
      const { meal, offMinor, delivery } = mealOffer.placed;
      const target = mealGroups[meal];
      const [costed] = await costMealGroups(vendor.id, [delivery ? { ...target, deliveryFeeInCents: 0 } : { ...target, subtotalInCents: target.subtotalInCents - offMinor }]);
      mealGroups = mealGroups.map((group, index) => (index === meal ? { ...costed, ...(delivery ? {} : { sellerDiscountInCents: offMinor, sellerDiscountLabel: `Offer ${promo.promo.code}` }) } : group));
      mealsTotalAmount = mealGroups.reduce((sum, group) => sum + group.totalInCents, 0);
    }
    const welcomeFoodDiscount = welcomeMealDiscount > 0 || !hasFoodstuff ? 0 : placement ? placement.offMinor : welcomeGrant ? discountOn(welcomeGrant.terms, originalSubtotalAmount) : 0;
    /** The foodstuffs the seller's discount comes off. Only a first-order offer can cover part of a basket. */
    const sellerCovers = (productId: string) => !newBuyer || newBuyer.productIds.length === 0 || newBuyer.productIds.includes(productId);
    const sellerCoveredSubtotal = pricedItems.filter((item) => sellerCovers(item.productId)).reduce((sum, item) => sum + item.totalAmount, 0);

    const discountAmount = priced ? priced.off : welcomeFoodDiscount;
    const subtotalAmount = Math.max(0, originalSubtotalAmount - discountAmount);
    const commission = await resolveVendorCommission(vendor.id, subtotalAmount);
    const platformFeeAmount = calcPlatformFee(subtotalAmount, commission.platformFeeBps);
    const totalAmount = subtotalAmount + deliveryFeeAmount;
    const vendorEarningsAmount = totalAmount - platformFeeAmount;
    const checkoutTotalAmount = totalAmount + mealsTotalAmount;
    if ((hasFoodstuff && totalAmount <= 0) || checkoutTotalAmount <= 0) {
      throw new AppError("The checkout total must be greater than zero", 400);
    }
    const deliveryAddress = [normalizeText(input.streetAddress), normalizeText(input.city), normalizeText(input.postcode), normalizedCountry]
      .filter(Boolean)
      .join(", ");

    let remainingDiscount = discountAmount;
    const discountedLineItems = pricedItems.map((item, index) => {
      const eligibleItem = (productId: string) => (promo ? !promoCovers || promoCovers.has(productId) : welcomeFoodDiscount > 0 && sellerCovers(productId));
      const eligible = eligibleItem(item.productId);
      const laterEligible = pricedItems.slice(index + 1).some((entry) => eligibleItem(entry.productId));
      const itemDiscount = eligible
        ? Math.min(
            item.totalAmount,
            laterEligible
              ? Math.round((discountAmount * item.totalAmount) / Math.max(1, priced?.coveredAmount ?? sellerCoveredSubtotal))
              : remainingDiscount,
          )
        : 0;
      remainingDiscount = Math.max(0, remainingDiscount - itemDiscount);
      return { ...item, checkoutAmount: Math.max(0, item.totalAmount - itemDiscount), itemDiscount };
    });

    await assertGiftsOn(input.gift);
    const saveSellerEmailOptIn = input.sellerEmailOptIn === true && await launchSettingsService.isOn("SELLER_EMAIL_PERMISSION");
    const agreedWhatsApp = input.sellerWhatsAppOptIn === true && !vendor.isTest && await whatsAppOn();
    const whatsAppTo = agreedWhatsApp ? whatsAppNumber(input.phone, resolveMarketCode(input.country || vendor.country)) : null;
    if (agreedWhatsApp && !whatsAppTo) throw new AppError("Add your country code to your phone number, like +44, to get WhatsApp messages. Or untick WhatsApp.", 400, undefined, "WHATSAPP_NUMBER");
    const savePermissions = async (tx: Prisma.TransactionClient, orderId: string) => {
      const base = { vendorId: vendor.id, userId: buyer.id, orderId, storeName: vendor.storeName };
      if (saveSellerEmailOptIn) await sellerPermissionService.grantAtCheckout(tx, base);
      if (whatsAppTo) await sellerPermissionService.grantAtCheckout(tx, { ...base, channel: "WHATSAPP", destination: whatsAppTo });
    };

    /** Counts the code once for this buyer, against the order it came off. */
    const redeem = async (tx: Prisma.TransactionClient, orderId: string, off: number): Promise<void> => {
      if (!promo) return;
      const updated = await tx.promoCode.updateMany({
        where: { id: promo.id, vendorId: vendor.id, isActive: true, ...(promo.maxUses ? { usedCount: { lt: promo.maxUses } } : {}) },
        data: { usedCount: { increment: 1 } },
      });
      if (updated.count !== 1) throw new AppError("Promo no longer available", 409);
      await tx.promoRedemption.create({ data: { promoCodeId: promo.id, buyerId: buyer.id, orderId, discountAmount: off } });
    };

    const place = () => prisma.$transaction(async (tx) => {
      for (const item of pricedItems) {
        const taken = await takeStock(tx, item, { id: buyer.id, type: "user" }, { vendorId: vendor.id });
        if (!taken.ok) {
          throw new AppError(`Insufficient stock for "${item.productTitle}"`, 409);
        }
        item.kitParts = taken.kitParts;
      }

      const checkout = await tx.checkout.create({
        data: {
          buyerId: buyer.id,
          totalAmount: checkoutTotalAmount,
          currency,
          status: "PENDING",
          attemptKey: input.attemptKey ?? null,
          shareSource: shareForStore(input.share, [vendor.storeSlug]),
          metadata: {
            source: "public_store",
            storeSlug: vendor.storeSlug,
            buyerEmail: buyer.email,
            buyerPhone: normalizeText(input.phone),
            deliveryAddress,
            deliveryCountry: normalizedCountry,
            originalSubtotalAmount,
            discountAmount,
            promoCode: promo?.promo.code ?? null,
            appWelcomeDiscount: welcomeMealDiscount + welcomeFoodDiscount,
            sellerDiscountSource: welcomeMealDiscount + welcomeFoodDiscount > 0 ? sellerDiscount?.source ?? null : null,
            placedInApp: Boolean(appUserId && appUserId === buyer.id),
            sellerPlanId: commission.sellerPlanId,
            sellerPlanSlug: commission.sellerPlanSlug,
            commissionTierId: commission.commissionTierId,
            commissionBps: commission.platformFeeBps,
            withdrawalFeeBps: commission.withdrawalFeeBps,
          } as Prisma.InputJsonValue,
        },
        select: { id: true },
      });

      await saveGift(tx, checkout.id, input.gift);

      const mealOrders = kitchen
        ? await createMealOrders(tx, { kitchen, groups: mealGroups, checkoutId: checkout.id, buyer, currency, deliveryAddress })
        : [];
      if (sellerDiscount && welcomeMealDiscount > 0 && discountedMeal !== null) await holdSellerDiscount(tx, sellerDiscount, mealOrders[discountedMeal].id, welcomeMealDiscount, true);
      if (mealOffer?.placed) await redeem(tx, mealOrders[mealOffer.placed.meal].id, mealOffer.placed.offMinor);
      const { giftCardCode } = input;
      if (giftCardCode) await holdGiftCard(tx, { code: giftCardCode, checkoutId: checkout.id });
      if (!hasFoodstuff) {
        await savePermissions(tx, mealOrders[0].id);
        return { checkoutId: checkout.id, orderIds: mealOrders.map((entry) => entry.id), orderNumber: mealOrders[0].orderNumber };
      }

      const orderNumber = `Eki-${crypto.randomBytes(3).toString("hex").slice(0, 5).toUpperCase()}`;
      const order = await tx.order.create({
        data: {
          checkoutId: checkout.id,
          buyerId: buyer.id,
          vendorId: vendor.id,
          orderNumber,
          status: "PENDING",
          subtotalAmount,
          deliveryFeeAmount,
          platformFeeAmount,
          vendorEarnings: vendorEarningsAmount,
          sellerPlanId: commission.sellerPlanId,
          sellerPlanSlug: commission.sellerPlanSlug,
          commissionTierId: commission.commissionTierId,
          commissionBps: commission.platformFeeBps,
          withdrawalFeeBps: commission.withdrawalFeeBps,
          totalAmount,
          sellerDiscountAmount: welcomeFoodDiscount,
          sellerDiscountLabel: welcomeFoodDiscount > 0 ? sellerDiscount?.label ?? null : null,
          currency,
          deliveryZoneId: delivery?.zone.id,
          deliveryAddress,
          guestLinkPending: buyer.guestLinkPending,
        },
        select: { id: true, orderNumber: true },
      });

      await tx.orderItem.createMany({
        data: pricedItems.map((item) => ({
          orderId: order.id,
          productId: item.productId,
          vendorId: vendor.id,
          quantity: item.quantity,
          unitAmount: item.unitAmount,
          totalAmount: item.totalAmount,
          costAmount: item.costAmount,
          costCurrency: item.costCurrency,
          currency: item.currency,
          productTitle: item.productTitle,
          kitParts: item.kitParts as Prisma.InputJsonValue | undefined,
        })),
      });

      await tx.payment.create({
        data: {
          orderId: order.id,
          amount: totalAmount,
          platformFeeAmount,
          vendorEarningsAmount,
          sellerPlanId: commission.sellerPlanId,
          sellerPlanSlug: commission.sellerPlanSlug,
          commissionTierId: commission.commissionTierId,
          commissionBps: commission.platformFeeBps,
          withdrawalFeeBps: commission.withdrawalFeeBps,
          currency,
          status: "PENDING",
          provider: "stripe",
        },
      });

      if (promo && discountAmount > 0) await redeem(tx, order.id, discountAmount);

      if (sellerDiscount && welcomeFoodDiscount > 0) await holdSellerDiscount(tx, sellerDiscount, order.id, welcomeFoodDiscount, mealGroups.length > 0);
      await savePermissions(tx, order.id);

      return { checkoutId: checkout.id, orderIds: [order.id, ...mealOrders.map((entry) => entry.id)], orderNumber: order.orderNumber };
    }, { isolationLevel: "Serializable" });
    const placeOnce = async (attempt: number): Promise<Awaited<ReturnType<typeof place>> | CheckoutSessionResult> => {
      try {
        return await inTurn(`order:${vendor.id}`, place);
      } catch (error) {
        // Two taps at once: the database let one through. The other gets its payment page.
        const beaten = lostRace(error) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002");
        const earlier = beaten && input.attemptKey ? await resumeCheckoutAttempt(input.attemptKey, vendor.id, publicBaseUrl, vendor.storeSlug) : null;
        if (earlier) return earlier;
        // Two different buyers for the same day or stock: look again at what is left.
        if (beaten && attempt < 12) {
          await waitAfterLostRace(attempt);
          return placeOnce(attempt + 1);
        }
        if (beaten) throw new AppError("Lots of people are ordering right now. Please try again.", 409, undefined, "TRY_AGAIN");
        throw error;
      }
    };
    const placed = await placeOnce(0);
    if ("checkoutUrl" in placed) return placed;
    const { checkoutId, orderNumber } = placed;
    const orderIds = placed.orderIds.join(",");

    void dispatchNotificationsAfterCommit();

    const { share, paidUrl } = input.giftCardCode ? await settleWithGiftCard({ checkoutId, totalInCents: checkoutTotalAmount, base: publicBaseUrl, storeSlug: vendor.storeSlug }) : { share: 0, paidUrl: null };
    if (paidUrl) return { checkoutUrl: paidUrl, orderNumber, checkoutId };

    let session;
    try {
      session = await stripe.checkout.sessions.create({
        mode: "payment",
        // The places are held for 30 minutes, so the payment page closes with them.
        ...(mealGroups.length > 0 ? { expires_at: Math.floor(Date.now() / 1000) + 31 * 60 } : {}),
        customer_email: buyer.email,
        success_url: `${publicBaseUrl}/store/${vendor.storeSlug}/confirmed?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${publicBaseUrl}/store/${vendor.storeSlug}/checkout?cancelled=true`,
        metadata: {
          kind: "public_store_checkout",
          checkoutId,
          buyerId: buyer.id,
          orderIds,
          vendorIds: vendor.id,
          orderNumber,
          storeSlug: vendor.storeSlug,
          walletDeduction: "0",
          promoCode: promo?.promo.code ?? "",
          discountAmount: String(discountAmount),
        },
        payment_intent_data: {
          metadata: {
            kind: "public_store_checkout",
            checkoutId,
            buyerId: buyer.id,
            orderIds,
            vendorIds: vendor.id,
            orderNumber,
            storeSlug: vendor.storeSlug,
            walletDeduction: "0",
            promoCode: promo?.promo.code ?? "",
            discountAmount: String(discountAmount),
          },
        },
        line_items: share > 0 ? [remainderLine({ storeName: vendor.storeName, currency, amountInCents: checkoutTotalAmount - share, share })] : [
          ...discountedLineItems.filter((item) => item.checkoutAmount > 0).map((item) => ({
            quantity: 1,
            price_data: {
              currency,
              unit_amount: item.checkoutAmount,
              product_data: {
                name: `${item.productTitle} x ${item.quantity}`,
                metadata: { productId: item.productId, promoDiscount: String(item.itemDiscount) },
              },
            },
          })),
          ...(deliveryFeeAmount > 0
            ? [{
                quantity: 1,
                price_data: {
                  currency,
                  unit_amount: deliveryFeeAmount,
                  product_data: {
                    name: "Delivery",
                    description: normalizedCountry,
                  },
                },
              }]
            : []),
          ...mealGroups.flatMap((group) => [
            ...mealLineCharges(group).map((charge, index) => ({ line: group.lines[index], charge })).filter((entry) => entry.charge > 0).map(({ line, charge }) => ({
              quantity: 1,
              price_data: {
                currency,
                unit_amount: charge,
                product_data: { name: `${mealLineTitle(line)} x ${line.quantity}`.slice(0, 250), description: mealGroupWhen(group), metadata: { productId: line.productId } },
              },
            })),
            ...(group.deliveryFeeInCents > 0
              ? [{ quantity: 1, price_data: { currency, unit_amount: group.deliveryFeeInCents, product_data: { name: group.point ? `Collection point fee: ${group.point.name}` : group.fulfilment === "COURIER" ? "Delivery by courier" : "Local delivery", description: mealGroupWhen(group) } } }]
              : []),
          ]),
        ],
      }, { idempotencyKey: `web-checkout-${checkoutId}` });

      if (!session.url) {
        throw new AppError("Could not create checkout session", 502);
      }
      await prisma.checkout.update({ where: { id: checkoutId }, data: { stripeSessionId: session.id } });
    } catch (stripeError) {
      // No payment page, so give the stock back now instead of holding it for 30 minutes.
      if (session?.id) await stripe.checkout.sessions.expire(session.id).catch(() => undefined);
      await releaseUnpaidCheckout(checkoutId).catch((error: unknown) => {
        logger.error("Could not release a checkout with no payment page", { checkoutId, errorMessage: String(error) });
      });
      const stripeErr = stripeError as { type?: string; code?: string; message?: string; statusCode?: number };
      logger.error("Stripe checkout session creation failed", {
        storeSlug: slug,
        checkoutId,
        errorMessage: stripeErr.message ?? String(stripeError),
        stripeType: stripeErr.type,
        stripeCode: stripeErr.code,
      });
      if (stripeErr.type === "StripeCardError") {
        throw new AppError(CARD_DECLINED_MESSAGE, 400, undefined, "CARD_DECLINED");
      }
      // Stripe's own words can name accounts and keys. They stay in the log.
      throw new AppError("We couldn't open the payment page. You haven't been charged. Please try again in a few minutes.", 502, undefined, "PAYMENT_PAGE_UNAVAILABLE");
    }

    return {
      checkoutUrl: session!.url,
      orderNumber,
      checkoutId,
    };
  },

  /** For the private tracking page. The id comes from a signed link, never from the address bar. */
  async getStoreOrderById(orderId: string): Promise<{ store: PublicStore; order: PublicStoreTrackedOrder; ended: "cancelled" | "refunded" | null; dateChange: OpenDateChange | null }> {
    const found = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, orderNumber: true, vendorId: true, status: true, fulfilment: true } });
    const vendor = found?.vendorId ? await prisma.vendor.findUnique({ where: { id: found.vendorId }, select: { storeSlug: true } }) : null;
    if (!found || !vendor) throw new AppError("Order not found", 404);
    const [store, record] = await Promise.all([this.getStoreBySlug(vendor.storeSlug), findVendorBySlug(vendor.storeSlug)]);
    const ended = found.status === "REFUNDED" ? "refunded" : found.status === "CANCELLED" || found.status === "FAILED" ? "cancelled" : null;
    return { store, order: { ...(await findTrackedOrderByNumber(record, found.orderNumber)), giftCardPaid: moneyFromCents(await giftCardPaidOn(found.id)) }, ended, dateChange: ended ? null : await openChangeFor(found) };
  },

  /** Every order paid for on one payment page. A basket with two cooking days makes two orders. */
  async getStoreOrdersByCheckoutSession(slug: string, sessionId: string): Promise<{ paid: boolean; orders: PlacedOrder[]; returnPath: string | null }> {
    const vendor = await findVendorBySlug(slug);
    const byGiftCard = readGiftCardPaid(sessionId);
    const giftPaid = byGiftCard ? await prisma.checkout.findUnique({ where: { id: byGiftCard }, select: { status: true, orders: { orderBy: { id: "asc" }, take: 1, select: { orderNumber: true } } } }) : null;
    if (sessionId.startsWith("gift_") && !giftPaid) throw new AppError("Order not found", 404);
    const session = giftPaid
      ? { metadata: { orderNumber: giftPaid.orders[0]?.orderNumber }, payment_status: giftPaid.status === "SUCCEEDED" ? "paid" : "unpaid" }
      : await stripe.checkout.sessions.retrieve(sessionId);
    const orderNumber = session.metadata?.orderNumber;
    if (!orderNumber) {
      throw new AppError("Order not found", 404);
    }
    const row = await prisma.order.findUnique({ where: { orderNumber }, select: { checkoutId: true, vendorId: true, checkout: { select: { metadata: true } } } });
    if (!row) throw new AppError("Order not found", 404);
    const all = row.checkoutId ? await prisma.order.findMany({ where: { checkoutId: row.checkoutId }, select: { orderNumber: true, vendorId: true, togetherId: true }, orderBy: [{ fulfilOn: "asc" }, { fulfilFrom: "asc" }] }) : [];
    // Two kitchens cooking together share one payment, so the page shows both orders. Any other page shows this store's only.
    const shared = all.some((order) => order.togetherId !== null) && all.some((order) => order.vendorId === vendor.id);
    if (!shared && row.vendorId !== vendor.id) throw new AppError("Order not found", 404);
    const shown = [{ orderNumber, vendorId: row.vendorId }, ...all.filter((order) => order.orderNumber !== orderNumber && (shared || order.vendorId === vendor.id))];
    const makers = shared ? await prisma.vendor.findMany({ where: { id: { in: shown.flatMap((order) => order.vendorId ?? []) } } }) : [];
    const orders = await Promise.all(shown.map(async (order) => {
      const maker = makers.find((entry) => entry.id === order.vendorId);
      const tracked = await findTrackedOrderByNumber(maker ?? vendor, order.orderNumber);
      return { ...tracked, trackPath: orderTrackPath(tracked.id), madeBy: maker?.storeName ?? null };
    }));
    const meta = row.checkout?.metadata as { returnPath?: unknown } | null | undefined;
    return { paid: session.payment_status === "paid", orders, returnPath: typeof meta?.returnPath === "string" && /^\/[a-z]/.test(meta.returnPath) ? meta.returnPath : null };
  },

  async recordEvent(slug: string, input: TrackPublicStoreEventInput, viewerId?: string): Promise<PublicStoreAnalyticsSummary> {
    const vendor = await findVendorBySlug(slug);
    // A public store view is anonymous telemetry, but a `share` event is a
    // vendor action used to stop the R10 reminder. Never let a visitor
    // suppress another vendor's reminder by posting to the public endpoint.
    if (input.event === "share" && (!viewerId || viewerId !== vendor.userId)) {
      throw new AppError("Only the store owner can record a store share", viewerId ? 403 : 401);
    }
    const source = normalizeSource(input.source);

    await prisma.auditLog.create({
      data: {
        actorId: vendor.id,
        action: `public_store.${input.event}`,
        entityType: "PUBLIC_STORE_EVENT",
        entityId: vendor.storeSlug,
        metadata: {
          source,
          productId: input.productId,
          productName: input.productName,
          quantity: input.quantity,
          orderTotal: input.orderTotal,
          orderIds: input.orderIds,
          items: input.items,
          viewerId: viewerId ?? null,
        } as Prisma.InputJsonValue,
      },
    });

    // The public storefront's "open" beacon is the only store-view signal in the
    // platform: client-reported, one per page open (NOT unique visitors).
    if (input.event === "open") {
      // Handoff V-07 "store.link.first.visit" — counted BEFORE emit() below,
      // since emit() doesn't await its own DB write (see that function's
      // doc comment for why counting after would race it).
      const priorViewCount = await prisma.event.count({ where: { name: "store_viewed", entityType: "Vendor", entityId: vendor.id } });
      void vendorMilestoneNotificationsService.maybeSendFirstVisit(vendor.id, priorViewCount);

      eventsService.emit({
        name: EVENT_NAMES.store_viewed, actorType: viewerId ? "user" : "anonymous", actorId: viewerId ?? null,
        entityType: "Vendor", entityId: vendor.id, source, payload: { storeSlug: vendor.storeSlug, clientReported: true },
      });
    }

    // Notification Orchestration Spec v2, R10: the vendor's own share
    // action (see app/(vendor)/share-store-link.tsx), distinct from
    // "open" above — that fires for ANY visitor, not specifically because
    // the vendor shared the link. This is STORE_SHARE_REMINDER's real
    // stop condition (automation.detectors.ts detectStoreShareReminder),
    // replacing the previous "store_viewed" approximation.
    if (input.event === "share") {
      eventsService.emit({
        name: EVENT_NAMES.store_shared, actorType: "user", actorId: viewerId ?? vendor.id,
        entityType: "Vendor", entityId: vendor.id, source, payload: { storeSlug: vendor.storeSlug, clientReported: true },
      });
      void recordNotificationTaskCompletion({
        userId: viewerId!, ruleId: "R09_PUBLICATION_CONFIRMED", entityType: "Vendor", entityId: vendor.id,
      }).catch((error) => logger.warn("Notification task completion attribution failed", { ruleId: "R09_PUBLICATION_CONFIRMED", vendorId: vendor.id, error: String(error) }));
    }

    return this.getAnalyticsSummaryForVendor(vendor.id, vendor.storeSlug);
  },

  async getAnalyticsSummaryForVendor(vendorId: string, storeSlug: string): Promise<PublicStoreAnalyticsSummary> {
    const events = await listStoreEvents(vendorId, storeSlug);
    return buildSummary(storeSlug, events);
  },

  async getDetailedAnalyticsForUser(userId: string, requestedStoreSlug?: string): Promise<PublicStoreAnalyticsDetail> {
    const vendor = await findVendorByUserId(userId);
    if (
      requestedStoreSlug &&
      normalizeStoreSlugKey(requestedStoreSlug) !== normalizeStoreSlugKey(vendor.storeSlug)
    ) {
      throw new AppError("Store not found", 404);
    }

    const events = await listStoreEvents(vendor.id, vendor.storeSlug);

    const summary = buildSummary(vendor.storeSlug, events);
    const weekCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const weeklyEvents = events.filter((event) => event.occurredAt.getTime() >= weekCutoff);
    const weeklyOpens = weeklyEvents.filter((event) => event.event === "open").length;
    const weeklyOrders = weeklyEvents.filter((event) => event.event === "place_order").length;

    const trackedOrderIds = new Set(
      events
        .filter((event) => event.event === "place_order")
        .flatMap((event) => event.orderIds ?? [])
        .filter(Boolean),
    );

    const publicStoreOrders = await listTrackedOrdersForVendor(vendor, [...trackedOrderIds]);

    const totalRevenue = publicStoreOrders.reduce((sum, order) => sum + order.total, 0);
    const pendingRevenue = publicStoreOrders
      .filter((order) => order.status !== "delivered")
      .reduce((sum, order) => sum + order.total, 0);
    const completedOrders = publicStoreOrders.filter((order) => order.status === "delivered").length;

    const ordersByBuyer = new Map<string, PublicStoreTrackedOrder[]>();
    for (const order of publicStoreOrders) {
      const key = order.contact.email.trim().toLowerCase() || order.id;
      const existing = ordersByBuyer.get(key) ?? [];
      existing.push(order);
      ordersByBuyer.set(key, existing);
    }

    let repeatRevenue = 0;
    for (const buyerOrders of ordersByBuyer.values()) {
      buyerOrders
        .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
        .slice(1)
        .forEach((order) => {
          repeatRevenue += order.total;
        });
    }

    const productMap = new Map<string, { productId: string; name: string; cartAdds: number; unitsSold: number; revenue: number }>();

    for (const event of events) {
      if (event.event === "add_to_cart" && event.productId) {
        const current = productMap.get(event.productId) ?? {
          productId: event.productId,
          name: event.productName ?? "Product",
          cartAdds: 0,
          unitsSold: 0,
          revenue: 0,
        };
        current.cartAdds += event.quantity ?? 1;
        productMap.set(event.productId, current);
      }

      if (event.event === "place_order" && Array.isArray(event.items)) {
        for (const item of event.items) {
          const current = productMap.get(item.productId) ?? {
            productId: item.productId,
            name: item.name,
            cartAdds: 0,
            unitsSold: 0,
            revenue: 0,
          };
          current.unitsSold += item.quantity;
          current.revenue += item.price * item.quantity;
          productMap.set(item.productId, current);
        }
      }
    }

    for (const order of publicStoreOrders) {
      for (const item of order.items) {
        const current = productMap.get(item.productId) ?? {
          productId: item.productId,
          name: item.name,
          cartAdds: 0,
          unitsSold: 0,
          revenue: 0,
        };
        current.unitsSold += item.quantity;
        current.revenue += item.price * item.quantity;
        productMap.set(item.productId, current);
      }
    }

    const topProducts = Array.from(productMap.values())
      .sort((left, right) => right.unitsSold - left.unitsSold || right.revenue - left.revenue || right.cartAdds - left.cartAdds)
      .slice(0, 6);

    const sourcePerformance = SOURCE_KEYS.filter((source) => {
      const clicks = summary.sourceBreakdown[source] ?? 0;
      const ordersPlaced = summary.sourceOrders[source] ?? 0;
      const revenue = summary.sourceRevenue[source] ?? 0;
      return clicks > 0 || ordersPlaced > 0 || revenue > 0 || source === "direct";
    }).map((source) => ({
      source,
      label: sourceLabel(source),
      clicks: summary.sourceBreakdown[source] ?? 0,
      orders: summary.sourceOrders[source] ?? 0,
      revenue: summary.sourceRevenue[source] ?? 0,
    }));

    return {
      ...summary,
      weeklyOpens,
      weeklyOrders,
      conversionRate: summary.opens > 0 ? (summary.ordersPlaced / summary.opens) * 100 : 0,
      totalRevenue,
      pendingRevenue,
      completedOrders,
      repeatRevenue,
      sourcePerformance,
      topProducts,
    };
  },

  async requestGuestOrderLookupCode(slug: string, email: string): Promise<void> {
    const vendor = await findVendorBySlug(slug);
    const normalizedEmail = email.trim().toLowerCase();
    // Counted before looking, so the answer never shows whether this email has orders.
    await allowCode("order-lookup", normalizedEmail);

    const existingOrder = await prisma.order.findFirst({
      where: {
        vendorId: vendor.id,
        status: { in: [...TRACKABLE_ORDER_STATUSES] },
        buyer: {
          email: normalizedEmail,
        },
      },
      select: { id: true },
    });

    if (!existingOrder) {
      return;
    }

    await otpService.sendOtp(normalizedEmail, "guest_order_lookup");
  },

  async requestGuestOrderLookupCodeByEmail(email: string): Promise<boolean> {
    const normalizedEmail = normalizeEmail(email);
    await allowCode("order-lookup", normalizedEmail);
    const existingOrder = await prisma.order.findFirst({
      where: {
        vendorId: { not: null },
        status: { in: [...TRACKABLE_ORDER_STATUSES] },
        buyer: { email: normalizedEmail },
      },
      select: { id: true },
    });
    if (!existingOrder) return false;
    await otpService.sendOtp(normalizedEmail, "guest_order_lookup");
    return true;
  },

  async verifyGuestOrderLookup(slug: string, email: string, code: string): Promise<PublicStoreTrackedOrder[]> {
    const vendor = await findVendorBySlug(slug);
    const normalizedEmail = email.trim().toLowerCase();

    await otpService.verifyOtp(normalizedEmail, code, "guest_order_lookup");
    return withTrackLinks(await listPublicStoreOrdersForContact(vendor, normalizedEmail));
  },

  async verifyGuestOrderLookupByEmail(email: string, code: string): Promise<PublicStoreTrackedOrder[]> {
    const normalizedEmail = normalizeEmail(email);
    await otpService.verifyOtp(normalizedEmail, code, "guest_order_lookup");
    return withTrackLinks(await listPublicStoreOrdersForEmail(normalizedEmail));
  },
};
