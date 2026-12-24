/**
 * Home Cook handbook 9 and 9a: seller campaigns (M02 announcement, M04 bring
 * back buyers, M12 scheduling, M09 results).
 *
 * - One message per person per campaign, on one channel. No automatic second try
 *   on another channel.
 * - Everything is checked again right before sending: the store, the item or
 *   cooking day, the code, and each person's permission. If the check fails the
 *   campaign is held, nothing goes out and the seller is told why.
 * - Each person is claimed before their message goes out, so two runs at the
 *   same moment, or a run cut short, never send twice.
 * - Nothing here costs the seller money. WhatsApp costs Eki, so it is only used
 *   when the seller picks it, within a limit. SMS isn't used.
 */
import { randomUUID } from "crypto";

import type { Prisma, SellerCampaign } from "@prisma/client";

import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { sendPushToUser } from "../../lib/expo-push";
import { logger, serializeError } from "../../lib/logger";
import { sendSellerWhatsApp } from "../../lib/whatsapp";
import { prisma } from "../../lib/prisma";
import { resolveMarketCode } from "../../shared/currency";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { commsPauseService } from "../communications/comms-pause.service";
import { communicationService } from "../communications/communication.service";
import { sellerPermissionService } from "../communications/seller-permission.service";
import { homeCookCountry } from "../home-cook/food-rules";
import { localDay } from "../home-cook/home-cook-eligibility";
import { oneOf, optionalText, requiredText, type Input } from "../home-cook/input";
import { addDays, momentOf } from "../home-cook/kitchen-calendar";
import { notificationsService } from "../notifications/notifications.service";
import { publicOrigin } from "../public-stores/public-seo";
import { BUYER_COUNTED_ORDER_STATUSES } from "../vendors/vendor-offer-audience.service";
import { CAMPAIGN_AUDIENCES, CAMPAIGN_CHANNELS, campaignReach, reachOf, type CampaignAudience, type CampaignChannel } from "./campaign-audience";
import { whatsAppAllowance } from "./whatsapp-allowance";
import { LINK_IN_TEXT } from "./link-in-text";
import { CAMPAIGN_LINKS, campaignCode, campaignLinkState } from "./campaign-link";

const MINUTE = 60_000;
const DAY = 86_400_000;
export const SEND_FROM_HOUR = 8;
export const SEND_UNTIL_HOUR = 21;
const MAX_DAYS_AHEAD = 60;
const TOO_LATE = 12 * 60 * MINUTE;
const MAX_PEOPLE = 2000;
const BATCH = 20;
const AT_ONCE = 5;
const EVENT_KEY = "seller_campaign";
const LINK = "seller_campaign_link";

const VENDOR = { id: true, userId: true, storeName: true, storeSlug: true, country: true, isTest: true, isSuspended: true, homeCookProfile: { select: { timeZone: true } } } satisfies Prisma.VendorSelect;
type Seller = Prisma.VendorGetPayload<{ select: typeof VENDOR }>;

/** "Thu 24 December, 12:00" in the store's own time. */
const words = (moment: Date, timeZone: string): string => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(moment);
const zoneOf = (vendor: Seller): string => vendor.homeCookProfile?.timeZone ?? homeCookCountry(resolveMarketCode(vendor.country))?.timeZone ?? "Europe/London";
const hourIn = (moment: Date, timeZone: string): number => Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(moment));
const inHours = (moment: Date, timeZone: string): boolean => { const hour = hourIn(moment, timeZone); return hour >= SEND_FROM_HOUR && hour < SEND_UNTIL_HOUR; };

async function seller(userId: string): Promise<Seller> {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: VENDOR });
  if (!vendor) throw new AppError("Only sellers can do this", 403);
  return vendor;
}
async function assertOn(): Promise<void> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Campaigns aren't switched on yet.", 409, undefined, "NOT_SWITCHED_ON");
}
async function own(vendorId: string, id: string): Promise<SellerCampaign> {
  const row = await prisma.sellerCampaign.findFirst({ where: { id, vendorId } });
  if (!row) throw new AppError("Campaign not found", 404);
  return row;
}

const WHATSAPP_OFF = "WhatsApp messages aren't open for your store right now. Choose another way to send.";
const tooManyFor = (left: number, reach: number): string => (left === 0 ? "You have no WhatsApp messages left at the moment. Send it by app or email, or try again later." : `You have ${left} WhatsApp ${left === 1 ? "message" : "messages"} left and this group has ${reach}. Choose a smaller group, or send it by app or email.`);

