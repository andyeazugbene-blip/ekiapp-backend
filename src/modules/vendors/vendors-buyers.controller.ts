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

  // Find distinct buyers who have orders with items from this vendor
  const orders = await prisma.order.findMany({
    where: {
      vendorId,
      status: { notIn: ["PENDING", "FAILED", "CANCELLED"] },
    },
    select: {
      id: true,
      buyerId: true,
      totalAmount: true,
      currency: true,
      createdAt: true,
      buyer: { select: { id: true, name: true, avatar: true, country: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  // Aggregate per buyer
  const buyerMap = new Map<string, {
    buyerId: string;
    name: string;
    country: string | null;
    totalOrders: number;
    totalSpent: number;
    currency: string;
    lastOrderAt: Date;
    lastOrderId: string;
    avatar: string | null;
  }>();

  for (const order of orders) {
    const existing = buyerMap.get(order.buyerId);
    if (existing) {
      existing.totalOrders++;
      existing.totalSpent += order.totalAmount;
      if (order.createdAt > existing.lastOrderAt) {
        existing.lastOrderAt = order.createdAt;
        existing.lastOrderId = order.id;
      }
    } else {
      buyerMap.set(order.buyerId, {
        buyerId: order.buyerId,
        name: order.buyer.name,
        country: order.buyer.country,
        totalOrders: 1,
        totalSpent: order.totalAmount,
        currency: order.currency,
        lastOrderAt: order.createdAt,
        lastOrderId: order.id,
        avatar: order.buyer.avatar,
      });
    }
  }

  // Sort by totalSpent desc, paginate
  let buyers = [...buyerMap.values()].sort((a, b) => b.totalSpent - a.totalSpent);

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
  const items = buyers.slice(0, limit);
  const nextCursor = hasMore ? items[items.length - 1]?.buyerId ?? null : null;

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
