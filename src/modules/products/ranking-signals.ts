import { prisma } from "../../lib/prisma";
import { keepSeconds, kept } from "../../shared/utils/kept";
import { launchSettingsService } from "../admin/launch-settings.service";

const PERFORMANCE_WINDOW_DAYS = 90;
const RANKED_PAID_STATUSES = ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED", "AUTO_RELEASED", "PAYMENT_SECURED", "VENDOR_CONFIRMED"] as const;

/** What sold lately, how sellers are rated and which new sellers have sold: the same for every shopper, and slow to add up. */
export const rankingSignals = kept(keepSeconds(60), async () => {
  const boostDays = await launchSettingsService.get("NEW_VENDOR_BOOST_DAYS");
  const since = new Date(Date.now() - PERFORMANCE_WINDOW_DAYS * 86_400_000);
  const paid = { status: { in: [...RANKED_PAID_STATUSES] } };
  const [sales, ratings, sellers] = await Promise.all([
    prisma.orderItem.groupBy({ by: ["productId"], where: { order: { ...paid, createdAt: { gte: since } } }, _sum: { quantity: true } }),
    prisma.review.groupBy({ by: ["vendorId"], where: { status: "APPROVED" }, _avg: { rating: true } }),
    // Only new sellers get a first-sale boost, so only their sales need looking up.
    boostDays > 0 ? prisma.orderItem.groupBy({ by: ["vendorId"], where: { vendor: { createdAt: { gte: new Date(Date.now() - boostDays * 86_400_000) } }, order: paid } }) : [],
  ]);
  return {
    boostDays,
    unitsSold: new Map(sales.map((row) => [row.productId, row._sum.quantity ?? 0])),
    rating: new Map(ratings.map((row) => [row.vendorId, row._avg.rating])),
    hasSold: new Set(sellers.map((row) => row.vendorId)),
  };
});

/** Sellers that deliver to a country, given as its names and codes joined by "|". */
export const vendorsDeliveringTo = kept(keepSeconds(60), async (countries) => {
  const zones = await prisma.deliveryZone.groupBy({ by: ["vendorId"], where: { isActive: true, country: { in: countries.split("|") } } });
  return new Set(zones.map((zone) => zone.vendorId));
});
