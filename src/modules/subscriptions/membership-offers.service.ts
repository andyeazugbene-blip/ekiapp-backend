/**
 * Free months and discounts an admin gives one seller.
 *
 * - A seller who doesn't pay by card gets free months straight away, as card-free time.
 * - A discount for a seller who doesn't pay yet waits, and comes off when they choose membership.
 * - A seller who pays by card gets either one on their next payments, through Stripe.
 *
 * Money rules: one open offer on card payments per seller, a repeated tap gives nothing
 * twice, the audit record comes first, and an admin can stop every offer.
 */
import { randomUUID } from "node:crypto";
import type { MembershipOffer, Prisma } from "@prisma/client";
import type { Request } from "express";
import type Stripe from "stripe";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { tellCook } from "../home-cook/buyer-messages";
import { closeCheckout, couponFor, deleteCoupon, putOnSubscription, takeOffSubscription } from "./membership-coupons";
import { addMonths, couponMonths, dateText, money, offerText, priceWith, type OfferKind } from "./membership-offer-rules";
import { membershipTrialService, tellSellerByEmail } from "./membership-trial.service";
import { subscriptionsService } from "./subscriptions.service";

const DAY_MS = 86_400_000;
const OPEN = ["PENDING", "ACTIVE", "UNSURE"];
const KINDS: OfferKind[] = ["FREE_MONTHS", "PERCENT", "AMOUNT"];
type Terms = { kind: OfferKind; value: number; months: number | null; claimDays: number; requestKey: string };

function whole(value: unknown, from: number, to: number, message: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < from || value > to) throw new AppError(message, 400);
  return value;
}

export function readTerms(body: unknown): Terms {
  const raw = (body ?? {}) as Record<string, unknown>;
  const kind = KINDS.find((entry) => entry === raw.kind);
  if (!kind) throw new AppError("Choose free months or a discount", 400);
  const requestKey = raw.requestKey === undefined ? randomUUID() : raw.requestKey;
  if (typeof requestKey !== "string" || !/^[\w-]{16,64}$/.test(requestKey)) throw new AppError("Refresh the page and try again", 400);
  if (kind === "FREE_MONTHS") return { kind, value: whole(raw.value, 1, 12, "Free months must be a whole number from 1 to 12"), months: null, claimDays: 0, requestKey };
  const value = kind === "PERCENT"
    ? whole(raw.value, 1, 99, "The discount must be a whole number from 1 to 99 percent. For a free membership, give free months")
    : whole(raw.value, 1, 100_000_000, "Enter how much to take off");
  const months = raw.months === null || raw.months === undefined ? null : whole(raw.months, 1, 24, "A discount can last from 1 to 24 months, or until you stop it");
  return { kind, value, months, claimDays: raw.claimDays === undefined ? 30 : whole(raw.claimDays, 1, 365, "The seller can have from 1 to 365 days to use it"), requestKey };
}

const isTaken = (error: unknown) => (error as { code?: string }).code === "P2002";
const takenField = (error: unknown) => String((error as { meta?: { target?: unknown } }).meta?.target ?? "");

async function vendorOf(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true, isTest: true } });
  if (!vendor) throw new AppError("Vendor not found", 404);
  return vendor;
}

/** Closes offers that ran out or were never used, so a new one can be given. */
async function closeFinished(vendorId: string, now: Date): Promise<void> {
  await prisma.membershipOffer.updateMany({ where: { vendorId, status: "ACTIVE", endsAt: { lte: now } }, data: { status: "ENDED", openKey: null } });
  await prisma.membershipOffer.updateMany({ where: { vendorId, status: "PENDING", claimBy: { lte: now } }, data: { status: "ENDED", openKey: null } });
}

async function billingOf(vendorId: string) {
  const [subscription, plan] = await Promise.all([
    prisma.vendorSubscription.findUnique({ where: { vendorId }, select: { status: true, stripeSubscriptionId: true, openCheckoutId: true } }),
    subscriptionsService.planForVendor(vendorId),
  ]);
  const byCard = !!subscription?.stripeSubscriptionId && ["ACTIVE", "PAST_DUE"].includes(subscription.status);
  return { byCard, subscriptionId: byCard ? subscription!.stripeSubscriptionId! : null, openCheckoutId: subscription?.openCheckoutId ?? null, onPaidPlan: plan.monthlyPriceCents > 0, everyoneOnPaid: (await subscriptionsService.defaultPlan()).monthlyPriceCents > 0 };
}

