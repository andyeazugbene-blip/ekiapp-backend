import { logger } from "../../lib/logger";
import { notificationsService } from "../notifications/notifications.service";
import { deriveVendorSubscriptionState } from "./vendor-subscription-state";
import { Prisma } from "@prisma/client";
import type {
  CommissionTier,
  SellerPlan,
  SubscriptionPlan,
  VendorSubscription,
} from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { closeCheckout, couponFor } from "./membership-coupons";
import { couponMonths, waitingOffer } from "./membership-offer-rules";
import { LIVE_LISTING, runningTrial } from "./membership-rules";
import type Stripe from "stripe";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { resolveSalesCommissionPolicy } from "./subscription-plan-utils";
import {
  DEFAULT_PLAN_CONFIGS,
  DEFAULT_SELLER_PLAN_CONFIGS,
  PLAN_LIMITS,
} from "./subscriptions.types";
import type {
  ActivateSubscriptionInput,
  AssignVendorPlanInput,
  CommissionTierInput,
  SubscriptionPlanConfigInput,
} from "./subscriptions.types";

type SellerPlanWithTiers = SellerPlan & { commissionTiers: CommissionTier[] };
type VendorSubscriptionWithPlan = VendorSubscription & {
  sellerPlan: SellerPlanWithTiers | null;
};

