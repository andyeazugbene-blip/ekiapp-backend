import type { Prisma } from "@prisma/client";
import { vendorMilestoneNotificationsService } from "../vendors/vendor-milestone-notifications.service";
import type { Product, ProductStatus } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { deliveryRegion } from "../../shared/delivery-eligibility";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { currencyFromCountry } from "../../shared/currency";
import { AppError } from "../../shared/errors/app-error";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { isSellerReadinessGateActive, purchasableVendorWhere } from "./seller-readiness";
import { enqueueProductStockDepleted } from "./product-stock-events";
import { enqueueProductPublished } from "./product-publication-events";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";
import type {
  CreateProductInput,
  ListProductsQuery,
  UpdateProductInput,
} from "./products.types";
import { launchSettingsService } from "../admin/launch-settings.service";
import { countryNamesForMarketCode, resolveMarketCode } from "../../shared/currency";
import { describeKit } from "./kit-contents";
import { decodeRankCursor, encodeRankCursor, productScore } from "./product-ranking";

// Acceptance audit fix: a suspended vendor must not be able to write
// anything (matches the existing, established convention in
// promos.service.ts/bundles.service.ts/flash-sales.service.ts — a
// suspended vendor's own write attempts get the same 404 an unauthorized
// caller would, not a message revealing suspension state).
async function getVendorWithVerification(userId: string): Promise<{ id: string; currency: string }> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: { id: true, currency: true, country: true, isSuspended: true, sellingCategories: { select: { category: true } } },
  });
  if (!vendor || vendor.isSuspended) {
    throw new AppError("Vendor profile not found", 404);
  }
  // No rows means a Foodstuffs seller from before categories existed.
  if (vendor.sellingCategories?.length && !vendor.sellingCategories.some((entry) => entry.category === "FOODSTUFFS")) {
    throw new AppError("Add Foodstuffs to your store before listing foodstuff", 403, undefined, "FOODSTUFFS_NOT_ADDED");
  }
  const currency = vendor.currency || currencyFromCountry(vendor.country);
  return { id: vendor.id, currency };
}

// Permissive on purpose — used by read paths (listMyProducts,
// getMyProductById) too, and a suspended vendor must still be able to see
// their own dashboard/listings. Write paths that could reactivate/expose a
// product (updateProduct) use getVendorIdForWrite below instead.
async function getVendorIdForUser(userId: string): Promise<string> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (!vendor) {
    throw new AppError("Vendor profile required", 403);
  }
  return vendor.id;
}

// Acceptance audit fix: a suspended vendor must not be able to write —
// same 404-as-not-found convention as promos/bundles/flash-sales.service.ts.
async function getVendorForWrite(userId: string): Promise<{ id: string }> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: { id: true, isSuspended: true },
  });
  if (!vendor || vendor.isSuspended) {
    throw new AppError("Vendor profile not found", 404);
  }
  return { id: vendor.id };
}

const RANKING_CANDIDATE_LIMIT = 5000;
const PERFORMANCE_WINDOW_DAYS = 90;
const RANKED_PAID_STATUSES = ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED", "AUTO_RELEASED", "PAYMENT_SECURED", "VENDOR_CONFIRMED"] as const;

