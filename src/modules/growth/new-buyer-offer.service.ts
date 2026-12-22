/**
 * Handbook M06, "Give new buyers a reason to try your cooking": a first-order
 * offer the seller sets and pays for.
 *
 * - The seller sets the discount, what it covers, the smallest order, a budget
 *   and an end date. Once live, the terms don't change: the seller can only end
 *   it. The end date and what is left are always the real ones.
 * - It is open only while the budget covers one more full discount.
 * - A buyer has to prove their email. One inbox gets it once per seller.
 * - There is no code to type, and it never adds to another discount.
 */
import type { NewBuyerOffer } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { resolveMarketCode } from "../../shared/currency";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { otpService } from "../auth/otp.service";
import { homeCookCountry } from "../home-cook/food-rules";
import { localDay } from "../home-cook/home-cook-eligibility";
import { asList, dayText, oneOf, optionalWholeNumber, wholeNumber, type Input } from "../home-cook/input";
import { addDays, momentOf } from "../home-cook/kitchen-calendar";
import { contactKeyOf, hasOrderedBefore, PHONE_USED, phoneKeyOf, settleClaims } from "./new-buyer-claims";
import { describeDiscount, discountOn, moneyText, termsOf, type SellerDiscountPick } from "./seller-discounts";

const PERCENTS = [5, 10, 15, 20, 25];
const MAX_DAYS = 90;
const MAX_ITEMS = 50;
const PROOF = "new_buyer_proof";
const PROOF_MINUTES = 120;
export const NEW_BUYER_LABEL = "First-order offer";

const VENDOR = { id: true, userId: true, storeName: true, storeSlug: true, country: true, currency: true, isTest: true, isSuspended: true, homeCookProfile: { select: { timeZone: true } } } as const;
type Store = NonNullable<Awaited<ReturnType<typeof storeBy>>>;
const storeBy = (where: { userId: string } | { storeSlug: string } | { id: string }) => prisma.vendor.findUnique({ where, select: VENDOR });
export const zoneOfStore = (vendor: Pick<Store, "country" | "homeCookProfile">): string => vendor.homeCookProfile?.timeZone ?? homeCookCountry(resolveMarketCode(vendor.country))?.timeZone ?? "Europe/London";

/** The most one order can take off. */
export const fullDiscount = (offer: Pick<NewBuyerOffer, "kind" | "fixedMinor" | "capMinor">): number => (offer.kind === "FIXED" ? offer.fixedMinor : offer.capMinor) ?? 0;

export type OfferState = "OPEN" | "USED_UP" | "PAST_END" | "ENDED";
export function offerState(offer: NewBuyerOffer, now = new Date()): OfferState {
  if (offer.status !== "LIVE") return "ENDED";
  if (offer.endsAt <= now) return "PAST_END";
  return offer.budgetMinor - offer.committedMinor >= fullDiscount(offer) ? "OPEN" : "USED_UP";
}

export interface NewBuyerPick extends SellerDiscountPick {
  source: "new_buyer";
  vendorId: string;
  userId: string;
  contactKey: string;
  phoneKey: string | null;
  fullMinor: number;
  productIds: string[];
  cookingDayId: string | null;
  minOrderMinor: number | null;
}

export interface BasketPart { cookingDayId: string | null; lines: { productId: string; totalMinor: number }[] }

/** What the discount is worked out on: the items the offer covers, or nothing when that is under the minimum. */
export function coveredBase(offer: Pick<NewBuyerPick, "productIds" | "cookingDayId" | "minOrderMinor">, part: BasketPart): number {
  if (offer.cookingDayId && offer.cookingDayId !== part.cookingDayId) return 0;
  const base = part.lines.filter((line) => offer.productIds.length === 0 || offer.productIds.includes(line.productId)).reduce((sum, line) => sum + line.totalMinor, 0);
  return offer.minOrderMinor !== null && base < offer.minOrderMinor ? 0 : base;
}

/** One order gets the offer: the meal order where it takes off the most, else the foodstuffs. */
export function placeOffer(offer: Pick<NewBuyerPick, "terms" | "productIds" | "cookingDayId" | "minOrderMinor">, meals: BasketPart[], foodstuff: BasketPart | null): { meal: number | null; offMinor: number; baseMinor: number } | null {
  const best = meals.map((part, meal) => ({ meal, baseMinor: coveredBase(offer, part) })).map((row) => ({ ...row, offMinor: discountOn(offer.terms, row.baseMinor) })).filter((row) => row.offMinor > 0).sort((a, b) => b.offMinor - a.offMinor)[0];
  if (best) return best;
  const baseMinor = foodstuff ? coveredBase(offer, foodstuff) : 0;
  const offMinor = discountOn(offer.terms, baseMinor);
  return offMinor > 0 ? { meal: null, offMinor, baseMinor } : null;
}

