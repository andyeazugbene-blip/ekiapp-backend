import { eventsService, EVENT_NAMES } from "../events/events.service";
import { LedgerAccountType, LedgerDirection, LedgerOwnerType, Prisma } from "@prisma/client";
import type Stripe from "stripe";

import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { logger } from "../../lib/logger";
import { AppError } from "../../shared/errors/app-error";
import { resolveStripeCurrency } from "../../shared/currency";
import { calculatePlatformFee, calculateBoundedServiceFee } from "../../shared/pricing";
import { notificationsService } from "../notifications/notifications.service";
import { marketConfigurationService } from "./market-configuration.service";
import { supportCaseService } from "./support-case.service";
import { ledgerService } from "../ledger/ledger.service";
import { recordAudit } from "../../shared/utils/audit";
import { stripeConnectService as vendorStripeConnectService } from "../vendors/stripe-connect.service";
import { createDeliveryReferenceForContribution } from "./community-buy-privacy.service";
import { organiserFeeService } from "./organiser-fee.service";
import { upsertParticipantWithAttribution } from "./campaign-participant-attribution.service";
import { buyerCountryService } from "./buyer-country.service";
import { notifyProgressMilestone } from "./campaign-notifications";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";
import { isDemoPaymentMethod, viewerIsTest } from "../../shared/test-accounts";
import { assertNoCampaignDispute } from "./campaign-dispute.service";

/**
 * Client decision (2026-09-22, buyer-country acceptance fix) — a buyer may
 * only join/pledge into a campaign whose market matches their own
 * authenticated country. 404 ("Campaign not found"), same wording and
 * status the existing not-live/missing checks already use right above each
 * call site — never reveals that a campaign exists in a market the buyer
 * isn't eligible for. This intentionally does NOT apply to
 * pledgeOrganiserTopUp() (already scoped to the organiser's own campaign
 * via the campaign.organiserId === organiser.id check above it) or to
 * attemptCharge() (operates on an already-validated PLEDGED contribution
 * created by a join()/pledge() call that already passed this check — this
 * is a check at the moment of new commitment, not something to
 * re-evaluate every time a charge is attempted against a buyer's possibly-
 * since-changed profile).
 */
export async function assertBuyerCountryEligible(userId: string, campaignCountry: string | null): Promise<void> {
  const buyerMarketCode = await buyerCountryService.requireMarketCode(userId);
  if (!buyerCountryService.isEligible(buyerMarketCode, campaignCountry)) {
    throw new AppError("Campaign not found", 404);
  }
}

/** Same 404 as a campaign outside the buyer's market: demo and real accounts never meet. */
export async function assertCampaignSameWorld(userId: string, organiserId: string): Promise<void> {
  const [buyerIsTest, organiser] = await Promise.all([
    viewerIsTest(userId),
    prisma.organiserProfile.findUnique({ where: { id: organiserId }, select: { user: { select: { isTest: true } } } }),
  ]);
  if ((organiser?.user?.isTest ?? false) !== buyerIsTest) throw new AppError("Campaign not found", 404);
}

const SYSTEM_CRON_ACTOR = "system:cron";

/**
 * PLEDGE_THEN_CHARGE contribution flow — client mandate (2026-09): "Eki
 * never takes the fund upfront but participants are to give their payment
 * details so at end of the campaign payment go to the owner and Eki takes
 * its processing fee." Replaces the earlier pay-now/refund-on-failure model
 * (doc §9) end to end:
 *
 *   pledge()        -> saves a payment method reference + records the
 *                       pledge (status PLEDGED), claims capacity
 *                       atomically. NO Stripe charge happens here — only a
 *                       SetupIntent, already completed by the buyer through
 *                       the existing generic buyer/payment-methods flow
 *                       (payment-methods.service.ts, built for Regular
 *                       Deliveries — reused as-is, not duplicated).
 *   [campaign closes, GOAL_REACHED or MINIMUM_REACHED]
 *   chargeAllPledgesForCampaign() -> the ONLY place money is ever captured:
 *                       an off-session PaymentIntent per pledge, confirmed
 *                       synchronously (mirrors renewals.service.ts's
 *                       attemptPayment — the same "charge a saved card
 *                       while the buyer isn't present" pattern already
 *                       proven for Regular Deliveries).
 *   releaseSupplierPayment() -> admin-triggered (four-eyes gated in
 *                       community-buy.controller.ts), transfers the
 *                       collected total minus Eki's configured processing
 *                       fee to the supplier's Stripe Connect account.
 *
 * A campaign that never reaches its minimum never has any PAID
 * contribution to begin with (nothing was ever charged) — so
 * createRefundRecordsForFailedCampaign() (community-campaigns.service.ts)
 * naturally creates zero refunds for it, per the client's explicit rule:
 * "never invent refunds simply because a campaign failed." The refund
 * machinery below stays for the cases that genuinely need it: an
 * overcapacity race caught after a charge already succeeded, or an
 * admin-approved goodwill/dispute refund.
 */

const MAX_CHARGE_ATTEMPTS = 3;

interface PledgeResult {
  contributionId: string;
  quantity: number;
  amount: number;
  currency: string;
  status: string;
}

async function assertCapacityAvailable(campaign: { maximumShares: number | null; confirmedShares: number }, quantity: number): Promise<void> {
  const maximum = campaign.maximumShares ?? 0;
  if (campaign.confirmedShares + quantity > maximum) {
    throw new AppError(
      `Only ${Math.max(0, maximum - campaign.confirmedShares)} share(s) remain available.`,
      409,
      undefined,
      "CAPACITY_UNAVAILABLE",
    );
  }
}

// Phase 2 (organiser controls) — optional per-buyer slot limits, separate
// from the campaign-wide capacity check above. Only applies to a
// participant's own regular pledge(); pledgeOrganiserTopUp() is a distinct
// rescue-window mechanism for a different actor and is untouched.
export async function assertPerBuyerLimits(
  campaign: { id: string; perBuyerMinShares: number | null; perBuyerMaxShares: number | null },
  userId: string,
  quantity: number,
): Promise<void> {
  if (campaign.perBuyerMinShares == null && campaign.perBuyerMaxShares == null) return;
  if (campaign.perBuyerMinShares != null && quantity < campaign.perBuyerMinShares) {
    throw new AppError(
      `You must pledge at least ${campaign.perBuyerMinShares} share(s) for this campaign.`,
      409,
      undefined,
      "PER_BUYER_MINIMUM_NOT_MET",
    );
  }
  if (campaign.perBuyerMaxShares != null) {
    const participant = await prisma.campaignParticipant.findFirst({ where: { campaignId: campaign.id, userId } });
    const existing = participant
      ? await prisma.campaignContribution.aggregate({
          where: { participantId: participant.id, status: { in: ["PLEDGED", "PAYMENT_PROCESSING", "CHARGE_FAILED", "PAID"] } },
          _sum: { quantity: true },
        })
      : null;
    const existingQuantity = existing?._sum.quantity ?? 0;
    if (existingQuantity + quantity > campaign.perBuyerMaxShares) {
      throw new AppError(
        `You can pledge at most ${campaign.perBuyerMaxShares} share(s) in total for this campaign${existingQuantity > 0 ? ` (you already have ${existingQuantity})` : ""}.`,
        409,
        undefined,
        "PER_BUYER_LIMIT_EXCEEDED",
      );
    }
  }
}

// country/currency/deadline are nullable on CommunityCampaign (Workstream
// 2 — a draft may not have chosen them yet), but submit()/publish() never
// let a campaign reach LIVE without all three set — this assertion is the
// runtime proof of that guarantee at the one place it actually matters,
// not a UI-only assumption.
function assertContributableCampaign(campaign: { pricePerShareMinor: number | null; currency: string | null; maximumShares: number | null; confirmedShares: number }, quantity: number): asserts campaign is { pricePerShareMinor: number; currency: string; maximumShares: number | null; confirmedShares: number } {
  if (!campaign.pricePerShareMinor) throw new AppError("This campaign has no price configured", 409);
  if (!campaign.currency) throw new AppError("Campaign not found or not live", 404);

  // resolveStripeCurrency() falls back to EUR for currencies Stripe doesn't
  // support (e.g. GHS) without converting the amount — submitting it as-is
  // would charge the contributor in the wrong currency for the same
  // numeric amount. Reject instead of inventing an FX conversion.
  if (resolveStripeCurrency(campaign.currency) !== campaign.currency.toLowerCase()) {
    throw new AppError(
      `Contributions are not currently available in ${campaign.currency.toUpperCase()}.`,
      400,
      undefined,
      "CURRENCY_NOT_SUPPORTED",
    );
  }
}

// Phase 3 (address + privacy foundation) — the buyer's own delivery
// address, required only when the campaign's deliveryPreference is
// DELIVERY. Ignored entirely (never even inspected) for a COLLECTION
// campaign — "collect address only when the campaign/receiving method
// requires it."
export interface DeliveryAddressInput {
  recipientName?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  postcode?: string;
  // Figma S25 "Prepare Home Deliveries" — optional; required is still just
  // recipientName/addressLine1/city/postcode below, unchanged.
  phone?: string;
  instructions?: string;
}

// Coarse prefix match against the organiser's configured coverage areas
// (already normalized — trimmed/uppercased — at campaign create/update
// time). Mirrors the existing "coarse only, e.g. a postcode/area" principle
// documented on DeliveryReference.deliveryArea — this never does real
// geocoding, just a simple, honest string-prefix check.
function postcodeMatchesCoverage(postcode: string, coverageAreas: string[]): boolean {
  const normalized = postcode.trim().toUpperCase().replace(/\s+/g, "");
  return coverageAreas.some((area) => normalized.startsWith(area.replace(/\s+/g, "")));
}

