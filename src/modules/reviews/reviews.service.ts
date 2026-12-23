import type { Prisma, Review } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { AppError } from "../../shared/errors/app-error";
import { photosOf, usablePhotos } from "./review-photos";
import { shareWording } from "./review-share";
import type { AdminListReviewsQuery, CreateReviewInput, ListReviewsQuery, ModerateReviewInput } from "./reviews.types";

interface PublicReview {
  id: string; vendorId: string; productId: string | null;
  rating: number; comment: string | null;
  buyerDisplayName: string; buyerName: string;
  photos: string[];
  createdAt: Date;
}
interface PublicReviewsResponse { items: PublicReview[]; nextCursor: string | null; averageRating: number | null; totalReviews: number; }

function safeBuyerDisplayName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "Anonymous";
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1].charAt(0).toUpperCase()}.`;
}

export const reviewsService = {
  async createReview(buyerId: string, input: CreateReviewInput): Promise<Review> {
    const order = await prisma.order.findUnique({ where: { id: input.orderId }, select: { id: true, buyerId: true, guestLinkPending: true, status: true, vendorId: true } });
    if (!order) throw new AppError("Order not found", 404);
    if (order.buyerId !== buyerId || order.guestLinkPending) throw new AppError("Forbidden", 403);
    const reviewable = new Set(["PAID","CONFIRMED","PROCESSING","DISPATCHED","IN_TRANSIT","DELIVERED","COMPLETED","PAYMENT_SECURED","VENDOR_CONFIRMED","AUTO_RELEASED"]);
    if (!reviewable.has(order.status)) throw new AppError("Order not yet reviewable", 400);
    if (order.vendorId && order.vendorId !== input.vendorId) throw new AppError("Vendor mismatch", 400);
    if (input.productId) {
      if (!(await prisma.product.findUnique({ where: { id: input.productId } }))) throw new AppError("Product not found", 404);
      if (!(await prisma.orderItem.findFirst({ where: { orderId: input.orderId, productId: input.productId } }))) throw new AppError("Product not in order", 400);
    }
    const existing = await prisma.review.findFirst({ where: { buyerId, orderId: input.orderId, productId: input.productId ?? null } });
    if (existing) throw new AppError("Already reviewed", 409);
    const store = input.shareOk ? await prisma.vendor.findUnique({ where: { id: input.vendorId }, select: { storeName: true } }) : null;
    const share = store ? { shareOk: true, shareOkAt: new Date(), shareWording: shareWording(store.storeName) } : {};
    const photoIds = await usablePhotos(buyerId, input.photoIds ?? []);
    const created = await prisma.review.create({ data: { ...(photoIds.length > 0 ? { photoIds } : {}), buyerId, vendorId: input.vendorId, productId: input.productId ?? null, orderId: input.orderId, rating: input.rating, comment: input.comment ?? null, status: "PENDING", ...share } });
    if (photoIds.length > 0) await prisma.uploadAsset.updateMany({ where: { id: { in: photoIds } }, data: { entityType: "review", entityId: created.id } });
    return created;
  },

  async listPublicReviews(query: ListReviewsQuery): Promise<PublicReviewsResponse> {
    const where = { status: "APPROVED" as const, ...(query.vendorId ? { vendorId: query.vendorId } : {}), ...(query.productId ? { productId: query.productId } : {}) };
    const [rawItems, agg, totalReviews] = await Promise.all([
      prisma.review.findMany({ where, orderBy: CURSOR_ORDER_BY, take: query.limit + 1, ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}) }),
      prisma.review.aggregate({ where, _avg: { rating: true } }),
      prisma.review.count({ where }),
    ]);
    let nextCursor: string | null = null;
    let items = rawItems;
    if (items.length > query.limit) { const next = items.pop(); nextCursor = next?.id ?? null; }
    const buyerIds = [...new Set(items.map(r => r.buyerId))];
    const buyers = buyerIds.length === 0 ? [] : await prisma.user.findMany({ where: { id: { in: buyerIds } }, select: { id: true, name: true } });
    const nameMap = new Map(buyers.map(b => [b.id, safeBuyerDisplayName(b.name)]));
    const photos = await photosOf(items);
    return { items: items.map((r: any) => ({ photos: photos.get(r.id) ?? [], id: r.id, vendorId: r.vendorId, productId: r.productId, rating: r.rating, comment: r.comment, buyerDisplayName: nameMap.get(r.buyerId) ?? "Anonymous", buyerName: nameMap.get(r.buyerId) ?? "Anonymous", createdAt: r.createdAt })), nextCursor, averageRating: agg._avg.rating, totalReviews };
  },

  async adminListReviews(query: AdminListReviewsQuery): Promise<{ items: any[]; nextCursor: string | null; counts: Record<string, number> }> {
    const searchClause: Prisma.ReviewWhereInput = query.q
      ? { OR: [{ comment: { contains: query.q, mode: "insensitive" } }] }
      : {};
    const where: Prisma.ReviewWhereInput = { ...(query.status ? { status: query.status } : {}), ...searchClause };

    const [items, statusCounts] = await Promise.all([
      prisma.review.findMany({
        where,
        orderBy: CURSOR_ORDER_BY, take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      }),
      // Real counts per status, independent of the current page/filter, so
      // the admin UI can show accurate totals without loading every review
      // (previously capped at a single 100-row fetch).
      prisma.review.groupBy({ by: ["status"], _count: { id: true } }),
    ]);
    let nextCursor: string | null = null;
    if (items.length > query.limit) { const next = items.pop(); nextCursor = next?.id ?? null; }
    const vids = [...new Set(items.map(r => r.vendorId))];
    const bids = [...new Set(items.map(r => r.buyerId))];
    const pids = [...new Set(items.map(r => r.productId).filter((id): id is string => !!id))];
    const [vendors, buyers, products] = await Promise.all([
      vids.length ? prisma.vendor.findMany({ where: { id: { in: vids } }, select: { id: true, storeName: true } }) : [],
      bids.length ? prisma.user.findMany({ where: { id: { in: bids } }, select: { id: true, name: true } }) : [],
      pids.length ? prisma.product.findMany({ where: { id: { in: pids } }, select: { id: true, title: true } }) : [],
    ]);
    const vm: Map<string, string> = new Map(); vendors.forEach((v: any) => vm.set(v.id, v.storeName));
    const bm: Map<string, string> = new Map(); buyers.forEach((b: any) => bm.set(b.id, b.name));
    // Review has no title column of its own — the admin-web table's
    // "Product" column previously always rendered the literal fallback
    // string "Product" for every row (real Review rows never had a
    // .title field to fall back from). Join the real product title.
    const pm: Map<string, string> = new Map(); products.forEach((p: any) => pm.set(p.id, p.title));
    const photos = await photosOf(items);
    const counts: Record<string, number> = {};
    for (const row of statusCounts) counts[row.status] = row._count.id;
    return {
      items: items.map(r => ({
        ...r,
        photos: photos.get(r.id) ?? [],
        vendorName: vm.get(r.vendorId) ?? null,
        buyerName: bm.get(r.buyerId) ?? null,
        productTitle: r.productId ? (pm.get(r.productId) ?? null) : null,
      })),
      nextCursor,
      counts,
    };
  },

  async moderateReview(reviewId: string, adminId: string, input: ModerateReviewInput): Promise<Review> {
    const review = await prisma.review.findUnique({ where: { id: reviewId } });
    if (!review) throw new AppError("Review not found", 404);
    return prisma.review.update({ where: { id: reviewId }, data: { status: input.status, moderatedBy: adminId, moderatedAt: new Date() } });
  },

  async getVendorAverageRating(vendorId: string): Promise<number | null> {
    const agg = await prisma.review.aggregate({ where: { vendorId, status: "APPROVED" }, _avg: { rating: true } });
    return agg._avg.rating;
  },

  async listMyReviews(buyerId: string, query: { limit: number; cursor?: string }): Promise<{ items: Array<{ id: string; vendorId: string; productId: string | null; orderId: string; rating: number; comment: string | null; status: string; createdAt: Date }>; nextCursor: string | null }> {
    const items = await prisma.review.findMany({ where: { buyerId }, orderBy: CURSOR_ORDER_BY, take: query.limit + 1, ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}), select: { id: true, vendorId: true, productId: true, orderId: true, rating: true, comment: true, status: true, createdAt: true } });
    let nextCursor: string | null = null;
    if (items.length > query.limit) { const next = items.pop(); nextCursor = next?.id ?? null; }
    return { items, nextCursor };
  },
};
