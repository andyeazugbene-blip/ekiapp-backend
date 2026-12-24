import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { isInactiveBuyer, isOfferAudience, type OfferAudience } from "./vendor-offer-audience.service";
import { messagesService } from "../messages/messages.service";

export async function sendVendorOffer(request: Request, response: Response): Promise<void> {
  const userId = requireUserId(request);
  const { buyerIds, message, audience, buyerId, productId } = (request.body ?? {}) as Record<string, unknown>;
  if (typeof message !== "string") throw new AppError("message is required", 400);
  if (audience !== undefined && !isOfferAudience(audience)) throw new AppError("Unknown audience", 400);
  if (audience === undefined && (!Array.isArray(buyerIds) || !buyerIds.every((id) => typeof id === "string"))) {
    throw new AppError("audience or buyerIds is required", 400);
  }
  response.status(200).json(await messagesService.sendVendorOffer(userId, {
    message,
    audience: audience as OfferAudience | undefined,
    buyerId: typeof buyerId === "string" ? buyerId : undefined,
    productId: typeof productId === "string" ? productId : undefined,
    buyerIds: audience === undefined ? (buyerIds as string[]) : undefined,
  }));
}

/** GET /api/vendors/me/offers/audience — who an offer would reach, and who would be left out and why. */
export async function previewVendorOfferAudience(request: Request, response: Response): Promise<void> {
  const userId = requireUserId(request);
  const { audience, buyerId, productId } = request.query;
  if (!isOfferAudience(audience)) throw new AppError("Unknown audience", 400);
  response.status(200).json(await messagesService.previewVendorOfferAudience(userId, {
    audience,
    buyerId: typeof buyerId === "string" ? buyerId : undefined,
    productId: typeof productId === "string" ? productId : undefined,
  }));
}

function requireUserId(request: Request): string {
  if (!request.user) throw new AppError("Unauthorized", 401);
  return request.user.id;
}

async function getVendorId(userId: string): Promise<string> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (!vendor) throw new AppError("Vendor profile required", 403);
  return vendor.id;
}

/** D04: the same rules as offers and Buyer insights, so the numbers agree. */
const BUYER_FILTERS = ["regulars", "new", "quiet", "following", "waitlist"] as const;

/**
 * GET /api/vendors/me/buyers
 * Returns buyers who have purchased from this vendor.
 */
export async function listVendorBuyers(request: Request, response: Response): Promise<void> {
  const vendorId = await getVendorId(requireUserId(request));

  const limit = Math.min(Math.max(Number(request.query.limit) || 20, 1), 100);
  const cursor = typeof request.query.cursor === "string" ? request.query.cursor : undefined;
  const filter = BUYER_FILTERS.find((entry) => entry === request.query.filter);
  if (request.query.filter !== undefined && !filter) throw new AppError("Unknown filter", 400);
  // People who follow or wait but never bought stay a number: the seller hasn't been given their name.
  const [follows, waiting] = await Promise.all([
    prisma.vendorFollow.findMany({ where: { vendorId }, select: { userId: true } }),
    prisma.demandAlert.findMany({ where: { vendorId, kind: "WAITLIST", status: "WAITING" }, select: { userId: true, email: true } }),
  ]);
  const following = new Set(follows.map((row) => row.userId));
  const waitingIds = new Set(waiting.map((row) => row.userId));

  // The database adds up each buyer, so a busy store never loads every order it has had.
  const bought = { vendorId, status: { notIn: ["PENDING" as const, "FAILED" as const, "CANCELLED" as const] } };
  const totals = await prisma.order.groupBy({ by: ["buyerId"], where: bought, _count: { _all: true }, _sum: { totalAmount: true }, _max: { createdAt: true } });
  let buyers = totals
    .map((row) => ({ buyerId: row.buyerId, totalOrders: row._count._all, totalSpent: row._sum.totalAmount ?? 0, lastOrderAt: row._max.createdAt as Date }))
    .sort((a, b) => b.totalSpent - a.totalSpent || (a.buyerId < b.buyerId ? -1 : 1));

  if (filter === "regulars") buyers = buyers.filter((buyer) => buyer.totalOrders >= 2);
  if (filter === "new") buyers = buyers.filter((buyer) => buyer.totalOrders === 1);
  if (filter === "quiet") buyers = buyers.filter((buyer) => isInactiveBuyer(buyer.lastOrderAt));
  if (filter === "following") buyers = buyers.filter((buyer) => following.has(buyer.buyerId));
  if (filter === "waitlist") buyers = buyers.filter((buyer) => waitingIds.has(buyer.buyerId));

  if (cursor) {
    const idx = buyers.findIndex((b) => b.buyerId === cursor);
    if (idx >= 0) buyers = buyers.slice(idx + 1);
  }

  const hasMore = buyers.length > limit;
  const page = buyers.slice(0, limit);
  const latest = page.length ? await prisma.order.findMany({
    where: { ...bought, buyerId: { in: page.map((buyer) => buyer.buyerId) }, createdAt: { in: page.map((buyer) => buyer.lastOrderAt) } },
    select: { id: true, buyerId: true, currency: true, createdAt: true, buyer: { select: { name: true, avatar: true, country: true } } },
    orderBy: { createdAt: "asc" },
  }) : [];
  const lastOrder = new Map(latest.map((order) => [order.buyerId, order]));
  const items = page.flatMap((buyer) => {
    const last = lastOrder.get(buyer.buyerId);
    return last ? [{ ...buyer, name: last.buyer.name, country: last.buyer.country, avatar: last.buyer.avatar, currency: last.currency, lastOrderId: last.id }] : [];
  });
  const nextCursor = hasMore ? page[page.length - 1]?.buyerId ?? null : null;

  response.status(200).json({ items, nextCursor, followers: following.size, waiting: new Set(waiting.map((row) => row.email)).size });
}

