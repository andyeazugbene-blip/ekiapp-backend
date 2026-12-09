import type { Prisma, PromoCode } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { formatPrice } from "../../shared/exchange-rates";
import { AppError } from "../../shared/errors/app-error";
import { buildVendorShareUrl } from "../vendors/vendors.service";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { bundlesService } from "./bundles.service";
import { flashSalesService } from "./flash-sales.service";
import type {
  CreatePromoCodeInput,
  CreateVendorPromoCodeInput,
  PromoValidationResult,
  PublicBundleDeal,
  PublicFlashDeal,
  StoreScopedPromoInput,
  UpdatePromoCodeInput,
  ValidatePromoInput,
  VendorPromoCodeView,
} from "./promos.types";

type PromoVendor = {
  id: string;
  storeSlug: string;
  isSuspended: boolean;
  /** Present where the lookup selects it; used to word money in buyer-facing errors. */
  currency?: string;
};

type VendorPromoMetadata = {
  productIds: string[];
  audience: CreateVendorPromoCodeInput["audience"];
  audienceCountry?: string;
  shareUrl?: string;
};

function parseVendorPromoMetadata(metadata: Prisma.JsonValue | null): VendorPromoMetadata {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return {
      productIds: [],
      audience: "all",
    };
  }

  const raw = metadata as Record<string, unknown>;
  const audience = typeof raw.audience === "string" ? raw.audience.trim().toLowerCase() : "all";

  return {
    productIds: Array.isArray(raw.productIds)
      ? raw.productIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [],
    audience: ["all", "repeat", "new", "country"].includes(audience)
      ? (audience as CreateVendorPromoCodeInput["audience"])
      : "all",
    audienceCountry:
      typeof raw.audienceCountry === "string" && raw.audienceCountry.trim().length > 0
        ? raw.audienceCountry.trim()
        : undefined,
    shareUrl:
      typeof raw.shareUrl === "string" && raw.shareUrl.trim().length > 0
        ? raw.shareUrl.trim()
        : undefined,
  };
}

function buildVendorPromoShareUrl(storeSlug: string, code: string, productId?: string): string {
  const baseUrl = buildVendorShareUrl(storeSlug);
  const params = new URLSearchParams({ promo: code });
  if (productId) {
    params.set("product", productId);
  }
  return `${baseUrl}?${params.toString()}`;
}

function toVendorPromoCodeView(
  promo: PromoCode,
  metadata: VendorPromoMetadata,
  storeSlug: string,
): VendorPromoCodeView {
  const preferredProductId = metadata.productIds.length === 1 ? metadata.productIds[0] : undefined;

  return {
    id: promo.id,
    vendorId: promo.vendorId,
    storeSlug,
    code: promo.code,
    type: promo.type,
    value: promo.value,
    minOrderAmount: promo.minOrderAmount,
    maxUses: promo.maxUses,
    usedCount: promo.usedCount,
    isActive: promo.isActive,
    validFrom: promo.validFrom.toISOString(),
    validUntil: promo.validUntil ? promo.validUntil.toISOString() : null,
    createdAt: promo.createdAt.toISOString(),
    productIds: metadata.productIds,
    audience: metadata.audience,
    audienceCountry: metadata.audienceCountry,
    shareUrl: metadata.shareUrl ?? buildVendorPromoShareUrl(storeSlug, promo.code, preferredProductId),
  };
}

async function requireVendorByUserId(userId: string): Promise<PromoVendor> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: {
      id: true,
      storeSlug: true,
      isSuspended: true,
    },
  });

  if (!vendor || vendor.isSuspended) {
    throw new AppError("Vendor profile not found", 404);
  }

  return vendor;
}

async function requirePromoVendor(input: StoreScopedPromoInput): Promise<PromoVendor> {
  const vendorId = input.vendorId?.trim();
  const storeSlug = input.storeSlug?.trim().toLowerCase();

  if (!vendorId && !storeSlug) {
    throw new AppError("vendorId or storeSlug is required", 400);
  }

  const vendor = vendorId
    ? await prisma.vendor.findUnique({
        where: { id: vendorId },
        select: { id: true, storeSlug: true, isSuspended: true, currency: true },
      })
    : await prisma.vendor.findUnique({
        where: { storeSlug: storeSlug ?? "" },
        select: { id: true, storeSlug: true, isSuspended: true, currency: true },
      });

  if (!vendor || vendor.isSuspended) {
    throw new AppError("Store not found", 404);
  }

  return vendor;
}

