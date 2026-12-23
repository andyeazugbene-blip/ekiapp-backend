import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { notifyUserInAppAndEmail } from "../community-buy/community-buy-notices";
import { checksFor, daysLeft, EXPIRY_WARNING_DAYS } from "./home-cook-eligibility";
import { marketFoodRulesService } from "./market-food-rules.service";

const RENEWAL_SUFFIX = "_RENEWAL";
const BATCH = 500;

/** Which message is due: 30 days before, 7 days before, or 0 once the document ran out. */
export function expiryStage(left: number): 30 | 7 | 0 | null {
  if (left < 0) return 0;
  if (left <= 7) return 7;
  return left <= EXPIRY_WARNING_DAYS ? 30 : null;
}
const isDue = (stage: number | null, told: number | null): stage is number => stage !== null && (told === null || told > stage);

const longDay = (date: Date, locale: string): string =>
  new Intl.DateTimeFormat(locale, { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" }).format(date);

/** Daily. Each message goes out once, and not while the new document is already with Eki. */
export async function remindExpiringChecks(now = new Date()): Promise<{ checks: number; venues: number }> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) return { checks: 0, venues: 0 };
  const horizon = new Date(now.getTime() + (EXPIRY_WARNING_DAYS + 1) * 86_400_000);
  const open = { isSuspended: false, closedAt: null, sellingCategories: { some: { category: "HOME_COOK", status: "APPROVED" } } } satisfies Prisma.VendorWhereInput;
  const vendor = { select: { userId: true, homeCookProfile: { select: { countryCode: true, regionCode: true, premisesType: true, methods: true, timeZone: true } } } } satisfies Prisma.VendorDefaultArgs;
  // Told about the end already (0) means nothing is left to say.
  const due = { status: "APPROVED", expiresOn: { lte: horizon }, OR: [{ expiryNotice: null }, { expiryNotice: { gt: 0 } }], vendor: open } satisfies Prisma.HomeCookCheckWhereInput & Prisma.DiningVenueWhereInput;
  const [checks, venues] = await Promise.all([
    prisma.homeCookCheck.findMany({ where: { ...due, key: { not: { endsWith: RENEWAL_SUFFIX } } }, include: { vendor }, orderBy: { expiresOn: "asc" }, take: BATCH }),
    prisma.diningVenue.findMany({ where: due, include: { vendor }, orderBy: { expiresOn: "asc" }, take: BATCH }),
  ]);
  const sent = { checks: 0, venues: 0 };

  for (const check of checks) {
    const profile = check.vendor.homeCookProfile;
    if (!profile || !check.expiresOn) continue;
    const stage = expiryStage(daysLeft(check.expiresOn, profile.timeZone, now));
    if (!isDue(stage, check.expiryNotice)) continue;
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const definition = checksFor(rules, profile).find((entry) => entry.key === check.key);
    if (!definition) continue;
    if (stage > 0 && (await prisma.homeCookCheck.count({ where: { vendorId: check.vendorId, key: `${check.key}${RENEWAL_SUFFIX}`, status: "SUBMITTED" } })) > 0) continue;
    const claimed = await prisma.homeCookCheck.updateMany({ where: { id: check.id, expiryNotice: check.expiryNotice, expiresOn: check.expiresOn }, data: { expiryNotice: stage } });
    if (claimed.count === 0) continue;
    const day = longDay(check.expiresOn, rules.dateLocale);
    await notifyUserInAppAndEmail({
      userId: check.vendor.userId,
      ...(stage === 0
        ? {
            title: `${definition.title}: your document has expired`,
            body: definition.required
              ? `It ended on ${day}. New ${definition.methods.length > 0 ? "bookings" : "orders and bookings"} are paused until you update it. Existing ones aren't affected.`
              : `It ended on ${day}. Send the new one to keep it on your kitchen.`,
          }
        : {
            title: `${definition.title}: update it before ${day}`,
            body: definition.required ? `It expires on ${day}. Send the new one before then to keep taking ${definition.methods.length > 0 ? "bookings" : "orders"}.` : `It expires on ${day}. Send the new one when you have it.`,
          }),
      event: "home_cook_check_expiry",
      data: { type: "home_cook", screen: "checks" },
    });
    sent.checks += 1;
  }

  for (const venue of venues) {
    const profile = venue.vendor.homeCookProfile;
    if (!profile || !venue.expiresOn) continue;
    const stage = expiryStage(daysLeft(venue.expiresOn, profile.timeZone, now));
    if (!isDue(stage, venue.expiryNotice)) continue;
    const claimed = await prisma.diningVenue.updateMany({ where: { id: venue.id, expiryNotice: venue.expiryNotice, expiresOn: venue.expiresOn }, data: { expiryNotice: stage } });
    if (claimed.count === 0) continue;
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const day = longDay(venue.expiresOn, rules.dateLocale);
    await notifyUserInAppAndEmail({
      userId: venue.vendor.userId,
      title: stage === 0 ? `${venue.name}: the check on this place has expired` : `${venue.name}: update its proof before ${day}`,
      body: stage === 0
        ? `It ended on ${day}. New dates here are paused until you send new proof. Guests who already booked aren't affected.`
        : `Eki's check on this place ends on ${day}. Send new proof before then to keep adding dates.`,
      event: "home_cook_venue_expiry",
      data: { type: "home_cook", venueId: venue.id },
    });
    sent.venues += 1;
  }
  return sent;
}
