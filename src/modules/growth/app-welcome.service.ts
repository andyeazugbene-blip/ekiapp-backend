/**
 * Home Cook handbook, "App download incentive flow": the app welcome offer.
 *
 * A web buyer who saves their order to the app, after proving the email with a
 * code, gets one discount on their next order from that seller. The seller
 * pays for it (it comes off that order's earnings) and can change or turn it
 * off; offers already given keep the terms they were given with. One offer per
 * verified email per seller, for 30 days from the web order.
 */
import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { otpService } from "../auth/otp.service";
import { followsService } from "../follows/follows.service";
import { guestOrderLinkService } from "../orders/guest-order-link.service";
import { loyaltyService } from "./loyalty.service";
import { describeDiscount, pickSellerDiscount, termsOf, WELCOME_LABEL, type DiscountTerms } from "./seller-discounts";

export const WELCOME_DAYS = 30;
const PERCENTS = [5, 10, 15] as const;
const NOT_PAID = ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] as const;
const ORDER_PURPOSE = "app_order";
/** Orders placed on a web store page, not in the app. */
const FROM_WEB = { checkout: { metadata: { path: ["source"], equals: "public_store" } } } satisfies Prisma.OrderWhereInput;
const HANDOFF_PURPOSE = "app_checkout";
const HANDOFF_MINUTES = 120;

export { WELCOME_LABEL };
export type WelcomeTerms = DiscountTerms;
export const describeWelcome = describeDiscount;

export const maskEmail = (email: string) => {
  const [name, domain] = email.split("@");
  return `${(name ?? "").slice(0, 1)}•••@${domain ?? ""}`;
};


