/** Sending food to someone else (handbook F06). The payer shares a private page; Eki never messages the person who gets it. */
import type { OrderGift, OrderStatus, Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { LINK_IN_TEXT } from "../growth/link-in-text";
import { asObject, optionalText, requiredText } from "../home-cook/input";

const PURPOSE = "gift";
/** Paid, and the food hasn't changed hands yet. */
const ON_ITS_WAY: OrderStatus[] = ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "PAYMENT_SECURED", "VENDOR_CONFIRMED"];
const UNPAID: OrderStatus[] = ["PENDING", "FAILED"];

export interface GiftInput { recipientName: string; recipientPhone: string | null; fromName: string; note: string | null }

/** Null when the order is for the buyer. The page is on Eki's own address, so its words can't carry links. */
export function readGift(value: unknown): GiftInput | null {
  if (value === undefined || value === null) return null;
  const raw = asObject(value, "Gift");
  const gift: GiftInput = {
    recipientName: requiredText(raw.recipientName, "Who the gift is for", 60),
    recipientPhone: optionalText(raw.recipientPhone, "Their phone number", 30),
    fromName: requiredText(raw.fromName, "Who the gift is from", 60),
    note: optionalText(raw.note, "Your message", 300),
  };
  if (gift.recipientPhone && !/^[+()\d\s.-]{6,30}$/.test(gift.recipientPhone)) throw new AppError("Check their phone number, or leave it empty.", 400);
  if ([gift.recipientName, gift.fromName, gift.note ?? ""].some((text) => LINK_IN_TEXT.test(text))) throw new AppError("Take the web link out of your gift. Messages can only have words.", 400);
  return gift;
}

export async function assertGiftsOn(gift: GiftInput | null | undefined): Promise<void> {
  if (gift && !(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Gifts aren't available right now. Untick the gift box to carry on.", 409, undefined, "GIFTS_OFF");
}

export async function saveGift(tx: Prisma.TransactionClient, checkoutId: string, gift: GiftInput | null | undefined): Promise<void> {
  if (gift) await tx.orderGift.create({ data: { checkoutId, ...gift } });
}

export const giftUrl = (giftId: string): string => `${env.frontendUrl}/gift/${signId(PURPOSE, giftId)}`;
export const readGiftToken = (token: string): string | null => readSignedId(PURPOSE, token);
export const firstName = (name: string): string => name.trim().split(/\s+/)[0] ?? "";

/** What the payer sees: who it is for, and the page to send them. */
export interface PayerGift { recipientName: string; fromName: string; note: string | null; url: string }
/** What the seller sees. The phone number is only there while they still need it. */
export interface SellerGift { recipientName: string; recipientPhone: string | null; fromName: string; note: string | null }

export function payerGift(gift: OrderGift | null | undefined, status: OrderStatus): PayerGift | null {
  if (!gift || UNPAID.includes(status)) return null;
  return { recipientName: gift.recipientName, fromName: gift.fromName, note: gift.note, url: giftUrl(gift.id) };
}
export function sellerGift(gift: OrderGift | null | undefined, status: OrderStatus): SellerGift | null {
  if (!gift) return null;
  return { recipientName: gift.recipientName, recipientPhone: ON_ITS_WAY.includes(status) ? gift.recipientPhone : null, fromName: gift.fromName, note: gift.note };
}

export async function giftOfOrder(orderId: string): Promise<OrderGift | null> {
  return prisma.orderGift.findFirst({ where: { checkout: { orders: { some: { id: orderId } } } } });
}

/** One line for prep and packing lists. */
export const packingNote = (gift: Pick<OrderGift, "fromName" | "note">): string =>
  `Gift from ${gift.fromName}. Don't put a price or receipt in the bag.${gift.note ? ` Message: “${gift.note}”` : ""}`;
