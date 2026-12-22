import type { Prisma } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { deleteStoredObject } from "../../lib/storage";
import { TOGETHER_ACTIVE } from "./cook-together-notices";

type Client = Prisma.TransactionClient | typeof prisma;

/** Permits and certificates carry names and addresses, so files nothing points to are removed from storage. */
export async function removeUnusedEvidence(keys: Array<string | null | undefined>): Promise<void> {
  const unique = [...new Set(keys.filter((key): key is string => Boolean(key)))];
  for (const key of unique) {
    try {
      const asset = await prisma.uploadAsset.findFirst({ where: { category: "verification", OR: [{ key }, { publicUrl: key }] }, select: { id: true, key: true, publicUrl: true } });
      if (!asset) continue;
      const names = [asset.key, ...(asset.publicUrl ? [asset.publicUrl] : [])];
      const [checks, identity] = await Promise.all([
        prisma.homeCookCheck.count({ where: { evidenceKey: { in: names } } }),
        prisma.verificationDocument.count({ where: { OR: [{ frontUrl: { in: names } }, { backUrl: { in: names } }] } }),
      ]);
      if (checks + identity > 0) continue;
      await deleteStoredObject(asset.key);
      await prisma.uploadAsset.deleteMany({ where: { id: asset.id } });
    } catch (error) {
      logger.error("Could not remove a kitchen document from storage", { errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }
}

export async function evidenceKeysOf(vendorId: string, client: Client = prisma): Promise<string[]> {
  const rows = await client.homeCookCheck.findMany({ where: { vendorId, evidenceKey: { not: null } }, select: { evidenceKey: true } });
  return rows.map((row) => row.evidenceKey!);
}

/** Account deletion: the address, the answers and the documents go. Call removeUnusedEvidence after the transaction. */
export async function eraseKitchen(vendorId: string, tx: Prisma.TransactionClient): Promise<void> {
  await tx.homeCookMarketWaitlist.deleteMany({ where: { vendorId } });
  await tx.homeCookCheck.deleteMany({ where: { vendorId } });
  await tx.homeCookProfile.deleteMany({ where: { vendorId } });
  await tx.kitchenDeliveryArea.deleteMany({ where: { vendorId } });
  await tx.kitchenDateRule.deleteMany({ where: { vendorId } });
  await tx.kitchenSchedule.deleteMany({ where: { vendorId } });
  await tx.cookingDay.updateMany({ where: { vendorId, status: { in: ["DRAFT", "OPEN"] } }, data: { status: "CLOSED" } });
  await tx.mealBox.updateMany({ where: { vendorId }, data: { status: "ENDED" } });
  await tx.stall.updateMany({ where: { vendorId, status: { in: ["DRAFT", "OPEN"] } }, data: { status: "CLOSED" } });
  await tx.cookTogether.updateMany({ where: { status: { in: [...TOGETHER_ACTIVE] }, OR: [{ hostId: vendorId }, { guestId: vendorId }] }, data: { status: "ENDED", endedAt: new Date(), endedById: vendorId } });
  await tx.recipe.deleteMany({ where: { vendorId } });
  await tx.shoppingList.deleteMany({ where: { vendorId } });
  await tx.kitchenStock.deleteMany({ where: { vendorId } });
  await tx.cookSupplier.deleteMany({ where: { OR: [{ cookId: vendorId }, { supplierId: vendorId }] } });
  await tx.supplierLink.deleteMany({ where: { vendorId } });
  await tx.tradePrice.deleteMany({ where: { vendorId } });
  await tx.order.updateMany({ where: { businessBuyerId: vendorId }, data: { businessBuyerId: null, businessBuyerName: null } });
  await tx.kitchenManualOrder.updateMany({ where: { vendorId }, data: { buyerName: "Removed", buyerContact: null, deliveryAddress: null, notes: null } });
  // Meals stay as records behind past orders, but nobody can buy them.
  await tx.meal.updateMany({ where: { vendorId, status: "LIVE" }, data: { status: "PAUSED" } });
}
