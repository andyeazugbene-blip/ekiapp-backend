import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { buildVendorShareUrl } from "../vendors/vendors.service";
import { subscriptionsService } from "../subscriptions/subscriptions.service";

/**
 * Real, structured Bundle data (client mandate 2026-09) — replaces the old
 * "PromoCode whose code starts with BUNDLE" hack. bundlePriceMinor/name/
 * currency/productIds are now persisted for real instead of only surviving
 * as a derived discount amount that list views couldn't reconstruct.
 *
 * Checkout-time application is unchanged: a Bundle still creates a linked
 * PromoCode (promoCodeId) — the SAME already-proven redeemPromo() path
 * this codebase's real, working discount system already uses — so no
 * checkout logic needed to change.
 */

function generateBundleCode(): string {
  const date = new Date();
  return `BUNDLE${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

async function requireVendor(userId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true, storeSlug: true, isSuspended: true, isTest: true } });
  if (!vendor || vendor.isSuspended) throw new AppError("Vendor profile not found", 404);
  return vendor;
}

/**
 * Whether buyers can see the bundle on the storefront right now, and if not,
 * why: the same rules listPublic() applies. Vendors used to see a bundle as
 * active while buyers never saw it, with nothing saying why.
 */
export function bundleStorefrontStatus(bundle: {
  isActive: boolean;
  items: { product: { title: string; isActive: boolean; stock: number } }[];
  promoCode: { isActive: boolean; maxUses: number | null; usedCount: number } | null;
}, vendor: { isTest: boolean }): { live: boolean; reason: string | null; audience: "demo" | "real" } {
  const audience = vendor.isTest ? "demo" : "real";
  const hidden = (reason: string) => ({ live: false, reason, audience } as const);
  if (!bundle.isActive) return hidden("Switched off");
  if (bundle.items.length === 0) return hidden("It has no products");
  const unpublished = bundle.items.find((item) => !item.product.isActive);
  if (unpublished) return hidden(`${unpublished.product.title} isn't published`);
  const soldOut = bundle.items.find((item) => item.product.stock <= 0);
  if (soldOut) return hidden(`${soldOut.product.title} is out of stock`);
  if (!bundle.promoCode || !bundle.promoCode.isActive) return hidden("Its code is switched off");
  if (bundle.promoCode.maxUses != null && bundle.promoCode.usedCount >= bundle.promoCode.maxUses) return hidden("Sold out");
  return { live: true, reason: null, audience };
}

function shareUrl(storeSlug: string, code: string): string {
  const base = buildVendorShareUrl(storeSlug);
  return `${base}?promo=${encodeURIComponent(code)}`;
}