async function insert(data: Prisma.MembershipOfferUncheckedCreateInput): Promise<MembershipOffer | "REPEATED"> {
  try {
    return await prisma.membershipOffer.create({ data });
  } catch (error) {
    if (!isTaken(error)) throw error;
    if (takenField(error).includes("requestKey")) return "REPEATED";
    throw new AppError("This seller already has an offer on their membership. Stop it first, then give the new one.", 409, undefined, "OFFER_OPEN");
  }
}

async function tellSeller(offer: { id: string; vendorId: string }, step: string, title: string, body: string): Promise<void> {
  // The offer is already saved, so a message that can't be sent must not look like a failed offer.
  const failed = (error: unknown) => logger.warn("Could not tell a seller about their membership offer", { offerId: offer.id, errorMessage: error instanceof Error ? error.message : String(error) });
  await tellCook(offer.vendorId, { title, body, data: { type: "membership" }, dedupeKey: `membership-offer:${offer.id}:${step}` }).catch(failed);
  await tellSellerByEmail(offer.vendorId, title, body).catch(failed);
}

async function liveSubscription(id: string): Promise<Stripe.Subscription> {
  let subscription: Stripe.Subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(id, { expand: ["discounts"] });
  } catch (error) {
    logger.warn("Could not read a membership from Stripe", { subscriptionId: id, errorMessage: error instanceof Error ? error.message : String(error) });
    throw new AppError("The payment service didn't answer. Nothing was changed. Try again in a moment.", 502, undefined, "PAYMENTS_UNAVAILABLE");
  }
  if (subscription.status !== "active" && subscription.status !== "trialing") throw new AppError("This seller's last payment didn't go through. Once it does, you can give them an offer.", 409, undefined, "PAYMENT_FAILED");
  if (subscription.cancel_at_period_end || subscription.cancel_at) throw new AppError("This seller has cancelled and won't be charged again, so an offer would never be used.", 409, undefined, "MEMBERSHIP_ENDING");
  return subscription;
}