async function read(vendor: Seller, input: Input) {
  const audience = oneOf(input.audience, "group of buyers", CAMPAIGN_AUDIENCES);
  const linkKind = oneOf(input.linkKind ?? "STORE", "link", CAMPAIGN_LINKS);
  const productId = audience === "bought_item" ? requiredText(input.productId, "The item they bought", 60) : null;
  const linkId = linkKind === "STORE" ? null : requiredText(input.linkId, "What the message links to", 60);
  const promoCodeId = optionalText(input.promoCodeId, "Discount code", 60);
  const title = requiredText(input.title, "Title", 60).replace(/\s+/g, " ");
  const message = requiredText(input.message, "Message", 500);
  if (LINK_IN_TEXT.test(`${title} ${message}`)) throw new AppError("Leave web addresses out. Eki adds your link for you.", 400, undefined, "LINK_IN_MESSAGE");
  if (productId && !(await prisma.product.count({ where: { id: productId, vendorId: vendor.id } }))) throw new AppError("Choose one of your own items.", 400);
  if (promoCodeId) await campaignCode(vendor.id, promoCodeId);
  const channel = oneOf(input.channel ?? "BEST", "way to send", CAMPAIGN_CHANNELS);
  if (channel === "WHATSAPP" && !(await whatsAppAllowance(vendor))) throw new AppError(WHATSAPP_OFF, 409, undefined, "WHATSAPP_OFF");
  return { audience, productId, channel, title, message, linkKind, linkId, promoCodeId };
}

/** Exactly what a buyer reads, put together from live facts. */
function compose(vendor: Seller, campaign: Pick<SellerCampaign, "title" | "message">, extra: { fact: string | null; code: string | null; until: Date | null }) {
  const day = extra.until ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: zoneOf(vendor) }).format(extra.until) : null;
  const codeLine = extra.code ? `Use code ${extra.code}${day ? ` until ${day}` : ""}.` : null;
  return { title: campaign.title, message: campaign.message, fact: extra.fact, codeLine, button: extra.fact || extra.code ? "Order now" : "Visit the store" };
}

async function usage(vendorId: string, now: Date, client: Prisma.TransactionClient = prisma, except?: string) {
  const [limit, used] = await Promise.all([
    launchSettingsService.get("CAMPAIGNS_PER_30_DAYS"),
    client.sellerCampaign.count({ where: { vendorId, ...(except ? { id: { not: except } } : {}), OR: [{ status: "SCHEDULED" }, { startedAt: { gte: new Date(now.getTime() - 30 * DAY) }, status: { in: ["SENDING", "SENT", "CANCELLED"] } }] } }),
  ]);
  return { used, limit };
}

interface Results { sent: number; failed: number; byApp: number; byEmail: number; emailsDelivered: number; byWhatsApp: number; whatsAppDelivered: number; opened: number; orders: number; sales: { currency: string; amount: number; afterFoodCost: number | null }[]; optedOut: number }

