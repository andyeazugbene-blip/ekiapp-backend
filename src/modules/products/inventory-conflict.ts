import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { readKitParts } from "./kit-stock";

type InventoryDb = Prisma.TransactionClient | typeof prisma;
const OUTSTANDING_STATUSES = ["PENDING", "PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "PAYMENT_SECURED", "VENDOR_CONFIRMED", "DISPUTED"] as const;

/** Units ordered on their own, plus those that went out inside a kit. */
async function orderedUnits(db: InventoryDb, productId: string, order: Prisma.OrderWhereInput): Promise<number> {
  const [alone, kits] = await Promise.all([
    db.orderItem.aggregate({ where: { productId, order }, _sum: { quantity: true } }),
    db.orderItem.findMany({ where: { kitParts: { array_contains: [{ productId }] }, vendor: { products: { some: { id: productId } } }, order }, select: { quantity: true, kitParts: true } }),
  ]);
  return kits.reduce((sum, line) => sum + line.quantity * (readKitParts(line.kitParts).find((part) => part.productId === productId)?.quantity ?? 0), alone._sum.quantity ?? 0);
}

/** Checkout has already deducted these order quantities from Product.stock. */
export async function getOutstandingOrderQuantity(db: InventoryDb, productId: string): Promise<number> {
  return orderedUnits(db, productId, { status: { in: [...OUTSTANDING_STATUSES] }, deliveredAt: null });
}

/** Recompute a stocktake's current shortfall, consuming fulfilled units after its timestamp. */
export async function getCurrentInventoryConflict(db: InventoryDb, countId: string) {
  const count = await db.productInventoryCount.findUnique({ where: { id: countId } });
  if (!count) return null;
  const [outstanding, fulfilled] = await Promise.all([
    getOutstandingOrderQuantity(db, count.productId),
    orderedUnits(db, count.productId, { deliveredAt: { gt: count.createdAt } }),
  ]);
  const physicalRemaining = Math.max(0, count.physicalQuantity - (fulfilled));
  return { count, outstanding, shortfall: Math.max(0, outstanding - physicalRemaining) };
}