async function liveOffer(vendorId: string, now = new Date()): Promise<NewBuyerOffer | null> {
  const row = await prisma.newBuyerOffer.findFirst({ where: { vendorId, status: "LIVE" } });
  if (!row) return null;
  await settleClaims(row.id, now);
  return prisma.newBuyerOffer.findUnique({ where: { id: row.id } });
}

async function coversText(offer: NewBuyerOffer): Promise<string> {
  if (offer.cookingDayId) {
    const day = await prisma.cookingDay.findUnique({ where: { id: offer.cookingDayId }, select: { name: true, date: true } });
    const when = day ? new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(day.date) : "";
    return day ? `Meals for ${day.name ? `${day.name}, ` : ""}${when}` : "One cooking day";
  }
  if (offer.productIds.length === 0) return "Everything in the store";
  const items = await prisma.product.findMany({ where: { id: { in: offer.productIds } }, select: { title: true }, orderBy: { title: "asc" } });
  const names = items.map((item) => item.title);
  return names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

const untilText = (moment: Date, timeZone: string) => new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(moment);

/** "£5 off your first order" or "10% off your first order, up to £5". */
const firstOrderText = (offer: NewBuyerOffer): string => describeDiscount(termsOf(offer), offer.currency).replace(" off", " off your first order");

export interface PublicOffer { headline: string; covers: string; minimum: string | null; until: string; everything: boolean }

async function sellerStore(userId: string): Promise<Store> {
  const vendor = await storeBy({ userId });
  if (!vendor) throw new AppError("Only sellers can do this", 403);
  return vendor;
}

export const newBuyerOfferService = {
  // ── Seller ──

  async sellerView(userId: string, now = new Date()) {
    const vendor = await sellerStore(userId);
    const [platformOn, current, past] = await Promise.all([
      launchSettingsService.isOn("HOME_COOK"),
      liveOffer(vendor.id, now),
      prisma.newBuyerOffer.findMany({ where: { vendorId: vendor.id, status: "ENDED" }, orderBy: { createdAt: "desc" }, take: 5 }),
    ]);
    const timeZone = zoneOfStore(vendor);
    const describe = async (offer: NewBuyerOffer) => {
      const sums = await prisma.newBuyerClaim.groupBy({ by: ["status"], where: { offerId: offer.id, status: { in: ["HELD", "USED"] } }, _sum: { discountMinor: true }, _count: { _all: true } });
      const of = (status: string) => sums.find((row) => row.status === status);
      const left = Math.max(0, offer.budgetMinor - offer.committedMinor);
      return {
        id: offer.id,
        state: offerState(offer, now),
        offer: firstOrderText(offer).replace("your first", "a first"),
        covers: await coversText(offer),
        minimum: offer.minOrderMinor ? moneyText(offer.minOrderMinor, offer.currency) : null,
        until: untilText(offer.endsAt, timeZone),
        budget: moneyText(offer.budgetMinor, offer.currency),
        used: moneyText(of("USED")?._sum.discountMinor ?? 0, offer.currency),
        held: of("HELD") ? moneyText(of("HELD")!._sum.discountMinor ?? 0, offer.currency) : null,
        left: moneyText(left, offer.currency),
        newBuyers: of("USED")?._count._all ?? 0,
        coversAtLeast: fullDiscount(offer) > 0 ? Math.floor(left / fullDiscount(offer)) : 0,
      };
    };
    return { platformOn, currency: vendor.currency, current: current ? await describe(current) : null, past: await Promise.all(past.map(describe)) };
  },

  async options(userId: string, now = new Date()) {
    const vendor = await sellerStore(userId);
    const today = localDay(now, zoneOfStore(vendor));
    const [products, days] = await Promise.all([
      prisma.product.findMany({ where: { vendorId: vendor.id, OR: [{ offerType: "FOODSTUFF", isActive: true, status: "PUBLISHED" }, { meal: { status: "LIVE" } }] }, select: { id: true, title: true }, orderBy: { title: "asc" }, take: 200 }),
      prisma.cookingDay.findMany({ where: { vendorId: vendor.id, status: "OPEN", orderBy: { gt: now } }, select: { id: true, name: true, date: true }, orderBy: { date: "asc" }, take: 40 }),
    ]);
    const dayWords = (date: Date) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(date);
    return {
      today,
      lastDay: addDays(today, MAX_DAYS),
      percents: PERCENTS,
      items: products,
      cookingDays: days.map((row) => ({ id: row.id, title: row.name ? `${row.name}, ${dayWords(row.date)}` : dayWords(row.date) })),
    };
  },

  async start(userId: string, input: Input, now = new Date()) {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("First-order offers aren't switched on yet.", 409, undefined, "NOT_SWITCHED_ON");
    const vendor = await sellerStore(userId);
    const kind = oneOf(input.kind, "discount", ["PERCENT", "FIXED"] as const);
    const money = (value: unknown, label: string, max: number) => {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > max) throw new AppError(`${label} must be from ${moneyText(100, vendor.currency)} to ${moneyText(max, vendor.currency)}`, 400);
      return value;
    };
    const percent = kind === "PERCENT" ? wholeNumber(input.percent, "The percentage", 5, 25) : null;
    if (percent !== null && !PERCENTS.includes(percent)) throw new AppError("Choose 5%, 10%, 15%, 20% or 25%", 400);
    const fixedMinor = kind === "FIXED" ? money(input.fixedMinor, "The amount off", 100_00) : null;
    const capMinor = kind === "PERCENT" ? money(input.capMinor, "The most off one order", 100_00) : null;
    const minOrderMinor = optionalWholeNumber(input.minOrderMinor, "The smallest order", 1, 1000_00);
    if (fixedMinor !== null && (minOrderMinor === null || minOrderMinor < fixedMinor * 2)) {
      throw new AppError(`Set the smallest order to ${moneyText(fixedMinor * 2, vendor.currency)} or more, so an order is never free.`, 400);
    }
    const full = (fixedMinor ?? capMinor)!;
    const budgetMinor = money(input.budgetMinor, "Your budget", 5000_00);
    if (budgetMinor < full) throw new AppError(`Your budget must cover at least one order: ${moneyText(full, vendor.currency)}.`, 400);

    const scope = oneOf(input.scope ?? "ALL", "what it covers", ["ALL", "ITEMS", "DAY"] as const);
    const productIds = scope === "ITEMS" ? [...new Set(asList(input.productIds, "Items", MAX_ITEMS).map(String))] : [];
    if (scope === "ITEMS") {
      if (productIds.length === 0) throw new AppError("Choose at least one item.", 400);
      if ((await prisma.product.count({ where: { id: { in: productIds }, vendorId: vendor.id } })) !== productIds.length) throw new AppError("Choose your own items.", 400);
    }
    const day = scope === "DAY" ? await prisma.cookingDay.findFirst({ where: { id: String(input.cookingDayId ?? ""), vendorId: vendor.id, status: "OPEN", orderBy: { gt: now } }, select: { id: true, orderBy: true } }) : null;
    if (scope === "DAY" && !day) throw new AppError("Choose a cooking day that is taking orders.", 400);

    const timeZone = zoneOfStore(vendor);
    const endsOn = dayText(input.endsOn, "The end date");
    const today = localDay(now, timeZone);
    if (endsOn < today || endsOn > addDays(today, MAX_DAYS)) throw new AppError(`Choose an end date in the next ${MAX_DAYS} days.`, 400);
    const midnight = new Date(momentOf(addDays(endsOn, 1), "00:00", timeZone).getTime() - 60_000);
    // An offer for one cooking day can't outlast its order deadline.
    const endsAt = day && day.orderBy < midnight ? day.orderBy : midnight;

    const current = await liveOffer(vendor.id, now);
    if (current && offerState(current, now) === "OPEN") throw new AppError("You already have a first-order offer running. End it first.", 409, undefined, "OFFER_RUNNING");
    await prisma.$transaction(async (tx) => {
      if (current) await tx.newBuyerOffer.updateMany({ where: { id: current.id, status: "LIVE" }, data: { status: "ENDED", endedAt: now } });
      await tx.newBuyerOffer.create({ data: { vendorId: vendor.id, kind, percent, fixedMinor, capMinor, minOrderMinor, currency: vendor.currency, productIds, cookingDayId: day?.id ?? null, budgetMinor, endsAt } });
    }).catch((error: { code?: string }) => {
      if (error?.code === "P2002") throw new AppError("You already have a first-order offer running. End it first.", 409, undefined, "OFFER_RUNNING");
      throw error;
    });
    return this.sellerView(userId, now);
  },

  /** Stops new orders getting it. Orders already placed keep their price. */
  async end(userId: string, now = new Date()) {
    const vendor = await sellerStore(userId);
    await prisma.newBuyerOffer.updateMany({ where: { vendorId: vendor.id, status: "LIVE" }, data: { status: "ENDED", endedAt: now } });
    return this.sellerView(userId, now);
  },

  // ── Buyers ──

  /** What the store page and checkout may say, or null when it isn't open right now. */
  async publicOffer(vendorId: string, now = new Date()): Promise<PublicOffer | null> {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return null;
    const [offer, vendor] = await Promise.all([liveOffer(vendorId, now), storeBy({ id: vendorId })]);
    if (!offer || !vendor || vendor.isTest || vendor.isSuspended || offerState(offer, now) !== "OPEN") return null;
    const covers = await coversText(offer);
    return {
      headline: firstOrderText(offer),
      covers,
      minimum: offer.minOrderMinor ? moneyText(offer.minOrderMinor, offer.currency) : null,
      until: untilText(offer.endsAt, zoneOfStore(vendor)),
      everything: offer.productIds.length === 0 && !offer.cookingDayId,
    };
  },

  /**
   * The offer for a buyer whose email is proven, or why they can't have it.
   * `ownHold`: count an unpaid order of their own as theirs to replace, so going
   * back to checkout still shows the price. The checkout itself is strict.
   */
  async pickFor(who: { userId: string; email: string; phone?: string | null }, vendorId: string, currency: string, options: { ownHold?: boolean } = {}, now = new Date()): Promise<{ pick: NewBuyerPick; reason?: undefined } | { pick: null; reason: string }> {
    const no = (reason: string) => ({ pick: null, reason });
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return no("This offer has ended.");
    const offer = await liveOffer(vendorId, now);
    if (!offer || offer.currency.toLowerCase() !== currency.toLowerCase()) return no("This offer has ended.");
    const contactKey = contactKeyOf(who.email);
    const phoneKey = phoneKeyOf(who.phone);
    const claim = await prisma.newBuyerClaim.findUnique({ where: { vendorId_contactKey: { vendorId, contactKey } }, select: { status: true } });
    if (await hasOrderedBefore(vendorId, contactKey)) return no("This offer is for a first order, and you've ordered here before.");
    if (claim && claim.status !== "RELEASED" && !(options.ownHold && claim.status === "HELD")) return no("You have an order waiting for payment that uses this offer.");
    const state = offerState(offer, now);
    if (state !== "OPEN" && !(state === "USED_UP" && options.ownHold && claim?.status === "HELD")) return no("This offer has ended.");
    if (phoneKey && (await prisma.newBuyerClaim.count({ where: { vendorId, phoneKey, contactKey: { not: contactKey }, status: { in: ["HELD", "USED"] } } })) > 0) return no(PHONE_USED);
    return {
      pick: {
        source: "new_buyer", id: offer.id, status: "LIVE", heldUntil: null, terms: termsOf(offer), currency: offer.currency, label: NEW_BUYER_LABEL, expiresAt: offer.endsAt,
        vendorId, userId: who.userId, contactKey, phoneKey, fullMinor: fullDiscount(offer), productIds: offer.productIds, cookingDayId: offer.cookingDayId, minOrderMinor: offer.minOrderMinor,
      },
    };
  },

  /** A signed-in app buyer. Only an account whose email is proven gets it. */
  async pickForAccount(userId: string, vendorId: string, currency: string, options: { ownHold?: boolean } = {}, now = new Date()): Promise<NewBuyerPick | null> {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return null;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, phone: true, emailVerifiedAt: true } });
    if (!user?.emailVerifiedAt) return null;
    return (await this.pickFor({ userId, email: user.email, phone: user.phone }, vendorId, currency, options, now)).pick;
  },

  /** Why a basket doesn't get an offer the buyer could otherwise have. */
  async whyNot(pick: NewBuyerPick): Promise<string> {
    const offer = await prisma.newBuyerOffer.findUnique({ where: { id: pick.id } });
    const covers = offer ? await coversText(offer) : "";
    const all = pick.productIds.length === 0 && !pick.cookingDayId;
    if (pick.minOrderMinor) return `Spend ${moneyText(pick.minOrderMinor, pick.currency)} or more${all ? " on one order" : ` on: ${covers}`} to use it.`;
    return `It covers: ${covers}.`;
  },

  // ── Web guests prove their email with a code, at checkout ──

  async sendCode(slug: string, email: string): Promise<void> {
    const vendor = await storeBy({ storeSlug: slug });
    if (!vendor || !(await this.publicOffer(vendor.id))) throw new AppError("This offer has ended.", 409, undefined, "NEW_BUYER_OFFER_GONE");
    await otpService.sendOtp(email, "new_buyer_offer");
  },

  async confirmCode(slug: string, email: string, code: string, now = new Date()): Promise<{ proof: string }> {
    const vendor = await storeBy({ storeSlug: slug });
    if (!vendor || vendor.isSuspended) throw new AppError("Store not found", 404);
    await otpService.verifyOtp(email, code, "new_buyer_offer");
    return { proof: signId(PROOF, `${vendor.id}|${email.toLowerCase()}|${now.getTime() + PROOF_MINUTES * 60_000}`) };
  },

  /** The email a proof stands for, when it was made for this store and is still fresh. */
  readProof(proof: unknown, vendorId: string, now = new Date()): string | null {
    const raw = typeof proof === "string" && proof.length <= 800 ? readSignedId(PROOF, proof) : null;
    const [store, email, until] = (raw ?? "").split("|");
    return store === vendorId && email && Number(until) > now.getTime() ? email : null;
  },
};
