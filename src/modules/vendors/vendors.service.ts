import { Prisma } from "@prisma/client";
import type { PayoutMethod, Vendor } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { awayNotice } from "./store-break";
import { AppError } from "../../shared/errors/app-error";
import { resolveMarketCode } from "../../shared/currency";
import { resolveUniqueSlug } from "../../shared/utils/slug";
import { resolveCurrencyForMarket, vendorMarketsService } from "./vendor-markets.service";
import { notifyAutomationAccountCreated } from "../../lib/automation-events";
import { vendorMilestoneNotificationsService } from "./vendor-milestone-notifications.service";
import { launchSettingsService } from "../admin/launch-settings.service";
import type {
  CreatePayoutMethodInput,
  CreateVendorInput,
  UpdatePayoutMethodInput,
  UpdateVendorInput,
} from "./vendors.types";

/** The wallet is in the store's own currency: withdrawals are sent in the currency the wallet names. */
async function ensureWallet(vendorId: string, currency: string, tx: Prisma.TransactionClient): Promise<void> {
  await tx.wallet.upsert({
    where: { vendorId },
    update: {},
    create: { vendorId, currency: currency.toLowerCase() },
  });
}

/**
 * Build the public share URL for a vendor storefront.
 * Format: {PUBLIC_STORE_BASE_URL}/store/{storeSlug}
 */
export function buildVendorShareUrl(storeSlug: string): string {
  return `${env.publicStoreBaseUrl}/store/${storeSlug}`;
}

async function generateUniqueStoreSlug(storeName: string): Promise<string> {
  return resolveUniqueSlug(storeName, async (candidate) => {
    const existing = await prisma.vendor.findUnique({
      where: { storeSlug: candidate },
      select: { id: true },
    });
    return existing !== null;
  });
}

/**
 * Vendor onboarding must never accept a country outside the 10 approved
 * launch markets (backend was previously fully ungated here — see the
 * admin QA finding that the mobile app's country picker offered 12 African
 * countries plus Germany/Netherlands/Ireland and defaulted new vendors to
 * "Nigeria"). Uses the same resolveMarketCode() normalization as Community
 * Buy/Regular Deliveries so there is exactly one place that defines "which
 * countries are launched." An unchanged value (a vendor re-saving their
 * existing profile without touching country) is always allowed, even if it
 * predates this gate, so existing accounts are never locked out.
 */
export function assertApprovedLaunchCountry(country: string | null | undefined, currentCountry?: string | null): void {
  if (!country) return;
  if (currentCountry && country.trim().toLowerCase() === currentCountry.trim().toLowerCase()) return;
  if (!resolveMarketCode(country)) {
    throw new AppError(`"${country}" is not one of Eki's currently approved launch markets`, 400);
  }
}

async function ensureStoreNameAvailable(storeName: string, excludeVendorId?: string): Promise<void> {
  const existing = await prisma.vendor.findFirst({
    where: {
      storeName: {
        equals: storeName,
        mode: "insensitive",
      },
      ...(excludeVendorId ? { NOT: { id: excludeVendorId } } : {}),
    },
    select: { id: true },
  });

  if (existing) {
    throw new AppError("Store name already exists", 409);
  }
}

function isUniqueViolation(error: unknown, field: string): boolean {
  const e = error as any;
  return e?.code === "P2002"
    && Array.isArray(e?.meta?.target)
    && e.meta.target.includes(field);
}

/** A new store ranks like one with five orders, enough to be seen but not to outrank proven stores. */
const NEW_VENDOR_BOOST_POINTS = 25;