/** An order counts for the last campaign link the buyer opened before it, within the admin's window. */
async function resultsFor(vendorId: string, campaignIds: string[]): Promise<Map<string, Results>> {
  const out = new Map<string, Results>(campaignIds.map((id) => [id, { sent: 0, failed: 0, byApp: 0, byEmail: 0, emailsDelivered: 0, byWhatsApp: 0, whatsAppDelivered: 0, opened: 0, orders: 0, sales: [], optedOut: 0 }]));
  if (campaignIds.length === 0) return out;
  const windowMs = (await launchSettingsService.get("ATTRIBUTION_WINDOW_DAYS")) * DAY;
  const rows = await prisma.sellerCampaignRecipient.findMany({ where: { vendorId, status: { in: ["SENT", "FAILED"] } }, select: { campaignId: true, userId: true, channel: true, status: true, logId: true, sentAt: true, openedAt: true } });
  const wanted = new Set(campaignIds);
  const mine = rows.filter((row) => wanted.has(row.campaignId));
  const opens = rows.filter((row) => row.openedAt);
  const [delivered, orders, stopped] = await Promise.all([
    prisma.communicationLog.findMany({ where: { id: { in: mine.flatMap((row) => (row.logId && row.channel !== "APP" ? [row.logId] : [])) }, OR: [{ status: "DELIVERED" }, { openedAt: { not: null } }] }, select: { id: true } }),
    opens.length === 0 ? [] : prisma.order.findMany({
      where: { vendorId, buyerId: { in: [...new Set(opens.map((row) => row.userId))] }, status: { in: BUYER_COUNTED_ORDER_STATUSES }, createdAt: { gte: new Date(Math.min(...opens.map((row) => row.openedAt!.getTime()))) } },
      select: { id: true, buyerId: true, createdAt: true, totalAmount: true, currency: true, items: { select: { quantity: true, costAmount: true } } },
    }),
    prisma.sellerPermission.findMany({ where: { vendorId, status: "WITHDRAWN", userId: { in: mine.map((row) => row.userId) } }, select: { userId: true, withdrawnAt: true } }),
  ]);
  const refunds = orders.length === 0 ? [] : await prisma.refund.findMany({ where: { orderId: { in: orders.map((order) => order.id) }, status: "COMPLETED" }, select: { orderId: true, amountMinor: true } });
  const arrived = new Set(delivered.map((row) => row.id));
  const stoppedAt = new Map(stopped.map((row) => [row.userId, row.withdrawnAt]));
  for (const row of mine) {
    const result = out.get(row.campaignId)!;
    if (row.status === "FAILED") { result.failed += 1; continue; }
    result.sent += 1;
    if (row.channel === "EMAIL") result.byEmail += 1; else if (row.channel === "WHATSAPP") result.byWhatsApp += 1; else result.byApp += 1;
    if (row.logId && arrived.has(row.logId)) result[row.channel === "EMAIL" ? "emailsDelivered" : "whatsAppDelivered"] += 1;
    if (row.openedAt) result.opened += 1;
    const left = stoppedAt.get(row.userId);
    if (left && row.sentAt && left > row.sentAt && left.getTime() - row.sentAt.getTime() <= 7 * DAY) result.optedOut += 1;
  }
  for (const order of orders) {
    const last = opens.filter((row) => row.userId === order.buyerId && row.openedAt! <= order.createdAt && order.createdAt.getTime() - row.openedAt!.getTime() <= windowMs)
      .sort((a, b) => b.openedAt!.getTime() - a.openedAt!.getTime())[0];
    const result = last ? out.get(last.campaignId) : undefined;
    if (!result) continue;
    const net = Math.max(0, order.totalAmount - refunds.filter((refund) => refund.orderId === order.id).reduce((sum, refund) => sum + refund.amountMinor, 0));
    const cost = order.items.length > 0 && order.items.every((item) => item.costAmount !== null) ? order.items.reduce((sum, item) => sum + (item.costAmount ?? 0) * item.quantity, 0) : null;
    result.orders += 1;
    const line = result.sales.find((entry) => entry.currency === order.currency);
    if (line) {
      line.amount += net;
      line.afterFoodCost = line.afterFoodCost === null || cost === null ? null : line.afterFoodCost + net - cost;
    } else result.sales.push({ currency: order.currency, amount: net, afterFoodCost: cost === null ? null : net - cost });
  }
  return out;
}

function view(row: SellerCampaign, results?: Results) {
  return {
    id: row.id, status: row.status, audience: row.audience, productId: row.productId, channel: row.channel, title: row.title, message: row.message,
    linkKind: row.linkKind, linkId: row.linkId, promoCodeId: row.promoCodeId, sendAt: row.sendAt, sendAtText: row.sendAt ? words(row.sendAt, row.timeZone) : null, timeZone: row.timeZone, heldReason: row.heldReason,
    startedAt: row.startedAt, startedText: row.startedAt ? words(row.startedAt, row.timeZone) : null, finishedAt: row.finishedAt, matched: row.matched, leftOut: (row.leftOut ?? {}) as Record<string, number>, results: results ?? null,
  };
}

async function tellSeller(vendor: Seller, campaign: SellerCampaign, title: string, body: string): Promise<void> {
  await notificationsService.enqueue({
    userId: vendor.userId, type: "AUTOMATION_MESSAGE", title, body,
    data: { eventKey: "seller_campaign_update", campaignId: campaign.id },
    dedupeKey: `SELLER_CAMPAIGN_UPDATE:${campaign.id}:${campaign.sendAt?.getTime() ?? 0}`,
  }).catch((error) => logger.warn("Campaign notice to seller failed", { campaignId: campaign.id, ...serializeError(error) }));
}

async function hold(vendor: Seller, campaign: SellerCampaign, reason: string): Promise<void> {
  const held = await prisma.sellerCampaign.updateMany({ where: { id: campaign.id, status: { in: ["SCHEDULED", "SENDING"] }, listedAt: null }, data: { status: "HELD", heldReason: reason, startedAt: null } });
  if (held.count > 0) await tellSeller(vendor, campaign, "Your message wasn't sent", `"${campaign.title}": ${reason} Nothing went out. You can change it and send again.`);
}

