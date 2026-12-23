/**
 * Home Cook handbook 9a, "Demand dashboard and audience segmentation": the
 * groups a seller can send a campaign to. Only the seller's own past buyers and
 * followers, only people who said yes to marketing, and one channel each.
 * Sellers see counts, never names or contacts.
 */
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { MARKETING_AUTOMATION_TYPES } from "../automation/automation.types";
import { BUYER_COUNTED_ORDER_STATUSES, loadVendorBuyerStats, splitByPermission, type OfferExclusionReason } from "../vendors/vendor-offer-audience.service";
import { whatsAppOn } from "./whatsapp-allowance";

export const CAMPAIGN_AUDIENCES = [
  "all_buyers", "recent_buyers", "repeat_buyers", "first_time_buyers",
  "lapsed_30", "lapsed_60", "lapsed_90", "bought_item", "followers", "waiting", "event_guests",
] as const;
export type CampaignAudience = (typeof CAMPAIGN_AUDIENCES)[number];
export const CAMPAIGN_CHANNELS = ["BEST", "APP", "EMAIL", "WHATSAPP"] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

export type LeftOutReason = OfferExclusionReason | "recently_messaged" | "not_on_this_channel";
export interface CampaignReach {
  /** People in the group, before anyone is left out. */
  matched: number;
  people: { userId: string; channel: "APP" | "EMAIL" | "WHATSAPP" }[];
  leftOut: Partial<Record<LeftOutReason, number>>;
}

const DAY = 86_400_000;

async function segment(vendorId: string, audience: CampaignAudience, productId: string | null, now: Date): Promise<string[]> {
  if (audience === "followers") {
    return (await prisma.vendorFollow.findMany({ where: { vendorId }, select: { userId: true } })).map((row) => row.userId);
  }
  // Waiting for a meal is permission for one email about it, so only those who also allow marketing get through below.
  if (audience === "waiting") {
    const rows = await prisma.demandAlert.findMany({ where: { vendorId, kind: "WAITLIST", status: "WAITING", userId: { not: null } }, select: { userId: true }, distinct: ["userId"] });
    return rows.flatMap((row) => (row.userId ? [row.userId] : []));
  }
  if (audience === "bought_item") {
    if (!productId) throw new AppError("Choose the meal or product they bought.", 400);
    const rows = await prisma.orderItem.findMany({ where: { productId, order: { vendorId, status: { in: BUYER_COUNTED_ORDER_STATUSES } } }, select: { order: { select: { buyerId: true } } } });
    return rows.map((row) => row.order.buyerId);
  }
  if (audience === "event_guests") {
    const rows = await prisma.orderItem.findMany({
      where: { product: { experience: { isNot: null } }, order: { vendorId, status: { in: BUYER_COUNTED_ORDER_STATUSES } } },
      select: { order: { select: { buyerId: true } } },
    });
    return rows.map((row) => row.order.buyerId);
  }
  const stats = await loadVendorBuyerStats(vendorId);
  const quietFor = (days: number) => stats.filter((row) => row.lastOrderAt.getTime() < now.getTime() - days * DAY);
  const rows = {
    all_buyers: () => stats,
    recent_buyers: () => stats.filter((row) => row.lastOrderAt.getTime() >= now.getTime() - 30 * DAY),
    repeat_buyers: () => stats.filter((row) => row.orders >= 2),
    first_time_buyers: () => stats.filter((row) => row.orders === 1),
    lapsed_30: () => quietFor(30),
    lapsed_60: () => quietFor(60),
    lapsed_90: () => quietFor(90),
  }[audience]();
  return rows.map((row) => row.buyerId);
}