/** Module 16 ranking: orders, range, profile and rating, plus the first-sale boost for new stores with stock. */
export function discoveryScore(
  vendor: { totalOrders: number; totalProducts: number; hasAvatar: boolean; rating: number; totalReviews: number; createdAt: Date },
  boostDays: number,
  now = new Date(),
): number {
  const base = vendor.totalOrders * 5 + vendor.totalProducts * 2 + (vendor.hasAvatar ? 4 : 0) + (vendor.totalReviews > 0 ? vendor.rating * 2 : 0);
  const ageDays = (now.getTime() - vendor.createdAt.getTime()) / 86_400_000;
  const boosted = boostDays > 0 && ageDays < boostDays && vendor.totalOrders === 0 && vendor.totalProducts > 0;
  return base + (boosted ? NEW_VENDOR_BOOST_POINTS : 0);
}

/**
 * What a stranger may know about a seller. A list of what goes out, so a new
 * column stays private until someone adds it here. Contact details, payment
 * account ids, check results and suspension notes never leave this way.
 */
function publicVendorFields<T extends Vendor>(vendor: T) {
  const { id, userId, storeName, storeSlug, description, country, city, businessType, sellerRegion, currency, avatar, coverImage, isSuspended, isTest, verificationStatus, createdAt, updatedAt } = vendor;
  const awayText = awayNotice(vendor);
  return { id, userId, storeName, storeSlug, description, country, city, businessType, sellerRegion, currency, avatar, coverImage, isSuspended, isTest, verificationStatus, createdAt, updatedAt, awayText };
}