export const membershipOffersService = {
  async view(vendorId: string, now = new Date()) {
    await vendorOf(vendorId);
    await closeFinished(vendorId, now);
    const [billing, plan, offers] = await Promise.all([
      billingOf(vendorId),
      subscriptionsService.paidPlan(),
      prisma.membershipOffer.findMany({ where: { vendorId }, orderBy: { createdAt: "desc" }, take: 20 }),
    ]);
    const people = [...new Set(offers.flatMap((offer) => [offer.createdById, offer.stoppedById]).filter((id): id is string => !!id))];
    const names = new Map((await prisma.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true } })).map((user) => [user.id, user.name]));
    return {
      billing: billing.byCard ? "CARD" : billing.onPaidPlan ? "GIVEN" : "NONE",
      // No free plan is the default, so every seller has the paid tools without paying.
      everyoneOnPaid: billing.everyoneOnPaid,
      plan: plan ? { name: plan.name, priceMinor: plan.monthlyPriceCents, currency: plan.currency } : null,
      offers: offers.map((offer) => ({
        id: offer.id, text: offerText(offer), kind: offer.kind, status: offer.status, channel: offer.channel,
        monthlyPrice: plan && offer.kind !== "FREE_MONTHS" ? money(priceWith(offer, plan.monthlyPriceCents), plan.currency) : null,
        startsAt: offer.startsAt, endsAt: offer.endsAt, claimBy: offer.claimBy, createdAt: offer.createdAt, reason: offer.reason,
        createdBy: names.get(offer.createdById) ?? "Eki", stoppedAt: offer.stoppedAt, stoppedBy: offer.stoppedById ? names.get(offer.stoppedById) ?? "Eki" : null, stopReason: offer.stopReason,
        canStop: OPEN.includes(offer.status),
      })),
    };
  },

  async give(vendorId: string, body: unknown, reason: string, adminId: string, request?: Request) {
    const terms = readTerms(body);
    const vendor = await vendorOf(vendorId);
    const now = new Date();
    if (await prisma.membershipOffer.findUnique({ where: { requestKey: terms.requestKey }, select: { id: true } })) return this.view(vendorId);
    await closeFinished(vendorId, now);
    const billing = await billingOf(vendorId);
    const base = { vendorId, kind: terms.kind, value: terms.value, months: terms.months, requestKey: terms.requestKey, reason, createdById: adminId };
    const audit = (offer: MembershipOffer) => recordAudit({
      actorId: adminId, action: "MEMBERSHIP_OFFER_GIVEN", entityType: "Vendor", entityId: vendorId, reason,
      metadata: { offerId: offer.id, offer: offerText(offer), channel: offer.channel }, request, failClosed: true,
    });

    // When the paid plan is everyone's default, free months still count: a first card payment waits until they end.
    if (!billing.byCard && billing.onPaidPlan && !billing.everyoneOnPaid && terms.kind === "FREE_MONTHS") {
      throw new AppError("Eki switched this plan on for the seller without a card, so they already pay nothing.", 409, undefined, "ALREADY_FREE");
    }
    if (!billing.byCard && terms.kind === "FREE_MONTHS") {
      const offer = await insert({ ...base, channel: "FREE_TIME", status: "UNSURE" });
      if (offer === "REPEATED") return this.view(vendorId);
      let time: { from: Date; endsAt: Date };
      try {
        await audit(offer);
        time = await membershipTrialService.addFreeMonths(vendorId, terms.value, now);
      } catch (error) {
        await prisma.membershipOffer.update({ where: { id: offer.id }, data: { status: "FAILED" } });
        throw error;
      }
      await prisma.membershipOffer.update({ where: { id: offer.id }, data: { status: "ACTIVE", startsAt: time.from, endsAt: time.endsAt } });
      await tellSeller(offer, "given", `Eki gave you ${offerText(offer)}`, `You have full access until ${dateText(time.endsAt)}. No card is needed and nothing is charged.`);
      return this.view(vendorId);
    }

    if (vendor.isTest) throw new AppError("Demo sellers never pay, so they can't have a discount.", 409, undefined, "DEMO_ACCOUNT");
    if (billing.byCard) return this.giveOnCard(billing.subscriptionId!, base, audit, now);

    const plan = await subscriptionsService.paidPlan();
    if (!plan) throw new AppError("There's no paid plan to take money off. Add one in Subscription plans first.", 409, undefined, "NO_PAID_PLAN");
    if (terms.kind === "AMOUNT" && terms.value >= plan.monthlyPriceCents) throw new AppError(`The membership costs ${money(plan.monthlyPriceCents, plan.currency)} a month. Take off less than that, or give free months.`, 400);
    const claimBy = new Date(now.getTime() + terms.claimDays * DAY_MS);
    const offer = await insert({ ...base, currency: plan.currency, channel: "CARD", status: "PENDING", openKey: vendorId, claimBy });
    if (offer === "REPEATED") return this.view(vendorId);
    try {
      await audit(offer);
    } catch (error) {
      await prisma.membershipOffer.update({ where: { id: offer.id }, data: { status: "FAILED", openKey: null } });
      throw error;
    }
    // A payment page opened before the offer would charge the full price.
    await closeCheckout(billing.openCheckoutId);
    await tellSeller(offer, "given", `You have ${offerText(offer)}`, `Choose membership by ${dateText(claimBy)} and it comes off by itself: ${money(priceWith(offer, plan.monthlyPriceCents), plan.currency)} a month instead of ${money(plan.monthlyPriceCents, plan.currency)}.`);
    return this.view(vendorId);
  },

  async giveOnCard(subscriptionId: string, base: Omit<Prisma.MembershipOfferUncheckedCreateInput, "channel" | "status">, audit: (offer: MembershipOffer) => Promise<unknown>, now: Date) {
    const subscription = await liveSubscription(subscriptionId);
    const item = subscription.items.data[0];
    const price = item?.price.unit_amount ?? 0;
    const currency = (item?.price.currency ?? subscription.currency).toUpperCase();
    if (base.kind === "AMOUNT" && base.value >= price) throw new AppError(`This seller pays ${money(price, currency)} a month. Take off less than that, or give free months.`, 400);
    const offer = await insert({ ...base, currency, channel: "CARD", status: "UNSURE", openKey: base.vendorId, stripeSubscriptionId: subscriptionId });
    if (offer === "REPEATED") return this.view(base.vendorId);

    const payments = offer.kind === "FREE_MONTHS" ? offer.value : offer.months;
    const nextPayment = item?.current_period_end ? new Date(item.current_period_end * 1000) : now;
    const months = payments ? couponMonths(payments, now, nextPayment) : null;
    try {
      await audit(offer);
      const couponId = await couponFor(offer, months);
      await prisma.membershipOffer.update({ where: { id: offer.id }, data: { stripeCouponId: couponId } });
      await putOnSubscription(subscription, couponId);
    } catch (error) {
      await this.undo(offer);
      logger.error("Membership offer was not applied", { offerId: offer.id, errorMessage: error instanceof Error ? error.message : String(error) });
      if (error instanceof AppError) throw error;
      throw new AppError("The payment service didn't accept the offer. The seller still pays the normal price. Try again in a moment.", 502, undefined, "OFFER_NOT_APPLIED");
    }
    await prisma.membershipOffer.update({ where: { id: offer.id }, data: { status: "ACTIVE", startsAt: now, endsAt: months ? addMonths(now, months) : null } });
    const next = `Your next payment is on ${dateText(nextPayment)}`;
    await tellSeller(offer, "given", `Eki gave you ${offerText(offer)}`, offer.kind === "FREE_MONTHS"
      ? `${next}, and it will be ${money(0, currency)}. You keep everything in your membership.`
      : `${next}, and it will be ${money(priceWith(offer, price), currency)} instead of ${money(price, currency)}.`);
    return this.view(base.vendorId);
  },

  /** After a failure: makes sure nothing is left on the seller's payments. If that can't be checked, the offer stays open for an admin to stop. */
  async undo(offer: MembershipOffer): Promise<void> {
    try {
      await takeOffSubscription(offer.stripeSubscriptionId!, offer.id);
      const row = await prisma.membershipOffer.update({ where: { id: offer.id }, data: { status: "FAILED", openKey: null } });
      await deleteCoupon(row.stripeCouponId);
    } catch (error) {
      logger.error("Could not check that a failed membership offer is off", { offerId: offer.id, errorMessage: error instanceof Error ? error.message : String(error) });
    }
  },

  async stop(vendorId: string, offerId: string, reason: string, adminId: string, request?: Request) {
    const offer = await prisma.membershipOffer.findFirst({ where: { id: offerId, vendorId } });
    if (!offer) throw new AppError("Offer not found", 404);
    if (!OPEN.includes(offer.status)) return this.view(vendorId);
    const now = new Date();
    await recordAudit({ actorId: adminId, action: "MEMBERSHIP_OFFER_STOPPED", entityType: "Vendor", entityId: vendorId, reason, metadata: { offerId, offer: offerText(offer), was: offer.status }, request, failClosed: true });

    // Only from the status read above: a waiting offer that has just been paid must come off the card first.
    const mark = () => prisma.membershipOffer.updateMany({ where: { id: offerId, status: offer.status }, data: { status: "STOPPED", openKey: null, stoppedAt: now, stoppedById: adminId, stopReason: reason } });
    if (offer.channel === "FREE_TIME") {
      // Claim it first: taking the same days away twice would eat into other free time.
      if ((await mark()).count === 0) return this.view(vendorId);
      if (offer.startsAt && offer.endsAt) {
        const until = await membershipTrialService.takeBackTime(vendorId, offer.endsAt.getTime() - Math.max(now.getTime(), offer.startsAt.getTime()), now);
        if (until) await tellSeller(offer, "stopped", "Your free months have changed", `You have full access until ${dateText(until)}. Nothing was deleted and nothing is charged.`);
      }
      return this.view(vendorId);
    }

    const billing = await billingOf(vendorId);
    if (offer.status === "PENDING") {
      if ((await mark()).count > 0) {
        await closeCheckout(billing.openCheckoutId);
        await deleteCoupon(offer.stripeCouponId);
        await tellSeller(offer, "stopped", "Your membership offer has ended", `${offerText(offer)} is no longer available. Your store and your listings stay as they are.`);
        return this.view(vendorId);
      }
      // The seller paid at the same moment, so it is on their card now.
      return this.stop(vendorId, offerId, reason, adminId, request);
    }
    const subscriptionId = offer.stripeSubscriptionId ?? billing.subscriptionId;
    try {
      if (subscriptionId) await takeOffSubscription(subscriptionId, offer.id);
    } catch (error) {
      logger.error("Could not stop a membership offer", { offerId, errorMessage: error instanceof Error ? error.message : String(error) });
      throw new AppError("The payment service didn't answer, so the offer is still on. Try again in a moment.", 502, undefined, "OFFER_NOT_STOPPED");
    }
    if ((await mark()).count > 0) {
      await deleteCoupon(offer.stripeCouponId);
      if (offer.status === "ACTIVE") await tellSeller(offer, "stopped", "Your membership offer has ended", "From your next payment, your membership is back to its normal price. You can cancel at any time before then.");
    }
    return this.view(vendorId);
  },

  /** Ends all card-free time now. Listings over the free allowance pause; nothing is deleted. */
  async endFreeTime(vendorId: string, reason: string, adminId: string, request?: Request) {
    await vendorOf(vendorId);
    await recordAudit({ actorId: adminId, action: "MEMBERSHIP_TRIAL_ENDED", entityType: "Vendor", entityId: vendorId, reason, request, failClosed: true });
    const now = new Date();
    await prisma.membershipOffer.updateMany({ where: { vendorId, channel: "FREE_TIME", status: { in: OPEN } }, data: { status: "STOPPED", stoppedAt: now, stoppedById: adminId, stopReason: reason } });
    await membershipTrialService.takeBackTime(vendorId, Number.POSITIVE_INFINITY, now);
    return membershipTrialService.adminView(vendorId);
  },
};
