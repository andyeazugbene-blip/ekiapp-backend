import type { Prisma, PrismaClient } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";

/** D07: a seller's break. New orders stop; orders already placed carry on. */
export const STORE_ON_BREAK_CODE = "STORE_ON_BREAK";
export const BREAK_SELECT = { awaySince: true, awayUntil: true } as const;
export type StoreBreak = { awaySince?: Date | null; awayUntil?: Date | null };

/** `awayUntil` is the first day the store takes orders again. Without one, the seller ends the break. */
export function isAway(store: StoreBreak | null | undefined, now: Date = new Date()): boolean {
  return Boolean(store?.awaySince) && (!store?.awayUntil || now < store.awayUntil);
}

export function awayWords(store: StoreBreak & { storeName: string }, now: Date = new Date()): string | null {
  if (!isAway(store, now)) return null;
  const back = store.awayUntil?.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  return back ? `${store.storeName} is taking a break and opens again on ${back}.` : `${store.storeName} is taking a break and isn't taking new orders right now.`;
}

/** What a buyer reads on the store: the break, and the seller's own message if they left one. */
export function awayNotice(store: StoreBreak & { storeName: string; awayNote?: string | null }, now: Date = new Date()): string | null {
  const words = awayWords(store, now);
  return words && store.awayNote ? `${words} They say: "${store.awayNote}"` : words;
}

/** Refuses a new order while any of these sellers is on a break. */
export async function assertNoBreak(vendorIds: string[], client: Prisma.TransactionClient | PrismaClient = prisma): Promise<void> {
  const stores = await client.vendor.findMany({ where: { id: { in: [...new Set(vendorIds)] } }, select: { storeName: true, ...BREAK_SELECT } });
  const words = stores.map((store) => awayWords(store)).find((text) => text !== null);
  if (words) throw new AppError(words, 409, undefined, STORE_ON_BREAK_CODE);
}