export async function assertDeliveryAddressWithinCoverage(
  campaign: { deliveryPreference: string; deliveryCoverageAreas: string[] },
  deliveryAddress: DeliveryAddressInput | undefined,
): Promise<void> {
  if (campaign.deliveryPreference !== "DELIVERY") return;

  if (!deliveryAddress?.recipientName?.trim() || !deliveryAddress.addressLine1?.trim() || !deliveryAddress.city?.trim() || !deliveryAddress.postcode?.trim()) {
    throw new AppError(
      "A delivery address (recipient name, address line 1, city and postcode) is required for this campaign.",
      400,
      undefined,
      "DELIVERY_ADDRESS_REQUIRED",
    );
  }
  if (campaign.deliveryCoverageAreas.length === 0 || !postcodeMatchesCoverage(deliveryAddress.postcode, campaign.deliveryCoverageAreas)) {
    throw new AppError(
      "This campaign does not deliver to your postcode yet.",
      409,
      undefined,
      "DELIVERY_ADDRESS_OUT_OF_COVERAGE",
    );
  }
}

async function requirePaymentMethod(userId: string, paymentMethodId: string) {
  const paymentMethod = await prisma.buyerPaymentMethod.findUnique({ where: { id: paymentMethodId } });
  if (!paymentMethod || paymentMethod.buyerId !== userId) {
    throw new AppError("Payment method not found. Save a card before pledging.", 404, undefined, "PAYMENT_METHOD_NOT_FOUND");
  }
  // A demo payment method is accepted: only demo accounts have one, demo buyers can only
  // reach demo campaigns (assertCampaignSameWorld), and attemptCharge() never sends it to Stripe.
  return paymentMethod;
}

async function createPledge(
  campaignId: string,
  campaign: { pricePerShareMinor: number; currency: string; country: string | null; deliveryPreference: string; deliveryFeeAmountMinor: number | null },
  participantId: string,
  quantity: number,
  isOrganiserTopUp: boolean,
  paymentMethodId: string,
  deliveryAddress?: DeliveryAddressInput,
): Promise<PledgeResult> {
  const amount = quantity * campaign.pricePerShareMinor;
  // Diaspora escrow reconciliation (final V1 settlement doc §N item 2) —
  // computed once at pledge time from the market's current bps/bounds and
  // never re-read afterward, same immutable-snapshot principle as
  // paymentMode/termsLockedAt: a later admin rate change must not alter an
  // already-pledged participant's amount.
  const marketConfig = campaign.country ? await marketConfigurationService.get(campaign.country) : null;
  const buyerServiceFeeAmount = marketConfig
    ? calculateBoundedServiceFee(amount, marketConfig.buyerServiceFeeBps, marketConfig.buyerServiceFeeMinAmount, marketConfig.buyerServiceFeeMaxAmount)
    : 0;
  // Phase 6 (delivery + collection/tracking) — flat, once per contribution
  // (not per share), same snapshot-at-pledge-time rationale as
  // buyerServiceFeeAmount above. 0 for every COLLECTION pledge.
  const deliveryFeeAmountMinor = campaign.deliveryPreference === "DELIVERY" ? campaign.deliveryFeeAmountMinor ?? 0 : 0;

  // Atomic capacity claim — the pledge itself is the only commitment point
  // in this model (no Stripe call to arbitrate a race), so two concurrent
  // pledges for the last slot are decided entirely by this guarded UPDATE.
  const claimed = await prisma.$transaction(async (tx) => {
    const fresh = await tx.communityCampaign.findUniqueOrThrow({ where: { id: campaignId } });
    const maximum = fresh.maximumShares ?? 0;
    const maxConfirmedBefore = maximum - quantity;

    const claim = await tx.communityCampaign.updateMany({
      where: { id: campaignId, confirmedShares: { lte: maxConfirmedBefore } },
      data: { confirmedShares: { increment: quantity } },
    });
    if (claim.count !== 1) return null;

    const contribution = await tx.campaignContribution.create({
      data: {
        campaignId, participantId, amount, buyerServiceFeeAmount, deliveryFeeAmountMinor, currency: campaign.currency, quantity, isOrganiserTopUp, status: "PLEDGED", paymentMethodId,
        ...(deliveryAddress && {
          deliveryRecipientName: deliveryAddress.recipientName,
          deliveryAddressLine1: deliveryAddress.addressLine1,
          deliveryAddressLine2: deliveryAddress.addressLine2,
          deliveryCity: deliveryAddress.city,
          deliveryPostcode: deliveryAddress.postcode,
          deliveryPhone: deliveryAddress.phone,
          deliveryInstructions: deliveryAddress.instructions,
        }),
      },
    });

    // First confirmed pledge locks the campaign's financial terms —
    // doc Screen 102 / spec §8.10.
    if (!fresh.termsLockedAt) {
      await tx.communityCampaign.update({ where: { id: campaignId }, data: { termsLockedAt: new Date() } });
    }
    const minimumShares = fresh.minimumShares;
    if (minimumShares && fresh.confirmedShares < minimumShares && fresh.confirmedShares + quantity >= minimumShares) {
      await eventsService.enqueueTransactional(tx, {
        name: EVENT_NAMES.community_buy_minimum_reached,
        actorType: "system",
        entityType: "CommunityCampaign",
        entityId: campaignId,
        source: "community_buy_pledge",
        payload: { campaignId, confirmedShares: fresh.confirmedShares + quantity, minimumShares },
      }, { dedupeKey: `R35_COMMUNITY_BUY_MINIMUM_REACHED:${campaignId}`, schemaVersion: 1 });
    }
    return contribution;
  });

  if (!claimed) {
    const fresh = await prisma.communityCampaign.findUniqueOrThrow({ where: { id: campaignId } });
    throw new AppError(
      `Only ${Math.max(0, (fresh.maximumShares ?? 0) - fresh.confirmedShares)} share(s) remain available.`,
      409,
      undefined,
      "CAPACITY_UNAVAILABLE",
    );
  }

  const contribution = await prisma.campaignContribution.findUniqueOrThrow({ where: { id: claimed.id }, include: { participant: true } });
  void dispatchNotificationsAfterCommit();
  void notifyProgressMilestone(campaignId);
  await notificationsService.enqueue({
    userId: contribution.participant.userId,
    type: "COMMUNITY_CAMPAIGN_UPDATE",
    title: "Pledge recorded",
    body: "Your payment method is saved. You will only be charged if this campaign succeeds.",
    data: { type: "community_campaign_update", event: "pledge_recorded", campaignId },
  });

  eventsService.emit({
    name: EVENT_NAMES.community_buy_joined, actorType: "user", entityType: "CampaignContribution", entityId: claimed.id,
    source: "api", secondaryEntities: { campaignId }, amountMinor: amount, currency: campaign.currency,
  });
  return { contributionId: claimed.id, quantity, amount, currency: campaign.currency, status: "PLEDGED" };
}