/**
 * GET /api/vendors/me/buyers/:id
 * Returns detailed buyer info for a specific buyer who purchased from this vendor.
 */
export async function getVendorBuyer(request: Request, response: Response): Promise<void> {
  const vendorId = await getVendorId(requireUserId(request));
  const buyerId = String(request.params.id ?? "");
  if (!buyerId) throw new AppError("Invalid buyer id", 400);

  // Verify this buyer has orders from this vendor
  const buyerOrders = await prisma.order.findMany({
    where: {
      vendorId,
      buyerId,
      status: { notIn: ["PENDING", "FAILED", "CANCELLED"] },
    },
    include: {
      items: { select: { productTitle: true, quantity: true, totalAmount: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 10,
  });

  if (buyerOrders.length === 0) {
    throw new AppError("Buyer not found", 404);
  }

  const buyer = await prisma.user.findUnique({
    where: { id: buyerId },
    select: { id: true, name: true, country: true, avatar: true },
  });

  if (!buyer) throw new AppError("Buyer not found", 404);

  const totalOrders = await prisma.order.count({
    where: { vendorId, buyerId, status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } },
  });

  const totalSpentAgg = await prisma.order.aggregate({
    where: { vendorId, buyerId, status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } },
    _sum: { totalAmount: true },
  });

  // Top products
  const topProducts = await prisma.orderItem.groupBy({
    by: ["productTitle"],
    where: { vendorId, order: { buyerId, status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } } },
    _sum: { quantity: true, totalAmount: true },
    orderBy: { _sum: { totalAmount: "desc" } },
    take: 5,
  });

  response.status(200).json({
    buyer: {
      id: buyer.id,
      name: buyer.name,
      country: buyer.country,
      avatar: buyer.avatar,
      totalOrders,
      totalSpent: totalSpentAgg._sum?.totalAmount ?? 0,
      lastOrder: buyerOrders[0]?.createdAt ?? null,
      recentOrders: buyerOrders.slice(0, 5).map((o) => ({
        id: o.id,
        totalAmount: o.totalAmount,
        status: o.status,
        createdAt: o.createdAt,
        items: o.items,
      })),
      topProducts: topProducts.map((p) => ({
        productTitle: p.productTitle,
        totalQuantity: p._sum?.quantity ?? 0,
        totalAmount: p._sum?.totalAmount ?? 0,
      })),
    },
  });
}