async function sendOne(vendor: Seller, campaign: SellerCampaign, person: { id: string; userId: string; channel: string }, text: ReturnType<typeof compose>): Promise<void> {
  const claimed = await prisma.sellerCampaignRecipient.updateMany({ where: { id: person.id, status: "WAITING" }, data: { status: "SENT", sentAt: new Date() } });
  if (claimed.count === 0) return;
  const logId = randomUUID();
  const token = signId(LINK, person.id);
  const body = [text.message, text.fact, text.codeLine].filter(Boolean).join("\n");
  const log = { id: logId, recipientId: person.userId, recipientType: "BUYER", eventKey: EVENT_KEY, title: `${vendor.storeName}: ${text.title}`, body };
  try {
    if (person.channel === "EMAIL") {
      const permission = (await sellerPermissionService.statesFor(vendor.id, [person.userId])).get(person.userId);
      const user = await prisma.user.findUnique({ where: { id: person.userId }, select: { email: true } });
      if (permission?.state !== "granted" || !user?.email) throw new Error("permission_gone");
      const unsubscribeUrl = sellerPermissionService.unsubscribeUrl(permission.permissionId);
      const mail = emailTemplates.sellerCampaign({ storeName: vendor.storeName, ...text, url: `${publicOrigin()}/c/${encodeURIComponent(token)}`, unsubscribeUrl });
      const result = await enqueueEmail({
        to: user.email, subject: mail.subject, html: mail.html, tags: [{ name: "log_id", value: logId }],
        headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      });
      await communicationService.logOnly({ ...log, channel: "email", status: result.ok ? "SENT" : "FAILED", providerRef: result.ok ? result.id ?? null : null, statusDetail: result.ok ? "provider_accepted" : result.error ?? "send_failed" });
      if (!result.ok) throw new Error(result.error ?? "send_failed");
    } else if (person.channel === "WHATSAPP") {
      const permission = (await sellerPermissionService.statesFor(vendor.id, [person.userId], "WHATSAPP")).get(person.userId);
      if (permission?.state !== "granted" || !permission.destination) throw new Error("permission_gone");
      const result = await sendSellerWhatsApp({ to: permission.destination, storeName: vendor.storeName, title: text.title, message: [text.message, text.fact, text.codeLine].filter(Boolean).join(" "), linkToken: token });
      await communicationService.logOnly({ ...log, channel: "whatsapp", status: result.ok ? "SENT" : "FAILED", providerRef: result.ok ? result.id : null, statusDetail: result.ok ? "provider_accepted" : result.error });
      if (!result.ok) throw new Error(result.error);
    } else {
      const data = { eventKey: EVENT_KEY, type: EVENT_KEY, token };
      await notificationsService.create({ userId: person.userId, type: "AUTOMATION_MESSAGE", title: log.title, body, data, dedupeKey: `SELLER_CAMPAIGN:${person.id}` });
      const push = await sendPushToUser(person.userId, { title: log.title, body, data });
      await communicationService.logOnly({ ...log, channel: push.tokens > 0 ? "push" : "in_app", status: "SENT", providerRef: push.ticketIds[0] ?? null, statusDetail: push.accepted > 0 ? "expo_accepted_receipt_pending" : push.tokens === 0 ? "in_app_only" : push.error ?? "in_app_only" });
    }
    await prisma.sellerCampaignRecipient.update({ where: { id: person.id }, data: { logId } });
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 200) : "send_failed";
    logger.warn("Campaign message not sent", { campaignId: campaign.id, recipientId: person.id, reason });
    await prisma.sellerCampaignRecipient.update({ where: { id: person.id }, data: { status: reason === "permission_gone" ? "SKIPPED" : "FAILED", reason, sentAt: null } });
  }
}

