import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { cookingDayCard, type CookingDayCard } from "../public-stores/share-cards";
import { tellCook } from "./buyer-messages";
import { requireKitchen } from "./home-cook-setup.service";

/**
 * GL04P. A card posted to WhatsApp or a story keeps the words it had when it was
 * posted. A seller who shared one is asked, once for each change worth telling
 * people about, whether to post a fresh one. Sellers who never shared hear nothing.
 */
const WORTH_REPOSTING: Partial<Record<CookingDayCard["state"], string>> = { LAST_FEW: "Last few portions", SOLD_OUT: "Sold out", HAPPENING: "It's happening", COOKING: "Cooking now", OPEN: "Taking orders" };

export async function cardShared(userId: string, id: string): Promise<{ shared: true }> {
  const { vendor } = await requireKitchen(userId);
  const day = await prisma.cookingDay.findFirst({ where: { id, vendorId: vendor.id, status: { not: "DRAFT" } }, select: { id: true } });
  if (!day || !vendor.storeSlug) throw new AppError("Cooking day not found", 404);
  const card = await cookingDayCard(vendor.storeSlug, day.id);
  await prisma.cookingDay.update({ where: { id: day.id }, data: { sharedState: card.state } });
  return { shared: true };
}

export async function askForReposts(now = new Date()): Promise<{ asked: number }> {
  const yesterday = new Date(now.getTime() - 24 * 3_600_000);
  const days = await prisma.cookingDay.findMany({
    where: { sharedState: { not: null }, status: { in: ["OPEN", "CLOSED"] }, date: { gte: yesterday }, vendor: { isSuspended: false } },
    select: { id: true, vendorId: true, sharedState: true, vendor: { select: { storeSlug: true } } }, orderBy: { date: "asc" }, take: 200,
  });
  let asked = 0;
  for (const day of days) {
    try {
      if (!day.vendor.storeSlug) continue;
      const card = await cookingDayCard(day.vendor.storeSlug, day.id, now);
      if (card.state === day.sharedState) continue;
      const moved = await prisma.cookingDay.updateMany({ where: { id: day.id, sharedState: day.sharedState }, data: { sharedState: card.state } });
      const words = WORTH_REPOSTING[card.state];
      if (moved.count === 0 || !words) continue;
      await tellCook(day.vendorId, { title: "Repost your card?", body: `Your cooking day is now '${words}'. Repost your card?`, data: { type: "home_cook", cookingDayId: day.id, repost: words }, dedupeKey: `repost:${day.id}:${card.state}` });
      asked += 1;
    } catch (error) {
      logger.warn("Couldn't check a shared card", { cookingDayId: day.id, ...serializeError(error) });
    }
  }
  return { asked };
}
