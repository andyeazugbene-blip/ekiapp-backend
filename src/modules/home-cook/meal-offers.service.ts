/** The cook's own offers on meals (handbook M11). Buyers use them as a code or a link at the web checkout. */
import crypto from "crypto";
import type { PromoCode } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { moneyText } from "../growth/seller-discounts";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { dayText, oneOf, optionalWholeNumber, wholeNumber, asList, type Input } from "./input";
import { addDays, momentOf } from "./kitchen-calendar";
import { MEAL_OFFER_KINDS, describeMealOffer, mealRule } from "./meal-offers";

const MOST_DAYS = 90;
const MOST_MINOR = 100_000;
const CODE = /^[A-Z0-9]{3,20}$/;

type State = "RUNNING" | "USED_UP" | "ENDED";
const stateOf = (row: PromoCode, now: Date): State =>
  !row.isActive || (row.validUntil && row.validUntil <= now) ? "ENDED" : row.maxUses !== null && row.usedCount >= row.maxUses ? "USED_UP" : "RUNNING";

const shareUrl = (slug: string, code: string): string => `${env.frontendUrl}/store/${encodeURIComponent(slug)}?promo=${encodeURIComponent(code)}`;

async function freeCode(vendorId: string, wanted: unknown): Promise<string> {
  if (typeof wanted === "string" && wanted.trim()) {
    const code = wanted.trim().toUpperCase();
    if (!CODE.test(code)) throw new AppError("Use 3 to 20 letters or numbers for your code.", 400);
    // These words belong to foodstuff bundles and flash sales.
    if (/^(BUNDLE|FLASH)/.test(code)) throw new AppError("A code can't start with BUNDLE or FLASH. Choose another one.", 400);
    if (await prisma.promoCode.findFirst({ where: { vendorId, code }, select: { id: true } })) throw new AppError("You already have this code. Choose another one.", 409);
    return code;
  }
  return `MEAL${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

export const mealOffersService = {
  async view(userId: string, now = new Date()) {
    const { vendor, profile: { timeZone } } = await requireKitchen(userId);
    const [rows, meals] = await Promise.all([
      prisma.promoCode.findMany({ where: { vendorId: vendor.id, mealKind: { not: null } }, orderBy: { createdAt: "desc" }, take: 50 }),
      prisma.product.findMany({ where: { vendorId: vendor.id, offerType: "MEAL", meal: { status: "LIVE" } }, select: { id: true, title: true }, orderBy: { title: "asc" }, take: 200 }),
    ]);
    const listed = [...new Set(rows.flatMap((row) => row.productIds))];
    const titles = new Map((listed.length ? await prisma.product.findMany({ where: { id: { in: listed } }, select: { id: true, title: true } }) : []).map((row) => [row.id, row.title]));
    const today = localDay(now, timeZone);
    const money = (minor: number) => moneyText(minor, vendor.currency);
    const day = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "long" });
    return {
      today,
      lastDay: addDays(today, MOST_DAYS),
      currency: vendor.currency,
      meals,
      offers: rows.map((row) => {
        const rule = mealRule(row)!;
        return {
          id: row.id,
          code: row.code,
          offer: describeMealOffer(rule, money),
          covers: row.productIds.length ? row.productIds.map((id) => titles.get(id) ?? "A meal you removed").join(" + ") : "All meals",
          minimum: row.minOrderAmount ? money(row.minOrderAmount) : null,
          used: row.usedCount,
          limit: row.maxUses,
          until: row.validUntil ? day.format(new Date(row.validUntil.getTime() - 1)) : null,
          state: stateOf(row, now),
          shareUrl: shareUrl(vendor.storeSlug, row.code),
        };
      }),
    };
  },

  async create(userId: string, input: Input, now = new Date()) {
    const { vendor, profile: { timeZone } } = await requireKitchen(userId);
    const kind = oneOf(input.kind, "type of offer", MEAL_OFFER_KINDS);
    const percent = kind === "PERCENT" || kind === "MORE";
    const value = kind === "DELIVERY" ? 0 : wholeNumber(input.value, percent ? "Percent off" : "Amount off", percent ? 1 : 50, percent ? 50 : MOST_MINOR);
    const productIds = [...new Set(asList(input.productIds, "Meals", 50).map(String))];
    if (kind === "BUNDLE" && productIds.length < 2) throw new AppError("Choose at least two meals for a bundle.", 400);
    if (productIds.length && (await prisma.product.count({ where: { id: { in: productIds }, vendorId: vendor.id, offerType: "MEAL" } })) !== productIds.length) throw new AppError("Choose meals from your own menu.", 400);
    const minMeals = kind === "MORE" ? wholeNumber(input.minMeals, "How many meals", 2, 50) : null;
    const minOrderAmount = optionalWholeNumber(input.minOrderMinor, "Smallest order", 1, MOST_MINOR * 10);
    // Money off always leaves something to pay, so an order can still go through.
    if (kind === "AMOUNT" && (minOrderAmount ?? 0) < value * 2) throw new AppError("Set the smallest order to at least twice the amount off.", 400);
    const maxUses = wholeNumber(input.maxUses, "How many orders", 1, 10_000);
    const endsOn = dayText(input.endsOn, "Last day");
    const today = localDay(now, timeZone);
    if (endsOn < today || endsOn > addDays(today, MOST_DAYS)) throw new AppError(`Choose a last day in the next ${MOST_DAYS} days.`, 400);
    await subscriptionsService.enforceCouponLimit(vendor.id);
    const code = await freeCode(vendor.id, input.code);
    await prisma.$transaction(async (tx) => {
      const made = await tx.promoCode.create({
        data: { vendorId: vendor.id, code, mealKind: kind, minMeals, type: percent ? "PERCENTAGE" : "FIXED_AMOUNT", value, productIds, minOrderAmount, maxUses, validFrom: now, validUntil: momentOf(addDays(endsOn, 1), "00:00", timeZone) },
      });
      await tx.auditLog.create({ data: { actorId: userId, action: "home_cook.offer.created", entityType: "PROMO_CODE", entityId: made.id, metadata: { vendorId: vendor.id, kind, value, productIds, minMeals, minOrderAmount, maxUses, endsOn } } });
    });
    return this.view(userId, now);
  },

  /** Orders already placed keep their price. */
  async end(userId: string, id: string, now = new Date()) {
    const { vendor } = await requireKitchen(userId);
    const ended = await prisma.promoCode.updateMany({ where: { id, vendorId: vendor.id, mealKind: { not: null }, isActive: true }, data: { isActive: false } });
    if (ended.count === 0 && !(await prisma.promoCode.findFirst({ where: { id, vendorId: vendor.id, mealKind: { not: null } }, select: { id: true } }))) throw new AppError("We can't find this offer.", 404);
    if (ended.count > 0) await prisma.auditLog.create({ data: { actorId: userId, action: "home_cook.offer.ended", entityType: "PROMO_CODE", entityId: id, metadata: { vendorId: vendor.id } } });
    return this.view(userId, now);
  },
};