/** One campaign: check, save the list, send in small groups. Stops at `until` and carries on in the next run. */
async function run(id: string, now: Date, until: number): Promise<void> {
  const claimed = await prisma.sellerCampaign.updateMany({ where: { id, status: "SCHEDULED", sendAt: { lte: now } }, data: { status: "SENDING", startedAt: now } });
  const campaign = await prisma.sellerCampaign.findUnique({ where: { id }, include: { vendor: { select: VENDOR } } });
  if (!campaign || campaign.status !== "SENDING") return;
  const { vendor } = campaign;
  const [link, promo] = await Promise.all([campaignLinkState(vendor, campaign), campaignCode(vendor.id, campaign.promoCodeId, now).catch(() => ({ code: null, until: null, problem: "Your discount code no longer exists." }))]);
  const problem = link.problem ?? promo.problem;

  if (!campaign.listedAt) {
    if (claimed.count > 0 && now.getTime() - (campaign.sendAt?.getTime() ?? 0) > TOO_LATE) return hold(vendor, campaign, "We couldn't send it at the time you chose.");
    if (problem) return hold(vendor, campaign, problem);
    const reach = await campaignReach(vendor, { audience: campaign.audience as CampaignAudience, productId: campaign.productId, channel: campaign.channel as CampaignChannel }, { now, campaignId: id });
    if (reach.people.length === 0) return hold(vendor, campaign, "Nobody in this group can get messages from you right now.");
    if (reach.people.length > MAX_PEOPLE) return hold(vendor, campaign, `A campaign can reach up to ${MAX_PEOPLE} people. Choose a smaller group.`);
    const stopped = await prisma.$transaction(async (tx) => {
      if (campaign.channel === "WHATSAPP") {
        // One at a time, so two campaigns can't both use the last messages.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('seller-whatsapp'))`;
        const allowance = await whatsAppAllowance(vendor, now, tx);
        if (!allowance) return WHATSAPP_OFF;
        if (reach.people.length > allowance.left) return tooManyFor(allowance.left, reach.people.length);
      }
      await tx.sellerCampaignRecipient.createMany({ data: reach.people.map((person) => ({ campaignId: id, vendorId: vendor.id, ...person })), skipDuplicates: true });
      await tx.sellerCampaign.update({ where: { id }, data: { listedAt: now, matched: reach.matched, leftOut: reach.leftOut } });
      return null;
    });
    if (stopped) return hold(vendor, campaign, stopped);
  }

  const text = compose(vendor, campaign, { fact: link.fact, code: promo.code, until: promo.until });
  while (Date.now() < until) {
    const [waiting, current] = await Promise.all([
      prisma.sellerCampaignRecipient.findMany({ where: { campaignId: id, status: "WAITING" }, select: { id: true, userId: true, channel: true }, orderBy: { id: "asc" }, take: BATCH }),
      prisma.sellerCampaign.findUnique({ where: { id }, select: { status: true } }),
    ]);
    if (current?.status !== "SENDING") return;
    // Paused by an admin part way through: the rest wait and go out once messages are back on.
    if (await commsPauseService.isCommsPaused()) return;
    if (waiting.length === 0) {
      const done = await prisma.sellerCampaign.updateMany({ where: { id, status: "SENDING" }, data: { status: "SENT", finishedAt: new Date() } });
      if (done.count > 0) {
        const sent = await prisma.sellerCampaignRecipient.count({ where: { campaignId: id, status: "SENT" } });
        await tellSeller(vendor, campaign, "Your message is out", `"${campaign.title}" went to ${sent} ${sent === 1 ? "buyer" : "buyers"}.`);
        await recordAudit({ actorId: vendor.userId, action: "SELLER_CAMPAIGN_SENT", entityType: "SellerCampaign", entityId: id, metadata: { vendorId: vendor.id, sent, audience: campaign.audience } });
      }
      return;
    }
    // Sold out or closed part way through: the rest are not sent to a dead end.
    if (problem) {
      await prisma.sellerCampaignRecipient.updateMany({ where: { campaignId: id, status: "WAITING" }, data: { status: "SKIPPED", reason: "no_longer_available" } });
      continue;
    }
    const allowed = new Map<string, string>();
    for (const channel of ["APP", "EMAIL", "WHATSAPP"] as const) {
      const people = waiting.filter((person) => person.channel === channel).map((person) => person.userId);
      if (people.length > 0) for (const person of (await reachOf(vendor, people, channel, { campaignId: id })).people) allowed.set(person.userId, channel);
    }
    const blocked = waiting.filter((person) => !allowed.has(person.userId));
    if (blocked.length > 0) await prisma.sellerCampaignRecipient.updateMany({ where: { id: { in: blocked.map((person) => person.id) }, status: "WAITING" }, data: { status: "SKIPPED", reason: "permission_changed" } });
    const ready = waiting.filter((person) => allowed.has(person.userId));
    for (let start = 0; start < ready.length; start += AT_ONCE) await Promise.all(ready.slice(start, start + AT_ONCE).map((person) => sendOne(vendor, campaign, person, text)));
  }
}