function percentFromBps(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}%`;
}

function legacyPlanForSlug(slug: string): SubscriptionPlan {
  if (slug === "growth") return "GROWTH";
  if (slug === "pro") return "PRO";
  return "FREE";
}

// Only fields that actually exist on the legacy SubscriptionPlanConfig
// model (see schema.prisma) — DEFAULT_PLAN_CONFIGS carries the richer
// SellerPlan shape (maxCoupons, maxBundles, customerDatabase, etc.), which
// this older, narrower table never had. Passing the full object straight
// through throws a Prisma "Unknown argument" validation error the moment
// this runs against an actually-empty table (a fresh database), since the
// existingLegacyPlans === 0 guard below only skips it once rows exist.
export function stripLegacyConfig(plan: (typeof DEFAULT_PLAN_CONFIGS)[SubscriptionPlan]) {
  return {
    plan: plan.plan ?? legacyPlanForSlug(plan.slug),
    slug: plan.slug,
    name: plan.name,
    description: plan.description,
    monthlyPriceCents: plan.monthlyPriceCents,
    platformFeeBps: plan.defaultPlatformFeeBps,
    currency: plan.currency,
    maxProducts: plan.maxProducts,
    maxImagesPerProduct: plan.maxImagesPerProduct,
    maxOrders: plan.maxOrders,
    analytics: plan.analytics,
    prioritySupport: plan.prioritySupport,
    flashSales: plan.flashSales,
    bundles: plan.bundles,
    discounts: plan.discounts,
    marketingTools: plan.marketingTools,
    canReceiveOrders: plan.canReceiveOrders,
    isActive: plan.isActive,
    displayOrder: plan.displayOrder,
  };
}

function sellerPlanData(input: SubscriptionPlanConfigInput) {
  return {
    slug: input.slug,
    name: input.name,
    description: input.description ?? null,
    legacyPlan: input.plan ?? null,
    monthlyPriceCents: input.monthlyPriceCents,
    currency: input.currency,
    stripePriceId: input.stripePriceId ?? null,
    stripeProductId: input.stripeProductId ?? null,
    defaultPlatformFeeBps: input.defaultPlatformFeeBps,
    withdrawalFeeBps: input.withdrawalFeeBps,
    maxProducts: input.maxProducts,
    maxImagesPerProduct: input.maxImagesPerProduct,
    maxOrders: input.maxOrders ?? null,
    maxCoupons: input.maxCoupons ?? null,
    maxBundles: input.maxBundles ?? null,
    analytics: input.analytics,
    prioritySupport: input.prioritySupport,
    flashSales: input.flashSales,
    bundles: input.bundles,
    discounts: input.discounts,
    marketingTools: input.marketingTools,
    customerDatabase: input.customerDatabase ?? false,
    repeatBuyerMarketing: input.repeatBuyerMarketing ?? false,
    professionalStorefront: input.professionalStorefront ?? false,
    orderManagement: input.orderManagement ?? true,
    storeLinkSharing: input.storeLinkSharing ?? false,
    canReceiveOrders: input.canReceiveOrders,
    isActive: input.isActive,
    isDefault: input.isDefault,
    displayOrder: input.displayOrder,
    deletedAt: input.isActive ? null : undefined,
  };
}

function sortTiers(tiers: CommissionTier[]): CommissionTier[] {
  return [...tiers].sort((a, b) => a.displayOrder - b.displayOrder || a.minSubtotalCents - b.minSubtotalCents);
}

function formatTier(tier: CommissionTier) {
  return {
    id: tier.id,
    label: tier.label,
    minSubtotalCents: tier.minSubtotalCents,
    maxSubtotalCents: tier.maxSubtotalCents,
    platformFeeBps: tier.platformFeeBps,
    platformFeePercent: percentFromBps(tier.platformFeeBps),
    isActive: tier.isActive,
    displayOrder: tier.displayOrder,
  };
}

/** The sales fee really charged on this plan: nothing, unless an admin has switched sales commission on. */
async function chargedFee(plan: SellerPlanWithTiers) {
  const on = await resolveSalesCommissionPolicy();
  const tier = sortTiers(plan.commissionTiers).find((entry) => entry.isActive);
  const platformFeeBps = on ? tier?.platformFeeBps ?? plan.defaultPlatformFeeBps : 0;
  return { platformFeeBps, platformFeePercent: percentFromBps(platformFeeBps) };
}

function formatPlanResponse(plan: SellerPlanWithTiers) {
  const activeTiers = sortTiers(plan.commissionTiers).filter((tier) => tier.isActive);
  const firstTier = activeTiers[0];
  const platformFeeBps = firstTier?.platformFeeBps ?? plan.defaultPlatformFeeBps;

  return {
    id: plan.id,
    plan: plan.legacyPlan ?? legacyPlanForSlug(plan.slug),
    legacyPlan: plan.legacyPlan,
    slug: plan.slug,
    name: plan.name,
    description: plan.description,
    monthlyPriceCents: plan.monthlyPriceCents,
    price: plan.monthlyPriceCents / 100,
    platformFeeBps,
    defaultPlatformFeeBps: plan.defaultPlatformFeeBps,
    platformFeePercent: percentFromBps(platformFeeBps),
    withdrawalFeeBps: plan.withdrawalFeeBps,
    withdrawalFeePercent: percentFromBps(plan.withdrawalFeeBps),
    currency: plan.currency,
    stripePriceId: plan.stripePriceId,
    stripeProductId: plan.stripeProductId,
    maxProducts: plan.maxProducts,
    maxImagesPerProduct: plan.maxImagesPerProduct,
    maxOrders: plan.maxOrders,
    maxCoupons: (plan as any).maxCoupons ?? null,
    maxBundles: (plan as any).maxBundles ?? null,
    analytics: plan.analytics,
    prioritySupport: plan.prioritySupport,
    flashSales: plan.flashSales,
    bundles: plan.bundles,
    discounts: plan.discounts,
    marketingTools: plan.marketingTools,
    customerDatabase: (plan as any).customerDatabase ?? false,
    repeatBuyerMarketing: (plan as any).repeatBuyerMarketing ?? false,
    professionalStorefront: (plan as any).professionalStorefront ?? false,
    orderManagement: (plan as any).orderManagement ?? true,
    storeLinkSharing: (plan as any).storeLinkSharing ?? false,
    canReceiveOrders: plan.canReceiveOrders,
    isActive: plan.isActive,
    isDefault: plan.isDefault,
    deletedAt: plan.deletedAt,
    displayOrder: plan.displayOrder,
    commissionTiers: sortTiers(plan.commissionTiers).map(formatTier),
  };
}

function formatSubscriptionResponse(subscription: VendorSubscriptionWithPlan) {
  const plan = subscription.sellerPlan;
  return {
    id: subscription.id,
    vendorId: subscription.vendorId,
    plan: subscription.plan,
    sellerPlanId: subscription.sellerPlanId,
    planId: plan?.id ?? subscription.plan,
    planName: plan?.name ?? subscription.plan,
    slug: plan?.slug ?? subscription.plan.toLowerCase(),
    status: subscription.status,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    cancelledAt: subscription.cancelledAt,
    trialStartedAt: subscription.trialStartedAt,
    trialEndsAt: subscription.trialEndsAt,
    ...(() => {
      const st = deriveVendorSubscriptionState(subscription);
      return { lifecycle: st.lifecycle, inTrial: st.inTrial, trialDaysRemaining: st.trialDaysRemaining, billingStarted: st.billingStarted };
    })(),
    stripeSubscriptionId: subscription.stripeSubscriptionId,
    stripeCustomerId: subscription.stripeCustomerId,
    platformFeeBps: plan?.defaultPlatformFeeBps,
    platformFeePercent: plan ? percentFromBps(plan.defaultPlatformFeeBps) : undefined,
    withdrawalFeeBps: plan?.withdrawalFeeBps,
    withdrawalFeePercent: plan ? percentFromBps(plan.withdrawalFeeBps) : undefined,
    commissionTiers: plan ? sortTiers(plan.commissionTiers).map(formatTier) : [],
  };
}

async function syncCommissionTiers(sellerPlanId: string, tiers: CommissionTierInput[]) {
  const keepIds: string[] = [];
  for (const tier of tiers) {
    const data = {
      sellerPlanId,
      label: tier.label ?? null,
      minSubtotalCents: tier.minSubtotalCents,
      maxSubtotalCents: tier.maxSubtotalCents ?? null,
      platformFeeBps: tier.platformFeeBps,
      isActive: tier.isActive,
      displayOrder: tier.displayOrder,
    };
    if (tier.id) {
      const updated = await prisma.commissionTier.update({
        where: { id: tier.id },
        data,
      });
      keepIds.push(updated.id);
    } else {
      const created = await prisma.commissionTier.create({ data });
      keepIds.push(created.id);
    }
  }

  await prisma.commissionTier.deleteMany({
    where: {
      sellerPlanId,
      ...(keepIds.length > 0 ? { id: { notIn: keepIds } } : {}),
    },
  });
}

async function ensureDefaultPlanConfigs(): Promise<void> {
  const existingLegacyPlans = prisma.subscriptionPlanConfig ? await prisma.subscriptionPlanConfig.count() : 0;
  if (existingLegacyPlans === 0) {
    if (prisma.subscriptionPlanConfig && typeof (prisma.subscriptionPlanConfig as any).upsert === "function") {
      await Promise.all(
        Object.values(DEFAULT_PLAN_CONFIGS).map((plan) =>
          (prisma.subscriptionPlanConfig as any).upsert({
            where: { plan: plan.plan ?? legacyPlanForSlug(plan.slug) },
            update: {},
            create: stripLegacyConfig(plan),
          }),
        ),
      );
    }
  }
  const existingSellerPlans = prisma.sellerPlan ? await prisma.sellerPlan.count() : 0;
  if (existingSellerPlans > 0) return;

  // If the Prisma delegates required for creating seller plans are not
  // available (e.g. tests provide a partial mock), skip creating them.
  if (!prisma.sellerPlan || typeof (prisma.sellerPlan as any).create !== "function") return;

  for (const plan of DEFAULT_SELLER_PLAN_CONFIGS) {
    const created = await (prisma.sellerPlan as any).create({ data: sellerPlanData(plan) });
    if (prisma.commissionTier && typeof (prisma.commissionTier as any).createMany === "function") {
      await syncCommissionTiers(created.id, plan.commissionTiers);
    }
  }
}

async function getStarterPlan(): Promise<SellerPlanWithTiers> {
  await ensureDefaultPlanConfigs();

  // Test environments that mock a partial Prisma client (no sellerPlan
  // delegate) — reuse findSellerPlan's own in-memory-default fallback
  // rather than duplicating it. getPlanForSubscription() started calling
  // this path for an inactive subscription (Section C.7 entitlement fix),
  // which existing partial-mock tests hadn't exercised before.
  if (!prisma.sellerPlan || typeof (prisma.sellerPlan as any).findFirst !== "function") {
    const fallback = await findSellerPlan("starter", true);
    if (fallback) return fallback;
    throw new AppError("Default seller plan is not configured", 503);
  }

  const defaultPlan = await prisma.sellerPlan.findFirst({
    where: { isDefault: true, deletedAt: null, isActive: true },
    include: { commissionTiers: true },
  });
  const starter =
    defaultPlan ??
    (await prisma.sellerPlan.findFirst({
      where: { slug: "starter", deletedAt: null },
      include: { commissionTiers: true },
    })) ??
    (await prisma.sellerPlan.findFirst({
      where: { deletedAt: null, isActive: true },
      orderBy: { displayOrder: "asc" },
      include: { commissionTiers: true },
    }));
  if (!starter) {
    throw new AppError("Default seller plan is not configured", 503);
  }
  return starter;
}

async function findSellerPlan(identifier: string, includeInactive = false): Promise<SellerPlanWithTiers | null> {
  await ensureDefaultPlanConfigs();
  const normalized = identifier.trim();
  const legacy = normalized.toUpperCase();
  // If the Prisma delegate is available, query the DB as normal.
  if (prisma.sellerPlan && typeof (prisma.sellerPlan as any).findFirst === "function") {
    return (prisma.sellerPlan as any).findFirst({
      where: {
        deletedAt: null,
        ...(includeInactive ? {} : { isActive: true }),
        OR: [
          { id: normalized },
          { slug: normalized.toLowerCase() },
          ...(legacy in DEFAULT_PLAN_CONFIGS ? [{ legacyPlan: legacy as SubscriptionPlan }] : []),
        ],
      },
      include: { commissionTiers: true },
    });
  }

  // Fallback for test environments that mock a partial Prisma client:
  // resolve from the in-memory defaults instead of querying the DB.
  const slugMatch = DEFAULT_SELLER_PLAN_CONFIGS.find((p) => p.slug === normalized.toLowerCase());
  if (slugMatch) {
    return {
      id: slugMatch.slug,
      slug: slugMatch.slug,
      name: slugMatch.name,
      description: slugMatch.description ?? null,
      legacyPlan: (slugMatch.plan as SubscriptionPlan) ?? undefined,
      monthlyPriceCents: slugMatch.monthlyPriceCents,
      currency: slugMatch.currency,
      stripePriceId: slugMatch.stripePriceId ?? null,
      stripeProductId: slugMatch.stripeProductId ?? null,
      defaultPlatformFeeBps: slugMatch.defaultPlatformFeeBps,
      withdrawalFeeBps: slugMatch.withdrawalFeeBps,
      maxProducts: slugMatch.maxProducts,
      maxImagesPerProduct: slugMatch.maxImagesPerProduct,
      maxOrders: slugMatch.maxOrders ?? null,
      analytics: slugMatch.analytics,
      prioritySupport: slugMatch.prioritySupport,
      flashSales: slugMatch.flashSales,
      bundles: slugMatch.bundles,
      discounts: slugMatch.discounts,
      marketingTools: slugMatch.marketingTools,
      canReceiveOrders: slugMatch.canReceiveOrders,
      isActive: slugMatch.isActive,
      isDefault: slugMatch.isDefault,
      displayOrder: slugMatch.displayOrder,
      deletedAt: null,
      commissionTiers: slugMatch.commissionTiers.map((t, i) => ({
        id: `${slugMatch.slug}-tier-${i}`,
        sellerPlanId: slugMatch.slug,
        label: t.label ?? null,
        minSubtotalCents: t.minSubtotalCents,
        maxSubtotalCents: t.maxSubtotalCents ?? null,
        platformFeeBps: t.platformFeeBps,
        isActive: t.isActive,
        displayOrder: t.displayOrder,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    } as SellerPlanWithTiers;
  }

  // Try matching legacy plans from DEFAULT_PLAN_CONFIGS
  const legacyMatch = Object.values(DEFAULT_PLAN_CONFIGS).find((p) => (p.plan ?? legacyPlanForSlug(p.slug)) === legacy);
  if (legacyMatch) {
    return {
      id: legacyMatch.slug,
      slug: legacyMatch.slug,
      name: legacyMatch.name,
      description: legacyMatch.description ?? null,
      legacyPlan: (legacyMatch.plan as SubscriptionPlan) ?? undefined,
      monthlyPriceCents: legacyMatch.monthlyPriceCents,
      currency: legacyMatch.currency,
      stripePriceId: legacyMatch.stripePriceId ?? null,
      stripeProductId: legacyMatch.stripeProductId ?? null,
      defaultPlatformFeeBps: legacyMatch.defaultPlatformFeeBps,
      withdrawalFeeBps: legacyMatch.withdrawalFeeBps,
      maxProducts: legacyMatch.maxProducts,
      maxImagesPerProduct: legacyMatch.maxImagesPerProduct,
      maxOrders: legacyMatch.maxOrders ?? null,
      analytics: legacyMatch.analytics,
      prioritySupport: legacyMatch.prioritySupport,
      flashSales: legacyMatch.flashSales,
      bundles: legacyMatch.bundles,
      discounts: legacyMatch.discounts,
      marketingTools: legacyMatch.marketingTools,
      canReceiveOrders: legacyMatch.canReceiveOrders,
      isActive: legacyMatch.isActive,
      isDefault: legacyMatch.isDefault,
      displayOrder: legacyMatch.displayOrder,
      deletedAt: null,
      commissionTiers: legacyMatch.commissionTiers.map((t, i) => ({
        id: `${legacyMatch.slug}-tier-${i}`,
        sellerPlanId: legacyMatch.slug,
        label: t.label ?? null,
        minSubtotalCents: t.minSubtotalCents,
        maxSubtotalCents: t.maxSubtotalCents ?? null,
        platformFeeBps: t.platformFeeBps,
        isActive: t.isActive,
        displayOrder: t.displayOrder,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    } as SellerPlanWithTiers;
  }

  return null;
}

async function getPlanForSubscription(subscription: VendorSubscription | null): Promise<SellerPlanWithTiers> {
  // Acceptance audit fix: VendorSubscription.status is correctly synced
  // from real Stripe billing events (checkout, invoice.payment_failed,
  // customer.subscription.updated/deleted — Defect D), but nothing ever
  // read it here. A vendor's sellerPlanId stayed pointed at Growth forever
  // — through trial expiry, a failed renewal payment, or the subscription
  // actually ending — because entitlement was resolved purely from
  // sellerPlanId/plan, never from whether that subscription is still live.
  // PAST_DUE/CANCELLED/EXPIRED all fall back to Starter; sellerPlanId
  // itself is left untouched (it's the record of what they subscribed to,
  // not a live entitlement flag) so access is restored automatically the
  // moment status returns to ACTIVE (e.g. a recovered payment) with no
  // separate "re-upgrade" step needed anywhere.
  const isEntitled = subscription?.status === "ACTIVE";

  if (isEntitled && subscription.sellerPlanId) {
    const sellerPlan = await prisma.sellerPlan.findUnique({
      where: { id: subscription.sellerPlanId },
      include: { commissionTiers: true },
    });
    if (sellerPlan && !sellerPlan.deletedAt) return sellerPlan;
  }

  if (isEntitled && subscription.plan) {
    const legacy = await findSellerPlan(subscription.plan, true);
    if (legacy) return legacy;
  }

  return getStarterPlan();
}

/** The paid plan sellers can choose: the first one on sale. */
async function firstPaidPlan(): Promise<SellerPlanWithTiers | null> {
  if (typeof (prisma.sellerPlan as { findFirst?: unknown } | undefined)?.findFirst !== "function") return findSellerPlan("growth");
  await ensureDefaultPlanConfigs();
  return prisma.sellerPlan.findFirst({
    where: { isActive: true, deletedAt: null, monthlyPriceCents: { gt: 0 } },
    orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }],
    include: { commissionTiers: true },
  });
}

/**
 * The plan whose tools a seller can use. Card-free time promises full access, so
 * it opens the paid plan's tools. The name, price and fees stay those of their own plan.
 */
async function withFreeTime(vendorId: string, own: SellerPlanWithTiers): Promise<SellerPlanWithTiers> {
  if (own.monthlyPriceCents > 0 || !(await runningTrial(vendorId))) return own;
  const paid = await firstPaidPlan();
  if (!paid) return { ...own, maxProducts: -1 };
  const { id, slug, name, description, legacyPlan, stripePriceId, monthlyPriceCents, currency, defaultPlatformFeeBps, withdrawalFeeBps, commissionTiers } = own;
  return { ...paid, id, slug, name, description, legacyPlan, stripePriceId, monthlyPriceCents, currency, defaultPlatformFeeBps, withdrawalFeeBps, commissionTiers, maxProducts: -1 };
}

export const subscriptionsService = {
  async getSubscription(userId: string) {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const starter = await getStarterPlan();
    const subscription = await prisma.vendorSubscription.upsert({
      where: { vendorId: vendor.id },
      update: {},
      create: {
        vendorId: vendor.id,
        plan: starter.legacyPlan ?? "FREE",
        sellerPlanId: starter.id,
        status: "ACTIVE",
      },
      include: { sellerPlan: { include: { commissionTiers: true } } },
    });

    if (!subscription.sellerPlanId) {
      const plan = await getPlanForSubscription(subscription);
      const updated = await prisma.vendorSubscription.update({
        where: { id: subscription.id },
        data: { sellerPlanId: plan.id, plan: plan.legacyPlan ?? subscription.plan },
        include: { sellerPlan: { include: { commissionTiers: true } } },
      });
      return { ...formatSubscriptionResponse(updated), ...(await chargedFee(plan)) };
    }

    return { ...formatSubscriptionResponse(subscription), ...(subscription.sellerPlan ? await chargedFee(subscription.sellerPlan) : {}) };
  },

  async listPublicPlans() {
    await ensureDefaultPlanConfigs();
    const plans = await prisma.sellerPlan.findMany({
      where: { isActive: true, deletedAt: null },
      include: { commissionTiers: true },
      orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }],
    });
    return Promise.all(plans.map(async (plan) => {
      const fee = await chargedFee(plan);
      return { ...formatPlanResponse(plan), ...fee, defaultPlatformFeeBps: fee.platformFeeBps };
    }));
  },

  async listAdminPlans() {
    await ensureDefaultPlanConfigs();
    const plans = await prisma.sellerPlan.findMany({
      where: { deletedAt: null },
      include: { commissionTiers: true },
      orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }],
    });
    return plans.map(formatPlanResponse);
  },

  async upsertPlanConfig(adminId: string, input: SubscriptionPlanConfigInput, reason?: string) {
    await ensureDefaultPlanConfigs();

    const existing = input.id
      ? await prisma.sellerPlan.findUnique({ where: { id: input.id } })
      : await prisma.sellerPlan.findUnique({ where: { slug: input.slug } });

    const slugConflict = await prisma.sellerPlan.findFirst({
      where: {
        slug: input.slug,
        deletedAt: null,
        ...(existing ? { NOT: { id: existing.id } } : {}),
      },
      select: { id: true },
    });
    if (slugConflict) {
      throw new AppError("Another seller plan already uses this slug", 409);
    }

    if (input.plan) {
      const legacyConflict = await prisma.sellerPlan.findFirst({
        where: {
          legacyPlan: input.plan,
          deletedAt: null,
          ...(existing ? { NOT: { id: existing.id } } : {}),
        },
        select: { id: true },
      });
      if (legacyConflict) {
        throw new AppError("Another seller plan already uses this legacy plan", 409);
      }
    }

    const plan = existing
      ? await prisma.sellerPlan.update({
          where: { id: existing.id },
          data: sellerPlanData(input),
        })
      : await prisma.sellerPlan.create({ data: sellerPlanData(input) });

    if (input.isDefault) {
      await prisma.sellerPlan.updateMany({
        where: { NOT: { id: plan.id } },
        data: { isDefault: false },
      });
    }

    await syncCommissionTiers(plan.id, input.commissionTiers);

    const withTiers = await prisma.sellerPlan.findUniqueOrThrow({
      where: { id: plan.id },
      include: { commissionTiers: true },
    });

    await prisma.auditLog.create({
      data: {
        actorId: adminId,
        action: "SELLER_PLAN_UPSERTED",
        entityType: "SellerPlan",
        entityId: plan.id,
        reason: reason ?? null,
        beforeState: existing ? { slug: existing.slug, isActive: existing.isActive, monthlyPriceCents: existing.monthlyPriceCents, defaultPlatformFeeBps: existing.defaultPlatformFeeBps } : Prisma.JsonNull,
        afterState: { slug: plan.slug, isActive: plan.isActive, monthlyPriceCents: plan.monthlyPriceCents, defaultPlatformFeeBps: plan.defaultPlatformFeeBps },
        metadata: {
          slug: plan.slug,
          isActive: plan.isActive,
          monthlyPriceCents: plan.monthlyPriceCents,
          defaultPlatformFeeBps: plan.defaultPlatformFeeBps,
          withdrawalFeeBps: plan.withdrawalFeeBps,
        },
      },
    });

    return formatPlanResponse(withTiers);
  },

  async deletePlanConfig(adminId: string, planId: string, reason?: string) {
    const plan = await prisma.sellerPlan.findUnique({ where: { id: planId } });
    if (!plan || plan.deletedAt) {
      throw new AppError("Seller plan not found", 404);
    }

    const activePlans = await prisma.sellerPlan.count({ where: { isActive: true, deletedAt: null } });
    if (plan.isActive && activePlans <= 1) {
      throw new AppError("At least one active seller plan is required", 409);
    }

    const updated = await prisma.sellerPlan.update({
      where: { id: planId },
      data: { isActive: false, deletedAt: new Date() },
      include: { commissionTiers: true },
    });

    await prisma.auditLog.create({
      data: {
        actorId: adminId,
        action: "SELLER_PLAN_DELETED",
        entityType: "SellerPlan",
        entityId: planId,
        reason: reason ?? null,
        beforeState: { slug: plan.slug, isActive: plan.isActive },
        metadata: { slug: plan.slug },
      },
    });

    return formatPlanResponse(updated);
  },

  async assignVendorPlan(adminId: string, vendorId: string, input: AssignVendorPlanInput, reason?: string) {
    const [vendor, sellerPlan] = await Promise.all([
      prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true, userId: true } }),
      findSellerPlan(input.plan, true),
    ]);
    if (!vendor) throw new AppError("Vendor not found", 404);
    if (!sellerPlan || sellerPlan.deletedAt) throw new AppError("Seller plan not found", 404);
    const previousSubscription = await prisma.vendorSubscription.findUnique({ where: { vendorId }, select: { status: true, stripeSubscriptionId: true, sellerPlan: { select: { slug: true } } } });
    // A plan the seller pays for by card keeps charging them whatever we write here, so it has to end at Stripe.
    const paidByCard = !!previousSubscription?.stripeSubscriptionId && ["ACTIVE", "PAST_DUE"].includes(previousSubscription.status);
    if (paidByCard && sellerPlan.monthlyPriceCents === 0) {
      throw new AppError("This seller pays for their plan by card. Cancel it in Stripe, or ask them to cancel it, and it ends by itself.", 409, undefined, "PAID_BY_CARD");
    }
    // Dates of an earlier trial or a cancelled plan would make the new plan look ended.
    const fresh = paidByCard ? {} : { stripeSubscriptionId: null, trialEndsAt: null, currentPeriodStart: new Date(), currentPeriodEnd: null };

    const subscription = await prisma.vendorSubscription.upsert({
      where: { vendorId },
      update: {
        sellerPlanId: sellerPlan.id,
        plan: sellerPlan.legacyPlan ?? legacyPlanForSlug(sellerPlan.slug),
        status: "ACTIVE",
        cancelledAt: null,
        ...fresh,
      },
      create: {
        vendorId,
        sellerPlanId: sellerPlan.id,
        plan: sellerPlan.legacyPlan ?? legacyPlanForSlug(sellerPlan.slug),
        status: "ACTIVE",
      },
      include: { sellerPlan: { include: { commissionTiers: true } } },
    });

    await prisma.auditLog.create({
      data: {
        actorId: adminId,
        action: "VENDOR_SELLER_PLAN_ASSIGNED",
        entityType: "Vendor",
        entityId: vendorId,
        reason: reason ?? null,
        beforeState: previousSubscription ? { planSlug: previousSubscription.sellerPlan?.slug ?? null, status: previousSubscription.status } : Prisma.JsonNull,
        afterState: { planSlug: sellerPlan.slug, status: "ACTIVE" },
        metadata: { sellerPlanId: sellerPlan.id, slug: sellerPlan.slug },
      },
    });

    const changed = previousSubscription?.status !== "ACTIVE" || previousSubscription.sellerPlan?.slug !== sellerPlan.slug;
    if (changed) {
      await notificationsService.enqueue({
        userId: vendor.userId,
        type: "SUBSCRIPTION_UPDATE",
        title: sellerPlan.monthlyPriceCents > 0 ? `Your ${sellerPlan.name} plan is on` : `You're now on the ${sellerPlan.name} plan`,
        body: sellerPlan.monthlyPriceCents > 0 ? "Eki switched it on for you. You can use everything in it now." : "Your store, orders and earnings stay as they are. See what your plan includes.",
        data: { type: "membership" },
      }).catch((error: unknown) => logger.error("Could not tell the seller about their plan", { vendorId, errorMessage: error instanceof Error ? error.message : String(error) }));
    }

    return formatSubscriptionResponse(subscription);
  },

  async activatePlan(userId: string, input: ActivateSubscriptionInput) {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const sellerPlan = await findSellerPlan(input.plan, true);
    // Allow activation when the resolved seller plan is free (monthlyPriceCents === 0),
    // or when the seller plan is explicitly the 'starter' slug. Otherwise require web checkout.
    if (!sellerPlan || (sellerPlan.monthlyPriceCents > 0 && sellerPlan.slug !== "starter")) {
      throw new AppError(
        "Paid vendor services require checkout through the Business Portal. Visit the Business Portal to manage your vendor account.",
        409,
        null,
        "SUBSCRIPTIONS_NOT_AVAILABLE",
      );
    }

    const subscription = await prisma.vendorSubscription.upsert({
      where: { vendorId: vendor.id },
      update: {
        sellerPlanId: sellerPlan.id,
        plan: sellerPlan.legacyPlan ?? "FREE",
        status: "ACTIVE",
        cancelledAt: null,
      },
      create: {
        vendorId: vendor.id,
        sellerPlanId: sellerPlan.id,
        plan: sellerPlan.legacyPlan ?? "FREE",
        status: "ACTIVE",
      },
      include: { sellerPlan: { include: { commissionTiers: true } } },
    });

    // If this seller plan corresponds to a legacy plan (e.g. FREE, GROWTH, PRO),
    // return the canonical PLAN_LIMITS entry so tests and callers that expect
    // the legacy config shape receive it unchanged. Otherwise return the
    // formatted seller plan response.
    const legacyKey = (sellerPlan.legacyPlan ?? (sellerPlan.slug ? sellerPlan.slug.toUpperCase() : undefined)) as any;
    const legacyLimit = legacyKey && (PLAN_LIMITS as any)[legacyKey] ? (PLAN_LIMITS as any)[legacyKey] : null;
    return {
      subscription: formatSubscriptionResponse(subscription),
      limits: legacyLimit ?? formatPlanResponse(sellerPlan),
    };
  },

  /** The plan whose limits apply to this vendor right now (Starter unless billing is live). */
  async planForVendor(vendorId: string): Promise<SellerPlanWithTiers> {
    const subscription = await prisma.vendorSubscription.findUnique({ where: { vendorId } });
    return getPlanForSubscription(subscription);
  },

  paidPlan: firstPaidPlan,

  /** What a seller without a membership is on. */
  defaultPlan: getStarterPlan,

  /** The same, with the paid tools opened while card-free time runs. */
  async toolsForVendor(vendorId: string): Promise<SellerPlanWithTiers> {
    return withFreeTime(vendorId, await this.planForVendor(vendorId));
  },

  async enforceProductLimit(vendorId: string): Promise<void> {
    // A running card-free trial has no listing limit.
    if (await runningTrial(vendorId)) return;
    const subscription = await prisma.vendorSubscription.findUnique({ where: { vendorId } });
    const limits = await getPlanForSubscription(subscription);

    if (limits.maxProducts === -1) return;

    // Foodstuffs, meals, chef packages and event templates each count once.
    const currentCount = await prisma.product.count({ where: { vendorId, ...LIVE_LISTING } });

    if (currentCount >= limits.maxProducts) {
      throw new AppError(
        `Your ${limits.name} vendor services allow a maximum of ${limits.maxProducts} active products.`,
        403,
        { limit: limits.maxProducts, used: currentCount },
        "FREE_ALLOWANCE_USED",
      );
    }
  },

  async checkFeatureAccess(
    vendorId: string,
    feature: "analytics" | "flashSales" | "bundles" | "discounts" | "customerDatabase" | "repeatBuyerMarketing" | "professionalStorefront" | "orderManagement" | "storeLinkSharing" | "marketingTools" | "prioritySupport",
  ): Promise<boolean> {
    const limits = await this.toolsForVendor(vendorId);
    return Boolean((limits as any)[feature]);
  },

  async enforceCouponLimit(vendorId: string): Promise<void> {
    const limits = await this.toolsForVendor(vendorId);
    const maxCoupons = (limits as any).maxCoupons;
    if (maxCoupons === null || maxCoupons === undefined || maxCoupons === -1) return;
    if (maxCoupons === 0) {
      throw new AppError(
        `Coupons are not included in your ${limits.name} vendor services. Visit the Business Portal to adjust your account.`,
        403,
      );
    }
    const currentCount = await prisma.promoCode.count({ where: { vendorId } });
    if (currentCount >= maxCoupons) {
      throw new AppError(
        `Your ${limits.name} vendor services allow a maximum of ${maxCoupons} coupons.`,
        403,
      );
    }
  },

  async enforceBundleLimit(vendorId: string): Promise<void> {
    const limits = await this.toolsForVendor(vendorId);
    const maxBundles = (limits as any).maxBundles;
    if (maxBundles === null || maxBundles === undefined || maxBundles === -1) return;
    if (maxBundles === 0) {
      throw new AppError(
        `Bundles are not included in your ${limits.name} vendor services. Visit the Business Portal to adjust your account.`,
        403,
      );
    }
    // Counts the real Bundle table now that bundles are structured data of
    // their own, not a PromoCode identified by a "BUNDLE"-prefixed code.
    const currentCount = await prisma.bundle.count({ where: { vendorId } });
    if (currentCount >= maxBundles) {
      throw new AppError(
        `Your ${limits.name} vendor services allow a maximum of ${maxBundles} bundles.`,
        403,
      );
    }
  },

  async createCheckoutSession(userId: string, plan: string): Promise<{ checkoutUrl: string }> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      include: { user: { select: { email: true } } },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    return this.createVendorSubscriptionCheckout({
      vendorId: vendor.id,
      userId,
      email: vendor.user.email,
      plan,
    });
  },

  async createWebCheckoutSession(email: string, plan: string): Promise<{ checkoutUrl: string }> {
    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        role: true,
        vendor: { select: { id: true } },
      },
    });

    if (!user?.vendor) {
      throw new AppError("No vendor account exists for this email", 404);
    }

    return this.createVendorSubscriptionCheckout({
      vendorId: user.vendor.id,
      userId: user.id,
      email: user.email,
      plan,
    });
  },

  async createVendorSubscriptionCheckout(input: {
    vendorId: string;
    userId: string;
    email: string;
    plan: string;
    /** Where the payment page sends the seller back to. The business portal unless given. */
    returnTo?: { paid: string; cancelled: string };
  }): Promise<{ checkoutUrl: string }> {
    const planConfig = await findSellerPlan(input.plan);
    if (!planConfig) {
      throw new AppError("This seller plan is currently unavailable", 409);
    }
    if (planConfig.monthlyPriceCents <= 0) {
      throw new AppError("This service level does not require paid checkout", 409);
    }

    const frontendUrl = process.env.FRONTEND_URL ?? "https://culinarytales.app";

    let subscription = await prisma.vendorSubscription.findUnique({
      where: { vendorId: input.vendorId },
    });

    // A second payment page would start a second membership on the same card.
    if (subscription?.stripeSubscriptionId && (subscription.status === "ACTIVE" || subscription.status === "PAST_DUE")) {
      throw new AppError("You already have a membership. Open Manage billing to change your card or cancel.", 409, undefined, "ALREADY_MEMBER");
    }

    let customerId = subscription?.stripeCustomerId;

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: input.email,
        metadata: { vendorId: input.vendorId, userId: input.userId },
      });
      customerId = customer.id;

      if (subscription) {
        await prisma.vendorSubscription.update({
          where: { id: subscription.id },
          data: { stripeCustomerId: customerId },
        });
      } else {
        const starter = await getStarterPlan();
        subscription = await prisma.vendorSubscription.create({
          data: {
            vendorId: input.vendorId,
            plan: starter.legacyPlan ?? "FREE",
            sellerPlanId: starter.id,
            status: "ACTIVE",
            stripeCustomerId: customerId,
          },
        });
      }
    }

    const metadata = {
      kind: "vendor_subscription",
      vendorId: input.vendorId,
      userId: input.userId,
      sellerPlanId: planConfig.id,
      sellerPlanSlug: planConfig.slug,
      plan: planConfig.legacyPlan ?? legacyPlanForSlug(planConfig.slug),
      email: input.email,
    };

    const lineItem = planConfig.stripePriceId
      ? { price: planConfig.stripePriceId, quantity: 1 }
      : {
          price_data: {
            currency: planConfig.currency.toLowerCase(),
            product_data: {
              name: `Eki ${planConfig.name} Vendor Services`,
              description: planConfig.description ?? `Eki ${planConfig.name} vendor services`,
            },
            unit_amount: planConfig.monthlyPriceCents,
            recurring: { interval: "month" as const },
          },
          quantity: 1,
        };

    const terms = await this.checkoutTerms(input.vendorId, planConfig, subscription);
    const now = new Date();
    const offer = terms.offer;
    if (offer?.kind === "AMOUNT" && offer.currency !== planConfig.currency) {
      throw new AppError("Your offer is for a plan in another currency. Contact Eki and we'll fix it.", 409, undefined, "OFFER_CURRENCY");
    }
    const discountMonths = offer?.months ? couponMonths(offer.months, now, terms.firstPayment) : null;
    const couponId = offer ? await couponFor(offer, discountMonths) : null;
    if (offer) await prisma.membershipOffer.update({ where: { id: offer.id }, data: { stripeCouponId: couponId } });
    // Paid a moment ago, and Stripe's message about it is still on its way: another page would charge twice.
    if ((await closeCheckout(subscription?.openCheckoutId)) === "PAID") {
      throw new AppError("Your payment is still being confirmed. Please don't pay again. Check back in a few minutes.", 409, undefined, "PAYMENT_CONFIRMING");
    }

    const paidUrl = input.returnTo?.paid ?? `${frontendUrl}/business-portal?success=true&session_id={CHECKOUT_SESSION_ID}&email=${encodeURIComponent(input.email)}`;
    const cancelledUrl = input.returnTo?.cancelled ?? `${frontendUrl}/business-portal?cancelled=true&email=${encodeURIComponent(input.email)}`;
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: "subscription",
      line_items: [lineItem],
      success_url: paidUrl,
      cancel_url: cancelledUrl,
      metadata: { ...metadata, ...(offer ? { membershipOfferId: offer.id, membershipOfferMonths: String(discountMonths ?? "") } : {}) },
      ...(couponId ? { discounts: [{ coupon: couponId }] } : {}),
      subscription_data: {
        metadata: { ...metadata, ...(terms.freeUntil ? { keepsFreeTime: "true" } : {}) },
        ...(terms.freeUntil ? { trial_end: Math.floor(terms.freeUntil.getTime() / 1000) } : terms.trialDays > 0 ? { trial_period_days: terms.trialDays } : {}),
      },
    });

    if (!session.url) {
      throw new AppError("Failed to create checkout session", 502);
    }
    if (subscription) {
      // Two taps at once: only the first page is kept, so a seller can never pay on both.
      const kept = await prisma.vendorSubscription.updateMany({ where: { id: subscription.id, openCheckoutId: subscription.openCheckoutId ?? null }, data: { openCheckoutId: session.id } });
      if (kept.count === 0) {
        await closeCheckout(session.id);
        throw new AppError("Your payment page is already opening in another window.", 409, undefined, "CHECKOUT_OPENING");
      }
    }

    return { checkoutUrl: session.url };
  },

  /** What a seller would pay and when, if they chose this plan now. The plans page and the payment page both use it. */
  async checkoutTerms(vendorId: string, plan: SellerPlanWithTiers, subscription: Pick<VendorSubscription, "stripeSubscriptionId"> | null) {
    const now = new Date();
    // First-time Growth subscribers get a 14-day free trial before the paid
    // plan takes over. Vendors who have already had a Stripe subscription
    // (i.e. are re-subscribing after a cancellation) don't get a second one.
    // Free trial for the Growth plan, the only paid vendor service on offer. Length is an admin setting.
    // One trial per business: a seller who had the card-free trial gets none here.
    const hadCardFreeTrial = prisma.membershipTrial ? (await prisma.membershipTrial.count({ where: { vendorId } })) > 0 : false;
    const trialDays = plan.slug === "growth" && !subscription?.stripeSubscriptionId && !hadCardFreeTrial ? await launchSettingsService.get("VENDOR_TRIAL_DAYS") : 0;

    // Free months Eki gave are kept: the first payment waits until they end. Stripe needs at least two days' notice.
    const free = await runningTrial(vendorId);
    const freeUntil = free && free.source !== "SELF" && free.endsAt.getTime() > now.getTime() + 49 * 3_600_000 ? free.endsAt : null;
    const firstPayment = freeUntil ?? new Date(now.getTime() + trialDays * 86_400_000);
    return { offer: await waitingOffer(vendorId, now), trialDays, freeUntil, firstPayment };
  },

  /**
   * What really happened to a membership payment, for the page Stripe sends the seller back to.
   * ACTIVE only once our own record says so; the link alone proves nothing.
   */
  async checkoutStatus(userId: string, sessionId: unknown): Promise<{ state: "ACTIVE" | "PENDING" | "NOT_PAID" }> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);
    const mine = await prisma.vendorSubscription.findUnique({ where: { vendorId: vendor.id }, select: { status: true, stripeSubscriptionId: true } });
    const active = mine?.status === "ACTIVE" && Boolean(mine.stripeSubscriptionId);
    // Links made before the payment's own reference was added to them.
    if (typeof sessionId !== "string" || !/^cs_\w{8,250}$/.test(sessionId)) return { state: active ? "ACTIVE" : "PENDING" };

    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) throw new AppError("Payment not found", 404);
      throw new AppError("We couldn't reach the payment service. Check again in a moment.", 503);
    }
    if (session.metadata?.vendorId !== vendor.id) throw new AppError("Payment not found", 404);
    if (session.status !== "complete") return { state: "NOT_PAID" };
    const stripeSubscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    return { state: active && session.payment_status !== "unpaid" && mine?.stripeSubscriptionId === stripeSubscriptionId ? "ACTIVE" : "PENDING" };
  },

  async cancelSubscription(userId: string) {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const subscription = await prisma.vendorSubscription.findUnique({
      where: { vendorId: vendor.id },
    });
    if (!subscription) {
      throw new AppError("No active vendor services found", 404);
    }
    if (subscription.status === "CANCELLED") {
      throw new AppError("Vendor services already cancelled", 409);
    }

    // Acceptance audit fix: this used to flip status to CANCELLED the
    // instant a vendor requested cancellation — but cancel_at_period_end
    // means Stripe keeps the subscription (and the access it paid for)
    // live until the current period actually ends. Flipping status early
    // fed straight into getPlanForSubscription()'s new expiry check below
    // and would have downgraded a vendor mid-period they'd already paid
    // for. Only mark cancelledAt here (a "cancellation requested at"
    // timestamp, unrelated to entitlement); the real status transition to
    // CANCELLED happens for real via the customer.subscription.deleted
    // webhook (stripe.service.ts handleVendorSubscriptionDeleted) at the
    // actual period end. A vendor with no live Stripe subscription at all
    // has no period to wait out, so cancels immediately.
    if (subscription.stripeSubscriptionId) {
      await stripe.subscriptions.update(subscription.stripeSubscriptionId, {
        cancel_at_period_end: true,
      });
      const updated = await prisma.vendorSubscription.update({
        where: { id: subscription.id },
        data: { cancelledAt: new Date() },
        include: { sellerPlan: { include: { commissionTiers: true } } },
      });
      return formatSubscriptionResponse(updated);
    }

    const updated = await prisma.vendorSubscription.update({
      where: { id: subscription.id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
      },
      include: { sellerPlan: { include: { commissionTiers: true } } },
    });
    return formatSubscriptionResponse(updated);
  },

  async createBillingPortalSession(userId: string, returnUrl?: string): Promise<{ portalUrl: string }> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor account not found", 404);
    }

    const subscription = await prisma.vendorSubscription.findUnique({
      where: { vendorId: vendor.id },
      select: { stripeCustomerId: true },
    });
    if (!subscription?.stripeCustomerId) {
      throw new AppError("No billing account found. Complete your first checkout to set up billing.", 404);
    }

    const frontendUrl = process.env.FRONTEND_URL ?? "https://culinarytales.app";
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: subscription.stripeCustomerId,
      return_url: returnUrl ?? `${frontendUrl}/business-portal`,
    });

    return { portalUrl: portalSession.url };
  },

  async handleSubscriptionWebhook(
    vendorId: string,
    sellerPlanId: string,
    stripeSubscriptionId: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<void> {
    const sellerPlan = await prisma.sellerPlan.findUnique({ where: { id: sellerPlanId } });
    if (!sellerPlan || sellerPlan.deletedAt) {
      throw new AppError("Seller plan not found for subscription webhook", 404);
    }

    await prisma.vendorSubscription.upsert({
      where: { vendorId },
      update: {
        sellerPlanId,
        plan: sellerPlan.legacyPlan ?? legacyPlanForSlug(sellerPlan.slug),
        status: "ACTIVE",
        stripeSubscriptionId,
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        cancelledAt: null,
      },
      create: {
        vendorId,
        sellerPlanId,
        plan: sellerPlan.legacyPlan ?? legacyPlanForSlug(sellerPlan.slug),
        status: "ACTIVE",
        stripeSubscriptionId,
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
      },
    });
  },

  async getPlanLimits(userId: string) {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const sub = await prisma.vendorSubscription.findUnique({ where: { vendorId: vendor.id } });
    const limits = await withFreeTime(vendor.id, await getPlanForSubscription(sub));

    const [currentProducts, currentOrders] = await Promise.all([
      prisma.product.count({ where: { vendorId: vendor.id, isActive: true } }),
      prisma.order.count({ where: { vendorId: vendor.id } }),
    ]);

    const ordersRemaining =
      limits.maxOrders == null || limits.maxOrders === -1 ? null : Math.max(limits.maxOrders - currentOrders, 0);

    return {
      plan: limits.legacyPlan ?? legacyPlanForSlug(limits.slug),
      sellerPlanId: limits.id,
      limits: {
        ...formatPlanResponse(limits),
        ...(await chargedFee(limits)),
        currentProducts,
        currentOrders,
        ordersRemaining,
        canSendOffers: limits.marketingTools || limits.flashSales || limits.bundles || limits.discounts,
        canAccessAnalytics: limits.analytics,
      },
    };
  },

  async getVendorAccount(userId: string) {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      include: { user: { select: { email: true, name: true } } },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const sub = await prisma.vendorSubscription.findUnique({
      where: { vendorId: vendor.id },
      include: { sellerPlan: { include: { commissionTiers: true } } },
    });
    const plan = await withFreeTime(vendor.id, await getPlanForSubscription(sub));

    const [currentProducts, currentOrders, currentCoupons, currentBundles] = await Promise.all([
      prisma.product.count({ where: { vendorId: vendor.id, isActive: true } }),
      prisma.order.count({ where: { vendorId: vendor.id } }),
      prisma.promoCode.count({ where: { vendorId: vendor.id } }),
      prisma.bundle.count({ where: { vendorId: vendor.id } }),
    ]);

    const ordersRemaining =
      plan.maxOrders == null || plan.maxOrders === -1
        ? null
        : Math.max(plan.maxOrders - currentOrders, 0);

    const suspended = (vendor as any).isSuspended === true || (vendor as any).adminStatus === "suspended";
    const rawVerification = ((vendor as any).verificationStatus ?? "PENDING_DOCS").toString();
    const verificationStatus = rawVerification.toLowerCase().replace(/_/g, "_");

    const vendorStatus = suspended
      ? "suspended"
      : verificationStatus === "verified"
        ? "active"
        : verificationStatus === "rejected"
          ? "rejected"
          : "pending";

    const storeStatus = suspended
      ? "closed"
      : (vendor as any).isActive === false
        ? "closed"
        : currentProducts > 0
          ? "open"
          : "setup";

    const maxCoupons = (plan as any).maxCoupons;
    const maxBundles = (plan as any).maxBundles;

    return {
      vendorStatus,
      storeStatus,
      verificationStatus,
      accountStatus: sub?.status === "ACTIVE" ? "active" : "inactive",
      serviceLevel: plan.slug,
      serviceName: plan.name,
      monthlyPriceCents: plan.monthlyPriceCents,
      ...(await chargedFee(plan)),
      renewalDate: sub?.currentPeriodEnd?.toISOString() ?? null,
      limits: {
        maxProducts: plan.maxProducts,
        currentProducts,
        maxOrders: plan.maxOrders,
        currentOrders,
        ordersRemaining,
        maxCoupons: maxCoupons ?? (plan.discounts ? -1 : 0),
        currentCoupons,
        maxBundles: maxBundles ?? (plan.bundles ? -1 : 0),
        currentBundles,
        canReceiveOrders: plan.canReceiveOrders,
        canSendOffers: plan.marketingTools || plan.flashSales || plan.bundles || plan.discounts,
        canAccessAnalytics: plan.analytics,
        bundles: plan.bundles,
        flashSales: plan.flashSales,
        discounts: plan.discounts,
      },
      features: {
        analytics: plan.analytics,
        prioritySupport: plan.prioritySupport,
        flashSales: plan.flashSales,
        bundles: plan.bundles,
        discounts: plan.discounts,
        marketingTools: plan.marketingTools,
        customerDatabase: (plan as any).customerDatabase ?? false,
        repeatBuyerMarketing: (plan as any).repeatBuyerMarketing ?? false,
        professionalStorefront: (plan as any).professionalStorefront ?? false,
        orderManagement: (plan as any).orderManagement ?? true,
        storeLinkSharing: (plan as any).storeLinkSharing ?? false,
        canReceiveOrders: plan.canReceiveOrders,
      },
      usage: {
        products: currentProducts,
        orders: currentOrders,
        coupons: currentCoupons,
      },
      lastSync: new Date().toISOString(),
    };
  },
};