/** Buyers this store already sent marketing to within the gap, by campaign or automation. */
async function recentlyMessaged(vendorId: string, userIds: string[], since: Date, exceptCampaignId?: string): Promise<Set<string>> {
  const [campaigns, automations] = await Promise.all([
    prisma.sellerCampaignRecipient.findMany({
      where: { vendorId, userId: { in: userIds }, status: "SENT", sentAt: { gte: since }, ...(exceptCampaignId ? { campaignId: { not: exceptCampaignId } } : {}) },
      select: { userId: true },
    }),
    prisma.automationRun.findMany({
      where: { vendorId, recipientUserId: { in: userIds }, status: "SENT", isTest: false, sentAt: { gte: since }, type: { in: MARKETING_AUTOMATION_TYPES } },
      select: { recipientUserId: true },
    }),
  ]);
  return new Set([...campaigns.map((row) => row.userId), ...automations.map((row) => row.recipientUserId)]);
}

/** The people a campaign may reach right now. Run for the preview, and again just before each message goes out. */
export async function reachOf(
  vendor: { id: string; userId: string; isTest: boolean },
  userIds: string[],
  channel: CampaignChannel,
  options: { now?: Date; campaignId?: string } = {},
): Promise<Omit<CampaignReach, "matched">> {
  const now = options.now ?? new Date();
  const people = [...new Set(userIds)].filter((id) => id !== vendor.userId).map((buyerId) => ({ buyerId }));
  const gapDays = await launchSettingsService.get("CAMPAIGN_GAP_DAYS");
  const whatsApp = channel === "WHATSAPP" && !vendor.isTest && (await whatsAppOn());
  const [allowed, recent, phones] = await Promise.all([
    splitByPermission(vendor.id, vendor.isTest, people, { whatsApp }),
    gapDays > 0 ? recentlyMessaged(vendor.id, people.map((row) => row.buyerId), new Date(now.getTime() - gapDays * DAY), options.campaignId) : new Set<string>(),
    prisma.pushToken.findMany({ where: { userId: { in: people.map((row) => row.buyerId) } }, select: { userId: true }, distinct: ["userId"] }),
  ]);
  const byApp = new Set(allowed.recipients.map((row) => row.buyerId));
  const byEmail = new Set(allowed.emailRecipients.map((row) => row.buyerId));
  const byWhatsApp = new Set(allowed.whatsAppRecipients.map((row) => row.buyerId));
  const hasPhone = new Set(phones.map((row) => row.userId));
  const leftOut: CampaignReach["leftOut"] = { ...allowed.excluded };
  const skip = (reason: LeftOutReason) => { leftOut[reason] = (leftOut[reason] ?? 0) + 1; };
  const reached: CampaignReach["people"] = [];
  for (const { buyerId } of people) {
    if (!byApp.has(buyerId) && !byEmail.has(buyerId) && !byWhatsApp.has(buyerId)) continue;
    // One channel each: a phone alert first, then email, then the notice waiting in the app. WhatsApp costs money, so only when the seller chose it.
    const pick = channel === "WHATSAPP" ? (byWhatsApp.has(buyerId) ? "WHATSAPP" : null)
      : channel === "APP" ? (byApp.has(buyerId) ? "APP" : null)
      : channel === "EMAIL" ? (byEmail.has(buyerId) ? "EMAIL" : null)
        : byApp.has(buyerId) && (hasPhone.has(buyerId) || !byEmail.has(buyerId)) ? "APP" : "EMAIL";
    if (!pick) skip("not_on_this_channel");
    else if (recent.has(buyerId)) skip("recently_messaged");
    else reached.push({ userId: buyerId, channel: pick });
  }
  return { people: reached, leftOut };
}

export async function campaignReach(
  vendor: { id: string; userId: string; isTest: boolean },
  input: { audience: CampaignAudience; productId: string | null; channel: CampaignChannel },
  options: { now?: Date; campaignId?: string } = {},
): Promise<CampaignReach> {
  const ids = [...new Set(await segment(vendor.id, input.audience, input.productId, options.now ?? new Date()))].filter((id) => id !== vendor.userId);
  return { matched: ids.length, ...(await reachOf(vendor, ids, input.channel, options)) };
}
