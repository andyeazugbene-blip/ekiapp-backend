import type { Prisma } from "@prisma/client";

import { enqueueProductStockDepleted } from "./product-stock-events";

/** What one kit held when it was sold. Kept on the order line, for packing, food information and putting stock back. */
export interface KitPartSnapshot { productId: string; title: string; quantity: number; size: string | null; about: string | null }

export interface StockLine { productId: string; quantity: number; isKit?: boolean }
export interface StockTaken { ok: boolean; kitParts?: KitPartSnapshot[] }

const COUNTED_UNITS: Record<string, string> = { piece: "pieces", bunch: "bunches", pack: "packs", litre: "litres" };
/** "500 g", "1.5 kg", "2 packs". Listings keep real weights in grams, everything else as the number typed. */
export function sizeText(product: { weightGrams: number | null; weightUnit: string }): string | null {
  const { weightGrams: size, weightUnit: unit } = product;
  if (!size || size <= 0) return null;
  if (unit === "lb" || unit === "oz") return `${Math.round((size / (unit === "lb" ? 453.592 : 28.3495)) * 100) / 100} ${unit}`;
  if (unit === "kg" || unit === "g") return size >= 1000 ? `${Math.round(size / 10) / 100} kg` : `${size} g`;
  return `${size} ${size === 1 ? unit : COUNTED_UNITS[unit] ?? unit}`;
}

/** Stock of one listing, and only while it is on sale. */
async function takeOne(tx: Prisma.TransactionClient, productId: string, quantity: number, actor: { id: string | null; type: "user" | "system" }, where: Prisma.ProductWhereInput = {}): Promise<boolean> {
  const result = await tx.product.updateMany({
    where: { id: productId, isActive: true, stock: { gte: quantity }, ...where },
    data: { stock: { decrement: quantity }, stockVersion: { increment: 1 } },
  });
  if (result.count !== 1) return false;
  const stock = await tx.product.findUnique({ where: { id: productId }, select: { id: true, stock: true, stockVersion: true, status: true, isActive: true } });
  if (stock) await enqueueProductStockDepleted(tx, { product: stock, stockDecrementedBy: quantity, actorId: actor.id, actorType: actor.type });
  return true;
}

/**
 * Takes stock for one order line. A kit takes from each of its parts; its own
 * number follows by itself. If anything is short, nothing is taken.
 */
export async function takeStock(tx: Prisma.TransactionClient, line: StockLine, actor: { id: string | null; type: "user" | "system" }, where: Prisma.ProductWhereInput = {}): Promise<StockTaken> {
  if (!line.isKit) return { ok: await takeOne(tx, line.productId, line.quantity, actor, where) };
  const kit = await tx.kit.findFirst({
    where: { productId: line.productId, product: { isActive: true, ...where } },
    // Always in the same order, so two kits that share parts don't wait for each other.
    include: { parts: { orderBy: { productId: "asc" }, include: { product: { select: { title: true, description: true, weightGrams: true, weightUnit: true } } } } },
  });
  if (!kit || kit.parts.length === 0) return { ok: false };
  const taken: typeof kit.parts = [];
  for (const part of kit.parts) {
    if (await takeOne(tx, part.productId, part.quantity * line.quantity, actor, { status: "PUBLISHED" })) { taken.push(part); continue; }
    for (const earlier of taken) await addStock(tx, earlier.productId, earlier.quantity * line.quantity);
    return { ok: false };
  }
  return { ok: true, kitParts: kit.parts.map((part) => ({ productId: part.productId, title: part.product.title, quantity: part.quantity, size: sizeText(part.product), about: part.product.description })) };
}

const addStock = (tx: Prisma.TransactionClient, productId: string, quantity: number) =>
  tx.product.update({ where: { id: productId }, data: { stock: { increment: quantity }, stockVersion: { increment: 1 } } });

/** The parts recorded on an order line, or none for an ordinary listing. */
export function readKitParts(value: unknown): KitPartSnapshot[] {
  return Array.isArray(value) ? (value as KitPartSnapshot[]).filter((part) => typeof part?.productId === "string" && Number.isInteger(part.quantity) && part.quantity > 0) : [];
}

/** Puts back what an order line took. A kit gives back the parts it was sold with, even if the kit has changed since. */
export async function returnStock(tx: Prisma.TransactionClient, line: { productId: string; quantity: number; kitParts: unknown }): Promise<void> {
  const parts = readKitParts(line.kitParts);
  if (parts.length === 0) { await addStock(tx, line.productId, line.quantity); return; }
  for (const part of parts) await addStock(tx, part.productId, part.quantity * line.quantity);
}