async function resolvePromoVendorForRedemption(
  context: StoreScopedPromoInput,
  orderId?: string,
): Promise<PromoVendor> {
  if (context.vendorId || context.storeSlug) {
    return requirePromoVendor(context);
  }

  if (orderId) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { vendorId: true },
    });
    if (order?.vendorId) {
      return requirePromoVendor({ vendorId: order.vendorId });
    }
  }

  throw new AppError("vendorId or storeSlug is required", 400);
}

/** An unpaid order holds its code this long before the code is free to use again. */
export const PROMO_HOLD_MINUTES = 15;

/**
 * A code is recorded against the buyer when checkout starts, before payment.
 * If that order then failed or was cancelled, or sat unpaid past the hold,
 * the buyer never got the discount, so the redemption is removed and the use
 * given back. Before 9 Dec 2026 nothing removed it: one abandoned or declined
 * checkout used up a once-per-buyer code for good ("You have already used
 * this promo code"). Returns "free", "held" (an order is still awaiting
 * payment) or "used".
 */
export async function releaseUnusedRedemption(
  promoCodeId: string,
  buyerId: string,
  now = new Date(),
): Promise<"free" | "held" | "used"> {
  const redemption = await prisma.promoRedemption.findUnique({
    where: { promoCodeId_buyerId: { promoCodeId, buyerId } },
    select: { id: true, orderId: true },
  });
  if (!redemption) return "free";
  if (!redemption.orderId) return "used";
  const order = await prisma.order.findUnique({ where: { id: redemption.orderId }, select: { status: true, createdAt: true } });
  const holdEnds = order ? order.createdAt.getTime() + PROMO_HOLD_MINUTES * 60_000 : 0;
  const neverWentThrough = !order || order.status === "FAILED" || order.status === "CANCELLED" || (order.status === "PENDING" && holdEnds <= now.getTime());
  if (!neverWentThrough) return order.status === "PENDING" ? "held" : "used";
  await prisma.$transaction(async (tx) => {
    const removed = await tx.promoRedemption.deleteMany({ where: { id: redemption.id } });
    if (removed.count > 0) {
      await tx.promoCode.updateMany({ where: { id: promoCodeId, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
    }
  });
  return "free";
}

export const promosService = {
  async createPromoCode(input: CreatePromoCodeInput): Promise<PromoCode> {
    const vendor = await requirePromoVendor(input);
    await subscriptionsService.enforceCouponLimit(vendor.id);
    const existing = await prisma.promoCode.findFirst({
      where: { vendorId: vendor.id, code: input.code },
      select: { id: true },
    });
    if (existing) {
      throw new AppError("Promo code already exists for this store", 409);
    }

    return prisma.promoCode.create({
      data: {
        vendorId: vendor.id,
        code: input.code,
        type: input.type,
        value: input.value,
        minOrderAmount: input.minOrderAmount,
        maxUses: input.maxUses,
        validFrom: input.validFrom ? new Date(input.validFrom) : new Date(),
        validUntil: input.validUntil ? new Date(input.validUntil) : null,
      },
    });
  },

  async listPromoCodes(): Promise<PromoCode[]> {
    return prisma.promoCode.findMany({
      orderBy: CURSOR_ORDER_BY,
    });
  },

  async updatePromoCode(promoId: string, input: UpdatePromoCodeInput): Promise<PromoCode> {
    const promo = await prisma.promoCode.findUnique({ where: { id: promoId } });
    if (!promo) {
      throw new AppError("Promo code not found", 404);
    }

    const data: Record<string, unknown> = {};
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.maxUses !== undefined) data.maxUses = input.maxUses;
    if (input.validUntil !== undefined) {
      data.validUntil = input.validUntil ? new Date(input.validUntil) : null;
    }

    return prisma.promoCode.update({ where: { id: promoId }, data });
  },

  async createVendorPromoCode(userId: string, input: CreateVendorPromoCodeInput): Promise<VendorPromoCodeView> {
    const vendor = await requireVendorByUserId(userId);
    if (input.code?.startsWith("BUNDLE")) {
      await subscriptionsService.enforceBundleLimit(vendor.id);
    } else {
      await subscriptionsService.enforceCouponLimit(vendor.id);
    }
    const existing = await prisma.promoCode.findFirst({
      where: { vendorId: vendor.id, code: input.code },
      select: { id: true },
    });
    if (existing) {
      throw new AppError("Promo code already exists for this store", 409);
    }

    const productIds = Array.from(new Set(input.productIds));
    if (productIds.length > 0) {
      const ownedProducts = await prisma.product.findMany({
        where: {
          vendorId: vendor.id,
          id: { in: productIds },
        },
        select: { id: true },
      });

      if (ownedProducts.length !== productIds.length) {
        throw new AppError("One or more selected products do not belong to this store", 400);
      }
    }

    const shareUrl = buildVendorPromoShareUrl(
      vendor.storeSlug,
      input.code,
      productIds.length === 1 ? productIds[0] : undefined,
    );

    const metadata: VendorPromoMetadata = {
      productIds,
      audience: input.audience,
      audienceCountry: input.audienceCountry,
      shareUrl,
    };

    const promo = await prisma.$transaction(async (tx) => {
      const createdPromo = await tx.promoCode.create({
        data: {
          vendorId: vendor.id,
          code: input.code,
          type: input.type,
          value: input.value,
          minOrderAmount: input.minOrderAmount,
          maxUses: input.maxUses,
          validFrom: input.validFrom ? new Date(input.validFrom) : new Date(),
          validUntil: input.validUntil ? new Date(input.validUntil) : null,
          productIds,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: vendor.id,
          action: "vendor.promo.created",
          entityType: "PROMO_CODE",
          entityId: createdPromo.id,
          metadata: {
            productIds,
            audience: input.audience,
            audienceCountry: input.audienceCountry ?? null,
            shareUrl,
            vendorId: vendor.id,
            storeSlug: vendor.storeSlug,
          } as Prisma.InputJsonValue,
        },
      });

      return createdPromo;
    });

    return toVendorPromoCodeView(promo, metadata, vendor.storeSlug);
  },

  async listVendorPromoCodes(userId: string): Promise<VendorPromoCodeView[]> {
    const vendor = await requireVendorByUserId(userId);

    const [promoCodes, auditLogs] = await Promise.all([
      prisma.promoCode.findMany({
        where: { vendorId: vendor.id },
        orderBy: CURSOR_ORDER_BY,
      }),
      prisma.auditLog.findMany({
        where: {
          actorId: vendor.id,
          entityType: "PROMO_CODE",
          action: "vendor.promo.created",
          entityId: { not: null },
        },
        orderBy: CURSOR_ORDER_BY,
        select: {
          entityId: true,
          metadata: true,
        },
      }),
    ]);

    const metadataMap = new Map(
      auditLogs
        .filter((log) => Boolean(log.entityId))
        .map((log) => [log.entityId as string, parseVendorPromoMetadata(log.metadata)]),
    );

    return promoCodes.map((promo) => {
      const metadata = metadataMap.get(promo.id) ?? { productIds: [], audience: "all" };
      // PromoCode.productIds (the real, enforced column) is authoritative —
      // the audit-log metadata's copy is historical only and may be stale
      // for anything created before that column existed.
      return toVendorPromoCodeView(promo, { ...metadata, productIds: promo.productIds }, vendor.storeSlug);
    });
  },

  async deleteVendorPromoCode(userId: string, promoId: string): Promise<void> {
    const vendor = await requireVendorByUserId(userId);
    const promo = await prisma.promoCode.findFirst({
      where: { id: promoId, vendorId: vendor.id },
    });
    if (!promo) {
      throw new AppError("Promo code not found", 404);
    }
    if (promo.usedCount > 0) {
      throw new AppError("Cannot delete a promo code that has been used", 409);
    }
    await prisma.promoCode.delete({ where: { id: promoId } });
  },

  /**
   * The buyer storefront's deals feed (GET /api/promo-codes/deals).
   *
   * Bundles and flash sales are read from their own tables, the source of
   * truth since 2026-09. Before 2026-12-08 this feed only scanned PromoCode
   * rows by code prefix and took product ids from an audit-log snapshot that
   * the Bundle/FlashSale create paths never write — so every flash sale was
   * dropped (no product id) and every bundle showed as a nameless code. Older
   * prefix-only promo codes with no Bundle/FlashSale row are still listed.
   */
  async listPublicDeals(viewerIsTest = false): Promise<{
    bundles: PublicBundleDeal[];
    flashSales: PublicFlashDeal[];
  }> {
    const [realBundles, realFlashSales, legacy] = await Promise.all([
      bundlesService.listPublic(viewerIsTest),
      flashSalesService.listPublic(viewerIsTest),
      this.listLegacyPublicDeals(viewerIsTest),
    ]);
    return {
      bundles: [...realBundles.map((b) => ({ ...b, kind: "bundle" as const })), ...legacy.bundles],
      flashSales: [...realFlashSales.map((f) => ({ ...f, kind: "flash" as const })), ...legacy.flashSales],
    };
  },

  /** Promo codes made before Bundle/FlashSale existed: prefix + audit-log product snapshot. */
  async listLegacyPublicDeals(viewerIsTest = false): Promise<{
    bundles: PublicBundleDeal[];
    flashSales: PublicFlashDeal[];
  }> {
    const now = new Date();
    const promos = await prisma.promoCode.findMany({
      where: {
        isActive: true,
        validFrom: { lte: now },
        OR: [{ validUntil: null }, { validUntil: { gte: now } }],
        code: { startsWith: "BUNDLE" },
        bundle: null,
        vendor: { isTest: viewerIsTest },
      },
      include: { vendor: { select: { storeName: true } } },
      orderBy: CURSOR_ORDER_BY,
    });

    const flashPromos = await prisma.promoCode.findMany({
      where: {
        isActive: true,
        validFrom: { lte: now },
        OR: [{ validUntil: null }, { validUntil: { gte: now } }],
        code: { startsWith: "FLASH" },
        flashSale: null,
        vendor: { isTest: viewerIsTest },
      },
      include: { vendor: { select: { storeName: true } } },
      orderBy: CURSOR_ORDER_BY,
    });

    const auditLogs = await prisma.auditLog.findMany({
      where: {
        entityType: "PROMO_CODE",
        action: "vendor.promo.created",
        entityId: { in: [...promos, ...flashPromos].map((p) => p.id) },
      },
      select: { entityId: true, metadata: true },
    });
    const metaMap = new Map(
      auditLogs.filter((l) => l.entityId).map((l) => [l.entityId!, parseVendorPromoMetadata(l.metadata)]),
    );

    // The productIds here come from an audit-log snapshot taken when the
    // deal was created, not a live join — so a vendor unpublishing (drafting)
    // a product afterward would otherwise keep showing it in the public
    // "Hot Deals" feed forever. Re-check every referenced product's current
    // isActive state and drop it (and a flash sale for it) here.
    const referencedProductIds = new Set<string>();
    for (const p of [...promos, ...flashPromos]) {
      for (const id of metaMap.get(p.id)?.productIds ?? []) referencedProductIds.add(id);
    }
    const activeProductIds = new Set(
      referencedProductIds.size
        ? (
            await prisma.product.findMany({
              where: { id: { in: [...referencedProductIds] }, isActive: true },
              select: { id: true },
            })
          ).map((p) => p.id)
        : [],
    );

    const bundles = promos
      .map((p) => {
        const rawProductIds = metaMap.get(p.id)?.productIds ?? [];
        return {
          id: p.id,
          vendorId: p.vendorId,
          code: p.code,
          value: p.value,
          type: p.type,
          storeName: p.vendor.storeName,
          productIds: rawProductIds.filter((id) => activeProductIds.has(id)),
          hadProductIds: rawProductIds.length > 0,
          kind: "bundle" as const,
        };
      })
      // Only drop a deal that WAS tied to specific products and now has none
      // left active — one with no product list at all (store-wide) is
      // unaffected by any single product's draft state.
      .filter((b) => !b.hadProductIds || b.productIds.length > 0)
      .map(({ hadProductIds: _hadProductIds, ...rest }) => rest);

    const flashSales = flashPromos
      .map((p) => ({
        id: p.id,
        vendorId: p.vendorId,
        code: p.code,
        value: p.value,
        type: p.type,
        storeName: p.vendor.storeName,
        productId: (metaMap.get(p.id)?.productIds ?? [])[0] ?? "",
        endsAt: p.validUntil?.toISOString() ?? null,
        kind: "flash" as const,
      }))
      // A flash sale is always tied to exactly one product — if it's been
      // unpublished/drafted, the sale can no longer be honoured.
      .filter((f) => f.productId !== "" && activeProductIds.has(f.productId));

    return { bundles, flashSales };
  },

  async validatePromo(
    buyerId: string,
    input: ValidatePromoInput,
  ): Promise<PromoValidationResult> {
    const vendor = await requirePromoVendor(input);
    const promo = await prisma.promoCode.findFirst({
      where: { vendorId: vendor.id, code: input.code },
      include: {
        bundle: { select: { name: true, isActive: true, items: { select: { productId: true } } } },
        flashSale: { select: { productId: true, isActive: true } },
      },
    });

    if (!promo || !promo.isActive) {
      throw new AppError("Invalid promo code for this store", 400);
    }
    if ((promo.bundle && !promo.bundle.isActive) || (promo.flashSale && !promo.flashSale.isActive)) {
      throw new AppError("This deal has ended", 400, null, "DEAL_INACTIVE");
    }

    const now = new Date();
    if (promo.validFrom > now) {
      throw new AppError("Promo code is not yet active", 400);
    }
    if (promo.validUntil && promo.validUntil < now) {
      throw new AppError("Promo code has expired", 400);
    }
    if (promo.maxUses && promo.usedCount >= promo.maxUses) {
      throw new AppError("Promo code usage limit reached", 400);
    }
    if (promo.minOrderAmount && input.orderAmount < promo.minOrderAmount) {
      // Shown to buyers as-is, so word it in the store's money, never raw cents.
      const minimum = vendor.currency
        ? formatPrice(promo.minOrderAmount, vendor.currency)
        : (promo.minOrderAmount / 100).toFixed(2);
      throw new AppError(`Spend at least ${minimum} to use this code`, 400, null, "PROMO_MIN_ORDER");
    }

    const redemption = await releaseUnusedRedemption(promo.id, buyerId);
    if (redemption === "held") {
      throw new AppError(
        `This code is held for an order you haven't paid for yet. Finish that payment, or try again in ${PROMO_HOLD_MINUTES} minutes.`,
        400,
        null,
        "PROMO_HELD",
      );
    }
    if (redemption === "used") {
      throw new AppError("You have already used this promo code", 400);
    }

    // A coupon scoped to specific products (vendor's "apply to this product
    // only") must only discount those items' share of the order — not the
    // whole order just because one of its items is in the cart. Without
    // real item data there's no way to verify the scope, so refuse rather
    // than silently granting the full-order discount a scoped coupon was
    // never meant to give.
    let discountBase = input.orderAmount;
    // A bundle's code is the bundle price, so it only applies when every item
    // in the bundle is in the cart, and only to those items. Before
    // 2026-12-08 bundle codes were store-wide: the code took the bundle's
    // saving off any order from that store, bundle items or not.
    if (promo.bundle) {
      if (!input.items) {
        throw new AppError("This bundle price applies to its items only.", 400, null, "PROMO_SCOPE_UNKNOWN");
      }
      const inCart = new Set(input.items.map((item) => item.productId));
      const bundleProductIds = promo.bundle.items.map((item) => item.productId);
      if (bundleProductIds.length === 0 || !bundleProductIds.every((id) => inCart.has(id))) {
        throw new AppError(`Add every item in "${promo.bundle.name}" to your cart to get the bundle price.`, 400, null, "BUNDLE_INCOMPLETE");
      }
      const bundleSet = new Set(bundleProductIds);
      discountBase = input.items.filter((item) => bundleSet.has(item.productId)).reduce((sum, item) => sum + item.amount, 0);
      return this.promoResult(promo, vendor, Math.min(promo.value, discountBase));
    }
    // A flash sale's code is a per-unit price cut on one product: each unit
    // of that product in the cart gets it, nothing else does.
    if (promo.flashSale) {
      if (!input.items) {
        throw new AppError("This sale price applies to its product only.", 400, null, "PROMO_SCOPE_UNKNOWN");
      }
      const lines = input.items.filter((item) => item.productId === promo.flashSale!.productId);
      const units = lines.reduce((sum, item) => sum + Math.max(1, item.quantity ?? 1), 0);
      discountBase = lines.reduce((sum, item) => sum + item.amount, 0);
      if (discountBase <= 0) {
        throw new AppError("This sale price doesn't apply to any items in your cart", 400, null, "PROMO_NOT_APPLICABLE");
      }
      return this.promoResult(promo, vendor, Math.min(promo.value * units, discountBase));
    }
    if (promo.productIds && promo.productIds.length > 0) {
      if (!input.items) {
        throw new AppError("This promo code applies to specific items only.", 400, null, "PROMO_SCOPE_UNKNOWN");
      }
      const scopedProductIds = new Set(promo.productIds);
      discountBase = input.items
        .filter((item) => scopedProductIds.has(item.productId))
        .reduce((sum, item) => sum + item.amount, 0);
      if (discountBase <= 0) {
        throw new AppError("This promo code doesn't apply to any items in your cart", 400, null, "PROMO_NOT_APPLICABLE");
      }
    }

    let discountAmount: number;
    if (promo.type === "PERCENTAGE") {
      discountAmount = Math.round((discountBase * promo.value) / 100);
    } else {
      discountAmount = Math.min(promo.value, discountBase);
    }

    return this.promoResult(promo, vendor, discountAmount);
  },

  promoResult(promo: PromoCode, vendor: { id: string; storeSlug: string }, discountAmount: number): PromoValidationResult {
    return {
      valid: true,
      discountAmount,
      code: promo.code,
      type: promo.type,
      value: promo.value,
      vendorId: vendor.id,
      storeSlug: vendor.storeSlug,
    };
  },

  async redeemPromo(
    buyerId: string,
    code: string,
    orderAmount: number,
    orderId?: string,
    context: StoreScopedPromoInput = {},
  ): Promise<number> {
    const vendor = await resolvePromoVendorForRedemption(context, orderId);
    const result = await this.validatePromo(buyerId, { code, orderAmount, vendorId: vendor.id });

    const now = new Date();
    return prisma.$transaction(async (tx) => {
      if (orderId) {
        const existingRedemption = await tx.promoRedemption.findFirst({
          where: { orderId, buyerId },
          select: { id: true },
        });
        if (existingRedemption) {
          throw new AppError("Only one promo code can be applied per order", 409);
        }
      }

      const rows: number = await tx.$executeRaw`
        UPDATE "PromoCode"
        SET "usedCount" = "usedCount" + 1, "updatedAt" = NOW()
        WHERE "code" = ${code}
          AND "vendorId" = ${vendor.id}
          AND "isActive" = true
          AND "validFrom" <= ${now}
          AND ("validUntil" IS NULL OR "validUntil" >= ${now})
          AND ("maxUses" IS NULL OR "usedCount" < "maxUses")
      `;

      if (rows !== 1) {
        throw new AppError("Promo no longer available", 409);
      }

      const promo = await tx.promoCode.findFirstOrThrow({
        where: { code, vendorId: vendor.id },
      });

      await tx.promoRedemption.create({
        data: {
          promoCodeId: promo.id,
          buyerId,
          orderId,
          discountAmount: result.discountAmount,
        },
      });

      return result.discountAmount;
    });
  },
};