export const vendorsService = {
  async listPublicVendors(input?: { viewerIsTest?: boolean; search?: string; limit?: number; sort?: "newest" | "popular" }): Promise<any[]> {
    const search = input?.search?.trim();
    const limit = Math.min(Math.max(input?.limit ?? 20, 1), 100);
    const sort = input?.sort ?? "popular";
    const [unverifiedCanSell, homeCookOn] = await Promise.all([launchSettingsService.isOn("UNVERIFIED_VENDORS_CAN_SELL"), launchSettingsService.isOn("HOME_COOK")]);
    const sellsMeals = { meals: { some: { status: "LIVE" as const } }, sellingCategories: { some: { category: "HOME_COOK" as const, status: "APPROVED" as const } } };

    const vendors = await prisma.vendor.findMany({
      where: {
        isSuspended: false,
        isTest: input?.viewerIsTest ?? false,
        // Unverified vendors sell live and verify at withdrawal, so being listed
        // depends on having something to sell, not on verification.
        AND: [{ OR: [{ verificationStatus: "VERIFIED" }, ...(unverifiedCanSell ? [{ products: { some: { isActive: true, status: "PUBLISHED" as const } } }] : []), ...(unverifiedCanSell && homeCookOn ? [sellsMeals] : [])] }],
        ...(search
          ? {
              OR: [
                { storeName: { contains: search, mode: "insensitive" } },
                { description: { contains: search, mode: "insensitive" } },
                { city: { contains: search, mode: "insensitive" } },
                { country: { contains: search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      include: {
        user: { select: { id: true, name: true, avatar: true } },
        _count: { select: { products: true } },
      },
      orderBy: sort === "newest" ? { createdAt: "desc" } : { createdAt: "desc" },
      take: limit,
    });

    const vendorIds = vendors.map((vendor) => vendor.id);
    const orderCounts = vendorIds.length
      ? await prisma.order.groupBy({
          by: ["vendorId"],
          where: {
            vendorId: { in: vendorIds },
            status: { notIn: ["PENDING", "FAILED", "CANCELLED"] },
          },
          _count: { _all: true },
        })
      : [];

    const orderCountMap = new Map(orderCounts.map((entry) => [entry.vendorId ?? "", entry._count._all]));

    const ratingAggs = vendorIds.length
      ? await prisma.review.groupBy({
          by: ["vendorId"],
          where: { vendorId: { in: vendorIds }, status: "APPROVED" },
          _avg: { rating: true },
          _count: { _all: true },
        })
      : [];
    const ratingMap = new Map(ratingAggs.map((r) => [r.vendorId, { avg: r._avg.rating ?? 0, count: r._count._all }]));

    const serialized = vendors.map((vendor) => ({
      ...publicVendorFields(vendor),
      user: vendor.user,
      _count: vendor._count,
      ownerName: vendor.user?.name ?? "",
      totalProducts: vendor._count.products,
      totalOrders: orderCountMap.get(vendor.id) ?? 0,
      rating: ratingMap.get(vendor.id)?.avg ?? 0,
      totalReviews: ratingMap.get(vendor.id)?.count ?? 0,
    }));

    if (sort === "popular") {
      const boostDays = await launchSettingsService.get("NEW_VENDOR_BOOST_DAYS");
      const score = (vendor: (typeof serialized)[number]) => discoveryScore({
        totalOrders: vendor.totalOrders ?? 0,
        totalProducts: vendor.totalProducts ?? 0,
        hasAvatar: !!vendor.user?.avatar,
        rating: vendor.rating ?? 0,
        totalReviews: vendor.totalReviews ?? 0,
        createdAt: vendor.createdAt,
      }, boostDays);
      serialized.sort((left, right) => score(right) - score(left) || right.createdAt.getTime() - left.createdAt.getTime());
    }

    return serialized;
  },

  async getPublicVendorById(id: string, viewerIsTest = false): Promise<any> {
    const vendor = await prisma.vendor.findFirst({
      where: {
        id,
        isSuspended: false,
        isTest: viewerIsTest,
      },
      include: {
        user: { select: { id: true, name: true, avatar: true } },
        _count: { select: { products: true } },
      },
    });
    if (!vendor) {
      throw new AppError("Vendor not found", 404);
    }

    const totalOrders = await prisma.order.count({
      where: {
        vendorId: vendor.id,
        status: { notIn: ["PENDING", "FAILED", "CANCELLED"] },
      },
    });

    const reviewAgg = await prisma.review.aggregate({
      where: { vendorId: vendor.id, status: "APPROVED" },
      _avg: { rating: true },
      _count: { _all: true },
    });

    return {
      ...publicVendorFields(vendor),
      user: vendor.user,
      _count: vendor._count,
      ownerName: vendor.user?.name ?? "",
      totalProducts: vendor._count.products,
      totalOrders,
      rating: reviewAgg._avg.rating ?? 0,
      totalReviews: reviewAgg._count._all,
    };
  },

  /**
   * A Home Cook store can open in countries that Foodstuffs and Community Buy
   * don't serve yet. home-cook-setup.service checks that country itself.
   */
  async createVendor(userId: string, input: CreateVendorInput, options: { category?: "HOME_COOK" } = {}): Promise<Vendor> {
    const homeCook = options.category === "HOME_COOK";
    // markets[] (multi-select onboarding) takes precedence when sent; every
    // entry must be an approved launch market — no partial grandfathering
    // for a brand-new vendor, unlike the single-country legacy path below,
    // which still allows an unchanged pre-existing value on update.
    const markets = input.markets?.length ? input.markets : input.country ? [input.country] : [];
    if (input.markets?.length) {
      for (const market of input.markets) assertApprovedLaunchCountry(market);
    } else if (!homeCook) {
      assertApprovedLaunchCountry(input.country);
    }
    const primaryCountry = markets[0] ?? input.country;

    const existing = await prisma.vendor.findUnique({ where: { userId } });
    if (existing) {
      throw new AppError("Vendor profile already exists", 409);
    }

    await ensureStoreNameAvailable(input.storeName);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const storeSlug = await generateUniqueStoreSlug(input.storeName);
      const primaryCurrency = await resolveCurrencyForMarket(primaryCountry);

      try {
        return await prisma.$transaction(async (tx) => {
          const vendor = await tx.vendor.create({
            data: {
              userId,
              storeName: input.storeName,
              storeSlug,
              description: input.description,
              contactEmail: input.contactEmail,
              contactPhone: input.contactPhone,
              country: primaryCountry,
              currency: primaryCurrency,
              ...(homeCook ? { sellingCategories: { create: { category: "HOME_COOK" } } } : {}),
            },
          });

          await ensureWallet(vendor.id, primaryCurrency, tx);

          for (const market of markets) {
            // Assignments cover Foodstuffs shipping markets only.
            if (homeCook && !resolveMarketCode(market)) continue;
            await vendorMarketsService.ensureInitialAssignment(vendor.id, market, tx);
          }

          // Community Buy Workstream 1: opening a store no longer converts
          // BUYER -> VENDOR. Selling is now derived from an eligible Vendor
          // row (see authService.deriveCapabilities' canSell), not from
          // User.role — a buyer keeps buying/organising access after
          // opening a store instead of losing it until they switch back.
          // requireVendorProfile()/requireVendorProfileOrAdmin() (see
          // middlewares/require-capability.ts) gate vendor-portal routes on
          // this Vendor row directly, not on role.

          return vendor;
        }).then((vendor) => {
          // Handoff V-01 "account.created" (Eki Notification & Automation
          // Engine, 12 Oct 2026): welcome notification. Fired after the
          // transaction commits, outside it, non-blocking — this is the
          // real "vendor account created" moment in this codebase (a bare
          // User.role=VENDOR carries no storeName/storeSlug yet; createVendor()
          // is the step that actually brings a usable vendor account into
          // existence, so it's the correct trigger point for this rule).
          void vendorMilestoneNotificationsService.sendWelcome(vendor.id);
          return notifyAutomationAccountCreated({
            kind: "vendor_store_created",
            userId,
            vendorId: vendor.id,
            role: "VENDOR",
            country: vendor.country,
            isTest: vendor.isTest,
            occurredAt: vendor.createdAt,
          }).then(() => vendor);
        });
      } catch (error) {
        if (isUniqueViolation(error, "storeSlug")) {
          continue;
        }
        if (isUniqueViolation(error, "storeName")) {
          throw new AppError("Store name already exists", 409);
        }
        throw error;
      }
    }

    throw new AppError("Unable to create a unique store slug. Please try again.", 409);
  },

  async getOwnVendor(userId: string): Promise<Vendor & { rating?: number; totalReviews?: number }> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      include: { wallet: true, user: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile not found", 404);
    }
    const ratingAgg = await prisma.review.aggregate({
      where: { vendorId: vendor.id, status: "APPROVED" },
      _avg: { rating: true },
      _count: { _all: true },
    });
    return {
      ...vendor,
      rating: ratingAgg._avg.rating ?? 0,
      totalReviews: ratingAgg._count._all,
    };
  },

  async updateOwnVendor(userId: string, input: UpdateVendorInput): Promise<Vendor> {
    const vendor = await prisma.vendor.findUnique({ where: { userId } });
    if (!vendor) {
      throw new AppError("Vendor profile not found", 404);
    }

    if (input.country !== undefined) {
      assertApprovedLaunchCountry(input.country, vendor.country);
      // The kitchen's country decides its food rules, so the two can't drift apart.
      if (input.country !== vendor.country && (await prisma.homeCookProfile.count({ where: { vendorId: vendor.id } })) > 0) {
        throw new AppError("Change your country in your kitchen setup", 409, undefined, "HOME_COOK_COUNTRY_IN_KITCHEN");
      }
    }

    if (
      input.storeName
      && input.storeName.trim().toLowerCase() !== vendor.storeName.trim().toLowerCase()
    ) {
      await ensureStoreNameAvailable(input.storeName, vendor.id);
    }

    // If storeName changes, only regenerate the slug when the vendor has not
    // explicitly set one yet (legacy rows). We do NOT change a slug that is
    // already in use because share links would break.
    try {
      return await prisma.vendor.update({
        where: { id: vendor.id },
        data: input,
      });
    } catch (error) {
      if (isUniqueViolation(error, "storeName")) {
        throw new AppError("Store name already exists", 409);
      }
      throw error;
    }
  },

  async createPayoutMethod(
    userId: string,
    input: CreatePayoutMethodInput,
  ): Promise<PayoutMethod> {
    const vendor = await prisma.vendor.findUnique({ where: { userId } });
    if (!vendor) {
      throw new AppError("Vendor profile not found", 404);
    }

    return prisma.$transaction(async (tx) => {
      if (input.isDefault) {
        await tx.payoutMethod.updateMany({
          where: { vendorId: vendor.id, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.payoutMethod.create({
        data: {
          vendorId: vendor.id,
          type: input.type,
          label: input.label,
          details: input.details as Prisma.InputJsonValue,
          isDefault: input.isDefault ?? false,
        },
      });
    });
  },

  async listPayoutMethods(userId: string): Promise<PayoutMethod[]> {
    const vendor = await prisma.vendor.findUnique({ where: { userId } });
    if (!vendor) {
      throw new AppError("Vendor profile not found", 404);
    }
    return prisma.payoutMethod.findMany({
      where: { vendorId: vendor.id },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    });
  },

  async updatePayoutMethod(
    userId: string,
    methodId: string,
    input: UpdatePayoutMethodInput,
  ): Promise<PayoutMethod> {
    const vendor = await prisma.vendor.findUnique({ where: { userId } });
    if (!vendor) throw new AppError("Vendor profile not found", 404);

    const method = await prisma.payoutMethod.findUnique({ where: { id: methodId } });
    if (!method || method.vendorId !== vendor.id) {
      throw new AppError("Payout method not found", 404);
    }

    return prisma.$transaction(async (tx) => {
      if (input.isDefault) {
        await tx.payoutMethod.updateMany({
          where: { vendorId: vendor.id, isDefault: true, id: { not: methodId } },
          data: { isDefault: false },
        });
      }

      const data: Record<string, unknown> = {};
      if (input.label !== undefined) data.label = input.label;
      if (input.details !== undefined) data.details = input.details as Prisma.InputJsonValue;
      if (input.isDefault !== undefined) data.isDefault = input.isDefault;

      return tx.payoutMethod.update({ where: { id: methodId }, data });
    });
  },

  async deletePayoutMethod(userId: string, methodId: string): Promise<void> {
    const vendor = await prisma.vendor.findUnique({ where: { userId } });
    if (!vendor) throw new AppError("Vendor profile not found", 404);

    const method = await prisma.payoutMethod.findUnique({ where: { id: methodId } });
    if (!method || method.vendorId !== vendor.id) {
      throw new AppError("Payout method not found", 404);
    }

    // Can't delete the only default method without setting a new one
    const count = await prisma.payoutMethod.count({ where: { vendorId: vendor.id } });
    if (count <= 1 && method.isDefault) {
      throw new AppError("Cannot delete your only payout method. Add another first.", 400);
    }

    await prisma.payoutMethod.delete({ where: { id: methodId } });

    // If we deleted the default, make the oldest remaining the default
    if (method.isDefault) {
      const remaining = await prisma.payoutMethod.findFirst({
        where: { vendorId: vendor.id },
        orderBy: { createdAt: "asc" },
      });
      if (remaining) {
        await prisma.payoutMethod.update({
          where: { id: remaining.id },
          data: { isDefault: true },
        });
      }
    }
  },

  async setDefaultPayoutMethod(userId: string, methodId: string): Promise<PayoutMethod> {
    const vendor = await prisma.vendor.findUnique({ where: { userId } });
    if (!vendor) throw new AppError("Vendor profile not found", 404);

    const method = await prisma.payoutMethod.findUnique({ where: { id: methodId } });
    if (!method || method.vendorId !== vendor.id) {
      throw new AppError("Payout method not found", 404);
    }

    return prisma.$transaction(async (tx) => {
      await tx.payoutMethod.updateMany({
        where: { vendorId: vendor.id, isDefault: true },
        data: { isDefault: false },
      });
      return tx.payoutMethod.update({
        where: { id: methodId },
        data: { isDefault: true },
      });
    });
  },
};