export const campaignContributionsService = {
  async join(userId: string, campaignId: string) {
    const campaign = await prisma.communityCampaign.findUnique({ where: { id: campaignId } });
    if (!campaign || campaign.status !== "LIVE") throw new AppError("Campaign not found or not live", 404);
    await assertBuyerCountryEligible(userId, campaign.country);
    await assertCampaignSameWorld(userId, campaign.organiserId);

    return upsertParticipantWithAttribution(campaign, userId);
  },

  /**
   * Participant pledges a quantity against an already-saved payment method
   * (see buyer/payment-methods routes — the same SetupIntent flow Regular
   * Deliveries uses). No money moves here; only a pledge record and a
   * capacity claim.
   */
  async pledge(userId: string, campaignId: string, quantity: number, paymentMethodId: string, deliveryAddress?: DeliveryAddressInput): Promise<PledgeResult> {
    const campaign = await prisma.communityCampaign.findUnique({ where: { id: campaignId } });
    if (!campaign || campaign.status !== "LIVE" || !campaign.country || !campaign.deadline) {
      throw new AppError("Campaign not found or not live", 404);
    }
    if (new Date() >= campaign.deadline) throw new AppError("This campaign is no longer accepting contributions", 409);
    await assertBuyerCountryEligible(userId, campaign.country);
    await assertCampaignSameWorld(userId, campaign.organiserId);

    const paymentsEnabled = await marketConfigurationService.isCommunityBuyPaymentsEnabled(campaign.country);
    if (!paymentsEnabled) {
      throw new AppError(
        "Community Buy contributions are not yet enabled in this market. This requires an admin decision on payment mode and legal review per the country.",
        403,
      );
    }

    assertContributableCampaign(campaign, quantity);
    await assertCapacityAvailable(campaign, quantity);
    await assertPerBuyerLimits(campaign, userId, quantity);
    await assertDeliveryAddressWithinCoverage(campaign, deliveryAddress);
    const paymentMethod = await requirePaymentMethod(userId, paymentMethodId);

    const participant = await upsertParticipantWithAttribution(campaign, userId);

    return createPledge(campaignId, campaign, participant.id, quantity, false, paymentMethod.id, campaign.deliveryPreference === "DELIVERY" ? deliveryAddress : undefined);
  },

  /** Doc Screen 106 — organiser pledges the shortfall through the same flow, only while the campaign is in RESCUE_WINDOW. */
  async pledgeOrganiserTopUp(userId: string, campaignId: string, quantity: number, paymentMethodId: string): Promise<PledgeResult> {
    const organiser = await prisma.organiserProfile.findUnique({ where: { userId } });
    const campaign = await prisma.communityCampaign.findUnique({ where: { id: campaignId } });
    if (!campaign || !organiser || campaign.organiserId !== organiser.id) throw new AppError("Campaign not found", 404);
    if (campaign.status !== "RESCUE_WINDOW") {
      throw new AppError("A top-up can only be pledged while the campaign is in its rescue window", 409);
    }
    // Non-null: reaching RESCUE_WINDOW requires having passed submit()'s
    // full requirement check, which never lets country stay unset.
    if (!campaign.country) throw new AppError("Campaign is missing its market configuration", 409);
    const topUpMarket = await marketConfigurationService.get(campaign.country);
    if (topUpMarket?.organiserTopUpEnabled === false) throw new AppError("Top-ups aren't available in this market.", 409, undefined, "TOP_UP_NOT_AVAILABLE");

    const paymentsEnabled = await marketConfigurationService.isCommunityBuyPaymentsEnabled(campaign.country);
    if (!paymentsEnabled) {
      throw new AppError("Community Buy contributions are not yet enabled in this market.", 403);
    }

    assertContributableCampaign(campaign, quantity);
    await assertCapacityAvailable(campaign, quantity);
    const paymentMethod = await requirePaymentMethod(userId, paymentMethodId);

    const participant = await upsertParticipantWithAttribution(campaign, userId);

    return createPledge(campaignId, campaign, participant.id, quantity, true, paymentMethod.id);
  },

  /**
   * The only place a Community Buy pledge is ever actually charged.
   * Off-session, confirmed synchronously — the result is read directly off
   * the returned PaymentIntent, never inferred from a client redirect
   * (there is no client present at all at this point). Idempotent per
   * attempt via "{contributionId}:{attemptNumber}", capped at
   * MAX_CHARGE_ATTEMPTS — mirrors renewals.service.ts's attemptPayment.
   */
  async attemptCharge(contributionId: string) {
    const contribution = await prisma.campaignContribution.findUniqueOrThrow({
      where: { id: contributionId },
      include: { participant: true, paymentMethod: true },
    });
    if (contribution.status === "PAID") return contribution; // idempotent — already charged.
    if (contribution.status !== "PLEDGED" && contribution.status !== "CHARGE_FAILED") {
      throw new AppError("This pledge is not ready to be charged", 409);
    }
    if (!contribution.paymentMethod) {
      return this.markChargeFailedTerminal(contribution, "No saved payment method on this pledge");
    }

    // Atomic claim — only one concurrent attemptCharge() call for this
    // contribution can win this guarded transition (e.g. a participant's
    // manual retry racing the cron sweep's post-success charge pass). A
    // loser bails out immediately instead of racing the winner to compute
    // its own attempt number and reaching Stripe with a second, distinct
    // idempotency key — which unlike a repeated key is NOT deduped by
    // Stripe and would genuinely double-charge the participant.
    const claim = await prisma.campaignContribution.updateMany({
      where: { id: contributionId, status: { in: ["PLEDGED", "CHARGE_FAILED"] } },
      data: { status: "PAYMENT_PROCESSING" },
    });
    if (claim.count !== 1) {
      return prisma.campaignContribution.findUniqueOrThrow({ where: { id: contributionId } });
    }

    const priorAttempts = await prisma.campaignChargeAttempt.count({ where: { contributionId } });
    if (priorAttempts >= MAX_CHARGE_ATTEMPTS) {
      return this.markChargeFailedTerminal(contribution, "Maximum charge attempts exhausted");
    }
    const attemptNumber = priorAttempts + 1;
    const idempotencyKey = `${contributionId}:${attemptNumber}`;

    const attempt = await prisma.campaignChargeAttempt.create({ data: { contributionId, attemptNumber, status: "PENDING", idempotencyKey } });

    let intent: Stripe.PaymentIntent;
    try {
      if (resolveStripeCurrency(contribution.currency) !== contribution.currency.toLowerCase()) {
        throw new Error(`Card payments are not currently available in ${contribution.currency.toUpperCase()}.`);
      }
      // Scheduled closing skips demo campaigns; this is the backstop. A demo payment method doesn't exist at Stripe.
      if (isDemoPaymentMethod(contribution.paymentMethod)) {
        throw new Error("Demo payment methods are never charged.");
      }
      intent = await stripe.paymentIntents.create(
        {
          // Diaspora escrow reconciliation — charges the buyer service fee
          // and (Phase 6) the delivery fee alongside the product amount in
          // the same off-session capture, never a second payment; see
          // buyerServiceFeeAmount's/deliveryFeeAmountMinor's own doc
          // comments for why they're separate fields. `amount` itself is
          // left untouched everywhere else (capacity, campaign totals,
          // supplier settlement).
          amount: contribution.amount + contribution.buyerServiceFeeAmount + contribution.deliveryFeeAmountMinor,
          currency: resolveStripeCurrency(contribution.currency),
          customer: contribution.paymentMethod.stripeCustomerId,
          payment_method: contribution.paymentMethod.stripePaymentMethodId,
          off_session: true,
          confirm: true,
          metadata: { kind: "community_buy_pledge_charge", contributionId, campaignId: contribution.campaignId },
        },
        { idempotencyKey },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stripeErr = error as { type?: string; code?: string };

      // Reliability scenario #6 "provider timeout" — see the identical
      // comment in renewals.service.ts's attemptPayment(). A connection/API
      // error is not a confirmed decline; treating it as one would let a
      // retry compute a new, undeduped idempotency key and genuinely
      // double-charge the participant if the original request actually
      // reached Stripe. requeryAmbiguousCharge() below is the real recovery
      // path — it safely replays the SAME idempotencyKey.
      if (stripeErr.type === "StripeConnectionError" || stripeErr.type === "StripeAPIError") {
        await prisma.campaignChargeAttempt.update({
          where: { id: attempt.id },
          data: { failureCode: stripeErr.code, failureMessage: message },
        });
        return prisma.campaignContribution.findUniqueOrThrow({ where: { id: contributionId } });
      }

      await prisma.campaignChargeAttempt.update({
        where: { id: attempt.id },
        data: { status: "FAILED", failureCode: stripeErr.code, failureMessage: message },
      });
      return this.handleChargeAttemptFailure(contribution, message, attemptNumber >= MAX_CHARGE_ATTEMPTS);
    }

    if (intent.status === "succeeded") {
      await prisma.campaignChargeAttempt.update({ where: { id: attempt.id }, data: { status: "SUCCEEDED", stripePaymentIntentId: intent.id } });
      return this.markChargeSucceeded(contribution, intent.id);
    }

    if (intent.status === "processing") {
      // Delayed-notification payment method — genuinely unresolved, not a
      // failure. The contribution stays claimed in PAYMENT_PROCESSING (set
      // above) and the attempt stays PENDING, so the status guard at the
      // top of this method blocks any concurrent or later
      // attemptCharge()/retryCharge() call for this contribution — reopening
      // retry here would let a second, distinct Stripe idempotency key
      // double-charge the participant if this one later settles as
      // succeeded (spec §18.4/§18.5). The eventual payment_intent webhook
      // resolves it — see stripe.service.ts's handler for
      // metadata.kind === "community_buy_pledge_charge".
      await prisma.campaignChargeAttempt.update({
        where: { id: attempt.id },
        data: { stripePaymentIntentId: intent.id },
      });
      return prisma.campaignContribution.findUniqueOrThrow({ where: { id: contributionId } });
    }

    // requires_action / anything else — an off-session charge with no
    // buyer present can't complete extra authentication.
    await prisma.campaignChargeAttempt.update({
      where: { id: attempt.id },
      data: { status: "FAILED", stripePaymentIntentId: intent.id, failureCode: intent.status, failureMessage: "Payment requires additional authentication" },
    });
    return this.handleChargeAttemptFailure(contribution, `Unexpected status: ${intent.status}`, attemptNumber >= MAX_CHARGE_ATTEMPTS);
  },

  /**
   * Reliability scenario #6 "provider timeout" recovery path — the
   * Community Buy equivalent of renewals.service.ts's
   * requeryAmbiguousAttempt(). Replays the exact same Stripe request with
   * the SAME stored idempotencyKey; Stripe guarantees this is safe even if
   * the original request actually succeeded.
   */
  /** CB83: asks Stripe for the real state. Only provider evidence can change the contribution. */
  async recheckForAdmin(contributionId: string) {
    const contribution = await prisma.campaignContribution.findUnique({
      where: { id: contributionId },
      select: { status: true, stripePaymentIntentId: true },
    });
    if (!contribution) throw new AppError("Contribution not found", 404);
    let providerStatus: string | null = null;
    // A provider error never changes the money state. It's reported, and the admin can try again.
    try {
      if (contribution.stripePaymentIntentId) {
        const intent = await stripe.paymentIntents.retrieve(contribution.stripePaymentIntentId);
        providerStatus = intent.status;
        if (contribution.status === "PAYMENT_PROCESSING" && (intent.status === "succeeded" || intent.status === "canceled" || intent.status === "requires_payment_method")) {
          const succeeded = intent.status === "succeeded";
          await this.resolveProcessingCharge(contributionId, intent.id, succeeded, succeeded ? undefined : "Payment failed after processing");
        }
      } else if (contribution.status === "PAYMENT_PROCESSING") {
        await this.requeryAmbiguousCharge(contributionId);
      }
    } catch (error) {
      logger.warn("Could not recheck a contribution with the provider", { contributionId, error: error instanceof Error ? error.message : String(error) });
      providerStatus = "unavailable";
    }
    const after = await prisma.campaignContribution.findUniqueOrThrow({ where: { id: contributionId }, select: { status: true } });
    return { ekiStatus: after.status, providerStatus, countedTowardsCampaign: ["PLEDGED", "PAID", "PAYMENT_PROCESSING"].includes(after.status), checkedAt: new Date().toISOString() };
  },

  async requeryAmbiguousCharge(contributionId: string) {
    const attempt = await prisma.campaignChargeAttempt.findFirst({
      where: { contributionId, status: "PENDING", stripePaymentIntentId: null },
      orderBy: { attemptNumber: "desc" },
    });
    if (!attempt) return { handled: false as const };

    const contribution = await prisma.campaignContribution.findUniqueOrThrow({
      where: { id: contributionId },
      include: { participant: true, paymentMethod: true },
    });
    if (contribution.status !== "PAYMENT_PROCESSING" || !contribution.paymentMethod) return { handled: false as const };

    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripe.paymentIntents.create(
        {
          // Diaspora escrow reconciliation — charges the buyer service fee
          // and (Phase 6) the delivery fee alongside the product amount in
          // the same off-session capture, never a second payment; see
          // buyerServiceFeeAmount's/deliveryFeeAmountMinor's own doc
          // comments for why they're separate fields. `amount` itself is
          // left untouched everywhere else (capacity, campaign totals,
          // supplier settlement).
          amount: contribution.amount + contribution.buyerServiceFeeAmount + contribution.deliveryFeeAmountMinor,
          currency: resolveStripeCurrency(contribution.currency),
          customer: contribution.paymentMethod.stripeCustomerId,
          payment_method: contribution.paymentMethod.stripePaymentMethodId,
          off_session: true,
          confirm: true,
          metadata: { kind: "community_buy_pledge_charge", contributionId, campaignId: contribution.campaignId },
        },
        { idempotencyKey: attempt.idempotencyKey },
      );
    } catch (error) {
      const stripeErr = error as { type?: string; code?: string };
      const message = error instanceof Error ? error.message : String(error);
      await prisma.campaignChargeAttempt.update({ where: { id: attempt.id }, data: { failureCode: stripeErr.code, failureMessage: message } });
      return { handled: false as const };
    }

    if (intent.status === "succeeded") {
      const claim = await prisma.campaignChargeAttempt.updateMany({ where: { id: attempt.id, status: "PENDING" }, data: { status: "SUCCEEDED", stripePaymentIntentId: intent.id } });
      if (claim.count !== 1) return { handled: false as const };
      await this.markChargeSucceeded(contribution, intent.id);
      return { handled: true as const };
    }

    if (intent.status === "processing") {
      await prisma.campaignChargeAttempt.update({ where: { id: attempt.id }, data: { stripePaymentIntentId: intent.id } });
      return { handled: false as const };
    }

    const claim = await prisma.campaignChargeAttempt.updateMany({
      where: { id: attempt.id, status: "PENDING" },
      data: { status: "FAILED", stripePaymentIntentId: intent.id, failureCode: intent.status, failureMessage: "Payment requires additional authentication" },
    });
    if (claim.count !== 1) return { handled: false as const };
    const priorAttempts = await prisma.campaignChargeAttempt.count({ where: { contributionId } });
    await this.handleChargeAttemptFailure(contribution, `Unexpected status: ${intent.status}`, priorAttempts >= MAX_CHARGE_ATTEMPTS);
    return { handled: true as const };
  },

  /**
   * Resolves a pledge charge whose PaymentIntent was left "processing" by
   * attemptCharge() above, once Stripe's webhook reports the real outcome.
   * Idempotent: a non-PENDING attempt or a contribution already past
   * PAYMENT_PROCESSING means this already ran, so it's a safe no-op.
   */
  async resolveProcessingCharge(contributionId: string, stripePaymentIntentId: string, succeeded: boolean, failureMessage?: string) {
    const attempt = await prisma.campaignChargeAttempt.findFirst({
      where: { contributionId, stripePaymentIntentId },
    });
    if (!attempt || attempt.status !== "PENDING") return { handled: false as const };

    const contribution = await prisma.campaignContribution.findUnique({
      where: { id: contributionId },
      include: { participant: true },
    });
    if (!contribution || contribution.status !== "PAYMENT_PROCESSING") return { handled: false as const };

    if (succeeded) {
      // Same atomic-claim pattern as attemptCharge()'s claim above — the
      // conditional updateMany's count, not the findFirst read above, is
      // what actually proves this call won the transition, so a concurrent
      // duplicate resolution can never post the ledger entry twice.
      const claim = await prisma.campaignChargeAttempt.updateMany({
        where: { id: attempt.id, status: "PENDING" },
        data: { status: "SUCCEEDED" },
      });
      if (claim.count !== 1) return { handled: false as const };
      await this.markChargeSucceeded(contribution, stripePaymentIntentId);
      return { handled: true as const };
    }

    const claim = await prisma.campaignChargeAttempt.updateMany({
      where: { id: attempt.id, status: "PENDING" },
      data: { status: "FAILED", failureMessage: failureMessage ?? "Payment failed after processing" },
    });
    if (claim.count !== 1) return { handled: false as const };
    const priorAttempts = await prisma.campaignChargeAttempt.count({ where: { contributionId } });
    await this.handleChargeAttemptFailure(contribution, failureMessage ?? "Payment failed after processing", priorAttempts >= MAX_CHARGE_ATTEMPTS);
    return { handled: true as const };
  },

  async markChargeSucceeded(
    contribution: { id: string; campaignId: string; currency: string; amount: number; buyerServiceFeeAmount: number; deliveryFeeAmountMinor: number; participant: { userId: string } },
    stripePaymentIntentId: string,
  ) {
    // The full amount actually charged to Stripe (product + buyer service
    // fee + Phase 6 delivery fee) — see attemptCharge()'s identical sum and
    // buyerServiceFeeAmount's/deliveryFeeAmountMinor's own doc comments.
    // Escrowing the full charged amount here, and only recognizing the fee
    // as Eki revenue at campaign-settlement time (in
    // releaseOrganiserPayment()), keeps a post-capture refund (AT-25) always
    // able to reverse the exact amount the participant was actually charged.
    const chargedAmount = contribution.amount + contribution.buyerServiceFeeAmount + contribution.deliveryFeeAmountMinor;
    await prisma.$transaction(async (tx) => {
      await tx.campaignContribution.update({ where: { id: contribution.id }, data: { status: "PAID", stripePaymentIntentId } });
      // Additive bookkeeping — money is genuinely captured by Stripe at
      // this point but doesn't belong to the supplier yet.
      // COMMUNITY_BUY_ESCROW is the platform-owned holding account until
      // releaseSupplierPayment()/releaseOrganiserPayment() transfer it out
      // net of Eki's fees.
      await ledgerService.postEntriesSafely(tx, {
        currency: contribution.currency,
        businessRefType: "CommunityContribution",
        businessRefId: contribution.id,
        providerRef: stripePaymentIntentId,
        description: `Community Buy pledge charged for campaign ${contribution.campaignId}`,
        legs: [
          { accountType: LedgerAccountType.PROVIDER_CASH, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.DEBIT, amount: chargedAmount },
          { accountType: LedgerAccountType.COMMUNITY_BUY_ESCROW, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.CREDIT, amount: chargedAmount },
        ],
      });
    });
    // M4 — additive, non-blocking: creates the per-order privacy/manifest
    // record only once this contribution is genuinely captured. Never
    // allowed to affect payment confirmation itself (see that function's
    // own never-throws contract).
    await createDeliveryReferenceForContribution(contribution.id);
    // M7 — additive, non-blocking: accrues this campaign's organiser fee
    // (never-throws contract, same as the delivery-reference call above).
    await organiserFeeService.accrueForCapturedContribution(contribution.id);
    await notificationsService.enqueue({
      userId: contribution.participant.userId,
      type: "COMMUNITY_CAMPAIGN_UPDATE",
      title: "Payment confirmed",
      body: "This campaign succeeded — your saved card has been charged.",
      data: { type: "community_campaign_update", event: "pledge_charged", campaignId: contribution.campaignId },
    });
    return prisma.campaignContribution.findUniqueOrThrow({ where: { id: contribution.id } });
  },

  async handleChargeAttemptFailure(contribution: { id: string; campaignId: string; participant: { userId: string } }, reason: string, exhausted: boolean) {
    if (exhausted) return this.markChargeFailedTerminal(contribution, reason);
    await prisma.campaignContribution.update({ where: { id: contribution.id }, data: { status: "CHARGE_FAILED" } });
    await notificationsService.enqueue({
      userId: contribution.participant.userId,
      type: "COMMUNITY_CAMPAIGN_UPDATE",
      title: "We couldn't collect your Community Buy payment",
      body: "Retry from the app to keep your place in this campaign.",
      data: { type: "community_campaign_update", event: "pledge_charge_failed", campaignId: contribution.campaignId },
    });
    return prisma.campaignContribution.findUniqueOrThrow({ where: { id: contribution.id } });
  },

  async markChargeFailedTerminal(contribution: { id: string; campaignId: string; participant: { userId: string } }, reason: string) {
    logger.warn("Community Buy pledge charge failed terminally", { contributionId: contribution.id, campaignId: contribution.campaignId, reason });
    await prisma.campaignContribution.update({ where: { id: contribution.id }, data: { status: "CHARGE_FAILED" } });
    await notificationsService.enqueue({
      userId: contribution.participant.userId,
      type: "COMMUNITY_CAMPAIGN_UPDATE",
      title: "Payment could not be collected",
      body: "We couldn't collect payment for your Community Buy pledge after several attempts. Contact support to resolve this.",
      data: { type: "community_campaign_update", event: "pledge_charge_failed_final", campaignId: contribution.campaignId },
    });
    return prisma.campaignContribution.findUniqueOrThrow({ where: { id: contribution.id } });
  },

  /**
   * Participant-triggered retry (e.g. after updating their card) — mirrors
   * renewalsService.retryPayment. attemptCharge() itself enforces the
   * MAX_CHARGE_ATTEMPTS cap, so this can never bypass it.
   */
  async retryCharge(userId: string, contributionId: string) {
    const contribution = await prisma.campaignContribution.findUnique({ where: { id: contributionId }, include: { participant: true } });
    if (!contribution || contribution.participant.userId !== userId) throw new AppError("Contribution not found", 404);
    if (contribution.status !== "CHARGE_FAILED") throw new AppError("This pledge is not in a retryable state", 409);
    const result = await this.attemptCharge(contributionId);
    await this.syncSupplierPaymentAmount(contribution.campaignId);
    return result;
  },

  /**
   * Called once, right after a campaign succeeds (community-campaigns.
   * service.ts) — charges every PLEDGED contribution for that campaign.
   * Individual failures don't roll back others; each is independent
   * (client requirement: "each contribution handled independently").
   */
  async chargeAllPledgesForCampaign(campaignId: string): Promise<{ total: number; charged: number; failed: number }> {
    const pledged = await prisma.campaignContribution.findMany({ where: { campaignId, status: "PLEDGED" } });
    let charged = 0;
    let failed = 0;
    for (const contribution of pledged) {
      try {
        const result = await this.attemptCharge(contribution.id);
        if (result.status === "PAID") charged++;
        else failed++;
      } catch (error) {
        failed++;
        logger.error("Community Buy charge attempt threw unexpectedly", { contributionId: contribution.id, campaignId, error: String(error) });
      }
    }
    await this.syncSupplierPaymentAmount(campaignId);
    await recordAudit({
      actorId: SYSTEM_CRON_ACTOR,
      action: "community_campaign.charge_pledges",
      entityType: "CommunityCampaign",
      entityId: campaignId,
      metadata: { total: pledged.length, charged, failed },
    });
    return { total: pledged.length, charged, failed };
  },

  /**
   * Keeps CampaignSupplierPayment.amount in sync with what has actually
   * been collected — Eki can never transfer money it never received.
   * releaseSupplierPayment() also recomputes this live as a final
   * safety net, so a stale value here can never cause a bad transfer.
   */
  async syncSupplierPaymentAmount(campaignId: string): Promise<void> {
    const existing = await prisma.campaignSupplierPayment.findUnique({ where: { campaignId } });
    if (!existing) return;
    const paidAgg = await prisma.campaignContribution.aggregate({ where: { campaignId, status: "PAID" }, _sum: { amount: true } });
    await prisma.campaignSupplierPayment.update({ where: { campaignId }, data: { amount: paidAgg._sum.amount ?? 0 } });
  },

  async getMyContribution(userId: string, contributionId: string) {
    const contribution = await prisma.campaignContribution.findUnique({
      where: { id: contributionId },
      include: {
        participant: true,
        refund: true,
        // Only what the buyer's screen needs to say where their hold stands.
        paymentAuthorisation: { select: { holdStatus: true, captureStatus: true, holdRecoveryDeadline: true } },
      },
    });
    if (!contribution || contribution.participant.userId !== userId) throw new AppError("Contribution not found", 404);
    return contribution;
  },

  /** "My Community Buys" — every campaign this user has actually contributed to (paid or attempted), with their totals and any refund status for that campaign. */
  async listMyContributions(userId: string) {
    const participants = await prisma.campaignParticipant.findMany({
      where: { userId },
      include: {
        campaign: {
          select: {
            id: true, title: true, status: true, fundingOutcome: true, currency: true, deadline: true,
            minimumShares: true, goalShares: true, maximumShares: true, confirmedShares: true, rescueEndsAt: true,
            supplier: { select: { vendor: { select: { storeName: true } } } },
          },
        },
        contributions: {
          where: { status: { not: "INITIATED" } },
          include: { refund: true, paymentAuthorisation: { select: { holdStatus: true, captureStatus: true, holdRecoveryDeadline: true } } },
          orderBy: { createdAt: "desc" },
        },
      },
      orderBy: { joinedAt: "desc" },
    });

    return participants
      .filter((p) => p.contributions.length > 0)
      .map((p) => {
        const paid = p.contributions.filter((c) => c.status === "PAID");
        const pledged = p.contributions.filter((c) => c.status === "PLEDGED" || c.status === "PAYMENT_PROCESSING" || c.status === "CHARGE_FAILED");
        const refunds = p.contributions.map((c) => c.refund).filter((r): r is NonNullable<typeof r> => r != null);
        // Figma B15/B17 — "Refund ref: RF-xxx" needs a real, stable
        // identifier the buyer can quote to support; the same refund row
        // (found via the priority order below) supplies both fields.
        const shownRefund = refunds.find((r) => r.status === "REFUND_FAILED")
          ?? refunds.find((r) => r.status === "REFUND_PENDING" || r.status === "REFUND_PROCESSING")
          ?? refunds.find((r) => r.status === "REFUNDED")
          ?? null;
        return {
          campaign: p.campaign,
          totalQuantity: paid.reduce((sum, c) => sum + c.quantity, 0),
          totalPaid: paid.reduce((sum, c) => sum + c.amount, 0),
          totalPledged: pledged.reduce((sum, c) => sum + c.amount, 0),
          latestContribution: p.contributions[0],
          refundStatus: shownRefund?.status ?? null,
          refundId: shownRefund?.id ?? null,
        };
      });
  },

  // ─── Refunds — doc §10 ──────────────────────────────────────────────────
  // Under PLEDGE_THEN_CHARGE, a failed campaign never has a PAID
  // contribution to refund in the first place (see file header). This
  // machinery now only ever fires for a charge that succeeded and later
  // genuinely needs reversing (overcapacity race, admin-approved goodwill
  // refund) — never invented just because a campaign failed.

  /** Admin visibility — every refund record with enough context to audit outcomes, newest first. */
  async listRefundsForAdmin(limit = 200) {
    return prisma.campaignRefund.findMany({
      include: {
        contribution: {
          include: {
            campaign: { select: { id: true, title: true, country: true, currency: true } },
            participant: { include: { user: { select: { name: true, email: true } } } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },

  /**
   * spec §130 "Recheck provider status" — for a refund that failed or is
   * still pending, re-attempts the Stripe refund with the SAME
   * idempotencyKey already stored on the record. Stripe's idempotency
   * guarantee means this can never create a second, duplicate refund: if
   * one already exists under that key, Stripe just returns it.
   */
  async requeryRefund(refundId: string) {
    const refund = await prisma.campaignRefund.findUnique({
      where: { id: refundId },
      include: { contribution: { include: { participant: true } } },
    });
    if (!refund) throw new AppError("Refund not found", 404);
    if (refund.status === "REFUNDED") return refund; // already settled — nothing to recheck

    try {
      if (!refund.contribution.stripePaymentIntentId) throw new Error("Contribution has no payment intent to refund");
      const stripeRefund = await stripe.refunds.create(
        { payment_intent: refund.contribution.stripePaymentIntentId, amount: refund.amount },
        { idempotencyKey: refund.idempotencyKey },
      );
      const updated = await prisma.campaignRefund.update({
        where: { id: refundId },
        data: { status: "REFUNDED", stripeRefundId: stripeRefund.id, failureReason: null },
      });
      await prisma.campaignContribution.update({ where: { id: refund.contributionId }, data: { status: "REFUNDED" } });
      await ledgerService.reverseEntries(prisma, {
        businessRefType: "CommunityContribution",
        businessRefId: refund.contributionId,
        providerRef: stripeRefund.id,
        description: `Refund reverses Community Buy contribution ${refund.contributionId}`,
      }).catch((error) => {
        logger.error("Ledger reversal failed for Community Buy refund (non-fatal — refund already completed)", { refundId, errorMessage: error instanceof Error ? error.message : String(error) });
      });
      await notificationsService.enqueue({
        userId: refund.contribution.participant.userId,
        type: "COMMUNITY_CAMPAIGN_UPDATE",
        title: "Refund completed",
        body: "Your Community Buy refund has been completed.",
        data: { type: "community_campaign_update", event: "refund_completed", campaignId: refund.contribution.campaignId },
      }).catch(() => {});
      return updated;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return prisma.campaignRefund.update({ where: { id: refundId }, data: { status: "REFUND_FAILED", failureReason: message } });
    }
  },

  /**
   * spec §130 "Escalate" — reuses the existing Community Buy support-case
   * system (support-case.service.ts) rather than inventing a parallel
   * escalation mechanism. The case is opened on behalf of the affected
   * participant (who genuinely does have a relationship to the campaign)
   * and immediately marked escalated by the admin.
   */
  async escalateRefund(adminId: string, refundId: string, note?: string) {
    const refund = await prisma.campaignRefund.findUnique({
      where: { id: refundId },
      include: { contribution: { include: { participant: true, campaign: true } } },
    });
    if (!refund) throw new AppError("Refund not found", 404);

    // CBA-06 fix: escalateRefund() used to be called unconditionally every
    // time — a reload + re-click created a genuine duplicate support case,
    // and the "Escalated" badge was client-session-only (gone on reload).
    // Idempotent now: a refund that's already escalated returns the SAME
    // support case instead of creating a second one.
    if (refund.escalated) {
      if (refund.escalatedSupportCaseId) return supportCaseService.getForAdmin(refund.escalatedSupportCaseId);
      throw new AppError("Refund already escalated", 409);
    }

    // Atomic claim, mirroring the at-most-once pattern already used for
    // payout/transfer idempotency elsewhere in this codebase: only the
    // genuine first caller (concurrent request or reload+re-click) proceeds
    // to create a support case. A caller that loses the race falls through
    // to the same idempotent branch above on its next read.
    const claim = await prisma.campaignRefund.updateMany({
      where: { id: refundId, escalated: false },
      data: { escalated: true, escalatedAt: new Date() },
    });
    if (claim.count === 0) {
      const current = await prisma.campaignRefund.findUniqueOrThrow({ where: { id: refundId } });
      if (current.escalatedSupportCaseId) return supportCaseService.getForAdmin(current.escalatedSupportCaseId);
      throw new AppError("Refund already escalated", 409);
    }

    const supportCase = await supportCaseService.create(refund.contribution.participant.userId, refund.contribution.campaignId, {
      caseType: "REFUND_ISSUE",
      description: note?.trim() || `Refund ${refund.id} for ${refund.contribution.campaign.title} needs attention (status: ${refund.status}${refund.failureReason ? `, reason: ${refund.failureReason}` : ""}).`,
    });
    const updatedCase = await supportCaseService.adminUpdate(adminId, supportCase.id, { escalated: true });
    await prisma.campaignRefund.update({ where: { id: refundId }, data: { escalatedSupportCaseId: supportCase.id } });
    return updatedCase;
  },

  async processPendingRefunds(limit = 50): Promise<{ processed: number; failed: number }> {
    const pending = await prisma.campaignRefund.findMany({
      where: { status: "REFUND_PENDING", contribution: { campaign: { organiser: { user: { isTest: false } } } } },
      take: limit,
    });
    let processed = 0;
    let failed = 0;
    for (const refund of pending) {
      try {
        await prisma.campaignRefund.update({ where: { id: refund.id }, data: { status: "REFUND_PROCESSING" } });
        const contribution = await prisma.campaignContribution.findUniqueOrThrow({
          where: { id: refund.contributionId },
          include: { participant: true, paymentAuthorisation: true },
        });
        if (!contribution.stripePaymentIntentId) throw new Error("Contribution has no payment intent to refund");

        // M9/AT-25 fix — this function is payment-mode-agnostic by design
        // (createRefundRecordsForFailedCampaign() creates a CampaignRefund
        // for any PAID contribution regardless of mode), but a M2
        // (AUTHORISE_THEN_CAPTURE) Direct Charge PaymentIntent lives in the
        // CONNECTED account's own object space — refunding it without that
        // context would fail with "no such payment_intent" at the platform
        // level. The sibling paymentAuthorisation row (null for legacy
        // PLEDGE_THEN_CHARGE contributions) carries the account to use.
        const stripeAccount = contribution.paymentAuthorisation?.supplierConnectedAccountId;

        const stripeRefund = await stripe.refunds.create(
          { payment_intent: contribution.stripePaymentIntentId, amount: refund.amount },
          { idempotencyKey: refund.idempotencyKey, ...(stripeAccount ? { stripeAccount } : {}) },
        );

        await prisma.campaignRefund.update({
          where: { id: refund.id },
          data: { status: "REFUNDED", stripeRefundId: stripeRefund.id },
        });
        await prisma.campaignContribution.update({ where: { id: refund.contributionId }, data: { status: "REFUNDED" } });
        if (contribution.paymentAuthorisation) {
          await prisma.communityBuyPaymentAuthorisation.update({ where: { id: contribution.paymentAuthorisation.id }, data: { captureStatus: "REFUNDED" } }).catch(() => {});
        }
        await recordAudit({
          actorId: SYSTEM_CRON_ACTOR,
          action: "community_refund.processed",
          entityType: "CampaignRefund",
          entityId: refund.id,
          metadata: { amount: refund.amount, stripeRefundId: stripeRefund.id },
        });
        // M9/AT-25 fix — M2 mode posts its capture ledger legs keyed on
        // (CommunityBuyPaymentAuthorisation, authorisation.id), not
        // (CommunityContribution, contributionId) the way the legacy mode
        // does (see markCaptured()'s own postEntriesSafely calls) — using
        // the wrong key here would find zero entries to reverse and
        // silently leave the ledger overstating captured revenue forever.
        await ledgerService.reverseEntries(prisma, {
          businessRefType: contribution.paymentAuthorisation ? "CommunityBuyPaymentAuthorisation" : "CommunityContribution",
          businessRefId: contribution.paymentAuthorisation ? contribution.paymentAuthorisation.id : refund.contributionId,
          providerRef: stripeRefund.id,
          description: `Refund reverses Community Buy contribution ${refund.contributionId}`,
        }).catch((ledgerError) => {
          logger.error("Ledger reversal failed for Community Buy refund (non-fatal — refund already completed)", { refundId: refund.id, errorMessage: ledgerError instanceof Error ? ledgerError.message : String(ledgerError) });
        });
        await notificationsService.enqueue({
          userId: contribution.participant.userId,
          type: "COMMUNITY_CAMPAIGN_UPDATE",
          title: "Refund completed",
          body: "Your Community Buy refund has been completed.",
          data: { type: "community_campaign_update", event: "refund_completed", campaignId: contribution.campaignId },
        }).catch(() => {});
        processed++;
      } catch (error) {
        failed++;
        const message = error instanceof Error ? error.message : String(error);
        logger.error("Campaign refund failed", { refundId: refund.id, error: message });
        await prisma.campaignRefund.update({
          where: { id: refund.id },
          data: { status: "REFUND_FAILED", failureReason: message },
        }).catch(() => {});
      }
    }
    return { processed, failed };
  },

  // ─── Supplier payment — doc §Screen 131, §11 ───────────────────────────

  /** Supplier's own read-only view of their payment for one campaign — never exposes other suppliers' records. */
  async getMyPaymentForCampaign(vendorId: string, campaignId: string) {
    const supplier = await prisma.supplierProfile.findUnique({ where: { vendorId } });
    const campaign = await prisma.communityCampaign.findUnique({ where: { id: campaignId } });
    if (!campaign || !supplier || campaign.supplierId !== supplier.id) {
      throw new AppError("Campaign not found", 404);
    }
    const payment = await prisma.campaignSupplierPayment.findUnique({ where: { campaignId } });
    if (!payment) throw new AppError("No supplier payment record exists for this campaign yet", 404);
    return payment;
  },

  /** Workstream 3 — getMyPaymentForCampaign() above, for the no-Vendor SupplierAccount path. */
  async getMyPaymentForCampaignAsAccount(userId: string, campaignId: string) {
    const account = await prisma.supplierAccount.findUnique({ where: { userId } });
    const campaign = await prisma.communityCampaign.findUnique({ where: { id: campaignId } });
    if (!campaign || !account || campaign.supplierAccountId !== account.id) {
      throw new AppError("Campaign not found", 404);
    }
    const payment = await prisma.campaignSupplierPayment.findUnique({ where: { campaignId } });
    if (!payment) throw new AppError("No supplier payment record exists for this campaign yet", 404);
    return payment;
  },

  /**
   * The actual settlement — client mandate: "owner receives the campaign
   * funds through the approved Stripe flow, while Eki takes its configured
   * processing fee." Always recomputes the collected total live from PAID
   * contributions (never trusts the stored estimate) and requires an
   * explicit per-market fee before it will move a single cent — no
   * invented default percentage.
   */
  async releaseSupplierPayment(adminId: string, campaignId: string) {
    const payment = await prisma.campaignSupplierPayment.findUnique({
      where: { campaignId },
      include: { campaign: { include: { supplier: { include: { vendor: true } }, supplierAccount: true } } },
    });
    if (!payment) throw new AppError("No supplier payment record exists for this campaign", 404);
    if (payment.status === "PAID") return payment;
    if (payment.status !== "NOT_RELEASED" && payment.status !== "ON_HOLD") {
      throw new AppError("This payment cannot be released from its current state", 409);
    }
    await assertNoCampaignDispute(campaignId);

    // Workstream 3: dual-path payout-target resolution. When
    // campaign.supplierAccountId is unset (every pre-Workstream-3 campaign)
    // this is byte-identical to the original code — same field, same error
    // messages/codes, same Stripe destination, same ledger legs — just
    // renamed into local variables so both paths can share the checks below.
    let payoutStripeAccountId: string | null;
    let payoutReady: boolean;
    let ledgerOwnerType: LedgerOwnerType;
    let ledgerAccountType: LedgerAccountType;
    let ledgerOwnerId: string;

    if (payment.campaign.supplierAccountId) {
      // Non-null: included above whenever supplierAccountId is set.
      const account = payment.campaign.supplierAccount!;
      payoutStripeAccountId = account.providerConnectedAccountId;
      payoutReady = account.payoutsEnabled && account.chargesEnabled;
      ledgerOwnerType = LedgerOwnerType.SUPPLIER;
      ledgerAccountType = LedgerAccountType.SUPPLIER_PAYABLE;
      ledgerOwnerId = account.id;
    } else {
      // Doc Screen 131: never release if the payout account changed after
      // campaign approval without reverification.
      // Non-null: a CampaignSupplierPayment row only ever exists for a
      // SUPPLIER-fulfilment campaign — createSupplierOrder() returns early for
      // self-fulfilled ones, so this campaign's supplier is guaranteed set.
      const vendor = payment.campaign.supplier!.vendor;
      payoutStripeAccountId = vendor.stripeAccountId;
      // Reuses the same eligibility primitive vendor withdrawals already use
      // (stripePayoutsEnabled && stripeChargesEnabled && !isSuspended) instead
      // of the weaker stripePayoutsEnabled-only check this branch used to run.
      payoutReady = await vendorStripeConnectService.isPayoutEligible(vendor.id);
      ledgerOwnerType = LedgerOwnerType.VENDOR;
      ledgerAccountType = LedgerAccountType.VENDOR_PAYABLE;
      ledgerOwnerId = vendor.id;
    }

    if (payment.payoutStripeAccountIdAtApproval && payoutStripeAccountId !== payment.payoutStripeAccountIdAtApproval) {
      throw new AppError("The supplier's payout account has changed since approval — reverification is required before release", 409, undefined, "PAYOUT_ACCOUNT_CHANGED");
    }
    if (!payoutStripeAccountId || !payoutReady) {
      throw new AppError("This supplier's payout account is not ready to receive transfers", 409, undefined, "PAYOUTS_NOT_ENABLED");
    }

    const paidAgg = await prisma.campaignContribution.aggregate({ where: { campaignId, status: "PAID" }, _sum: { amount: true } });
    const totalPaid = paidAgg._sum.amount ?? 0;
    if (totalPaid <= 0) {
      throw new AppError("No contributions have been successfully charged for this campaign yet", 409, undefined, "NOTHING_COLLECTED_YET");
    }

    // Non-null for the same reason as vendor above — a payment record only
    // exists for a campaign that made it through submit()/publish(), which
    // never let country stay unset.
    if (!payment.campaign.country) throw new AppError("Campaign is missing its market configuration", 409);
    const config = await marketConfigurationService.get(payment.campaign.country);
    if (!config) {
      throw new AppError("This market has no configuration — set one before releasing supplier payments", 409, undefined, "FEE_NOT_CONFIGURED");
    }
    // Diaspora escrow reconciliation (final V1 settlement doc §N item 4) —
    // when the organiser gave this campaign a wholesale amount, the supplier
    // is only ever paid THAT figure (net of their 8% commission); the
    // remainder (totalPaid - wholesaleAmount) belongs to the organiser and
    // is released separately by organiserPayoutService.releaseOrganiserPayment().
    // A null wholesaleAmount preserves the original 100%-to-supplier
    // behavior exactly — see CampaignSupplierPayment.wholesaleAmount's own
    // doc comment.
    const releaseBase = payment.wholesaleAmount ?? totalPaid;
    const feeAmount = calculatePlatformFee(releaseBase, config.communityBuyFeeBps);
    const netAmount = releaseBase - feeAmount;

    // WS6: atomic claim — same guard shape as WS4/WS5's fixes. Two
    // concurrent releases (an admin double-click, or a four-eyes approval
    // execution racing a direct call) could otherwise both pass the status
    // read at the top of this function and both reach this point; the
    // guarded write means only one caller's release actually proceeds to
    // call Stripe, closing the race at the database layer rather than
    // relying solely on Stripe's own idempotency-key matching.
    const claim = await prisma.campaignSupplierPayment.updateMany({
      where: { campaignId, status: { in: ["NOT_RELEASED", "ON_HOLD"] } },
      data: { status: "PROCESSING", amount: totalPaid, feeAmount, netAmount },
    });
    if (claim.count !== 1) throw new AppError("This payment cannot be released from its current state", 409);

    let transfer: Stripe.Transfer;
    try {
      transfer = await stripe.transfers.create(
        {
          amount: netAmount,
          currency: resolveStripeCurrency(payment.currency),
          destination: payoutStripeAccountId,
          transfer_group: `community-buy:${campaignId}`,
          description: `Community Buy settlement for campaign ${campaignId}`,
        },
        { idempotencyKey: `community-buy-transfer:${campaignId}` },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await prisma.campaignSupplierPayment.update({ where: { campaignId }, data: { status: "ON_HOLD", holdReason: `Transfer failed: ${message}` } });
      throw new AppError(`Supplier transfer failed: ${message}`, 502);
    }

    const updated = await prisma.campaignSupplierPayment.update({
      where: { campaignId },
      data: { status: "PAID", releasedById: adminId, releasedAt: new Date(), stripeTransferId: transfer.id, holdReason: null },
    });

    await ledgerService.postEntriesSafely(prisma, {
      currency: payment.currency,
      businessRefType: "CampaignSupplierPayment",
      businessRefId: payment.id,
      providerRef: transfer.id,
      description: `Community Buy settlement for campaign ${campaignId} — supplier net of Eki processing fee`,
      legs: [
        // Debits only releaseBase (wholesaleAmount when set, else the full
        // totalPaid) — the remainder, if any, belongs to the organiser and
        // is debited from escrow separately by releaseOrganiserPayment().
        { accountType: LedgerAccountType.COMMUNITY_BUY_ESCROW, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.DEBIT, amount: releaseBase },
        { accountType: ledgerAccountType, ownerType: ledgerOwnerType, ownerId: ledgerOwnerId, direction: LedgerDirection.CREDIT, amount: netAmount },
        { accountType: LedgerAccountType.PLATFORM_FEE_REVENUE, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.CREDIT, amount: feeAmount },
      ],
    }).catch((error) => {
      logger.error("Ledger posting failed for Community Buy supplier settlement (non-fatal — transfer already completed)", { campaignId, errorMessage: error instanceof Error ? error.message : String(error) });
    });

    return updated;
  },

  async holdSupplierPayment(adminId: string, campaignId: string, reason: string) {
    const payment = await prisma.campaignSupplierPayment.findUnique({ where: { campaignId } });
    if (!payment) throw new AppError("No supplier payment record exists for this campaign", 404);
    if (payment.status === "PAID") throw new AppError("This payment has already been paid", 409);
    // Phase 8 — guarded claim: releaseSupplierPayment() can be concurrently
    // mid-transfer (status already claimed to PROCESSING) by the time this
    // read/write pair runs. An unconditional write would clobber that back
    // to ON_HOLD even though a real Stripe transfer is in flight or has
    // already landed — corrupting the audit trail into showing "held" on
    // money that actually moved.
    const claim = await prisma.campaignSupplierPayment.updateMany({
      where: { campaignId, status: { in: ["NOT_RELEASED", "ON_HOLD"] } },
      data: { status: "ON_HOLD", holdReason: reason },
    });
    if (claim.count !== 1) throw new AppError("This payment cannot be held from its current state", 409);
    return prisma.campaignSupplierPayment.findUniqueOrThrow({ where: { campaignId } });
  },

  async listSupplierPaymentsForAdmin() {
    return prisma.campaignSupplierPayment.findMany({
      include: { campaign: { select: { id: true, title: true, confirmedShares: true } } },
      orderBy: { createdAt: "desc" },
    });
  },

  /**
   * Real cross-campaign/cross-supplier aggregate view (admin ops). Every
   * number here comes from actual CampaignSupplierPayment rows — nothing
   * projected or invented. Currencies are never summed together: every
   * total is keyed by currency, so a GBP total and a USD total never merge
   * into one meaningless number.
   */
  async getSupplierPaymentAggregate(filters: { from?: Date; to?: Date; status?: string; supplierId?: string; campaignId?: string } = {}) {
    const where: Prisma.CampaignSupplierPaymentWhereInput = {};
    if (filters.from || filters.to) {
      where.createdAt = {};
      if (filters.from) where.createdAt.gte = filters.from;
      if (filters.to) where.createdAt.lte = filters.to;
    }
    if (filters.status) where.status = filters.status as never;
    if (filters.campaignId) where.campaignId = filters.campaignId;
    if (filters.supplierId) where.campaign = { supplierId: filters.supplierId };

    const payments = await prisma.campaignSupplierPayment.findMany({
      where,
      include: {
        campaign: {
          select: {
            id: true, title: true, supplierId: true,
            supplier: { select: { vendor: { select: { storeName: true } } } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    type CurrencyTotals = { currency: string; count: number; totalAmount: number; totalReleased: number; totalPending: number; totalHeld: number; totalFailed: number; totalProcessing: number };
    const byCurrency = new Map<string, CurrencyTotals>();
    const byCampaign = new Map<string, { campaignId: string; campaignTitle: string; currency: string; amount: number; status: string; releasedAt: Date | null }>();
    const bySupplier = new Map<string, { supplierId: string; supplierName: string; currency: string; count: number; totalAmount: number; totalReleased: number }>();

    for (const p of payments) {
      const cur = byCurrency.get(p.currency) ?? { currency: p.currency, count: 0, totalAmount: 0, totalReleased: 0, totalPending: 0, totalHeld: 0, totalFailed: 0, totalProcessing: 0 };
      cur.count += 1;
      cur.totalAmount += p.amount;
      if (p.status === "PAID") cur.totalReleased += p.netAmount ?? p.amount;
      else if (p.status === "NOT_RELEASED") cur.totalPending += p.amount;
      else if (p.status === "ON_HOLD") cur.totalHeld += p.amount;
      else if (p.status === "FAILED") cur.totalFailed += p.amount;
      else if (p.status === "PROCESSING") cur.totalProcessing += p.amount;
      byCurrency.set(p.currency, cur);

      byCampaign.set(p.campaignId, {
        campaignId: p.campaignId, campaignTitle: p.campaign.title, currency: p.currency,
        amount: p.amount, status: p.status, releasedAt: p.releasedAt,
      });

      // Non-null: a CampaignSupplierPayment row only ever exists for a
      // SUPPLIER-fulfilment campaign — see releaseSupplierPayment() above.
      const supplierId = p.campaign.supplierId!;
      const supplierKey = `${supplierId}:${p.currency}`;
      const sup = bySupplier.get(supplierKey) ?? {
        supplierId,
        supplierName: p.campaign.supplier!.vendor.storeName,
        currency: p.currency, count: 0, totalAmount: 0, totalReleased: 0,
      };
      sup.count += 1;
      sup.totalAmount += p.amount;
      if (p.status === "PAID") sup.totalReleased += p.netAmount ?? p.amount;
      bySupplier.set(supplierKey, sup);
    }

    return {
      totalsByCurrency: Array.from(byCurrency.values()),
      byCampaign: Array.from(byCampaign.values()),
      bySupplier: Array.from(bySupplier.values()),
      payments,
    };
  },

  // ─── Financial ledger (read-only) — doc §12 Ledger Structure ───────────
  // Every row here is derived directly from money that has actually moved
  // (a PAID contribution, a REFUNDED refund, a PAID supplier payment) —
  // never invented, projected, or estimated. Eki holds no custody of these
  // funds beyond the brief escrow window between charge and settlement
  // transfer; this is a reconciliation view over Stripe-settled events.

  /** One row per campaign that has had at least one financial event, for the admin ledger overview list. */
  async getLedgerSummaryForAdmin() {
    const [contributions, refunds, supplierPayments, organiserPayouts] = await Promise.all([
      prisma.campaignContribution.groupBy({
        by: ["campaignId"],
        where: { status: "PAID" },
        _sum: { amount: true, buyerServiceFeeAmount: true },
        _count: { id: true },
      }),
      prisma.campaignRefund.groupBy({
        by: ["contributionId"],
        where: { status: "REFUNDED" },
        _sum: { amount: true },
      }),
      prisma.campaignSupplierPayment.findMany({
        where: { status: "PAID" },
        select: { campaignId: true, amount: true, feeAmount: true },
      }),
      prisma.communityBuyOrganiserPayout.findMany({
        where: { status: "PAID" },
        select: { campaignId: true, commissionAmount: true },
      }),
    ]);

    // Refunds group by contributionId, not campaignId — resolve back to campaign.
    const refundedContributionIds = refunds.map((r) => r.contributionId);
    const refundedContributions = refundedContributionIds.length
      ? await prisma.campaignContribution.findMany({
          where: { id: { in: refundedContributionIds } },
          select: { id: true, campaignId: true },
        })
      : [];
    const campaignIdByContributionId = new Map(refundedContributions.map((c) => [c.id, c.campaignId]));
    const refundedByCampaign = new Map<string, number>();
    for (const r of refunds) {
      const campaignId = campaignIdByContributionId.get(r.contributionId);
      if (!campaignId) continue;
      refundedByCampaign.set(campaignId, (refundedByCampaign.get(campaignId) ?? 0) + (r._sum.amount ?? 0));
    }

    const supplierPaidByCampaign = new Map<string, number>();
    const supplierCommissionByCampaign = new Map<string, number>();
    for (const p of supplierPayments) {
      supplierPaidByCampaign.set(p.campaignId, (supplierPaidByCampaign.get(p.campaignId) ?? 0) + p.amount);
      supplierCommissionByCampaign.set(p.campaignId, (supplierCommissionByCampaign.get(p.campaignId) ?? 0) + (p.feeAmount ?? 0));
    }
    const organiserCommissionByCampaign = new Map<string, number>();
    for (const p of organiserPayouts) {
      organiserCommissionByCampaign.set(p.campaignId, (organiserCommissionByCampaign.get(p.campaignId) ?? 0) + (p.commissionAmount ?? 0));
    }

    const campaignIds = new Set<string>([
      ...contributions.map((c) => c.campaignId),
      ...refundedByCampaign.keys(),
      ...supplierPaidByCampaign.keys(),
      ...organiserCommissionByCampaign.keys(),
    ]);
    if (campaignIds.size === 0) return [];

    const campaigns = await prisma.communityCampaign.findMany({
      where: { id: { in: [...campaignIds] } },
      select: { id: true, title: true, currency: true, status: true, fundingOutcome: true },
    });
    const campaignById = new Map(campaigns.map((c) => [c.id, c]));
    const contributedByCampaign = new Map(contributions.map((c) => [c.campaignId, { total: c._sum.amount ?? 0, count: c._count.id, buyerServiceFees: c._sum.buyerServiceFeeAmount ?? 0 }]));

    return [...campaignIds].map((campaignId) => {
      const campaign = campaignById.get(campaignId);
      const totalContributed = contributedByCampaign.get(campaignId)?.total ?? 0;
      const totalRefunded = refundedByCampaign.get(campaignId) ?? 0;
      const totalPaidToSupplier = supplierPaidByCampaign.get(campaignId) ?? 0;
      return {
        campaignId,
        title: campaign?.title ?? "(deleted campaign)",
        currency: campaign?.currency ?? "GBP",
        status: campaign?.status ?? null,
        fundingOutcome: campaign?.fundingOutcome ?? null,
        contributionCount: contributedByCampaign.get(campaignId)?.count ?? 0,
        totalContributed,
        totalRefunded,
        totalPaidToSupplier,
        netPosition: totalContributed - totalRefunded - totalPaidToSupplier,
        buyerServiceFeeRevenue: contributedByCampaign.get(campaignId)?.buyerServiceFees ?? 0,
        organiserCommissionRevenue: organiserCommissionByCampaign.get(campaignId) ?? 0,
        supplierCommissionRevenue: supplierCommissionByCampaign.get(campaignId) ?? 0,
      };
    });
  },

  /** Itemized ledger for one campaign — every PAID contribution, REFUNDED refund, and PAID supplier payment, in order. */
  async getCampaignLedger(campaignId: string) {
    const campaign = await prisma.communityCampaign.findUnique({
      where: { id: campaignId },
      select: { id: true, title: true, currency: true, status: true, fundingOutcome: true },
    });
    if (!campaign) throw new AppError("Campaign not found", 404);

    const [contributions, refunds, supplierPayment] = await Promise.all([
      prisma.campaignContribution.findMany({
        where: { campaignId, status: "PAID" },
        include: { participant: { include: { user: { select: { name: true, email: true } } } } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.campaignRefund.findMany({
        where: { status: "REFUNDED", contribution: { campaignId } },
        include: { contribution: { include: { participant: { include: { user: { select: { name: true, email: true } } } } } } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.campaignSupplierPayment.findUnique({ where: { campaignId } }),
    ]);

    type LedgerEntry = {
      id: string;
      type: "CONTRIBUTION" | "REFUND" | "SUPPLIER_PAYMENT";
      direction: "CREDIT" | "DEBIT";
      amount: number;
      occurredAt: Date;
      description: string;
    };

    const entries: LedgerEntry[] = [];
    for (const c of contributions) {
      entries.push({
        id: c.id,
        type: "CONTRIBUTION",
        direction: "CREDIT",
        amount: c.amount,
        occurredAt: c.updatedAt,
        description: c.isOrganiserTopUp
          ? `Organiser top-up · ${c.participant.user.name}`
          : `Contribution (${c.quantity} share${c.quantity === 1 ? "" : "s"}) · ${c.participant.user.name}`,
      });
    }
    for (const r of refunds) {
      entries.push({
        id: r.id,
        type: "REFUND",
        direction: "DEBIT",
        amount: r.amount,
        occurredAt: r.updatedAt,
        description: `Refund · ${r.contribution.participant.user.name}`,
      });
    }
    if (supplierPayment && supplierPayment.status === "PAID") {
      entries.push({
        id: supplierPayment.id,
        type: "SUPPLIER_PAYMENT",
        direction: "DEBIT",
        amount: supplierPayment.amount,
        occurredAt: supplierPayment.updatedAt,
        description: "Supplier payment released",
      });
    }
    entries.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());

    const totalContributed = contributions.reduce((sum, c) => sum + c.amount, 0);
    const totalRefunded = refunds.reduce((sum, r) => sum + r.amount, 0);
    const totalPaidToSupplier = supplierPayment?.status === "PAID" ? supplierPayment.amount : 0;

    return {
      campaign,
      entries,
      totals: {
        totalContributed,
        totalRefunded,
        totalPaidToSupplier,
        netPosition: totalContributed - totalRefunded - totalPaidToSupplier,
      },
    };
  },

  /**
   * Admin visibility into every contribution/pledge for a campaign, with
   * participant identity — Phase 9 (REQ-CB-A-004). Previously an admin had
   * to cross-reference the ledger (PAID only, no pledge-level detail) and
   * the refunds table (refunded contributions only) to answer "did this
   * participant's pledge go through?" — this returns every contribution
   * regardless of status, so a still-PLEDGED (uncharged) row is visible
   * too, not just PAID/REFUNDED ones. Modeled on the organiser-facing
   * listParticipantsForOrganiser() query shape, but per-contribution
   * rather than per-participant-rollup, and admin-scoped instead of
   * ownership-scoped.
   */
  async listContributionsForAdmin(campaignId: string) {
    const campaign = await prisma.communityCampaign.findUnique({ where: { id: campaignId }, select: { id: true } });
    if (!campaign) throw new AppError("Campaign not found", 404);
    const contributions = await prisma.campaignContribution.findMany({
      where: { campaignId },
      include: {
        participant: { include: { user: { select: { name: true, email: true } } } },
        refund: { select: { status: true, amount: true, failureReason: true } },
      },
      orderBy: { createdAt: "asc" },
    });
    return contributions.map((c) => ({
      id: c.id,
      participant: { userId: c.participant.userId, name: c.participant.user.name, email: c.participant.user.email },
      quantity: c.quantity,
      amount: c.amount,
      currency: c.currency,
      status: c.status,
      isOrganiserTopUp: c.isOrganiserTopUp,
      stripePaymentIntentId: c.stripePaymentIntentId,
      refund: c.refund ? { status: c.refund.status, amount: c.refund.amount, failureReason: c.refund.failureReason } : null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));
  },
};