/** Scores light rows, then loads only the page being returned. */
async function listRankedProducts(where: Prisma.ProductWhereInput, query: ListProductsQuery, viewerId?: string) {
  const candidates = await prisma.product.findMany({
    where,
    select: { id: true, vendorId: true, title: true, category: true, description: true, stock: true, createdAt: true, vendor: { select: { createdAt: true } } },
    orderBy: CURSOR_ORDER_BY,
    take: RANKING_CANDIDATE_LIMIT,
  });
  const productIds = candidates.map((c) => c.id);
  const vendorIds = [...new Set(candidates.map((c) => c.vendorId))];
  const since = new Date(Date.now() - PERFORMANCE_WINDOW_DAYS * 86_400_000);
  const [sales, ratings, soldVendors, viewer, boostDays] = await Promise.all([
    prisma.orderItem.groupBy({ by: ["productId"], where: { productId: { in: productIds }, order: { status: { in: [...RANKED_PAID_STATUSES] }, createdAt: { gte: since } } }, _sum: { quantity: true } }),
    prisma.review.groupBy({ by: ["vendorId"], where: { vendorId: { in: vendorIds }, status: "APPROVED" }, _avg: { rating: true } }),
    prisma.orderItem.findMany({ where: { vendorId: { in: vendorIds }, order: { status: { in: [...RANKED_PAID_STATUSES] } } }, select: { vendorId: true }, distinct: ["vendorId"] }),
    viewerId ? prisma.user.findUnique({ where: { id: viewerId }, select: { country: true } }) : null,
    launchSettingsService.get("NEW_VENDOR_BOOST_DAYS"),
  ]);
  const countryForms = viewer?.country ? [...countryNameForms(viewer.country), deliveryRegion(viewer.country) ?? []].flat() : [];
  const deliveringVendors = countryForms.length
    ? await prisma.deliveryZone.findMany({ where: { vendorId: { in: vendorIds }, isActive: true, country: { in: countryForms } }, select: { vendorId: true }, distinct: ["vendorId"] })
    : [];
  const unitsSold = new Map(sales.map((s) => [s.productId, s._sum.quantity ?? 0]));
  const rating = new Map(ratings.map((r) => [r.vendorId, r._avg.rating]));
  const hasSold = new Set(soldVendors.map((v) => v.vendorId));
  const delivers = new Set(deliveringVendors.map((v) => v.vendorId));
  const scored = candidates.map((c) => ({
    id: c.id,
    score: query.sort === "popular"
      ? unitsSold.get(c.id) ?? 0
      : productScore(c, {
          search: query.search,
          unitsSold: unitsSold.get(c.id) ?? 0,
          vendorRating: rating.get(c.vendorId) ?? null,
          deliversToViewer: delivers.has(c.vendorId),
          newVendor: !hasSold.has(c.vendorId) && boostDays > 0 && Date.now() - c.vendor.createdAt.getTime() < boostDays * 86_400_000,
        }),
    createdAt: c.createdAt.getTime(),
  }));
  // Newest then id breaks ties, so pages don't shift between requests.
  scored.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  const offset = decodeRankCursor(query.cursor);
  const pageIds = scored.slice(offset, offset + query.limit).map((s) => s.id);
  const rows = await prisma.product.findMany({
    where: { id: { in: pageIds } },
    include: { vendor: { select: { storeName: true, city: true, userId: true } } },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const items = pageIds.map((id) => byId.get(id)).filter((row): row is (typeof rows)[number] => Boolean(row));
  const next = offset + query.limit;
  return { items, nextCursor: next < scored.length ? encodeRankCursor(next) : null };
}

function countryNameForms(country: string): string[] {
  const code = resolveMarketCode(country);
  return [...new Set([country, ...(code ? [code, ...countryNamesForMarketCode(code)] : [])])];
}

export async function nextProductCode(): Promise<string> {
  const last = await prisma.product.findFirst({
    // A code in any other format must not stop new codes being issued.
    where: { productCode: { startsWith: "EKI-" } },
    orderBy: { productCode: "desc" },
    select: { productCode: true },
  });
  const lastNumber = Number((last?.productCode ?? "EKI-010100").replace("EKI-", ""));
  return `EKI-${String((Number.isFinite(lastNumber) ? lastNumber : 10100) + 1).padStart(6, "0")}`;
}

/** Publish-check shared by vendor create and admin restore. */
export function isProductComplete(p: { images: string[] | null | undefined; priceInCents: number }): boolean {
  return (p.images?.length ?? 0) > 0 && p.priceInCents > 0;
}

/**
 * Policy change (19 Oct 2026, explicit owner decision): a vendor may
 * publish and sell live the moment a listing is complete — identity
 * verification is required only at withdrawal time (see
 * payouts.service.ts's createRequest), never to go live. Previously a
 * complete-but-unverified listing sat in PENDING_ACTIVATION until the
 * vendor verified; that state is no longer reachable from any normal
 * create/update flow (kept in the enum for admin/historical rows only —
 * see the 20261019_publish_pending_activation_on_verification_removal
 * migration, which flips every existing one to PUBLISHED once). An
 * incomplete listing is always DRAFT — there's nothing to activate yet.
 * isActive is kept in sync as a plain derived value:
 * `isActive = (status === "PUBLISHED")`, since every other query in the
 * codebase (cart, checkout, buyer feed, automations) still reads isActive
 * as the one enforced visibility gate.
 */
export function computeProductStatus(params: { complete: boolean }): ProductStatus {
  return params.complete ? "PUBLISHED" : "DRAFT";
}

/** Two listings in one store can't share a name. Says so instead of a server error. */
function sameName(error: unknown): void {
  const { code, meta } = (error ?? {}) as { code?: string; meta?: { target?: unknown } };
  if (code === "P2002" && String(meta?.target ?? "").includes("title")) {
    throw new AppError("You already have a listing with this name. Change the name or edit that listing.", 409, null, "SAME_NAME");
  }
}

/**
 * Putting a draft or a paused listing back on sale counts toward the free
 * allowance too. Part of the Home Cook launch: until it is switched on, only
 * adding a new listing is checked, as before.
 */
async function assertRoomToGoLive(vendorId: string): Promise<void> {
  if (await launchSettingsService.isOn("HOME_COOK")) await subscriptionsService.enforceProductLimit(vendorId);
}

export const productsService = {
  async createProduct(userId: string, input: CreateProductInput): Promise<Product> {
    const vendor = await getVendorWithVerification(userId);

    // A complete listing (image + price > 0, handbook 14.6) publishes
    // immediately regardless of verification state — identity
    // verification is required only at withdrawal time (payouts.service
    // .ts's createRequest), never to go live. See computeProductStatus().
    const complete = isProductComplete({ images: input.images ?? [], priceInCents: input.priceAmount });
    const status = computeProductStatus({ complete: complete && !input.asDraft });

    // The plan limit counts live listings, so a draft is always welcome.
    if (!input.asDraft) await subscriptionsService.enforceProductLimit(vendor.id);

    // Product currency ALWAYS inherits from vendor — input.currency is ignored
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const created = await prisma.$transaction(async (tx) => {
          const product = await tx.product.create({
            data: {
            productCode: await nextProductCode(),
            vendorId: vendor.id,
            title: input.title,
            description: input.description,
            priceInCents: input.priceAmount,
            costAmount: input.costAmount,
            costCurrency: input.costAmount === undefined ? undefined : input.costCurrency ?? vendor.currency,
            currency: vendor.currency,
            images: input.images ?? [],
            category: input.category,
            stock: input.stock ?? 0,
            weightGrams: input.weightGrams,
            weightUnit: input.weightUnit ?? "kg",
            status,
            isActive: status === "PUBLISHED",
            publishedAt: status === "PUBLISHED" ? new Date() : null,
            },
          });
          if (product.isActive && product.status === "PUBLISHED") {
            await enqueueProductPublished(tx, product, { actorType: "vendor", actorId: userId, source: "vendor_app" });
          }
          return product;
        });
        if (created.isActive) {
          void dispatchNotificationsAfterCommit();
          void vendorMilestoneNotificationsService.recordStoreReady(vendor.id);
          if (process.env.R09_PUBLICATION_CONFIRMED_ENABLED !== "true") {
            void vendorMilestoneNotificationsService.maybeSendStoreReady(vendor.id);
          }
        }
        return created;
      } catch (error: any) {
        sameName(error);
        if (error?.code !== "P2002" || !String(error?.meta?.target ?? "").includes("productCode")) throw error;
      }
    }
    throw new AppError("Could not allocate product code", 409);
  },

  async updateProduct(
    userId: string,
    productId: string,
    input: UpdateProductInput,
  ): Promise<Product> {
    const vendor = await getVendorForWrite(userId);
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      throw new AppError("Product not found", 404);
    }
    if (product.vendorId !== vendor.id) {
      throw new AppError("Forbidden", 403);
    }
    if (product.offerType === "MEAL") {
      throw new AppError("Open this meal from your Home Cook menu to change it", 409, null, "IS_A_MEAL");
    }
    if (product.isKit) {
      throw new AppError("This is an ingredient kit. Update the app, then open it from your foodstuffs to change it.", 409, null, "IS_A_KIT");
    }

    // currency is destructured out and discarded even though UpdateProductInput
    // no longer declares it — a product's currency always inherits from its
    // vendor and must never drift from it post-creation (see createProduct).
    const { priceAmount, costAmount, costCurrency, asDraft, currency: _ignoredCurrency, ...rest } = input as UpdateProductInput & { currency?: string };

    if (product.isActive && rest.images !== undefined && !isProductComplete({ images: rest.images, priceInCents: priceAmount ?? product.priceInCents })) {
      throw new AppError("A live product needs at least one image. Add an image before removing the last one.", 400, null, "PRODUCT_INCOMPLETE");
    }
    if (product.isActive && priceAmount !== undefined && priceAmount <= 0) {
      throw new AppError("Price must be greater than zero", 400, null, "PRODUCT_INCOMPLETE");
    }

    // Re-evaluate status only from DRAFT/PENDING_ACTIVATION — those are the
    // two "not yet live" states an edit can legitimately move forward (e.g.
    // adding the missing image completes it). PUBLISHED is guarded above
    // instead of silently downgraded, and PAUSED/REJECTED are deliberate
    // vendor/admin decisions an ordinary content edit must never override.
    // PENDING_ACTIVATION itself is no longer reachable going forward (see
    // computeProductStatus()) but existing rows can still carry it until
    // their next edit flips them to PUBLISHED here.
    const statusUpdate =
      product.status === "DRAFT" || product.status === "PENDING_ACTIVATION"
        ? (() => {
            const complete = isProductComplete({
              images: rest.images !== undefined ? rest.images : product.images,
              priceInCents: priceAmount ?? product.priceInCents,
            });
            const status = computeProductStatus({ complete: complete && !asDraft });
            return { status, isActive: status === "PUBLISHED", ...(status === "PUBLISHED" ? { publishedAt: new Date() } : {}) };
          })()
        : {};
    if ("isActive" in statusUpdate && statusUpdate.isActive) await assertRoomToGoLive(vendor.id);

    const stockChanged = typeof rest.stock === "number" && rest.stock !== product.stock;
    const becamePublished = !product.isActive || product.status !== "PUBLISHED";
    const updatedProduct = await prisma.$transaction(async (tx) => {
      const data = {
        ...rest,
        ...(stockChanged ? { stockVersion: { increment: 1 } } : {}),
        ...(priceAmount !== undefined ? { priceInCents: priceAmount } : {}),
        ...(costAmount !== undefined
          ? {
              costAmount,
              costCurrency: costAmount === null ? null : costCurrency ?? product.currency,
            }
          : costCurrency !== undefined
            ? { costCurrency }
            : {}),
        ...statusUpdate,
      };
      if (stockChanged) {
        const claimed = await tx.product.updateMany({
          where: { id: productId, stock: product.stock, stockVersion: product.stockVersion },
          data,
        });
        if (!claimed.count) throw new AppError("Product stock changed concurrently. Refresh and try again.", 409, null, "STOCK_CHANGED");
        const current = await tx.product.findUniqueOrThrow({ where: { id: productId } });
        if (becamePublished && current.isActive && current.status === "PUBLISHED") {
          await enqueueProductPublished(tx, current, { actorType: "vendor", actorId: userId, source: "vendor_app" });
        }
        if (product.stock > 0 && current.stock === 0) {
          await enqueueProductStockDepleted(tx, { product: current, stockDecrementedBy: product.stock, actorId: userId, actorType: "user" });
        }
        return current;
      }
      const current = await tx.product.update({ where: { id: productId }, data });
      if (becamePublished && current.isActive && current.status === "PUBLISHED") {
        await enqueueProductPublished(tx, current, { actorType: "vendor", actorId: userId, source: "vendor_app" });
      }
      return current;
    }).catch((error: unknown) => {
      sameName(error);
      throw error;
    });
    if ((becamePublished && updatedProduct.isActive && updatedProduct.status === "PUBLISHED")
      || (stockChanged && product.stock > 0 && updatedProduct.stock === 0)) void dispatchNotificationsAfterCommit();
    return updatedProduct;
  },

  async listMyProducts(userId: string): Promise<Product[]> {
    const vendorId = await getVendorIdForUser(userId);
    return prisma.product.findMany({
      where: { vendorId, offerType: "FOODSTUFF" },
      orderBy: CURSOR_ORDER_BY,
    });
  },

  async getMyProductById(userId: string, productId: string): Promise<Product> {
    const vendorId = await getVendorIdForUser(userId);
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product || product.vendorId !== vendorId) {
      throw new AppError("Product not found", 404);
    }
    return product;
  },

  async disableProduct(userId: string, productId: string): Promise<Product> {
    const vendorId = await getVendorIdForUser(userId);
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      throw new AppError("Product not found", 404);
    }
    if (product.vendorId !== vendorId) {
      throw new AppError("Forbidden", 403);
    }
    if (product.offerType === "MEAL") {
      throw new AppError("Open this meal from your Home Cook menu to change it", 409, null, "IS_A_MEAL");
    }

    return prisma.product.update({
      where: { id: productId },
      // Vendor-initiated pause: temporarily unavailable, no issue to
      // resolve (distinct from admin REJECTED — see admin-products.service.ts).
      data: { isActive: false, status: "PAUSED" },
    });
  },

  /** Symmetric to disableProduct — a vendor un-pausing their own listing. */
  async resumeProduct(userId: string, productId: string): Promise<Product> {
    const vendor = await getVendorForWrite(userId);
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      throw new AppError("Product not found", 404);
    }
    if (product.vendorId !== vendor.id) {
      throw new AppError("Forbidden", 403);
    }
    if (product.offerType === "MEAL") {
      throw new AppError("Open this meal from your Home Cook menu to change it", 409, null, "IS_A_MEAL");
    }
    if (product.status !== "PAUSED") {
      throw new AppError("Only a paused listing can be resumed this way.", 409, null, "NOT_PAUSED");
    }

    const complete = isProductComplete({ images: product.images, priceInCents: product.priceInCents });
    const status = computeProductStatus({ complete });
    if (status === "PUBLISHED") await assertRoomToGoLive(vendor.id);
    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.product.update({
        where: { id: productId },
        data: { status, isActive: status === "PUBLISHED", ...(status === "PUBLISHED" ? { publishedAt: new Date() } : {}) },
      });
      if (current.isActive && current.status === "PUBLISHED") {
        await enqueueProductPublished(tx, current, { actorType: "vendor", actorId: userId, source: "vendor_app_resume" });
      }
      return current;
    });
    if (updated.isActive && updated.status === "PUBLISHED") void dispatchNotificationsAfterCommit();
    return updated;
  },

  async listActiveProducts(
    query: ListProductsQuery,
    viewerIsTest = false,
    viewerId?: string,
  ): Promise<{ items: Array<Product & { vendor: { storeName: string; city: string | null; userId: string } }>; nextCursor: string | null }> {
    const where: Prisma.ProductWhereInput = {
        isActive: true,
        // B15: hide products whose seller cannot receive payment.
        vendor: { isTest: viewerIsTest, ...((await isSellerReadinessGateActive()) ? purchasableVendorWhere() : {}) },
        ...(query.category ? { category: query.category } : {}),
        ...(query.vendorId ? { vendorId: query.vendorId } : {}),
        ...(query.search
          ? { OR: [
              { title: { contains: query.search, mode: "insensitive" as const } },
              { category: { contains: query.search, mode: "insensitive" as const } },
              { description: { contains: query.search, mode: "insensitive" as const } },
            ] }
          : {}),
    };

    // A store's own list stays newest first. Marketplace lists are ranked.
    const ranked = query.sort ? query.sort !== "newest" : !query.vendorId;
    if (ranked) return listRankedProducts(where, query, viewerId);

    const items = await prisma.product.findMany({
      where,
      include: {
        vendor: {
          select: {
            storeName: true,
            city: true,
            userId: true,
          },
        },
      },
      orderBy: CURSOR_ORDER_BY,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    let nextCursor: string | null = null;
    if (items.length > query.limit) {
      const next = items.pop();
      nextCursor = next?.id ?? null;
    }

    return { items, nextCursor };
  },

  async getProductById(productId: string, viewerIsTest = false): Promise<Product & { vendor: { storeName: string; city: string | null; userId: string } }> {
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: {
        vendor: {
          select: {
            storeName: true,
            city: true,
            userId: true,
            isTest: true,
          },
        },
      },
    });
    if (!product || !product.isActive || product.vendor.isTest !== viewerIsTest) {
      throw new AppError("Product not found", 404);
    }
    // Every app version shows the description, so what is in a kit is always there to read before buying.
    return product.isKit ? { ...product, description: await describeKit(product.id, product.description) } : product;
  },
};