export const campaignsService = {
  async list(userId: string) {
    const vendor = await seller(userId);
    const [rows, quota, platformOn] = await Promise.all([
      prisma.sellerCampaign.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" }, take: 50 }),
      usage(vendor.id, new Date()),
      launchSettingsService.isOn("HOME_COOK"),
    ]);
    const results = await resultsFor(vendor.id, rows.filter((row) => row.listedAt).map((row) => row.id));
    return { platformOn, timeZone: zoneOf(vendor), hours: { from: SEND_FROM_HOUR, until: SEND_UNTIL_HOUR }, quota, windowDays: await launchSettingsService.get("ATTRIBUTION_WINDOW_DAYS"), items: rows.map((row) => view(row, results.get(row.id))) };
  },

  /** Everything the seller can pick from when writing a message. */
  async options(userId: string, now = new Date()) {
    const vendor = await seller(userId);
    const timeZone = zoneOf(vendor);
    const [whatsApp, products, days, codes, seasons] = await Promise.all([
      whatsAppAllowance(vendor, now),
      prisma.product.findMany({ where: { vendorId: vendor.id, OR: [{ offerType: "FOODSTUFF", isActive: true, status: "PUBLISHED" }, { meal: { status: "LIVE" } }] }, select: { id: true, title: true, offerType: true }, orderBy: { title: "asc" }, take: 200 }),
      prisma.cookingDay.findMany({ where: { vendorId: vendor.id, status: "OPEN", orderBy: { gt: now }, OR: [{ publicFrom: null }, { publicFrom: { lte: now } }] }, select: { id: true, name: true, date: true }, orderBy: { date: "asc" }, take: 30 }),
      prisma.promoCode.findMany({ where: { vendorId: vendor.id, isActive: true, OR: [{ validUntil: null }, { validUntil: { gt: now } }] }, select: { id: true, code: true, maxUses: true, usedCount: true }, orderBy: { createdAt: "desc" }, take: 50 }),
      prisma.seasonalEvent.findMany({ where: { vendorId: vendor.id, status: "PUBLISHED", orderBy: { gt: now } }, select: { id: true, title: true }, orderBy: { eventOn: "asc" }, take: 20 }),
    ]);
    const dayWords = (date: Date) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(date);
    return {
      /** Null hides WhatsApp. */
      whatsApp,
      today: localDay(now, timeZone),
      lastDay: addDays(localDay(now, timeZone), MAX_DAYS_AHEAD - 1),
      items: products.map((row) => ({ id: row.id, title: row.title, meal: row.offerType === "MEAL" })),
      cookingDays: days.map((row) => ({ id: row.id, title: row.name ? `${row.name}, ${dayWords(row.date)}` : dayWords(row.date) })),
      seasons: seasons.map((row) => ({ id: row.id, title: row.title })),
      codes: codes.filter((row) => row.maxUses === null || row.usedCount < row.maxUses).map((row) => ({ id: row.id, code: row.code })),
    };
  },

  async detail(userId: string, id: string) {
    const vendor = await seller(userId);
    const row = await own(vendor.id, id);
    return view(row, row.listedAt ? (await resultsFor(vendor.id, [id])).get(id) : undefined);
  },

  /** Who it would reach and what they would read, without saving or sending anything. */
  async preview(userId: string, input: Input) {
    await assertOn();
    const vendor = await seller(userId);
    const draft = await read(vendor, input);
    const when = typeof input.sendAt === "string" && !Number.isNaN(Date.parse(input.sendAt)) ? new Date(input.sendAt) : new Date();
    const [whatsApp, reach, link, promo, quota, gapDays] = await Promise.all([
      draft.channel === "WHATSAPP" ? whatsAppAllowance(vendor) : null,
      campaignReach(vendor, { ...draft }),
      campaignLinkState(vendor, draft),
      campaignCode(vendor.id, draft.promoCodeId, when),
      usage(vendor.id, new Date()),
      launchSettingsService.get("CAMPAIGN_GAP_DAYS"),
    ]);
    const by = (channel: string) => reach.people.filter((person) => person.channel === channel).length;
    const overLimit = whatsApp && reach.people.length > whatsApp.left ? tooManyFor(whatsApp.left, reach.people.length) : null;
    return {
      matched: reach.matched, reach: reach.people.length, byApp: by("APP"), byEmail: by("EMAIL"), byWhatsApp: by("WHATSAPP"), whatsApp, leftOut: reach.leftOut, gapDays, quota,
      costMinor: 0, linkLabel: link.label, problem: link.problem ?? promo.problem ?? overLimit,
      sample: { from: vendor.storeName, ...compose(vendor, draft, { fact: link.fact, code: promo.code, until: promo.until }) },
    };
  },

  async save(userId: string, input: Input, id?: string) {
    await assertOn();
    const vendor = await seller(userId);
    const data = await read(vendor, input);
    if (!id) return view(await prisma.sellerCampaign.create({ data: { vendorId: vendor.id, timeZone: zoneOf(vendor), ...data } }));
    await own(vendor.id, id);
    // Editing a planned message takes it off the clock until the seller confirms a time again.
    const changed = await prisma.sellerCampaign.updateMany({ where: { id, vendorId: vendor.id, status: { in: ["DRAFT", "SCHEDULED", "HELD"] } }, data: { ...data, status: "DRAFT", sendAt: null, heldReason: null } });
    if (changed.count === 0) throw new AppError("This message has already been sent or cancelled.", 409, undefined, "CAMPAIGN_CLOSED");
    return view(await own(vendor.id, id));
  },

  /** `sendAt`, or a day and time in the store's own time zone. Neither sends now. */
  async schedule(userId: string, id: string, input: Input, now = new Date()) {
    await assertOn();
    const vendor = await seller(userId);
    const row = await own(vendor.id, id);
    const timeZone = zoneOf(vendor);
    const local = typeof input.sendOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.sendOn) && typeof input.sendTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(input.sendTime) ? momentOf(input.sendOn, input.sendTime, timeZone) : null;
    if (!local && (input.sendOn || input.sendTime)) throw new AppError("Choose a date and time.", 400);
    const sendNow = !local && (input.sendAt === null || input.sendAt === undefined);
    const sendAt = sendNow ? now : local ?? new Date(typeof input.sendAt === "string" ? input.sendAt : "");
    if (Number.isNaN(sendAt.getTime())) throw new AppError("Choose a date and time.", 400);
    if (!sendNow && sendAt.getTime() < now.getTime() + 5 * MINUTE) throw new AppError("Choose a time at least five minutes from now, or send it now.", 400, undefined, "TOO_SOON");
    if (sendAt.getTime() > now.getTime() + MAX_DAYS_AHEAD * DAY) throw new AppError(`Choose a date in the next ${MAX_DAYS_AHEAD} days.`, 400, undefined, "TOO_FAR");
    if (!inHours(sendAt, timeZone)) throw new AppError(`Messages go out between ${String(SEND_FROM_HOUR).padStart(2, "0")}:00 and ${SEND_UNTIL_HOUR}:00. Choose a time in the day.`, 400, undefined, "OUTSIDE_HOURS");
    if (sendNow && (await commsPauseService.isCommsPaused())) throw new AppError("Messages are paused on Eki right now. Try again later or choose a time.", 409, undefined, "COMMS_PAUSED");
    const [link, promo] = await Promise.all([campaignLinkState(vendor, row), campaignCode(vendor.id, row.promoCodeId, sendAt)]);
    const problem = link.problem ?? promo.problem;
    if (problem) throw new AppError(problem, 409, undefined, "NOT_AVAILABLE");
    if (sendNow) {
      const reach = await campaignReach(vendor, { audience: row.audience as CampaignAudience, productId: row.productId, channel: row.channel as CampaignChannel }, { now });
      if (reach.people.length === 0) throw new AppError("Nobody in this group can get messages from you right now.", 409, undefined, "NOBODY");
      if (reach.people.length > MAX_PEOPLE) throw new AppError(`A campaign can reach up to ${MAX_PEOPLE} people. Choose a smaller group.`, 409, undefined, "TOO_MANY");
      const allowance = row.channel === "WHATSAPP" ? await whatsAppAllowance(vendor, now) : null;
      if (row.channel === "WHATSAPP" && !allowance) throw new AppError(WHATSAPP_OFF, 409, undefined, "WHATSAPP_OFF");
      if (allowance && reach.people.length > allowance.left) throw new AppError(tooManyFor(allowance.left, reach.people.length), 409, undefined, "WHATSAPP_LIMIT");
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campaigns:${vendor.id}`}))`;
      const { used, limit } = await usage(vendor.id, now, tx, id);
      if (used >= limit) throw new AppError(`You can send ${limit} campaigns in 30 days. Try again later.`, 409, undefined, "CAMPAIGN_LIMIT");
      const done = await tx.sellerCampaign.updateMany({ where: { id, vendorId: vendor.id, status: { in: ["DRAFT", "SCHEDULED", "HELD"] } }, data: { status: "SCHEDULED", sendAt, timeZone, heldReason: null } });
      if (done.count === 0) throw new AppError("This message has already been sent or cancelled.", 409, undefined, "CAMPAIGN_CLOSED");
    });
    if (sendNow) await run(id, now, Date.now() + 15_000);
    return this.detail(userId, id);
  },

  /** Cancels a planned message, or stops one that is part way through. */
  async cancel(userId: string, id: string) {
    const vendor = await seller(userId);
    await own(vendor.id, id);
    const done = await prisma.sellerCampaign.updateMany({ where: { id, vendorId: vendor.id, status: { in: ["DRAFT", "SCHEDULED", "SENDING", "HELD"] } }, data: { status: "CANCELLED", finishedAt: new Date() } });
    if (done.count === 0) throw new AppError("This message has already gone out.", 409, undefined, "CAMPAIGN_CLOSED");
    await prisma.sellerCampaignRecipient.updateMany({ where: { campaignId: id, status: "WAITING" }, data: { status: "SKIPPED", reason: "cancelled" } });
    return this.detail(userId, id);
  },

  /** Timed job: everything due, oldest first. */
  async runDue(now = new Date(), budgetMs = 40_000): Promise<{ campaigns: number }> {
    if (!(await launchSettingsService.isOn("HOME_COOK")) || (await commsPauseService.isCommsPaused())) return { campaigns: 0 };
    const rows = await prisma.sellerCampaign.findMany({ where: { OR: [{ status: "SCHEDULED", sendAt: { lte: now } }, { status: "SENDING" }] }, orderBy: { sendAt: "asc" }, select: { id: true, timeZone: true }, take: 50 });
    const until = Date.now() + budgetMs;
    let campaigns = 0;
    for (const row of rows) {
      if (Date.now() >= until) break;
      if (!inHours(now, row.timeZone)) continue;
      try { await run(row.id, now, until); campaigns += 1; }
      catch (error) { logger.error("Campaign run failed", { campaignId: row.id, ...serializeError(error) }); }
    }
    return { campaigns };
  },

  // ── Buyers ──

  /** The link in an email. Returns where to send the browser, and never says whose link it is. */
  async follow(token: string): Promise<string> {
    const id = readSignedId(LINK, token);
    const row = id ? await prisma.sellerCampaignRecipient.findUnique({ where: { id }, include: { campaign: { include: { vendor: { select: VENDOR } } } } }) : null;
    if (!row) return "/store";
    if (!row.openedAt) await prisma.sellerCampaignRecipient.updateMany({ where: { id: row.id, openedAt: null }, data: { openedAt: new Date() } });
    const [link, promo] = await Promise.all([campaignLinkState(row.campaign.vendor, row.campaign), campaignCode(row.vendorId, row.campaign.promoCodeId).catch(() => null)]);
    const path = link.problem ? `/store/${encodeURIComponent(row.campaign.vendor.storeSlug)}` : link.path;
    return promo?.code && !promo.problem ? `${path}?promo=${encodeURIComponent(promo.code)}` : path;
  },

  /** The same message opened in the app by the person it was sent to. */
  async open(userId: string, token: string) {
    const id = readSignedId(LINK, token);
    const row = id ? await prisma.sellerCampaignRecipient.findFirst({ where: { id, userId }, include: { campaign: { include: { vendor: { select: VENDOR } } } } }) : null;
    if (!row) throw new AppError("This message isn't available on this account.", 404);
    const { campaign } = row;
    if (!row.openedAt) await prisma.sellerCampaignRecipient.updateMany({ where: { id: row.id, openedAt: null }, data: { openedAt: new Date() } });
    const [link, promo, permission] = await Promise.all([
      campaignLinkState(campaign.vendor, campaign),
      campaignCode(campaign.vendorId, campaign.promoCodeId).catch(() => null),
      sellerPermissionService.statesFor(campaign.vendorId, [userId]),
    ]);
    const live = !link.problem;
    return {
      storeName: campaign.vendor.storeName, storeSlug: campaign.vendor.storeSlug,
      ...compose(campaign.vendor, campaign, { fact: live ? link.fact : null, code: promo && !promo.problem ? promo.code : null, until: promo?.until ?? null }),
      code: promo && !promo.problem ? promo.code : null,
      gone: live ? null : link.label === campaign.vendor.storeName ? "This offer has changed. See what's on now." : `${link.label} is no longer available. See what's on now.`,
      // Meals are ordered from the store's menu; only products have a page of their own in the app.
      itemId: live && link.path.includes("/product/") ? campaign.linkId : null,
      stopped: permission.get(userId)?.state === "withdrawn",
    };
  },

  async stop(userId: string, token: string) {
    const id = readSignedId(LINK, token);
    const row = id ? await prisma.sellerCampaignRecipient.findFirst({ where: { id, userId }, select: { vendorId: true } }) : null;
    if (!row) throw new AppError("This message isn't available on this account.", 404);
    await sellerPermissionService.stopStore(row.vendorId, userId);
    return { stopped: true };
  },
};