export const bundlesService = {
  async create(userId: string, input: { name: string; productIds: string[]; bundlePriceMinor: number; currency: string; quantityAvailable?: number | null }) {
    const vendor = await requireVendor(userId);
    await subscriptionsService.enforceBundleLimit(vendor.id);

    const name = input.name.trim();
    if (!name) throw new AppError("Bundle name is required", 400);
    const productIds = Array.from(new Set(input.productIds));
    if (productIds.length < 2) throw new AppError("A bundle needs at least 2 products", 400);
    if (!Number.isInteger(input.bundlePriceMinor) || input.bundlePriceMinor <= 0) {
      throw new AppError("Bundle price must be a positive amount", 400);
    }
    // Optional — an unset/null quantity means unlimited (no maxUses on the
    // linked PromoCode). When set, reuses PromoCode's real, already-proven
    // maxUses/usedCount enforcement (an atomic guarded UPDATE at redemption
    // time in promos.service.ts) rather than inventing a second, parallel
    // stock-tracking mechanism for the same underlying limit.
    if (input.quantityAvailable != null && (!Number.isInteger(input.quantityAvailable) || input.quantityAvailable <= 0)) {
      throw new AppError("Bundle quantity available must be a positive whole number", 400);
    }

    const products = await prisma.product.findMany({ where: { vendorId: vendor.id, id: { in: productIds } } });
    if (products.length !== productIds.length) {
      throw new AppError("One or more selected products do not belong to this store", 400);
    }
    const regularTotal = products.reduce((sum, p) => sum + p.priceInCents, 0);
    if (input.bundlePriceMinor >= regularTotal) {
      throw new AppError("Bundle price must be lower than the selected products' combined regular price", 400);
    }
    // Stored upper-case so screens that look up a symbol by code ("GBP" → £) find it.
    const currency = (input.currency || products[0]?.currency || "EUR").toUpperCase();

    const code = generateBundleCode();
    const discountValue = regularTotal - input.bundlePriceMinor;

    return prisma.$transaction(async (tx) => {
      const promo = await tx.promoCode.create({
        data: { vendorId: vendor.id, code, type: "FIXED_AMOUNT", value: discountValue, isActive: true, maxUses: input.quantityAvailable ?? null, productIds },
      });
      const bundle = await tx.bundle.create({
        data: {
          vendorId: vendor.id,
          name,
          bundlePriceMinor: input.bundlePriceMinor,
          currency,
          promoCodeId: promo.id,
          items: { create: productIds.map((productId) => ({ productId })) },
        },
        include: { items: { include: { product: { select: { id: true, title: true, priceInCents: true, currency: true, images: true } } } }, promoCode: { select: { code: true, maxUses: true, usedCount: true } } },
      });
      return {
        ...bundle,
        regularPriceMinor: regularTotal,
        shareUrl: shareUrl(vendor.storeSlug, code),
        quantityAvailable: bundle.promoCode?.maxUses ?? null,
        quantitySold: bundle.promoCode?.usedCount ?? 0,
      };
    });
  },

  async listMine(userId: string) {
    const vendor = await requireVendor(userId);
    const bundles = await prisma.bundle.findMany({
      where: { vendorId: vendor.id },
      include: { items: { include: { product: { select: { id: true, title: true, priceInCents: true, currency: true, images: true, isActive: true, stock: true } } } }, promoCode: { select: { code: true, isActive: true, maxUses: true, usedCount: true } } },
      orderBy: { createdAt: "desc" },
    });
    return bundles.map((b) => ({
      ...b,
      storefront: bundleStorefrontStatus(b, { isTest: vendor.isTest === true }),
      regularPriceMinor: b.items.reduce((sum, i) => sum + i.product.priceInCents, 0),
      shareUrl: shareUrl(vendor.storeSlug, b.promoCode?.code ?? ""),
      quantityAvailable: b.promoCode?.maxUses ?? null,
      quantitySold: b.promoCode?.usedCount ?? 0,
    }));
  },

  async setActive(userId: string, bundleId: string, isActive: boolean) {
    const vendor = await requireVendor(userId);
    const bundle = await prisma.bundle.findFirst({ where: { id: bundleId, vendorId: vendor.id } });
    if (!bundle) throw new AppError("Bundle not found", 404);
    return prisma.$transaction(async (tx) => {
      if (bundle.promoCodeId) {
        await tx.promoCode.update({ where: { id: bundle.promoCodeId }, data: { isActive } });
      }
      return tx.bundle.update({ where: { id: bundleId }, data: { isActive } });
    });
  },

  async remove(userId: string, bundleId: string) {
    const vendor = await requireVendor(userId);
    const bundle = await prisma.bundle.findFirst({ where: { id: bundleId, vendorId: vendor.id }, include: { promoCode: { select: { usedCount: true } } } });
    if (!bundle) throw new AppError("Bundle not found", 404);
    if (bundle.promoCode && bundle.promoCode.usedCount > 0) {
      throw new AppError("Cannot delete a bundle that has already been purchased", 409);
    }
    await prisma.bundle.delete({ where: { id: bundleId } });
  },

  /**
   * Public storefront read — real active, purchasable bundles only, from the
   * real table. A bundle drops off the live feed when any one of its products
   * is unpublished (drafted) or out of stock, or when its promo code is gone,
   * switched off or sold out: in each case a buyer could no longer get it at
   * the bundle price.
   */
  async listPublic(viewerIsTest = false) {
    const bundles = await prisma.bundle.findMany({
      where: {
        isActive: true,
        vendor: { isTest: viewerIsTest, isSuspended: false },
        items: { some: {}, every: { product: { isActive: true, stock: { gt: 0 } } } },
        promoCode: { isActive: true },
      },
      include: {
        vendor: { select: { storeName: true, storeSlug: true } },
        items: { include: { product: { select: { id: true, title: true, priceInCents: true, currency: true, images: true } } } },
        promoCode: { select: { code: true, type: true, value: true, maxUses: true, usedCount: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    return bundles
      .filter((b) => b.promoCode && (b.promoCode.maxUses == null || b.promoCode.usedCount < b.promoCode.maxUses))
      .map((b) => ({
        id: b.id,
        vendorId: b.vendorId,
        storeName: b.vendor.storeName,
        storeSlug: b.vendor.storeSlug,
        name: b.name,
        code: b.promoCode!.code,
        type: b.promoCode!.type,
        value: b.promoCode!.value,
        quantityAvailable: b.promoCode!.maxUses != null ? Math.max(0, b.promoCode!.maxUses - b.promoCode!.usedCount) : null,
        bundlePriceMinor: b.bundlePriceMinor,
        regularPriceMinor: b.items.reduce((sum, i) => sum + i.product.priceInCents, 0),
        currency: b.currency,
        productIds: b.items.map((i) => i.productId),
        items: b.items.map((i) => ({
          productId: i.product.id,
          title: i.product.title,
          priceMinor: i.product.priceInCents,
          currency: i.product.currency,
          image: i.product.images[0] ?? null,
        })),
        shareUrl: shareUrl(b.vendor.storeSlug, b.promoCode!.code),
      }));
  },
};
