/** What the other cook and shared buyers hear when one of two kitchens cooking together can't go on. */
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { tellCook } from "./buyer-messages";
import { dayToDate } from "./kitchen-calendar";
import { RELEASED } from "./kitchen-use";

export const TOGETHER_ACTIVE = ["INVITED", "ACCEPTED", "LIVE"] as const;

/** This kitchen isn't cooking on the date any more. The other kitchen's own cooking day carries on. */
export async function endTogetherOn(vendorId: string, date: string, moved = false): Promise<void> {
  try {
    const rows = await prisma.cookTogether.findMany({
      where: { date: dayToDate(date), status: { in: [...TOGETHER_ACTIVE] }, OR: [{ hostId: vendorId }, { guestId: vendorId }] },
      include: { host: { select: { id: true, storeName: true } }, guest: { select: { id: true, storeName: true } } },
    });
    for (const row of rows) {
      const claimed = await prisma.cookTogether.updateMany({ where: { id: row.id, status: { in: [...TOGETHER_ACTIVE] } }, data: { status: "ENDED", endedAt: new Date(), endedById: vendorId } });
      if (claimed.count === 0) continue;
      const [off, other] = row.hostId === vendorId ? [row.host, row.guest] : [row.guest, row.host];
      await tellCook(other.id, {
        title: `${off.storeName} can't cook with you`,
        body: `${moved ? "They moved their cooking day, and we're asking the people who ordered from them about the new date." : "They cancelled their cooking day, and we refund the people who ordered from them."} Your own cooking day and orders stay as they are.`,
        data: { type: "home_cook", togetherId: row.id }, dedupeKey: `together-off:${row.id}:${other.id}`,
      });
    }
  } catch (error) {
    logger.error("Could not end a shared cooking day", { vendorId, errorMessage: error instanceof Error ? error.message : String(error) });
  }
}

/** For a buyer who loses one kitchen's food but ordered from both. Empty for every other order. */
export async function stillOnText(orderId: string): Promise<string> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { checkoutId: true, togetherId: true, vendorId: true } });
  if (!order?.togetherId || !order.checkoutId) return "";
  const rest = await prisma.order.findMany({ where: { checkoutId: order.checkoutId, vendorId: { not: order.vendorId }, status: { notIn: [...RELEASED, "PENDING"] } }, select: { vendorId: true } });
  const stores = await prisma.vendor.findMany({ where: { id: { in: rest.flatMap((row) => row.vendorId ?? []) } }, select: { storeName: true } });
  return stores.length > 0 ? `\n\nYour food from ${stores.map((store) => store.storeName).join(" and ")} is still on.` : "";
}