export const appWelcomeService = {
  /** The seller's live offer, or null when it is off here or across Eki. */
  async terms(vendorId: string): Promise<WelcomeTerms | null> {
    if (!(await launchSettingsService.isOn("APP_WELCOME_OFFER"))) return null;
    const row = await prisma.appWelcomeOffer.findUnique({ where: { vendorId } });
    if (row && !row.enabled) return null;
    if (!row) return { kind: "PERCENT", percent: 10, fixedMinor: null, capMinor: null };
    return { kind: row.kind === "FIXED" ? "FIXED" : "PERCENT", percent: row.kind === "FIXED" ? null : row.percent, fixedMinor: row.fixedMinor, capMinor: row.capMinor };
  },

  /** "10% off" for invitations, or null when there is no offer to show. */
  async offerText(vendorId: string): Promise<string | null> {
    const terms = await this.terms(vendorId);
    if (!terms) return null;
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { currency: true, isTest: true } });
    return vendor && !vendor.isTest ? describeWelcome(terms, vendor.currency) : null;
  },

  // ── Seller: Grow → App welcome offer (AD08) ──

  async sellerView(vendorId: string, now = new Date()) {
    const platformOn = await launchSettingsService.isOn("APP_WELCOME_OFFER");
    const row = await prisma.appWelcomeOffer.findUnique({ where: { vendorId } });
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { currency: true } });
    const currency = vendor?.currency ?? "GBP";
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [webBuyers, saved, used] = await Promise.all([
      prisma.order.findMany({ where: { vendorId, ...FROM_WEB, isTest: false, createdAt: { gte: monthStart }, status: { notIn: [...NOT_PAID] } }, select: { buyerId: true }, distinct: ["buyerId"] }),
      prisma.appWelcomeGrant.count({ where: { vendorId, grantedAt: { gte: monthStart } } }),
      prisma.appWelcomeGrant.count({ where: { vendorId, status: "USED", usedAt: { gte: monthStart } } }),
    ]);
    return {
      platformOn,
      enabled: row ? row.enabled : true,
      kind: row?.kind === "FIXED" ? "FIXED" : "PERCENT",
      percent: row?.percent ?? 10,
      fixedMinor: row?.fixedMinor ?? null,
      capMinor: row?.capMinor ?? null,
      currency,
      days: WELCOME_DAYS,
      thisMonth: { webBuyers: webBuyers.length, savedToApp: saved, used },
    };
  },

  async update(vendorId: string, input: Record<string, unknown>) {
    const enabled = input.enabled !== false;
    const kind = input.kind === "FIXED" ? "FIXED" : "PERCENT";
    const whole = (value: unknown, name: string, max: number) => {
      if (value === null || value === undefined || value === "") return null;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new AppError(`${name} must be a whole amount from 0.01 to ${(max / 100).toFixed(2)}`, 400);
      return value;
    };
    const percent = kind === "PERCENT" ? Number(input.percent) : 10;
    if (kind === "PERCENT" && !PERCENTS.includes(percent as (typeof PERCENTS)[number])) throw new AppError("Choose 5%, 10% or 15%", 400);
    const fixedMinor = kind === "FIXED" ? whole(input.fixedMinor, "The amount off", 100_00) : null;
    if (kind === "FIXED" && fixedMinor === null) throw new AppError("Enter the amount off", 400);
    const capMinor = kind === "PERCENT" ? whole(input.capMinor, "The most off", 100_00) : null;
    const data = { enabled, kind, percent, fixedMinor, capMinor };
    await prisma.appWelcomeOffer.upsert({ where: { vendorId }, create: { vendorId, ...data }, update: data });
    return this.sellerView(vendorId);
  },

  // ── Buyer: save a web order to the app (AD04 to AD06) ──

  orderToken: (orderId: string) => signId(ORDER_PURPOSE, orderId),

  async orderFromToken(token: unknown) {
    const id = typeof token === "string" ? readSignedId(ORDER_PURPOSE, token) : null;
    const order = id ? await prisma.order.findUnique({
      where: { id },
      select: { id: true, status: true, checkout: { select: { metadata: true } }, fulfilOn: true, createdAt: true, buyer: { select: { email: true } }, vendorId: true, items: { select: { productTitle: true }, take: 2 } },
    }) : null;
    const fromWeb = (order?.checkout?.metadata as { source?: unknown } | null)?.source === "public_store";
    if (!order || !fromWeb || (NOT_PAID as readonly string[]).includes(order.status)) throw new AppError("We couldn't find that order. Try Find your order instead.", 404, undefined, "ORDER_NOT_FOUND");
    return order;
  },

  /** What AD04 shows before the buyer proves the email. No email in full, no address. */
  async preview(token: unknown) {
    const order = await this.orderFromToken(token);
    const vendor = order.vendorId ? await prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeName: true } }) : null;
    return {
      storeName: vendor?.storeName ?? "the seller",
      title: order.items.map((item) => item.productTitle).join(" and "),
      fulfilOn: order.fulfilOn?.toISOString().slice(0, 10) ?? null,
      sentTo: maskEmail(order.buyer.email),
    };
  },

  async emailFor(input: Record<string, unknown>): Promise<string> {
    if (input.token) return (await this.orderFromToken(input.token)).buyer.email.toLowerCase();
    const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new AppError("Enter the email you used on the website", 400);
    return email;
  },

  /** Sends a code only when the email has a paid web order on a buyer account; the reply is the same either way. */
  async sendCode(input: Record<string, unknown>) {
    const email = await this.emailFor(input);
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true, role: true, isSuspended: true } });
    const hasWebOrder = user && user.role === "BUYER" && !user.isSuspended
      ? await prisma.order.count({ where: { buyerId: user.id, ...FROM_WEB, status: { notIn: [...NOT_PAID] } } })
      : 0;
    if (hasWebOrder > 0) await otpService.sendOtp(email, "app_order_claim");
    return { sentTo: maskEmail(email) };
  },

  /** Proves the email, then returns the account to sign in to. Only buyer accounts sign in this way. */
  async confirmCode(input: Record<string, unknown>): Promise<{ userId: string }> {
    const email = await this.emailFor(input);
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!/^\d{6}$/.test(code)) throw new AppError("Enter the 6-digit code", 400);
    await otpService.verifyOtp(email, code, "app_order_claim");
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true, role: true, isSuspended: true } });
    if (!user) throw new AppError("We couldn't find an order for that email.", 404, undefined, "ORDER_NOT_FOUND");
    if (user.isSuspended) throw new AppError("This account is suspended. Contact support.", 423);
    if (user.role !== "BUYER") throw new AppError("This email belongs to a seller or staff account. Sign in with your password.", 403, undefined, "USE_PASSWORD");
    await guestOrderLinkService.markEmailProven(user.id);
    return { userId: user.id };
  },

  /**
   * Moves the buyer's recent web orders into the app: follows each seller and
   * gives each seller's welcome offer once. Needs a proven email.
   */
  async saveWebOrders(userId: string, now = new Date()) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true, role: true } });
    if (!user?.emailVerifiedAt) throw new AppError("Confirm your email first.", 403, undefined, "EMAIL_NOT_PROVEN");
    const since = new Date(now.getTime() - WELCOME_DAYS * 86400_000);
    const orders = await prisma.order.findMany({
      where: { buyerId: userId, ...FROM_WEB, guestLinkPending: false, status: { notIn: [...NOT_PAID] }, vendorId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { id: true, orderNumber: true, vendorId: true, createdAt: true, currency: true, isTest: true },
      take: 50,
    });
    const contactKey = user.email.toLowerCase();
    const vendors = [...new Set(orders.map((order) => order.vendorId as string))];
    const offers: { vendorId: string; storeName: string; offer: string; expiresAt: string }[] = [];
    const following: string[] = [];
    for (const vendorId of vendors) {
      const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { storeName: true, isTest: true } });
      if (!vendor) continue;
      await followsService.follow(userId, vendorId).then(() => following.push(vendor.storeName)).catch(() => undefined);
      // Handbook: saved web orders count toward the seller's loyalty card.
      await loyaltyService.sync(userId, vendorId, now).catch(() => undefined);
      const latest = orders.find((order) => order.vendorId === vendorId && order.createdAt >= since && !order.isTest);
      const terms = latest && !vendor.isTest ? await this.terms(vendorId) : null;
      if (!latest || !terms) continue;
      const expiresAt = new Date(latest.createdAt.getTime() + WELCOME_DAYS * 86400_000);
      try {
        await prisma.appWelcomeGrant.create({ data: { vendorId, contactKey, userId, sourceOrderId: latest.id, ...terms, currency: latest.currency, expiresAt } });
        offers.push({ vendorId, storeName: vendor.storeName, offer: describeWelcome(terms, latest.currency), expiresAt: expiresAt.toISOString() });
      } catch (error) {
        // One per verified email per seller: a second account on the same email gets nothing more.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      }
    }
    return { orders: orders.map((order) => ({ id: order.id, orderNumber: order.orderNumber })), following, offers };
  },

  async mine(userId: string, now = new Date()) {
    const grants = await prisma.appWelcomeGrant.findMany({ where: { userId, status: { not: "USED" }, expiresAt: { gt: now } }, include: { vendor: { select: { storeName: true, storeSlug: true } } }, orderBy: { expiresAt: "asc" } });
    return grants.map((grant) => ({
      vendorId: grant.vendorId,
      storeName: grant.vendor.storeName,
      storeSlug: grant.vendor.storeSlug,
      offer: describeDiscount(termsOf(grant), grant.currency),
      terms: { kind: grant.kind, percent: grant.percent, fixedMinor: grant.fixedMinor, capMinor: grant.capMinor, currency: grant.currency },
      expiresAt: grant.expiresAt.toISOString(),
    }));
  },

  // ── Redeeming (AD07) ──

  /** A short-lived pass the app adds to a web page it opens, so that checkout counts as placed in the app. */
  handoffToken(userId: string, now = new Date()) {
    return { token: signId(HANDOFF_PURPOSE, `${userId}|${now.getTime() + HANDOFF_MINUTES * 60_000}`) };
  },

  readHandoff(token: unknown, now = new Date()): string | null {
    const raw = typeof token === "string" && token.length < 400 ? readSignedId(HANDOFF_PURPOSE, token) : null;
    const [userId, until] = (raw ?? "").split("|");
    return userId && Number(until) > now.getTime() ? userId : null;
  },

  /** The discount the next app order with this seller gets, if any: the welcome offer, else a loyalty reward. */
  async pick(userId: string, vendorId: string, currency: string, now = new Date()) {
    const [welcomeOn, loyaltyOn] = await Promise.all([launchSettingsService.isOn("APP_WELCOME_OFFER"), launchSettingsService.isOn("HOME_COOK")]);
    return pickSellerDiscount(userId, vendorId, currency, { welcomeOn, loyaltyOn }, now);
  },

  /** What the web checkout shows when the app opened it: the buyer's offer with this store, if any. */
  async quote(token: unknown, slug: unknown) {
    const userId = this.readHandoff(token);
    const vendor = userId && typeof slug === "string" ? await prisma.vendor.findFirst({ where: { storeSlug: slug }, select: { id: true, currency: true } }) : null;
    const pick = userId && vendor ? await this.pick(userId, vendor.id, vendor.currency) : null;
    if (!pick) return { offer: null };
    return { offer: { ...pick.terms, currency: pick.currency, label: pick.label, expiresAt: pick.expiresAt.toISOString() } };
  },

};
