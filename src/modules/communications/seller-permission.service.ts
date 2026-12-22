import { OrderStatus, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { publicOrigin } from "../public-stores/public-seo";
import { readSignedId, signId } from "../../shared/utils/signed-id";

/**
 * A buyer's permission for one store to email them offers. It covers that
 * store and email only: it is not User.marketingConsentAt, which is Eki's own
 * marketing, and it never lets a store message a buyer another way.
 */

const PURPOSE = "seller-email";
export const SELLER_EMAIL_WORDING_VERSION = "2026-12-21";

export function sellerEmailWording(storeName: string): string {
  return `Email me offers and news from ${storeName}. I can unsubscribe at any time.`;
}

export type SellerPermissionState = "granted" | "withdrawn";

export const sellerPermissionService = {
  /**
   * Saved with the order, inside the same transaction. It has no effect until
   * that order is paid (see statesFor), so typing someone else's email at an
   * unpaid checkout signs nobody up.
   */
  async grantAtCheckout(tx: Prisma.TransactionClient, input: { vendorId: string; userId: string; orderId: string; storeName: string }): Promise<void> {
    const key = { vendorId_userId_channel: { vendorId: input.vendorId, userId: input.userId, channel: "EMAIL" } };
    const current = await tx.sellerPermission.findUnique({ where: key, select: { status: true, orderId: true } });
    if (current?.status === "GRANTED") {
      const paid = current.orderId ? await tx.order.count({ where: { id: current.orderId, status: { notIn: [...UNPAID] } } }) : 0;
      if (paid > 0) return;
    }
    const grant = {
      status: "GRANTED",
      wording: sellerEmailWording(input.storeName),
      wordingVersion: SELLER_EMAIL_WORDING_VERSION,
      source: "web_checkout",
      orderId: input.orderId,
      grantedAt: new Date(),
      withdrawnAt: null,
    };
    await tx.sellerPermission.upsert({
      where: key,
      create: { vendorId: input.vendorId, userId: input.userId, channel: "EMAIL", ...grant },
      update: grant,
    });
  },

  /** Where each buyer stands with this store. A buyer who never answered isn't in the map. */
  async statesFor(vendorId: string, userIds: string[]): Promise<Map<string, { state: SellerPermissionState; permissionId: string }>> {
    if (userIds.length === 0) return new Map();
    const rows = await prisma.sellerPermission.findMany({
      where: { vendorId, channel: "EMAIL", userId: { in: userIds } },
      select: { id: true, userId: true, status: true, orderId: true },
    });
    const orderIds = rows.flatMap((row) => (row.status === "GRANTED" && row.orderId ? [row.orderId] : []));
    const paid = orderIds.length > 0
      ? new Set((await prisma.order.findMany({ where: { id: { in: orderIds }, status: { notIn: [...UNPAID] } }, select: { id: true } })).map((order) => order.id))
      : new Set<string>();
    const states = new Map<string, { state: SellerPermissionState; permissionId: string }>();
    for (const row of rows) {
      if (row.status === "WITHDRAWN") states.set(row.userId, { state: "withdrawn", permissionId: row.id });
      else if (row.orderId && paid.has(row.orderId)) states.set(row.userId, { state: "granted", permissionId: row.id });
    }
    return states;
  },

  /** Returns the store's name, or null when the link isn't valid. Safe to repeat. */
  async withdrawByToken(token: string): Promise<{ storeName: string } | null> {
    const id = readSignedId(PURPOSE, token);
    if (!id) return null;
    const row = await prisma.sellerPermission.findUnique({ where: { id }, select: { vendor: { select: { storeName: true } } } });
    if (!row) return null;
    await prisma.sellerPermission.updateMany({ where: { id, status: "GRANTED" }, data: { status: "WITHDRAWN", withdrawnAt: new Date() } });
    return { storeName: row.vendor.storeName };
  },

  /** "Stop messages from this store", in the app. Works for a buyer who never answered too. */
  async stopStore(vendorId: string, userId: string, now = new Date()): Promise<void> {
    const stopped = { status: "WITHDRAWN", withdrawnAt: now };
    await prisma.sellerPermission.upsert({
      where: { vendorId_userId_channel: { vendorId, userId, channel: "EMAIL" } },
      create: { vendorId, userId, channel: "EMAIL", wording: "Stop messages from this store", wordingVersion: SELLER_EMAIL_WORDING_VERSION, source: "app", grantedAt: now, ...stopped },
      update: stopped,
    });
  },

  /** Unsubscribing from all Eki marketing also stops every store. */
  async withdrawAll(userId: string): Promise<void> {
    await prisma.sellerPermission.updateMany({ where: { userId, status: "GRANTED" }, data: { status: "WITHDRAWN", withdrawnAt: new Date() } });
  },

  unsubscribeUrl(permissionId: string): string {
    // Mail apps don't follow redirects for a one-tap unsubscribe, so use the final address.
    const base = (process.env.PUBLIC_API_URL ?? `${publicOrigin()}/api`).replace(/\/+$/, "");
    return `${base}/unsubscribe/seller?token=${encodeURIComponent(signId(PURPOSE, permissionId))}`;
  },
};

const UNPAID = [OrderStatus.PENDING, OrderStatus.FAILED] as const;
