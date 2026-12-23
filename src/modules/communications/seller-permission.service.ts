import { OrderStatus, Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { publicOrigin } from "../public-stores/public-seo";
import { readSignedId, signId } from "../../shared/utils/signed-id";

/**
 * A buyer's permission for one store to send them offers, asked separately for
 * email and for WhatsApp. It covers that store and that way only: it is not User.marketingConsentAt, which is Eki's own
 * marketing, and it never lets a store message a buyer another way.
 */

const PURPOSE = "seller-email";
export const SELLER_EMAIL_WORDING_VERSION = "2026-12-21";

export function sellerEmailWording(storeName: string): string {
  return `Email me offers and news from ${storeName}. I can unsubscribe at any time.`;
}

export const SELLER_WHATSAPP_WORDING_VERSION = "2026-12-23";
export function sellerWhatsAppWording(storeName: string): string {
  return `WhatsApp me offers and news from ${storeName} on the phone number above. Eki sends them for ${storeName}. Reply STOP at any time.`;
}

export type SellerChannel = "EMAIL" | "WHATSAPP";
export type SellerPermissionState = "granted" | "withdrawn";

export const sellerPermissionService = {
  /**
   * Saved with the order, inside the same transaction. It has no effect until
   * that order is paid (see statesFor), so typing someone else's email at an
   * unpaid checkout signs nobody up.
   */
  async grantAtCheckout(tx: Prisma.TransactionClient, input: { vendorId: string; userId: string; orderId: string; storeName: string; channel?: SellerChannel; destination?: string }): Promise<void> {
    const channel = input.channel ?? "EMAIL";
    const key = { vendorId_userId_channel: { vendorId: input.vendorId, userId: input.userId, channel } };
    const current = await tx.sellerPermission.findUnique({ where: key, select: { status: true, orderId: true, destination: true } });
    if (current?.status === "GRANTED" && (!input.destination || current.destination === input.destination)) {
      const paid = current.orderId ? await tx.order.count({ where: { id: current.orderId, status: { notIn: [...UNPAID] } } }) : 0;
      if (paid > 0) return;
    }
    const grant = {
      status: "GRANTED",
      wording: channel === "EMAIL" ? sellerEmailWording(input.storeName) : sellerWhatsAppWording(input.storeName),
      wordingVersion: channel === "EMAIL" ? SELLER_EMAIL_WORDING_VERSION : SELLER_WHATSAPP_WORDING_VERSION,
      source: "web_checkout",
      destination: input.destination ?? null,
      orderId: input.orderId,
      grantedAt: new Date(),
      withdrawnAt: null,
    };
    await tx.sellerPermission.upsert({
      where: key,
      create: { vendorId: input.vendorId, userId: input.userId, channel, ...grant },
      update: grant,
    });
  },

  /** Where each buyer stands with this store. A buyer who never answered isn't in the map. */
  async statesFor(vendorId: string, userIds: string[], channel: SellerChannel = "EMAIL"): Promise<Map<string, { state: SellerPermissionState; permissionId: string; destination: string | null }>> {
    if (userIds.length === 0) return new Map();
    const rows = await prisma.sellerPermission.findMany({
      where: { vendorId, channel, userId: { in: userIds } },
      select: { id: true, userId: true, status: true, orderId: true, destination: true },
    });
    const orderIds = rows.flatMap((row) => (row.status === "GRANTED" && row.orderId ? [row.orderId] : []));
    const paid = orderIds.length > 0
      ? new Set((await prisma.order.findMany({ where: { id: { in: orderIds }, status: { notIn: [...UNPAID] } }, select: { id: true } })).map((order) => order.id))
      : new Set<string>();
    const states = new Map<string, { state: SellerPermissionState; permissionId: string; destination: string | null }>();
    for (const row of rows) {
      if (row.status === "WITHDRAWN") states.set(row.userId, { state: "withdrawn", permissionId: row.id, destination: row.destination });
      else if (row.orderId && paid.has(row.orderId)) states.set(row.userId, { state: "granted", permissionId: row.id, destination: row.destination });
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
    await prisma.sellerPermission.updateMany({ where: { vendorId, userId, status: "GRANTED" }, data: stopped });
  },

  /** STOP on WhatsApp. Every seller writes from Eki's one number, so it stops all of them. */
  async stopNumber(destination: string): Promise<void> {
    await prisma.sellerPermission.updateMany({ where: { destination, channel: "WHATSAPP", status: "GRANTED" }, data: { status: "WITHDRAWN", withdrawnAt: new Date() } });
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
