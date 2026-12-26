import { settleOnce } from "../../lib/lost-race";
import { handedOverAtStall, handoverOf } from "../home-cook/meal-handover";
import { TAP_KIND } from "../public-stores/tap-kind";
import { orderTrackUrl } from "../public-stores/order-track-link";
import { launchSettingsService } from "../admin/launch-settings.service";
import { appWelcomeService } from "../growth/app-welcome.service";
import { markSellerDiscountsUsed } from "../growth/seller-discounts";
import { eventsService, EVENT_NAMES } from "../events/events.service";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";
import { NotificationType, OrderStatus, PaymentStatus, Prisma, SubscriptionPlan, SubscriptionStatus } from "@prisma/client";
import type Stripe from "stripe";

import { env } from "../../config/env";
import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { notificationsService } from "../notifications/notifications.service";
import { adminPlatformSettingsService } from "../admin/admin-platform-settings.service";
import { referralsService } from "../referrals/referrals.service";
import { rewardsService } from "../rewards/rewards.service";
import { paidFor } from "../orders/order-paid";
import { giftCardShareOf, releaseHeldGiftCard, spendHeldGiftCard } from "../gift-cards/gift-card-payment";
import { giftCardPurchaseDisputeClosed, giftCardPurchaseDisputed, giftCardPurchaseRefunded } from "../gift-cards/gift-card-purchase-money";
import { giftCardsService } from "../gift-cards/gift-cards.service";
import { reverseRefundedOrder } from "../orders/refund-reversal";
import { deliverPaidGiftCard } from "../gift-cards/gift-cards.notify";
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { stripeIdentityService } from "../verification/stripe-identity.service";
import { communicationService } from "../communications/communication.service";
import { ledgerService } from "../ledger/ledger.service";
import { finishCardPage, SETUP_KIND as MEAL_BOX_CARD } from "../home-cook/meal-plans.service";
import { returnStock } from "../products/kit-stock";
import { giftOfOrder, payerGift } from "../public-stores/gifts";
import { renewalsService } from "../regular-deliveries/renewals.service";
import { campaignContributionsService } from "../community-buy/campaign-contributions.service";
import { campaignAuthorisationService } from "../community-buy/campaign-authorisation.service";
import { campaignPayoutService } from "../community-buy/campaign-payout.service";
import { organiserFeeService } from "../community-buy/organiser-fee.service";
import { organiserStripeConnectService } from "../community-buy/organiser-stripe-connect.service";
import { supplierStripeConnectService } from "../community-buy/supplier-stripe-connect.service";
import { stripeConnectService as vendorStripeConnect } from "../vendors/stripe-connect.service";
import { LedgerAccountType, LedgerDirection, LedgerOwnerType } from "@prisma/client";
import { AppError } from "../../shared/errors/app-error";
import { creditWallet } from "../buyer-wallet/wallet-credit";
import { notifyVendorTrialEnding } from "../automation/vendor-trial-ending";
import { takeOffSubscription } from "../subscriptions/membership-coupons";
import { endCardOffers, startPaidOffer } from "../subscriptions/membership-offer-rules";
import type { StripeWebhookInput, StripeWebhookResult } from "./stripe.types";

/**
 * Multi-vendor webhook handler.
 *
 * On payment_intent.succeeded:
 * - If metadata.kind === "wallet_topup": credit buyer wallet (idempotent)
 * - Else: find Checkout, mark SUCCEEDED, mark orders PAID, credit vendor wallets
 *
 * On payment_intent.payment_failed / payment_intent.canceled:
 * - Fail checkout + orders, restore stock, restore wallet deduction
 *
 * Permanent validation errors (amount mismatch, checkout not found, buyer mismatch,
 * currency mismatch) are marked IGNORED and return HTTP 200 to Stripe.
 * Only invalid signatures return 400. Transient DB/server errors return 500.
 *
 * Idempotency: WebhookEvent unique constraint + conditional status updates.
 */
class StripeWebhookService {
  public async handleWebhook(input: StripeWebhookInput): Promise<StripeWebhookResult> {
    const event = this.constructEvent(input);

    if (event.type === "payment_intent.payment_failed") {
      return this.handlePaymentFailedOrCanceled(event);
    }

    if (event.type === "payment_intent.canceled") {
      return this.handlePaymentFailedOrCanceled(event);
    }

    // M2 — manual-capture hold lifecycle (spec §17.1): fires when Stripe
    // finishes authorising a hold (capture_method:"manual"). This has no
    // equivalent in the automatic-capture flows above, so it needs its own
    // top-level branch rather than folding into handlePaymentSucceeded()
    // (which only ever runs for payment_intent.succeeded).
    if (event.type === "payment_intent.amount_capturable_updated") {
      return this.handleCommunityBuyHoldEvent(event);
    }

    if (event.type === "charge.dispute.created") {
      return this.handleDisputeCreated(event);
    }

    // Phase 4.1 — the dispute's actual outcome (won/lost/warning_closed),
    // decided by Stripe/the card network after evidence review. Previously
    // nothing handled this at all: a dispute row was created and an order
    // frozen (see handleDisputeCreated below) but NOTHING ever unfroze it
    // or reflected the real financial outcome once Stripe resolved it.
    if (event.type === "charge.dispute.closed") {
      return this.handleDisputeClosed(event);
    }

    // charge.refund.updated carries a Refund object (not a Charge): it only
    // advances the status of the Refund row we created - it must never be
    // treated as a charge-level refund of the whole checkout.
    if (event.type === "charge.refund.updated") {
      return this.handleRefundUpdated(event);
    }

    if (event.type === "charge.refunded") {
      return this.handleChargeRefunded(event);
    }

    // M6 — Stripe Connect payout lifecycle for CommunityBuyPayout
    // (campaign-payout.service.ts's triggerManualPayout()). These are
    // connected-account events (Stripe populates event.account); they only
    // ever arrive here if the platform's webhook endpoint is configured in
    // the Stripe Dashboard to also receive events from connected accounts —
    // an external/operational configuration step, not something this code
    // can verify. The handler itself is complete regardless: a
    // provider-confirmed payout.paid is the ONLY thing that ever marks a
    // CommunityBuyPayout PAID anywhere in this codebase.
    if (event.type === "payout.paid" || event.type === "payout.failed" || event.type === "payout.canceled") {
      return this.handleCommunityBuyPayoutEvent(event);
    }

    // Stripe Connect production hardening — connected-account status
    // changes (onboarding completed, requirements changed, restricted,
    // disabled). Same operational dependency as the payout events above:
    // only arrives if the Dashboard webhook endpoint is also subscribed to
    // connected-account events. Organiser-only for now (community-buy
    // organiser-payout.service.ts's own fail-closed gates are what actually
    // decide payout eligibility; this keeps the DB's view of readiness
    // current instead of only ever updating on that organiser's own next
    // manual status check). Every connected account on the platform shares
    // this one event type, so this always resolves which (if any) EKI
    // record it belongs to rather than assuming.
    if (event.type === "account.updated") {
      return this.handleOrganiserConnectAccountUpdated(event);
    }

    if (event.type === "checkout.session.completed") {
      return this.handleCheckoutSessionCompleted(event);
    }

    // Acceptance audit fix (Defect D): checkout.session.completed only ever
    // fires once, at first successful checkout — it upserts VendorSubscription
    // to ACTIVE but nothing ever updated it again. A later failed renewal
    // invoice or an out-of-band cancellation left status permanently stale
    // at ACTIVE forever. These three events are Stripe's own source of truth
    // for a subscription's ongoing billing state.
    if (event.type === "invoice.payment_failed") {
      return this.handleVendorSubscriptionPaymentFailed(event);
    }

    // Handoff M-03 "membership.first_payment.succeeded" — see that
    // handler's own doc comment, including the MANUAL STRIPE ACTION this
    // needs (subscribing to this event type) before it's live.
    if (event.type === "invoice.payment_succeeded") {
      return this.handleVendorSubscriptionFirstPaymentSucceeded(event);
    }

    if (event.type === "customer.subscription.updated") {
      return this.handleVendorSubscriptionUpdated(event);
    }

    if (event.type === "customer.subscription.deleted") {
      return this.handleVendorSubscriptionDeleted(event);
    }

    // Vendor trial ending (Stripe sends this 3 days before the 14-day trial ends).
    // Idempotent: WebhookEvent claim + the run deterministic dedupeKey.
    if (event.type === "customer.subscription.trial_will_end") {
      return this.runIdempotentWebhook(event, () => notifyVendorTrialEnding(event.data.object as Stripe.Subscription));
    }

    if (
      event.type === "identity.verification_session.verified" ||
      event.type === "identity.verification_session.requires_input" ||
      event.type === "identity.verification_session.processing" ||
      event.type === "identity.verification_session.canceled" ||
      event.type === "identity.verification_session.redacted"
    ) {
      return this.handleIdentityVerification(event);
    }

    // Vendor disconnected their Stripe account from Eki: switch off
    // charges/payouts (account id kept for history + webhook lookup).
    if (event.type === "account.application.deauthorized") {
      return this.runIdempotentWebhook(event, async () => {
        const accountId = event.account ?? (event.data.object as { id?: string }).id;
        if (accountId) await vendorStripeConnect.handleAccountDeauthorized(accountId);
      });
    }

    if (event.type !== "payment_intent.succeeded") {
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    return this.handlePaymentSucceeded(event);
  }

  private async handlePaymentSucceeded(event: Stripe.Event): Promise<StripeWebhookResult> {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const kind = paymentIntent.metadata?.kind;

    if (kind === "wallet_topup") {
      return this.handleWalletTopUpSucceeded(event, paymentIntent);
    }

    if (kind === "gift_card_purchase") {
      return this.handleGiftCardPurchaseSucceeded(event, paymentIntent);
    }

    // Regular Delivery renewals and Community Buy pledges are charged
    // off-session and confirmed synchronously (see attemptPayment() /
    // attemptCharge()) — the success path is normally read directly off
    // that API response, not this webhook. This only matters for the rarer
    // "processing" outcome (a delayed-notification payment method, e.g. a
    // bank debit) that those two flows leave genuinely unresolved: this is
    // the sole path that later confirms it once Stripe knows the outcome.
    if (kind === "regular_delivery_renewal") {
      return this.handleRenewalPaymentResolved(event, paymentIntent, true);
    }

    if (kind === "community_buy_pledge_charge") {
      return this.handlePledgeChargeResolved(event, paymentIntent, true);
    }

    // M2 — a captured manual-capture hold arrives as a normal
    // payment_intent.succeeded, same as any other charge.
    if (kind === "community_buy_hold") {
      return this.handleCommunityBuyHoldEvent(event);
    }

    return this.processPaymentSucceeded(event, paymentIntent);
  }

  /**
   * Process a succeeded payment: mark checkout/orders PAID, credit wallet, notify.
   * Shared between payment_intent.succeeded and checkout.session.completed.
   */
  private async processPaymentSucceeded(
    event: Pick<Stripe.Event, "id"> & { type: string },
    // No id when a gift card paid for all of it and Stripe was never involved.
    paymentIntent: { id: string | null; metadata: Record<string, string>; amount: number; currency: string },
  ): Promise<StripeWebhookResult> {
    const byGiftCard = paymentIntent.id === null;
    const tapped = paymentIntent.metadata?.kind === TAP_KIND;
    const checkoutId = paymentIntent.metadata?.checkoutId;
    const buyerId = paymentIntent.metadata?.buyerId;

    if (!checkoutId || !buyerId) {
      logger.warn("Webhook missing checkoutId/buyerId metadata", { eventId: event.id });
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    let paidOrders: { id: string; vendorId: string | null; items: { vendorId: string }[] }[] = [];
    // Captures the transaction's early-exit result (ignored/duplicate) so it
    // actually reaches the caller instead of being silently discarded.
    let earlyResult: StripeWebhookResult | null = null;

    try {
      earlyResult = await settleOnce(() => prisma.$transaction(async (tx) => {
        if (await this.isDuplicate(tx, event.id, event.type, { checkoutId })) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        const checkout = await tx.checkout.findUnique({
          where: { id: checkoutId },
          include: {
            orders: {
              include: {
                items: { select: { vendorId: true } },
                payment: { select: { id: true, status: true, vendorEarningsAmount: true, platformFeeAmount: true, currency: true } },
              },
            },
          },
        });

        if (!checkout) {
          logger.error("Webhook: checkout not found", { checkoutId, eventId: event.id });
          await this.markEventIgnored(tx, event.id);
          return { received: true, ignored: true, eventId: event.id, type: event.type };
        }

        if (checkout.status === "SUCCEEDED") {
          await this.markEventIgnored(tx, event.id);
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        if (checkout.buyerId !== buyerId) {
          logger.error("Webhook: buyer mismatch", { checkoutId, expected: checkout.buyerId, got: buyerId, eventId: event.id });
          await this.markEventIgnored(tx, event.id);
          return { received: true, ignored: true, eventId: event.id, type: event.type };
        }

        const checkoutMeta = checkout.metadata as { stripeCurrency?: string; walletDeduction?: unknown } | null;
        const expectedStripeCurrency = (checkoutMeta?.stripeCurrency ?? checkout.currency).toLowerCase();
        if (expectedStripeCurrency !== paymentIntent.currency.toLowerCase()) {
          logger.error("Webhook: currency mismatch", { checkoutId, expected: expectedStripeCurrency, got: paymentIntent.currency, eventId: event.id });
          await this.markEventIgnored(tx, event.id);
          return { received: true, ignored: true, eventId: event.id, type: event.type };
        }

        const rawWalletDeduction = Number(checkoutMeta?.walletDeduction ?? paymentIntent.metadata?.walletDeduction ?? 0);
        const walletDeduction = Number.isFinite(rawWalletDeduction) ? rawWalletDeduction : 0;
        const expectedStripeAmount = Math.max(checkout.totalAmount - walletDeduction - (await giftCardShareOf(tx, checkoutId)), 0);
        if (expectedStripeAmount !== paymentIntent.amount) {
          logger.error("Webhook: amount mismatch", { checkoutId, expected: expectedStripeAmount, checkoutTotal: checkout.totalAmount, walletDeduction, got: paymentIntent.amount, eventId: event.id });
          await this.markEventIgnored(tx, event.id);
          return { received: true, ignored: true, eventId: event.id, type: event.type };
        }

        const checkoutUpdate = await tx.checkout.updateMany({
          where: { id: checkoutId, status: PaymentStatus.PENDING },
          data: { status: "SUCCEEDED", processedAt: new Date(), stripePaymentIntentId: paymentIntent.id },
        });
        if (checkoutUpdate.count === 0) {
          await this.markEventIgnored(tx, event.id);
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        for (const order of checkout.orders) {
          if (!order.payment) continue;
          const giftCardShare = await spendHeldGiftCard(tx, order.id);

          await tx.payment.updateMany({
            where: { id: order.payment.id, status: PaymentStatus.PENDING },
            data: {
            status: "SUCCEEDED",
            processedAt: new Date(),
            stripePaymentIntentId: paymentIntent.id,
            // Stripe's own word, so it stays empty when Stripe charged nothing.
            providerStatus: byGiftCard ? null : "succeeded",
            ...(byGiftCard ? { provider: "gift_card" } : {}),
          },
          });

          await tx.order.updateMany({
            where: { id: order.id, status: "PENDING" },
            data: { status: "PAID" },
          });
          // A tapped card is paid with the food in the buyer's hands.
          if (tapped) await tx.order.updateMany({ where: { id: order.id, status: "PAID" }, data: handedOverAtStall() });
          // An app welcome offer or loyalty reward held by this order is now spent.
          await markSellerDiscountsUsed(tx, order.id);

          await eventsService.enqueueTransactional(tx, {
            name: EVENT_NAMES.payment_succeeded, actorType: byGiftCard ? "system" : "stripe", entityType: "Order", entityId: order.id,
            source: byGiftCard ? "gift_card" : "stripe_webhook", secondaryEntities: { buyerId, vendorId: order.vendorId ?? order.items[0]?.vendorId ?? null },
            payload: { orderId: order.id, stripeEventId: event.id },
          }, { dedupeKey: `payment-succeeded:${event.id}:${order.id}`, schemaVersion: 1 });
          const vendorId = order.vendorId ?? order.items[0]?.vendorId;
          if (vendorId && order.payment.vendorEarningsAmount > 0) {
            let w = await tx.wallet.findUnique({ where: { vendorId } });
            if (!w) w = await tx.wallet.create({ data: { vendorId, currency: order.payment.currency } });
            await tx.walletTransaction.create({
              data: { walletId: w.id, vendorId, orderId: order.id, paymentId: order.payment.id,
                type: "PAYMENT_PENDING_CREDIT", amount: order.payment.vendorEarningsAmount,
                currency: order.payment.currency, description: `Pending credit for order ${order.id}` },
            });
            await tx.wallet.update({ where: { id: w.id }, data: { pendingBalance: { increment: order.payment.vendorEarningsAmount } } });

            // Internal ledger (additive — never affects the wallet logic above).
            // Chart-of-accounts mapping is the engineering default pending
            // finance sign-off; see ledger.service.ts.
            await ledgerService.postEntriesSafely(tx, {
              currency: order.payment.currency,
              businessRefType: "Payment",
              businessRefId: order.payment.id,
              providerRef: paymentIntent.id ?? undefined,
              description: `${byGiftCard ? "Gift card" : "Card"} payment captured for order ${order.id}`,
              legs: [
                // A gift card spends money Eki was already holding for its owner.
                ...[
                  { accountType: LedgerAccountType.BUYER_WALLET_LIABILITY, amount: giftCardShare },
                  { accountType: LedgerAccountType.PROVIDER_CASH, amount: order.payment.vendorEarningsAmount + order.payment.platformFeeAmount - giftCardShare },
                ].filter((leg) => leg.amount > 0).map((leg) => ({ ...leg, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.DEBIT })),
                { accountType: LedgerAccountType.VENDOR_PAYABLE, ownerType: LedgerOwnerType.VENDOR, ownerId: vendorId, direction: LedgerDirection.CREDIT, amount: order.payment.vendorEarningsAmount },
                { accountType: LedgerAccountType.PLATFORM_FEE_REVENUE, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.CREDIT, amount: order.payment.platformFeeAmount },
              ],
            });
          }
        }

        paidOrders = checkout.orders.map((o) => ({ id: o.id, vendorId: o.vendorId, items: o.items }));

        await this.clearBuyerCart(tx, buyerId);

        await tx.webhookEvent.update({
          where: { stripeEventId: event.id },
          data: { status: "PROCESSED", processedAt: new Date() },
        });

        logger.info("Webhook processed: payment succeeded", {
          eventId: event.id, checkoutId, orderCount: checkout.orders.length,
        });
        // null = real success; let the caller fall through to fire
        // notifications and referral/reward side effects below.
        return null;
      }, { isolationLevel: "Serializable" }));
    } catch (error) {
      if (this.isUniqueConstraintError(error) && (await this.isRecorded(event.id))) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: payment processing", { eventId: event.id, ...serializeError(error) });
      throw error;
    }

    if (earlyResult) {
      return earlyResult;
    }

    // The cook is watching the payment, and nobody knows who the buyer is.
    if (tapped) {
      void dispatchNotificationsAfterCommit();
      return { received: true, eventId: event.id, type: event.type };
    }

    // Fire notifications AFTER transaction commits
    if (paidOrders.length > 0) {
      this.sendSuccessNotifications(buyerId, paidOrders);
      void dispatchNotificationsAfterCommit();
    }
    referralsService.creditReferralBonusOnFirstOrder(buyerId).catch((err) => {
      logger.error("Referral bonus credit failed", { buyerId, error: String(err) });
    });

    rewardsService.grantCampaignGiftCards(buyerId).catch((err) => {
      logger.error("Campaign gift card grant failed", { buyerId, error: String(err) });
    });

    return { received: true, eventId: event.id, type: event.type };
  }

  /**
   * A gift card covered the whole checkout, so there is nothing for Stripe to
   * confirm. The value was already taken from the card inside the database;
   * this marks the orders paid through the same steps as a card payment.
   */
  async confirmGiftCardCheckout(checkoutId: string): Promise<boolean> {
    const checkout = await prisma.checkout.findUniqueOrThrow({ where: { id: checkoutId }, select: { buyerId: true, currency: true } });
    const result = await this.processPaymentSucceeded(
      { id: `gift-card-checkout:${checkoutId}`, type: "gift_card.checkout_paid" },
      { id: null, amount: 0, currency: checkout.currency, metadata: { checkoutId, buyerId: checkout.buyerId } },
    );
    return !("ignored" in result && result.ignored);
  }

  // ─── Wallet Top-Up Webhook Handler ──────────────────────────────────────

  private async handleWalletTopUpSucceeded(event: Stripe.Event, paymentIntent: Stripe.PaymentIntent): Promise<StripeWebhookResult> {
    const buyerId = paymentIntent.metadata?.buyerId;

    if (!buyerId) {
      logger.warn("Wallet top-up webhook missing buyerId", { eventId: event.id });
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      return await settleOnce(() => prisma.$transaction(async (tx) => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        // The unique [paymentIntentId, type] pair in the history stops a double credit.
        await creditWallet(tx, { buyerId, amount: paymentIntent.amount, currency: paymentIntent.currency, type: "TOP_UP", description: "Wallet top-up", paymentIntentId: paymentIntent.id });

        await tx.webhookEvent.update({
          where: { stripeEventId: event.id },
          data: { status: "PROCESSED", processedAt: new Date() },
        });

        logger.info("Webhook processed: wallet_topup succeeded", {
          eventId: event.id, buyerId, amount: paymentIntent.amount,
        });

        return { received: true, eventId: event.id, type: event.type };
      }, { isolationLevel: "Serializable" }));
    } catch (error) {
      if (this.isUniqueConstraintError(error) && (await this.isRecorded(event.id))) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: wallet_topup", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  // ─── Gift Card Purchase Webhook Handler ───────────────────────────────

  private async handleGiftCardPurchaseSucceeded(event: Stripe.Event, paymentIntent: Stripe.PaymentIntent): Promise<StripeWebhookResult> {
    const purchasedGiftCardId = paymentIntent.metadata?.purchasedGiftCardId;
    const buyerId = paymentIntent.metadata?.buyerId;

    if (!purchasedGiftCardId || !buyerId) {
      logger.warn("Gift card purchase webhook missing metadata", { eventId: event.id });
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      let activated: Awaited<ReturnType<typeof giftCardsService.activatePaidGiftCard>> | null = null;
      const result: StripeWebhookResult = await settleOnce(() => prisma.$transaction(async (tx): Promise<StripeWebhookResult> => {
        activated = null; // This can run again after losing a race; start clean.
        if (await this.isDuplicate(tx, event.id, event.type, { orderId: purchasedGiftCardId })) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        // Handbook 14.4: payment confirmed -> paidAt, ACTIVE, full balance,
        // unguessable redemption code, expiry. Idempotent on paidAt, so a
        // replayed event can never regenerate the code or reset the balance.
        activated = await giftCardsService.activatePaidGiftCard(tx, {
          purchasedGiftCardId,
          paymentIntentId: paymentIntent.id,
          amount: paymentIntent.amount_received || paymentIntent.amount,
          currency: paymentIntent.currency,
        });

        if (activated.outcome === "NOT_FOUND") {
          logger.error("Gift card purchase: purchased record not found", { purchasedGiftCardId, eventId: event.id });
          await this.markEventIgnored(tx, event.id);
          return { received: true, ignored: true, eventId: event.id, type: event.type };
        }
        if (activated.outcome === "MISMATCH" || activated.outcome === "CLOSED") {
          // Not activated: needs a human (amount/currency mismatch, or an admin
          // already cancelled this purchase). Event is recorded, never lost.
          logger.error("Gift card purchase: payment not applied", {
            eventId: event.id, purchasedGiftCardId, outcome: activated.outcome,
          });
        }

        await tx.webhookEvent.update({
          where: { stripeEventId: event.id },
          data: { status: "PROCESSED", processedAt: new Date() },
        });

        logger.info("Webhook processed: gift_card_purchase succeeded", {
          eventId: event.id, buyerId, purchasedGiftCardId, outcome: activated.outcome,
        });

        return { received: true, eventId: event.id, type: event.type };
      }, { isolationLevel: "Serializable" }));

      // After commit: code email to recipient + buyer confirmation (best effort).
      const done = activated as Awaited<ReturnType<typeof giftCardsService.activatePaidGiftCard>> | null;
      if (done && done.outcome === "ACTIVATED") {
        await deliverPaidGiftCard(done.info);
      }
      return result;
    } catch (error) {
      if (this.isUniqueConstraintError(error) && (await this.isRecorded(event.id))) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: gift_card_purchase", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  // ─── Regular Delivery Renewal / Community Buy Pledge — "processing" resolution ──

  /**
   * Resolves a Regular Delivery renewal charge that attemptPayment() left
   * as Stripe status "processing" (a delayed-notification payment method).
   * The synchronous confirm() call already handles every other outcome —
   * this is purely the async follow-up for that one case, gated by the
   * same WebhookEvent idempotency key as every other handler here.
   */
  private async handleRenewalPaymentResolved(event: Stripe.Event, paymentIntent: Stripe.PaymentIntent, succeeded: boolean): Promise<StripeWebhookResult> {
    const renewalId = paymentIntent.metadata?.renewalId;
    if (!renewalId) {
      logger.warn("Renewal payment webhook missing renewalId", { eventId: event.id });
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      const isDup = await settleOnce(() => prisma.$transaction(async (tx) => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) return true;
        await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
        return false;
      }, { isolationLevel: "Serializable" }));

      if (isDup) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const outcome = await renewalsService.resolveProcessingPayment(
        renewalId,
        paymentIntent.id,
        succeeded,
        succeeded ? undefined : "Payment failed after processing",
      );

      logger.info("Webhook processed: regular_delivery_renewal resolved", {
        eventId: event.id, renewalId, succeeded, handled: outcome.handled,
      });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: regular_delivery_renewal resolution", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  /**
   * Resolves a Community Buy pledge charge that attemptCharge() left as
   * Stripe status "processing" — the pledge equivalent of
   * handleRenewalPaymentResolved above.
   */
  private async handlePledgeChargeResolved(event: Stripe.Event, paymentIntent: Stripe.PaymentIntent, succeeded: boolean): Promise<StripeWebhookResult> {
    const contributionId = paymentIntent.metadata?.contributionId;
    if (!contributionId) {
      logger.warn("Pledge charge webhook missing contributionId", { eventId: event.id });
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      const isDup = await settleOnce(() => prisma.$transaction(async (tx) => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) return true;
        await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
        return false;
      }, { isolationLevel: "Serializable" }));

      if (isDup) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const outcome = await campaignContributionsService.resolveProcessingCharge(
        contributionId,
        paymentIntent.id,
        succeeded,
        succeeded ? undefined : "Payment failed after processing",
      );

      logger.info("Webhook processed: community_buy_pledge_charge resolved", {
        eventId: event.id, contributionId, succeeded, handled: outcome.handled,
      });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: community_buy_pledge_charge resolution", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  /**
   * M2 — resolves any payment_intent.* event for a manual-capture
   * Community Buy hold (metadata.kind === "community_buy_hold"). Same
   * isDuplicate-inside-a-Serializable-transaction shape as
   * handlePledgeChargeResolved()/handleRenewalPaymentResolved() above —
   * the actual state-machine logic (which transition is valid for which
   * event type) lives in campaignAuthorisationService.resolveHoldWebhook(),
   * not here, so this stays a thin, reusable wrapper for all four event
   * types that can carry this metadata.kind (amount_capturable_updated,
   * payment_failed, canceled, succeeded).
   */
  private async handleCommunityBuyHoldEvent(event: Stripe.Event): Promise<StripeWebhookResult> {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const authorisationId = paymentIntent.metadata?.authorisationId;
    if (!authorisationId) {
      logger.warn("Community Buy hold webhook missing authorisationId", { eventId: event.id, type: event.type });
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      const isDup = await settleOnce(() => prisma.$transaction(async (tx) => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) return true;
        await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
        return false;
      }, { isolationLevel: "Serializable" }));

      if (isDup) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const outcome = await campaignAuthorisationService.resolveHoldWebhook(authorisationId, event.type, paymentIntent);
      logger.info("Webhook processed: community_buy_hold resolved", { eventId: event.id, authorisationId, type: event.type, handled: outcome.handled });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: community_buy_hold resolution", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  /**
   * M6 — resolves a Stripe Connect payout.paid/failed/canceled event
   * against CommunityBuyPayout. Same isDuplicate-inside-a-Serializable-
   * transaction shape as the other webhook handlers in this file; the
   * actual state-machine logic lives in
   * campaignPayoutService.resolvePayoutWebhook(), not here.
   */
  private async handleCommunityBuyPayoutEvent(event: Stripe.Event): Promise<StripeWebhookResult> {
    const payout = event.data.object as Stripe.Payout;

    try {
      const isDup = await settleOnce(() => prisma.$transaction(async (tx) => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) return true;
        await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
        return false;
      }, { isolationLevel: "Serializable" }));

      if (isDup) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const outcome = await campaignPayoutService.resolvePayoutWebhook(payout.id, event.type, payout);
      logger.info("Webhook processed: community_buy_payout resolved", { eventId: event.id, providerPayoutId: payout.id, type: event.type, handled: outcome.handled });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: community_buy_payout resolution", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  private async handleOrganiserConnectAccountUpdated(event: Stripe.Event): Promise<StripeWebhookResult> {
    const account = event.data.object as Stripe.Account;

    // Every connected account shares this one event type: resolve organiser,
    // then vendor, then supplier (Handbook 5.1 - vendor Connect state must
    // follow Stripe automatically; supplier added 19 Oct 2026 — previously
    // had no webhook at all, so a post-onboarding Stripe-side change like a
    // compliance hold disabling payouts_enabled never reached the DB). Claimed
    // only AFTER success so a failed update is retried by Stripe instead of
    // being swallowed as a duplicate.
    return this.runIdempotentWebhook(event, async () => {
      const organiser = await organiserStripeConnectService.handleAccountUpdated(account);
      let vendorHandled = false;
      let supplierHandled = false;
      if (!organiser.handled) {
        vendorHandled = (await vendorStripeConnect.handleAccountUpdated(account as never)).handled;
      }
      if (!organiser.handled && !vendorHandled) {
        supplierHandled = (await supplierStripeConnectService.handleAccountUpdated(account)).handled;
      }
      logger.info("Webhook processed: account.updated", {
        eventId: event.id, accountId: account.id, organiserHandled: organiser.handled, vendorHandled, supplierHandled,
      });
    });
  }

  // ─── Vendor subscription billing lifecycle (Defect D) ──────────────────

  private vendorSubscriptionNotificationCopy(status: SubscriptionStatus): { title: string; body: string } {
    switch (status) {
      case "ACTIVE":
        return { title: "Vendor services active", body: "Your payment was received and your paid vendor services are active again." };
      case "PAST_DUE":
        return { title: "Vendor services payment past due", body: "Your last vendor services payment didn't go through. Update your payment method to avoid losing paid features." };
      case "CANCELLED":
        return { title: "Vendor services cancelled", body: "Your paid vendor services subscription has ended. You're now on the Free plan." };
      case "EXPIRED":
        return { title: "Vendor services checkout expired", body: "Your vendor services checkout wasn't completed in time and has expired." };
    }
  }

  /** Maps Stripe's subscription.status onto our 4-state enum. Returns null
   * for "incomplete" (still inside its first ~23h payment window) and
   * "paused" (pause_collection) — neither has a safe 1:1 mapping, so the
   * existing stored status is left untouched rather than guessed. */
  private mapStripeSubscriptionStatus(status: Stripe.Subscription.Status): SubscriptionStatus | null {
    switch (status) {
      case "active":
      case "trialing":
        return "ACTIVE";
      case "past_due":
      case "unpaid":
        return "PAST_DUE";
      case "canceled":
        return "CANCELLED";
      case "incomplete_expired":
        return "EXPIRED";
      default:
        return null;
    }
  }

  private async claimWebhookEventOrSkip(event: Stripe.Event): Promise<boolean> {
    return settleOnce(() => prisma.$transaction(async (tx) => {
      if (await this.isDuplicate(tx, event.id, event.type, {})) return true;
      await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
      return false;
    }, { isolationLevel: "Serializable" }));
  }

  private async handleVendorSubscriptionPaymentFailed(event: Stripe.Event): Promise<StripeWebhookResult> {
    const invoice = event.data.object as Stripe.Invoice;
    // As of the "basil" API version, an invoice's subscription lives under
    // parent.subscription_details, not a top-level `subscription` field.
    const invoiceSubscription = invoice.parent?.subscription_details?.subscription;
    const stripeSubscriptionId = typeof invoiceSubscription === "string" ? invoiceSubscription : invoiceSubscription?.id;

    if (!stripeSubscriptionId) {
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      if (await this.claimWebhookEventOrSkip(event)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const subscription = await prisma.vendorSubscription.findUnique({
        where: { stripeSubscriptionId },
        select: { id: true, vendorId: true },
      });
      if (!subscription) {
        logger.warn("invoice.payment_failed for unknown vendor subscription", { eventId: event.id, stripeSubscriptionId });
        return { received: true, ignored: true, eventId: event.id, type: event.type };
      }

      await prisma.$transaction(async (tx) => {
        await tx.vendorSubscription.update({ where: { id: subscription.id }, data: { status: "PAST_DUE" } });
        await eventsService.enqueueTransactional(tx, {
          name: EVENT_NAMES.vendor_membership_payment_failed,
          actorType: "stripe",
          actorId: event.id,
          entityType: "VendorSubscription",
          entityId: subscription.id,
          source: "stripe_webhook",
          payload: { subscriptionId: subscription.id, vendorId: subscription.vendorId, stripeEventId: event.id, invoiceId: invoice.id },
        }, { dedupeKey: `vendor-membership-payment-failed:${event.id}`, schemaVersion: 1 });
      });
      await dispatchNotificationsAfterCommit();

      const vendor = await prisma.vendor.findUnique({ where: { id: subscription.vendorId }, select: { userId: true } });
      if (vendor) {
        // Handoff M-04 "membership.payment.failed" + M-05 "membership.grace
        // .started" are the same real-world moment in this codebase (grace
        // begins immediately on the failed payment, there's no separate
        // retry-then-grace step) -- merged into one notification rather
        // than sending two near-identical pushes back to back. The grace
        // length is read live from the admin-configurable
        // MEMBERSHIP_GRACE_PERIOD_DAYS setting (docs/OWNER_PRODUCT_
        // DECISIONS.md / "let admin panel configured make it flexible"),
        // never hardcoded.
        const graceDays = await adminPlatformSettingsService.getValue("MEMBERSHIP_GRACE_PERIOD_DAYS");
        const copy = this.vendorSubscriptionNotificationCopy("PAST_DUE");
        const body = graceDays != null
          ? `${copy.body} You have ${graceDays} day${graceDays === 1 ? "" : "s"} to update it before your store's selling capabilities are paused. Your store and data are never deleted.`
          : copy.body;
        if (process.env.R29_MEMBERSHIP_PAYMENT_FAILED_ENABLED !== "true") {
          notificationsService.enqueue({
            userId: vendor.userId,
            type: "SUBSCRIPTION_UPDATE",
            title: copy.title,
            body,
            data: { type: "subscription_update", event: "vendor_subscription_payment_failed", vendorSubscriptionId: subscription.id },
          }).catch((err) => logger.warn("Vendor subscription payment-failed notification failed", { eventId: event.id, error: String(err) }));
        }
      }

      logger.info("Webhook processed: invoice.payment_failed (vendor subscription)", {
        eventId: event.id, stripeSubscriptionId, vendorId: subscription.vendorId,
      });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: invoice.payment_failed", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  /**
   * Handoff M-03 "membership.first_payment.succeeded" (Eki Notification &
   * Automation Engine, 12 Oct 2026): "Immediately after provider
   * confirmation ... Payment confirmed -> Once per payment" but
   * specifically the FIRST one, distinct from any later renewal. Stripe's
   * own `billing_reason` on the invoice distinguishes this:
   * "subscription_create" (first invoice, including the one that ends a
   * trial) vs "subscription_cycle" (an ordinary renewal, already covered
   * elsewhere) -- using Stripe's own field rather than counting invoices
   * ourselves avoids a race with webhook delivery order.
   *
   * MANUAL STRIPE ACTION REQUIRED: this handler only ever runs if
   * `invoice.payment_succeeded` is added to the webhook endpoint's
   * subscribed events in the Stripe dashboard -- it is not implied by the
   * other subscription events already configured. Until that's done this
   * code is correct but dormant in production.
   */
  private async handleVendorSubscriptionFirstPaymentSucceeded(event: Stripe.Event): Promise<StripeWebhookResult> {
    const invoice = event.data.object as Stripe.Invoice;
    if (invoice.billing_reason !== "subscription_create") {
      // A renewal or other invoice type — not the first payment. Not an
      // error, just not this rule's concern.
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }
    const invoiceSubscription = invoice.parent?.subscription_details?.subscription;
    const stripeSubscriptionId = typeof invoiceSubscription === "string" ? invoiceSubscription : invoiceSubscription?.id;
    if (!stripeSubscriptionId) {
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      if (await this.claimWebhookEventOrSkip(event)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const subscription = await prisma.vendorSubscription.findUnique({
        where: { stripeSubscriptionId },
        select: { id: true, vendorId: true },
      });
      if (!subscription) {
        logger.warn("invoice.payment_succeeded (first payment) for unknown vendor subscription", { eventId: event.id, stripeSubscriptionId });
        return { received: true, ignored: true, eventId: event.id, type: event.type };
      }

      const vendor = await prisma.vendor.findUnique({ where: { id: subscription.vendorId }, select: { userId: true, storeName: true, contactEmail: true } });
      if (vendor) {
        await communicationService.send({
          eventKey: "vendor_membership_first_payment",
          recipientId: vendor.userId,
          recipientEmail: vendor.contactEmail ?? undefined,
          variables: { store_name: vendor.storeName ?? "Your store" },
          dedupeKey: `MEMBERSHIP_FIRST_PAYMENT:${subscription.id}`,
        }).catch((err) => logger.warn("Membership first-payment notification failed", { eventId: event.id, error: String(err) }));

        // Handoff M-08 "referral.credit.earned": the first vendor payment
        // is the last link in the locked qualification chain (store setup +
        // verified + trial + first payment) — check/credit here.
        await referralsService
          .creditVendorReferralOnMembershipQualified(subscription.vendorId)
          .catch((err) => logger.warn("Vendor referral credit check failed", { eventId: event.id, error: String(err) }));
      }

      logger.info("Webhook processed: invoice.payment_succeeded (vendor subscription first payment)", {
        eventId: event.id, stripeSubscriptionId, vendorId: subscription.vendorId,
      });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: invoice.payment_succeeded (first payment)", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  private async handleVendorSubscriptionUpdated(event: Stripe.Event): Promise<StripeWebhookResult> {
    const stripeSubscription = event.data.object as Stripe.Subscription;
    const mappedStatus = this.mapStripeSubscriptionStatus(stripeSubscription.status);

    try {
      if (await this.claimWebhookEventOrSkip(event)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const subscription = await prisma.vendorSubscription.findUnique({
        where: { stripeSubscriptionId: stripeSubscription.id },
        select: { id: true, vendorId: true, status: true },
      });
      if (!subscription) {
        logger.warn("customer.subscription.updated for unknown vendor subscription", {
          eventId: event.id, stripeSubscriptionId: stripeSubscription.id,
        });
        return { received: true, ignored: true, eventId: event.id, type: event.type };
      }

      // Persist only an actual Stripe trialing window. A non-trial status may
      // still carry historical trial fields in provider payloads.
      if (stripeSubscription.status === "trialing" && stripeSubscription.trial_start && stripeSubscription.trial_end) {
        await prisma.vendorSubscription.update({
          where: { id: subscription.id },
          data: {
            trialStartedAt: new Date(stripeSubscription.trial_start * 1000),
            trialEndsAt: new Date(stripeSubscription.trial_end * 1000),
          },
        });
      }

      if (mappedStatus === null) {
        logger.info("customer.subscription.updated with unmapped Stripe status — left unchanged", {
          eventId: event.id, stripeStatus: stripeSubscription.status, vendorSubscriptionId: subscription.id,
        });
        return { received: true, eventId: event.id, type: event.type };
      }

      if (stripeSubscription.status !== "trialing") {
        // Once Stripe reports a mapped non-trial state without a current
        // trial end, remove the prior window. R30 reads these persisted
        // dates, so stale future dates could send after an early conversion.
        await prisma.vendorSubscription.update({
          where: { id: subscription.id },
          data: { trialStartedAt: null, trialEndsAt: null },
        });
      }

      // Billing-period dates live on the subscription item, not the
      // subscription itself, as of the "basil" API version (same as the
      // checkout.session.completed handler above).
      const item = stripeSubscription.items.data[0];
      const periodStart = item?.current_period_start ? new Date(item.current_period_start * 1000) : undefined;
      const periodEnd = item?.current_period_end ? new Date(item.current_period_end * 1000) : undefined;

      await prisma.vendorSubscription.update({
        where: { id: subscription.id },
        data: {
          status: mappedStatus,
          ...(periodStart ? { currentPeriodStart: periodStart } : {}),
          ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
          ...(mappedStatus === "CANCELLED" ? { cancelledAt: new Date() } : {}),
        },
      });

      if (mappedStatus !== subscription.status) {
        const vendor = await prisma.vendor.findUnique({ where: { id: subscription.vendorId }, select: { userId: true } });
        if (vendor) {
          const copy = this.vendorSubscriptionNotificationCopy(mappedStatus);
          notificationsService.enqueue({
            userId: vendor.userId,
            type: "SUBSCRIPTION_UPDATE",
            title: copy.title,
            body: copy.body,
            data: { type: "subscription_update", event: `vendor_subscription_${mappedStatus.toLowerCase()}`, vendorSubscriptionId: subscription.id },
          }).catch((err) => logger.warn("Vendor subscription status notification failed", { eventId: event.id, error: String(err) }));
        }
      }

      logger.info("Webhook processed: customer.subscription.updated (vendor subscription)", {
        eventId: event.id, stripeSubscriptionId: stripeSubscription.id, vendorId: subscription.vendorId,
        priorStatus: subscription.status, newStatus: mappedStatus,
      });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: customer.subscription.updated", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  private async handleVendorSubscriptionDeleted(event: Stripe.Event): Promise<StripeWebhookResult> {
    const stripeSubscription = event.data.object as Stripe.Subscription;

    try {
      if (await this.claimWebhookEventOrSkip(event)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }

      const subscription = await prisma.vendorSubscription.findUnique({
        where: { stripeSubscriptionId: stripeSubscription.id },
        select: { id: true, vendorId: true, status: true },
      });
      if (!subscription) {
        logger.warn("customer.subscription.deleted for unknown vendor subscription", {
          eventId: event.id, stripeSubscriptionId: stripeSubscription.id,
        });
        return { received: true, ignored: true, eventId: event.id, type: event.type };
      }

      await endCardOffers(stripeSubscription.id);
      if (subscription.status !== "CANCELLED") {
        await prisma.vendorSubscription.update({
          where: { id: subscription.id },
          data: { status: "CANCELLED", cancelledAt: new Date() },
        });

        const vendor = await prisma.vendor.findUnique({ where: { id: subscription.vendorId }, select: { userId: true } });
        if (vendor) {
          const copy = this.vendorSubscriptionNotificationCopy("CANCELLED");
          notificationsService.enqueue({
            userId: vendor.userId,
            type: "SUBSCRIPTION_UPDATE",
            title: copy.title,
            body: copy.body,
            data: { type: "subscription_update", event: "vendor_subscription_cancelled", vendorSubscriptionId: subscription.id },
          }).catch((err) => logger.warn("Vendor subscription cancelled notification failed", { eventId: event.id, error: String(err) }));
        }
      }

      logger.info("Webhook processed: customer.subscription.deleted (vendor subscription)", {
        eventId: event.id, stripeSubscriptionId: stripeSubscription.id, vendorId: subscription.vendorId,
      });
      return { received: true, eventId: event.id, type: event.type };
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: customer.subscription.deleted", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  // ─── Payment Failed / Canceled ──────────────────────────────────────────

  private async handleCheckoutSessionCompleted(event: Stripe.Event): Promise<StripeWebhookResult> {
    const session = event.data.object as Stripe.Checkout.Session;

    // Public store checkout: look up checkoutId from session metadata and process
    if (session.metadata?.kind === "public_store_checkout") {
      const checkoutId = session.metadata.checkoutId;
      const buyerId = session.metadata.buyerId;

      if (!checkoutId || !buyerId) {
        logger.warn("Public store checkout session missing metadata", { eventId: event.id, checkoutId, buyerId });
        return { received: true, ignored: true, eventId: event.id, type: event.type };
      }

      logger.info("Processing public store checkout session", {
        eventId: event.id, checkoutId, orderNumber: session.metadata.orderNumber,
      });

      // Process via the same path as payment_intent.succeeded
      const paymentIntent = typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;

      // Create a fake payment intent object with the metadata
      const piLike = {
        id: paymentIntent ?? "checkout_session",
        metadata: {
          checkoutId,
          buyerId,
          walletDeduction: "0",
          stripeCurrency: (session.currency ?? "").toLowerCase(),
          ...session.metadata,
        },
        amount: session.amount_total ?? 0,
        currency: session.currency ?? "eur",
      } as unknown as Stripe.PaymentIntent;

      try {
        return this.processPaymentSucceeded(event, piLike);
      } catch (error) {
        if (this.isUniqueConstraintError(error)) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }
        logger.error("Webhook failed: public store checkout", { eventId: event.id, ...serializeError(error) });
        throw error;
      }
    }

    // A card saved for a regular meal box. Nothing is charged here.
    if (session.mode === "setup" && session.metadata?.kind === MEAL_BOX_CARD) {
      return this.runIdempotentWebhook(event, () => finishCardPage(session.id));
    }

    // Vendor subscription checkout
    if (session.mode !== "subscription" || session.metadata?.kind !== "vendor_subscription") {
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    const vendorId = session.metadata.vendorId;
    const sellerPlanId = session.metadata.sellerPlanId;
    const sellerPlanSlug = session.metadata.sellerPlanSlug ?? session.metadata.plan;
    const stripeSubscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;

    if (!vendorId || !sellerPlanSlug || !stripeSubscriptionId) {
      logger.warn("Subscription checkout webhook missing metadata", { eventId: event.id, vendorId, sellerPlanSlug });
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    // Captured inside the transaction below, read after it commits — see
    // the M-01 trial-started notification after the transaction.
    let trialJustStarted: Date | null = null;
    let offerWasStopped = false;

    try {
      const result: StripeWebhookResult = await settleOnce(() => prisma.$transaction(async (tx) => {
        trialJustStarted = null; // This can run again after losing a race; start clean.
        offerWasStopped = false;
        if (await this.isDuplicate(tx, event.id, event.type, { orderId: vendorId })) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        const now = new Date();
        let periodStart = now;
        let periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);
        let trialStartedAt: Date | null = null;
        let trialEndsAt: Date | null = null;
        try {
          const stripeSubscription = await stripe.subscriptions.retrieve(stripeSubscriptionId);
          // 14-day full-access trial: persist Stripe's own trial window.
          if (stripeSubscription.trial_start && stripeSubscription.trial_end) {
            trialStartedAt = new Date(stripeSubscription.trial_start * 1000);
            trialEndsAt = new Date(stripeSubscription.trial_end * 1000);
            // Free months Eki gave, carried over, are not a new trial to announce.
            if (stripeSubscription.metadata?.keepsFreeTime !== "true") trialJustStarted = trialStartedAt;
          }
          // Billing-period dates live on the subscription item, not the
          // subscription itself, as of the "basil" API version. During a
          // trial, the item's current_period_end is the trial end date.
          const item = stripeSubscription.items.data[0];
          if (item?.current_period_start) {
            periodStart = new Date(item.current_period_start * 1000);
          }
          if (item?.current_period_end) {
            periodEnd = new Date(item.current_period_end * 1000);
          }
        } catch (retrieveError) {
          // Fall back to the estimated monthly period below rather than fail
          // the whole webhook if Stripe is briefly unreachable.
          logger.warn("Could not retrieve Stripe subscription for period dates, using estimate", {
            eventId: event.id,
            stripeSubscriptionId,
            ...serializeError(retrieveError),
          });
        }
        const legacyPlan = sellerPlanSlug.toUpperCase();
        const sellerPlan = await tx.sellerPlan.findFirst({
          where: {
            deletedAt: null,
            OR: [
              ...(sellerPlanId ? [{ id: sellerPlanId }] : []),
              { slug: sellerPlanSlug.toLowerCase() },
              ...(Object.values(SubscriptionPlan).includes(legacyPlan as SubscriptionPlan)
                ? [{ legacyPlan: legacyPlan as SubscriptionPlan }]
                : []),
            ],
          },
        });
        if (!sellerPlan) {
          logger.warn("Subscription checkout webhook plan not found", {
            eventId: event.id,
            vendorId,
            sellerPlanId,
            sellerPlanSlug,
          });
          await this.markEventIgnored(tx, event.id);
          return { received: true, ignored: true, eventId: event.id, type: event.type };
        }

        await tx.vendorSubscription.upsert({
          where: { vendorId },
          update: {
            plan: sellerPlan.legacyPlan ?? "GROWTH",
            sellerPlanId: sellerPlan.id,
            status: "ACTIVE",
            stripeSubscriptionId,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            cancelledAt: null,
            openCheckoutId: null,
            ...(trialStartedAt && trialEndsAt ? { trialStartedAt, trialEndsAt } : {}),
          },
          create: {
            vendorId,
            plan: sellerPlan.legacyPlan ?? "GROWTH",
            sellerPlanId: sellerPlan.id,
            status: "ACTIVE",
            stripeSubscriptionId,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            ...(trialStartedAt && trialEndsAt ? { trialStartedAt, trialEndsAt } : {}),
          },
        });

        if (session.metadata?.membershipOfferId) offerWasStopped = !(await startPaidOffer(tx, session.metadata, vendorId, stripeSubscriptionId, now));

        await tx.webhookEvent.update({
          where: { stripeEventId: event.id },
          data: { status: "PROCESSED", processedAt: now },
        });

        logger.info("Webhook processed: vendor subscription checkout completed", {
          eventId: event.id,
          vendorId,
          sellerPlanId: sellerPlan.id,
          sellerPlanSlug: sellerPlan.slug,
          stripeSubscriptionId,
        });

        return { received: true, eventId: event.id, type: event.type };
      }, { isolationLevel: "Serializable" }));

      // An admin stopped the offer while the seller was paying, so it must not run on.
      if (offerWasStopped) {
        await takeOffSubscription(stripeSubscriptionId, session.metadata!.membershipOfferId).catch((error) => logger.error("A stopped membership offer may still be on", { eventId: event.id, stripeSubscriptionId, ...serializeError(error) }));
      }

      // Handoff M-01 "trial.started" — fired after the transaction commits,
      // non-blocking; dedupeKey makes a re-delivered webhook a no-op.
      if (trialJustStarted) {
        prisma.vendor.findUnique({ where: { id: vendorId }, select: { userId: true, storeName: true, contactEmail: true } })
          .then((vendor) => {
            if (!vendor) return;
            return communicationService.send({
              eventKey: "vendor_membership_trial_started",
              recipientId: vendor.userId,
              recipientEmail: vendor.contactEmail ?? undefined,
              variables: { store_name: vendor.storeName ?? "Your store" },
              dedupeKey: `MEMBERSHIP_TRIAL_STARTED:${vendorId}`,
            });
          })
          .catch((err) => logger.warn("Membership trial-started notification failed", { eventId: event.id, error: String(err) }));
      }

      return result;
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: checkout.session.completed", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  private async handlePaymentFailedOrCanceled(event: Stripe.Event): Promise<StripeWebhookResult> {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const checkoutId = paymentIntent.metadata?.checkoutId;
    const kind = paymentIntent.metadata?.kind;

    // Wallet top-up canceled/failed: nothing to reverse (wallet was never credited)
    if (kind === "wallet_topup") {
      try {
        return await settleOnce(() => prisma.$transaction(async (tx) => {
          if (await this.isDuplicate(tx, event.id, event.type, {})) {
            return { received: true, duplicate: true, eventId: event.id, type: event.type };
          }
          await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
          logger.info(`Webhook processed: wallet_topup ${event.type}`, { eventId: event.id });
          return { received: true, eventId: event.id, type: event.type };
        }, { isolationLevel: "Serializable" }));
      } catch (error) {
        if (this.isUniqueConstraintError(error)) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }
        throw error;
      }
    }

    // Regular Delivery renewal / Community Buy pledge left "processing":
    // resolve the still-PENDING attempt to FAILED and re-open retry.
    // (A normal off-session decline never reaches here — it's caught
    // synchronously in attemptPayment()/attemptCharge() — so this only
    // fires for the delayed-payment-method case those flows leave open.)
    if (kind === "regular_delivery_renewal") {
      return this.handleRenewalPaymentResolved(event, paymentIntent, false);
    }

    if (kind === "community_buy_pledge_charge") {
      return this.handlePledgeChargeResolved(event, paymentIntent, false);
    }

    // M2 — a hold that was declined (payment_intent.payment_failed) or
    // cancelled/expired (payment_intent.canceled — either Eki-initiated via
    // cancelHold(), or an unexpected provider-side auto-expiry).
    if (kind === "community_buy_hold") {
      return this.handleCommunityBuyHoldEvent(event);
    }

    // A declined tap at a stall: the buyer taps again or uses another card on
    // the same payment, so the order stays open. Only a cancel ends it.
    if (kind === TAP_KIND && event.type === "payment_intent.payment_failed") {
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    // Gift card purchase canceled/failed: nothing to reverse (payment never completed)
    if (kind === "gift_card_purchase") {
      try {
        return await settleOnce(() => prisma.$transaction(async (tx) => {
          if (await this.isDuplicate(tx, event.id, event.type, {})) {
            return { received: true, duplicate: true, eventId: event.id, type: event.type };
          }
          await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
          // Handbook 14.4: keep the row for the audit trail, mark it cancelled
          // (only while still unpaid). Never hard-deleted.
          const gcId = paymentIntent.metadata?.purchasedGiftCardId;
          if (gcId) {
            await tx.purchasedGiftCard.updateMany({
              where: { id: gcId, paidAt: null, status: "PENDING_PAYMENT" },
              data: {
                status: "CANCELLED",
                statusReason: event.type === "payment_intent.canceled" ? "Payment canceled" : "Payment failed",
                statusChangedAt: new Date(),
              },
            });
          }
          logger.info(`Webhook processed: gift_card_purchase ${event.type}`, { eventId: event.id });
          return { received: true, eventId: event.id, type: event.type };
        }, { isolationLevel: "Serializable" }));
      } catch (error) {
        if (this.isUniqueConstraintError(error)) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }
        throw error;
      }
    }

    try {
      return await settleOnce(() => prisma.$transaction(async (tx) => {
        if (await this.isDuplicate(tx, event.id, event.type, { checkoutId })) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        if (!checkoutId) {
          // Legacy single-order fallback
          const payment = await tx.payment.findFirst({
            where: { stripePaymentIntentId: paymentIntent.id },
            select: { id: true, orderId: true, status: true },
          });
          if (payment && payment.status === PaymentStatus.PENDING) {
            await this.failSingleOrder(tx, payment.id, payment.orderId, this.paymentFailureFields(paymentIntent));
          }
          await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
          return { received: true, eventId: event.id, type: event.type };
        }

        const checkout = await tx.checkout.findUnique({
          where: { id: checkoutId },
          include: { orders: { include: { items: { select: { productId: true, quantity: true, kitParts: true } } } } },
        });

        if (!checkout || checkout.status !== PaymentStatus.PENDING) {
          await this.markEventIgnored(tx, event.id);
          return { received: true, ignored: true, eventId: event.id, type: event.type };
        }

        // Mark checkout FAILED
        await tx.checkout.updateMany({
          where: { id: checkoutId, status: PaymentStatus.PENDING },
          data: { status: "FAILED", processedAt: new Date() },
        });

        if (event.type === "payment_intent.payment_failed" && kind !== "wallet_topup" && kind !== "gift_card_purchase" && kind !== "community_buy_hold") {
          const failure = this.paymentFailureFields(paymentIntent);
          await eventsService.enqueueTransactional(tx, {
            name: EVENT_NAMES.payment_failed, actorType: "stripe", entityType: "Checkout", entityId: checkout.id,
            source: "stripe_webhook", payload: { stripeEventId: event.id, checkoutId: checkout.id, failureCode: failure.failureCode, paymentMethodType: failure.paymentMethodType },
          }, { dedupeKey: `payment-failed:${event.id}:${checkout.id}`, schemaVersion: 1 });
        }

        // Fail all orders and restore stock
        for (const order of checkout.orders) {
          await tx.order.updateMany({
            where: { id: order.id, status: "PENDING" },
            data: { status: "FAILED" },
          });

          await tx.payment.updateMany({
            where: { orderId: order.id, status: PaymentStatus.PENDING },
            data: { status: PaymentStatus.FAILED, processedAt: new Date(), ...this.paymentFailureFields(paymentIntent) },
          });

          for (const item of order.items) await returnStock(tx, item);
          await releaseHeldGiftCard(tx, order.id);
        }

        // Restore wallet deduction if any
        await this.restoreWalletDeduction(tx, checkout);

        await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });

        logger.info(`Webhook processed: ${event.type} (multi-vendor)`, {
          eventId: event.id, checkoutId, orderCount: checkout.orders.length,
        });

        return { received: true, eventId: event.id, type: event.type };
      }, { isolationLevel: "Serializable" }));
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error(`Webhook failed: ${event.type}`, { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  // ─── Stripe Identity Verification ─────────────────────────────────────────

  private async handleIdentityVerification(event: Stripe.Event): Promise<StripeWebhookResult> {
    const session = event.data.object as any;

    // Handbook 5.1 / 14.3: provider state changes must be applied exactly once
    // and a failed update must surface as non-2xx so Stripe retries it (this
    // handler used to swallow every error and always answer 200).
    return this.runIdempotentWebhook(event, () =>
      stripeIdentityService.handleVerificationCompleted({
        id: session.id,
        status: session.status,
        last_error: session.last_error ?? null,
        metadata: session.metadata ?? null,
      }),
    );
  }

  /**
   * Claim the event (WebhookEvent unique id), run `work`, then mark PROCESSED.
   * If `work` throws the claim is released so Stripe's retry is not mistaken
   * for a duplicate, and the error is rethrown (-> non-2xx -> retry).
   */
  private async runIdempotentWebhook(event: Stripe.Event, work: () => Promise<unknown>): Promise<StripeWebhookResult> {
    const isDup = await settleOnce(() => prisma.$transaction(
      async (tx) => this.isDuplicate(tx, event.id, event.type, {}),
      { isolationLevel: "Serializable" },
    )).catch((error) => {
      if (this.isUniqueConstraintError(error)) return true;
      throw error;
    });
    if (isDup) return { received: true, duplicate: true, eventId: event.id, type: event.type };

    try {
      await work();
    } catch (error) {
      logger.error("Webhook handler failed; releasing claim so Stripe can retry", { eventId: event.id, type: event.type, ...serializeError(error) });
      await prisma.webhookEvent.deleteMany({ where: { stripeEventId: event.id, status: "PROCESSING" } }).catch(() => undefined);
      throw error;
    }
    await prisma.webhookEvent.updateMany({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
    return { received: true, eventId: event.id, type: event.type };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private async restoreWalletDeduction(
    tx: Prisma.TransactionClient,
    checkout: { id: string; buyerId: string; metadata: unknown },
  ): Promise<void> {
    const meta = checkout.metadata as { walletDeduction?: number } | null;
    const walletDeduction = meta?.walletDeduction;
    if (!walletDeduction || walletDeduction <= 0) return;

    const wallet = await tx.buyerWallet.findUnique({ where: { buyerId: checkout.buyerId } });
    if (!wallet) return;

    // Idempotent: unique [paymentIntentId, type] won't apply here since this is a refund
    // but we use orderId-based description to keep it traceable
    await tx.buyerWallet.update({
      where: { id: wallet.id },
      data: { balance: { increment: walletDeduction } },
    });

    await tx.buyerWalletTransaction.create({
      data: {
        walletId: wallet.id,
        buyerId: checkout.buyerId,
        type: "REFUND_CREDIT",
        amount: walletDeduction,
        currency: wallet.currency,
        description: `Wallet deduction restored for canceled/failed checkout ${checkout.id}`,
      },
    });
  }

  /**
   * Handbook 5.2 / 14.8: keep the provider's own truth next to Eki's status.
   * Only ever stores Stripe's machine code + message (never card data).
   */
  private paymentFailureFields(paymentIntent: Stripe.PaymentIntent) {
    const err = paymentIntent.last_payment_error;
    return {
      providerStatus: paymentIntent.status,
      failureCode: err?.decline_code ?? err?.code ?? (paymentIntent.status === "canceled" ? "canceled" : null),
      failureMessage: err?.message ?? (paymentIntent.cancellation_reason ? `Canceled: ${paymentIntent.cancellation_reason}` : null),
      paymentMethodType: err?.payment_method?.type ?? paymentIntent.payment_method_types?.[0] ?? null,
    };
  }

  private async failSingleOrder(
    tx: Prisma.TransactionClient,
    paymentId: string,
    orderId: string,
    failure: ReturnType<StripeWebhookService["paymentFailureFields"]> | Record<string, never> = {},
  ): Promise<void> {
    await tx.payment.updateMany({ where: { id: paymentId, status: PaymentStatus.PENDING }, data: { status: PaymentStatus.FAILED, processedAt: new Date(), ...failure } });
    await tx.order.updateMany({ where: { id: orderId, status: "PENDING" }, data: { status: "FAILED" } });
    const items = await tx.orderItem.findMany({ where: { orderId }, select: { productId: true, quantity: true, kitParts: true } });
    for (const item of items) {
      await returnStock(tx, item);
    }
    await releaseHeldGiftCard(tx, orderId);
  }

  private async isDuplicate(tx: Prisma.TransactionClient, eventId: string, eventType: string, meta: Record<string, string | null | undefined>): Promise<boolean> {
    try {
      await tx.webhookEvent.create({
        data: { stripeEventId: eventId, eventType, paymentId: meta.paymentId ?? null, orderId: meta.orderId ?? meta.checkoutId ?? null, status: "PROCESSING" },
      });
      return false;
    } catch (error) {
      if (this.isUniqueConstraintError(error)) return true;
      throw error;
    }
  }

  /** A clash over another row (a seller's first wallet, say) isn't a duplicate: nothing was saved, so Stripe must send it again. */
  private async isRecorded(eventId: string): Promise<boolean> {
    return (await prisma.webhookEvent.count({ where: { stripeEventId: eventId } })) > 0;
  }

  private async markEventIgnored(tx: Prisma.TransactionClient, eventId: string): Promise<void> {
    await tx.webhookEvent.updateMany({ where: { stripeEventId: eventId }, data: { status: "IGNORED", processedAt: new Date() } });
  }

  private sendSuccessNotifications(buyerId: string, orders: { id: string; vendorId: string | null; items: { vendorId: string }[] }[]): void {
    // Fire async work — errors must not propagate
    void this.sendSuccessNotificationsAsync(buyerId, orders);
  }

  private async sendSuccessNotificationsAsync(buyerId: string, orders: { id: string; vendorId: string | null; items: { vendorId: string }[] }[]): Promise<void> {
    // A paid deposit or balance confirms its booking, and the seller hears about it once, from the booking.
    const bookingOrders = new Set<string>();
    try {
      const linked = await prisma.order.findMany({ where: { id: { in: orders.map((order) => order.id) }, bookingId: { not: null } }, select: { id: true } });
      if (linked.length > 0) {
        const { bookingsService } = await import("../home-cook/bookings.service.js");
        for (const row of linked) {
          bookingOrders.add(row.id);
          await bookingsService.onPaid(row.id);
        }
      }
    } catch (error) {
      logger.error("Could not confirm a paid booking yet; the daily job tries again", { errorMessage: error instanceof Error ? error.message : String(error) });
    }
    // In-app notification + push to buyer (single send — enqueue() already
    // sends the push; a separate pushNotifications.orderPaid() call here
    // previously double-notified the buyer for one payment).
    if (process.env.R21_ORDER_CONFIRMED_ENABLED !== "true") notificationsService.enqueue({
      userId: buyerId,
      type: NotificationType.ORDER_PAID,
      title: "Order Confirmed! 🎉",
      body: orders.length > 1
        ? `Your ${orders.length} orders have been confirmed.`
        : "Your order has been confirmed.",
      data: { type: "order_paid", orderIds: orders.map((o) => o.id) },
    }).catch(() => {});

    for (const order of orders) {
      const vendorId = order.vendorId ?? order.items[0]?.vendorId;
      if (!vendorId) {
        logger.warn("Order missing vendorId — vendor will NOT be notified", { orderId: order.id });
        continue;
      }

      // Load vendor and buyer info for email (separate queries to avoid Prisma include issues)
      const vendorInfo = await prisma.vendor.findUnique({
        where: { id: vendorId },
        select: { storeName: true, contactEmail: true, userId: true },
      });

      if (!vendorInfo) continue;

      // ─── Send buyer payment confirmation email ─────────────────────────
      const buyer = await prisma.user.findUnique({
        where: { id: buyerId },
        select: { email: true, name: true },
      });
      if (buyer?.email) {
        try {
          const orderForEmail = await prisma.order.findUnique({
            where: { id: order.id },
            select: { orderNumber: true, totalAmount: true, currency: true, vendorId: true, status: true, fulfilment: true, fulfilOn: true, fulfilFrom: true, fulfilTo: true, arriveOn: true, collectionPointId: true, groupOrderId: true, stallId: true, id: true, buyerArrivedAt: true, missedAt: true, earningsDueAt: true, deliveryAddress: true, checkout: { select: { metadata: true } }, _count: { select: { items: true } } },
          });
          const checkoutMeta = orderForEmail?.checkout?.metadata as { source?: unknown; placedInApp?: unknown } | null | undefined;
          const placedOnWeb = checkoutMeta?.source === "public_store";
          // Handbook: one line under the summary. Not for orders the Eki app placed.
          const appInvite = placedOnWeb && checkoutMeta?.placedInApp !== true && orderForEmail?.vendorId && (await launchSettingsService.isOn("WEB_APP_PROMPTS"))
            ? { offer: await appWelcomeService.offerText(orderForEmail.vendorId), url: `${env.frontendUrl}/get-app` }
            : undefined;

          if (orderForEmail) {
            const template = emailTemplates.paymentConfirmation({
              name: buyer.name ?? "Valued Customer",
              email: buyer.email,
              orderNumber: orderForEmail.orderNumber,
              totalAmount: paidFor(orderForEmail.checkout?.metadata, orderForEmail).paidMinor,
              currency: orderForEmail.currency,
              itemCount: orderForEmail._count.items,
              storeName: vendorInfo.storeName ?? "Eki Store",
              storeSupportEmail: vendorInfo.contactEmail ?? undefined,
              trackUrl: placedOnWeb ? orderTrackUrl(order.id) : undefined,
              appInvite,
              handover: await handoverOf(orderForEmail),
              gift: payerGift(await giftOfOrder(order.id), "PAID"),
            });
            await enqueueEmail({
              to: buyer.email,
              subject: template.subject,
              html: template.html,
            });
          }
        } catch (emailError) {
          logger.error("Failed to send buyer payment confirmation email", {
            orderId: order.id,
            buyerId,
            errorMessage: emailError instanceof Error ? emailError.message : String(emailError),
          });
        }
      }

      // ─── Vendor notification ─────────────────────────────────────────
      const handover = await prisma.order.findUnique({ where: { id: order.id } }).then((row) => (row ? handoverOf(row) : null)).catch(() => null);
      if (vendorInfo.userId && !bookingOrders.has(order.id)) {
        // Single send — see buyer notification above for why this isn't
        // also followed by a separate pushNotifications.vendorNewOrder() call.
        notificationsService.enqueue({
          userId: vendorInfo.userId,
          type: NotificationType.BALANCE_CREDITED,
          title: "New Order! 🛒",
          body: handover ? `New order for ${handover.when}.` : "You have a new order to process.",
          data: { type: "new_order", orderId: order.id },
        }).catch(() => {});

        // Check vendor first order
        const vendorOrderCount = await prisma.order.count({
          where: { vendorId: order.vendorId, status: { notIn: ["PENDING", "FAILED"] } },
        }).catch(() => 0);
        if (vendorOrderCount === 1) {
          communicationService.send({
            eventKey: "vendor_first_order",
            recipientId: vendorInfo.userId,
            recipientEmail: vendorInfo.contactEmail ?? undefined,
            variables: {
              store_name: vendorInfo.storeName ?? "Your store",
              order_number: order.id,
            },
            // P0 fix: previously no order id at all — tapping went nowhere.
            data: { orderId: order.id },
          }).catch(() => {});
        }
      }

      // Log buyer order confirmed communication. NOTE: this is logOnly(),
      // not send() — the buyer's real notification for this moment is the
      // paymentConfirmation EMAIL sent directly above; this call exists
      // purely to record that email in the admin Communications log under
      // the "buyer_order_confirmed" event key. No push or in-app
      // notification is actually dispatched for this event today, so —
      // unlike vendor_first_order/buyer_order_shipped/buyer_order_delivered
      // above — there is no live dead-tap here to fix: nothing is ever sent
      // to tap. Left as logOnly() deliberately; converting it to a real
      // send() would be new notification behavior, not a fix.
      if (buyer) {
        communicationService.logOnly({
          recipientId: buyerId,
          recipientType: "BUYER",
          eventKey: "buyer_order_confirmed",
          channel: "email",
          title: `Order confirmed: ${order.id}`,
          body: `Payment confirmation email sent to ${buyer.email}`,
        }).catch(() => {});
      }
    }
  }

  // ─── Charge Refunded Handler ──────────────────────────────────────────

  private async handleRefundUpdated(event: Stripe.Event): Promise<StripeWebhookResult> {
    const refund = event.data.object as Stripe.Refund;
    return this.runIdempotentWebhook(event, async () => {
      const status =
        refund.status === "succeeded" ? "COMPLETED"
        : refund.status === "failed" || refund.status === "canceled" ? "FAILED"
        : "PROCESSING";
      const res = await prisma.refund.updateMany({
        where: { providerRefundId: refund.id },
        data: {
          status,
          failureReason: status === "FAILED" ? (refund.failure_reason ?? refund.status ?? "failed") : null,
        },
      });
      if (status === "COMPLETED" && res.count > 0) {
        // eventKey matches the synchronous path in admin-refunds.controller, so duplicates dedupe.
        eventsService.emit({
          name: EVENT_NAMES.refund_completed, actorType: "stripe", entityType: "Refund", entityId: refund.id,
          source: "stripe_webhook", amountMinor: refund.amount, currency: refund.currency?.toUpperCase(),
          payload: { eventKey: `refund_completed:${refund.id}`, provider: "stripe", providerRefundId: refund.id, stripeEventId: event.id },
        });
      }
      if (status === "FAILED") {
        logger.error("Stripe refund failed after acceptance - needs manual follow-up", { refundId: refund.id, matchedRows: res.count });
      }
    });
  }

  private async handleChargeRefunded(event: Stripe.Event): Promise<StripeWebhookResult> {
    const charge = event.data.object as Stripe.Charge;
    const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;

    if (!paymentIntentId) {
      return { received: true, ignored: true, eventId: event.id, type: event.type };
    }

    try {
      const result = await settleOnce(() => prisma.$transaction(async (tx): Promise<StripeWebhookResult & { refundedBuyerId?: string; refundedOrderIds?: string[]; communityBuyCampaignId?: string }> => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        // Find the checkout and orders via payment intent
        const checkout = await tx.checkout.findUnique({
          where: { stripePaymentIntentId: paymentIntentId },
          include: {
            orders: {
              include: {
                payment: { select: { id: true, vendorEarningsAmount: true, currency: true } },
                items: { select: { productId: true, quantity: true, kitParts: true } },
              },
            },
          },
        });

        if (!checkout) {
          // Try single-order lookup
          const payment = await tx.payment.findFirst({
            where: { stripePaymentIntentId: paymentIntentId },
            select: { orderId: true },
          });
          // A partial charge refund must not close the order (B4).
          if (payment && charge.amount > 0 && charge.amount_refunded >= charge.amount) {
            await tx.order.updateMany({
              where: { id: payment.orderId, status: { notIn: ["REFUNDED", "CANCELLED"] } },
              data: { status: "REFUNDED" },
            });
          }
          // Not a regular-commerce charge either — this is the shape a
          // Community Buy Direct Charge PaymentIntent takes (no Checkout/
          // Payment row of its own; see CommunityBuyPaymentAuthorisation's
          // own doc comment). Resolved AFTER commit, outside this tx.
          const communityBuyHold = !payment
            ? await tx.communityBuyPaymentAuthorisation.findUnique({ where: { paymentIntentId }, select: { campaignId: true } })
            : null;
          if (!payment && !communityBuyHold) {
            await giftCardPurchaseRefunded(tx, paymentIntentId, charge.amount > 0 && charge.amount_refunded >= charge.amount);
          }
          await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
          return { received: true, eventId: event.id, type: event.type, communityBuyCampaignId: communityBuyHold?.campaignId };
        }

        // B4 (Handbook 14.8): only orders that are actually refunded are touched.
        // A full-charge refund covers every order in the checkout; otherwise an
        // order is affected only when its own recorded (non-failed) refunds reach
        // its total. A PARTIAL refund of one vendor's order must never refund,
        // reverse or restock the other vendors' orders in the same checkout.
        const fullChargeRefund = charge.amount > 0 && charge.amount_refunded >= charge.amount;
        const refundSums = await tx.refund.groupBy({
          by: ["orderId"],
          where: { orderId: { in: checkout.orders.map((o) => o.id) }, status: { in: ["REQUESTED", "PROCESSING", "COMPLETED"] } },
          _sum: { amountMinor: true },
        });
        const refundedByOrder = new Map(refundSums.map((r) => [r.orderId, r._sum.amountMinor ?? 0]));
        // A gift card paid part of these, so the whole charge coming back is not the whole order.
        const paidByGiftCard = new Set((await tx.giftCardPayment.findMany({ where: { checkoutId: checkout.id }, select: { orderId: true } })).map((row) => row.orderId));
        // The same goes for a part paid from the buyer's Eki wallet.
        const affectedOrders = checkout.orders.filter((o) => {
          const paid = paidFor(checkout.metadata, o);
          return (fullChargeRefund && !paidByGiftCard.has(o.id) && paid.walletMinor === 0) || (paid.paidMinor > 0 && (refundedByOrder.get(o.id) ?? 0) >= paid.paidMinor);
        });
        if (affectedOrders.length < checkout.orders.length) {
          logger.info("charge.refunded: partial refund - only fully refunded orders are reversed", {
            eventId: event.id, paymentIntentId, affected: affectedOrders.length, total: checkout.orders.length,
          });
        }

        // Reverse vendor wallet credits and mark orders refunded
        for (const order of affectedOrders) await reverseRefundedOrder(tx, order, paymentIntentId);

        await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });

        logger.info("Webhook processed: charge.refunded", {
          eventId: event.id, paymentIntentId, orderCount: checkout.orders.length, affected: affectedOrders.length,
        });

        return {
          received: true,
          eventId: event.id,
          type: event.type,
          refundedBuyerId: checkout.buyerId,
          refundedOrderIds: affectedOrders.map((o) => o.id),
        };
      }, { isolationLevel: "Serializable" }));

      // Fire AFTER the transaction commits — mirrors sendSuccessNotifications()
      // above. Previously nothing notified the buyer here at all: order
      // status, ledger, vendor wallet reversal and stock all updated
      // correctly, but the buyer had no way to learn their refund actually
      // happened short of manually reopening the order later.
      if (result.refundedBuyerId && result.refundedOrderIds && result.refundedOrderIds.length > 0) {
        for (const orderId of result.refundedOrderIds) {
          eventsService.emit({
            name: EVENT_NAMES.order_refunded, actorType: "stripe", entityType: "Order", entityId: orderId,
            source: "stripe_webhook", secondaryEntities: { buyerId: result.refundedBuyerId }, payload: { stripeEventId: event.id },
          });
        }
        notificationsService.enqueue({
          userId: result.refundedBuyerId,
          type: NotificationType.ADMIN_BROADCAST,
          title: "Refund processed",
          body: result.refundedOrderIds.length > 1
            ? `Your refund for ${result.refundedOrderIds.length} orders has been processed.`
            : "Your refund has been processed.",
          data: { type: "order_refunded", orderIds: result.refundedOrderIds },
        }).catch(() => {});
      }

      // M6 — a Community Buy Direct Charge hold, resolved outside the
      // transaction above (its own service owns CommunityBuyPaymentAuthorisation
      // mutations). Never lets a failure here re-throw: the WebhookEvent row
      // is already PROCESSED, so a retry of this same Stripe event would be
      // treated as a duplicate and skip this branch entirely — throwing
      // would only turn a partial failure into a silently-never-retried one.
      if (result.communityBuyCampaignId) {
        try {
          await campaignAuthorisationService.markCaptureRefunded(paymentIntentId);
          await campaignPayoutService.holdForSystemReason(result.communityBuyCampaignId, "capture_refunded");
          await organiserFeeService.holdForSystemReason(result.communityBuyCampaignId, "capture_refunded");
        } catch (error) {
          logger.error("Community Buy refund resolution failed (non-fatal — webhook already acknowledged)", { eventId: event.id, campaignId: result.communityBuyCampaignId, ...serializeError(error) });
        }
      }

      return result;
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: charge.refunded", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  // ─── Dispute Handler ─────────────────────────────────────────────────────

  private async handleDisputeCreated(event: Stripe.Event): Promise<StripeWebhookResult> {
    const dispute = event.data.object as Stripe.Dispute;
    const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : dispute.payment_intent?.id;

    try {
      // Sent once the dispute is saved: the step below can run again after losing a race.
      let opsAlert: Parameters<typeof enqueueEmail>[0] | null = null;
      const result = await settleOnce(() => prisma.$transaction(async (tx): Promise<StripeWebhookResult & { communityBuyCampaignId?: string }> => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        // Find related checkout via payment intent — now also its orders,
        // so this dispute can actually freeze them (Phase 4.1: previously
        // nothing ever changed Order.status for a bank-initiated
        // chargeback, unlike the buyer-app-initiated dispute flow, which
        // has always frozen the order to DISPUTED).
        const checkout = paymentIntentId
          ? await tx.checkout.findUnique({
              where: { stripePaymentIntentId: paymentIntentId },
              select: { id: true, buyerId: true, orders: { select: { id: true, status: true } } },
            })
          : null;

        // Not a regular-commerce charge — check whether it's a Community
        // Buy Direct Charge hold instead (see handleChargeRefunded()'s
        // identical fallback for why no Checkout row exists for these).
        const communityBuyHold = !checkout && paymentIntentId
          ? await tx.communityBuyPaymentAuthorisation.findUnique({ where: { paymentIntentId }, select: { campaignId: true, contributionId: true } })
          : null;

        if (!checkout && !communityBuyHold && paymentIntentId) await giftCardPurchaseDisputed(tx, paymentIntentId);

        // Workflow Part N test 29: a chargeback holds the campaign's money. If the supplier
        // was already paid, that's a financial exception a person must resolve.
        const disputedContribution = !checkout && paymentIntentId
          ? await tx.campaignContribution.findFirst({
              where: communityBuyHold ? { id: communityBuyHold.contributionId } : { stripePaymentIntentId: paymentIntentId },
              select: { campaignId: true, participant: { select: { userId: true } }, campaign: { select: { supplierPayment: { select: { status: true } } } } },
            })
          : null;
        if (disputedContribution) {
          const supplierPaid = disputedContribution.campaign.supplierPayment?.status === "PAID";
          await tx.communityCampaign.updateMany({
            where: { id: disputedContribution.campaignId, disputedAt: null },
            data: { disputedAt: new Date(), disputeReason: `Bank chargeback ${dispute.id}` },
          });
          await tx.communityBuySupportCase.create({
            data: {
              campaignId: disputedContribution.campaignId, participantId: disputedContribution.participant.userId, caseType: "PAYMENT_ISSUE", status: "ESCALATED", escalated: true, escalatedAt: new Date(),
              description: `A bank chargeback was opened on this contribution (${dispute.reason}).`,
              internalNotes: supplierPaid ? `Financial exception: the supplier was already paid. Stripe dispute ${dispute.id}.` : `Stripe dispute ${dispute.id}.`,
            },
          });
        }

        // Log dispute for manual review. Chargebacks require human investigation —
        // there is no automated hold/reversal here (that would mean inventing an
        // accounting treatment the client hasn't specified), but a log line alone
        // is easy to miss in production, so this also pages ops the same way
        // escrowHealthService.checkAndAlert() already does for escrow balance risk.
        logger.error("Stripe dispute created — manual review required", {
          eventId: event.id,
          disputeId: dispute.id,
          paymentIntentId,
          checkoutId: checkout?.id ?? null,
          buyerId: checkout?.buyerId ?? null,
          amount: dispute.amount,
          currency: dispute.currency,
          reason: dispute.reason,
          status: dispute.status,
        });
        const opsAlertEmail = process.env.OPS_ALERT_EMAIL;
        if (opsAlertEmail) {
          opsAlert = {
            to: opsAlertEmail,
            subject: `⚠️ Stripe dispute opened: ${(dispute.amount / 100).toLocaleString()} ${dispute.currency.toUpperCase()}`,
            html: `
              <h2>Stripe Dispute Alert</h2>
              <p>A chargeback/dispute was opened and requires manual review.</p>
              <ul>
                <li>Dispute ID: ${dispute.id}</li>
                <li>Amount: ${(dispute.amount / 100).toLocaleString()} ${dispute.currency.toUpperCase()}</li>
                <li>Reason: ${dispute.reason}</li>
                <li>Status: ${dispute.status}</li>
                <li>Checkout ID: ${checkout?.id ?? "unknown"}</li>
                <li>Buyer ID: ${checkout?.buyerId ?? "unknown"}</li>
                <li>Payment Intent: ${paymentIntentId ?? "unknown"}</li>
              </ul>
              <p>Respond to this dispute directly in the Stripe Dashboard before its evidence deadline.</p>
            `,
          };
        }

        // Freeze every affected order to DISPUTED — same status the
        // buyer-app-initiated dispute flow (dispute.service.ts) has always
        // used, now applied consistently for a bank-initiated chargeback
        // too. A guarded per-order updateMany (rather than an unconditional
        // updateMany over all ids) both prevents clobbering a status that
        // changed concurrently AND tells us exactly which orders were
        // actually frozen, so the pre-dispute snapshot only ever records
        // real transitions this event caused.
        const NOT_FREEZABLE = new Set(["CANCELLED", "REFUNDED", "FAILED", "DISPUTED"]);
        const freezableOrders = (checkout?.orders ?? []).filter((o) => !NOT_FREEZABLE.has(o.status));
        const affectedOrderIds: string[] = [];
        const preDisputeStatuses: Record<string, string> = {};
        for (const order of freezableOrders) {
          const claim = await tx.order.updateMany({
            where: { id: order.id, status: order.status },
            data: { status: "DISPUTED", disputedAt: new Date() },
          });
          if (claim.count === 1) {
            affectedOrderIds.push(order.id);
            preDisputeStatuses[order.id] = order.status;
          }
        }

        // Real DB row (architecture doc §15.3 "Chargebacks" queue) — the
        // log line + email above are easy to miss; this is what actually
        // lets an admin open a queue and work the dispute. Upsert on the
        // unique Stripe dispute id so a retried/duplicate delivery of this
        // event can never create a second row for the same chargeback.
        // affectedOrderIds/preDisputeStatuses are set only on create — a
        // retried .created delivery must never re-freeze orders a second
        // time or overwrite the original pre-dispute snapshot.
        await tx.stripeDispute.upsert({
          where: { stripeDisputeId: dispute.id },
          update: { status: dispute.status },
          create: {
            stripeDisputeId: dispute.id,
            paymentIntentId: paymentIntentId ?? null,
            checkoutId: checkout?.id ?? null,
            buyerId: checkout?.buyerId ?? null,
            amount: dispute.amount,
            currency: dispute.currency,
            reason: dispute.reason,
            status: dispute.status,
            affectedOrderIds,
            preDisputeStatuses,
          },
        });

        await tx.webhookEvent.update({
          where: { stripeEventId: event.id },
          data: { status: "PROCESSED", processedAt: new Date() },
        });

        return { received: true, eventId: event.id, type: event.type, communityBuyCampaignId: communityBuyHold?.campaignId };
      }, { isolationLevel: "Serializable" }));
      if (opsAlert && !("duplicate" in result && result.duplicate)) await enqueueEmail(opsAlert);

      // M6 — see handleChargeRefunded()'s identical post-commit comment for
      // why this never re-throws.
      if (result.communityBuyCampaignId && paymentIntentId) {
        try {
          await campaignAuthorisationService.markCaptureDisputed(paymentIntentId);
          await campaignPayoutService.holdForSystemReason(result.communityBuyCampaignId, "dispute_open");
          await organiserFeeService.holdForSystemReason(result.communityBuyCampaignId, "dispute_open");
        } catch (error) {
          logger.error("Community Buy dispute resolution failed (non-fatal — webhook already acknowledged)", { eventId: event.id, campaignId: result.communityBuyCampaignId, ...serializeError(error) });
        }
      }

      return result;
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: charge.dispute.created", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  /**
   * charge.dispute.closed — Stripe/the card network's real, final outcome
   * (won/lost/warning_closed). Previously nothing handled this at all: a
   * dispute froze an order (handleDisputeCreated) and NOTHING ever
   * unfroze it or reflected the real financial result once Stripe resolved
   * it — the order just stayed DISPUTED forever regardless of outcome.
   */
  private async handleDisputeClosed(event: Stripe.Event): Promise<StripeWebhookResult> {
    const dispute = event.data.object as Stripe.Dispute;
    const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : dispute.payment_intent?.id;

    try {
      const result = await settleOnce(() => prisma.$transaction(async (
        tx,
      ): Promise<StripeWebhookResult & { alreadyResolved?: boolean; earningsAlreadyReleasedOrderIds?: string[]; communityBuyCampaignId?: string }> => {
        if (await this.isDuplicate(tx, event.id, event.type, {})) {
          return { received: true, duplicate: true, eventId: event.id, type: event.type };
        }

        let record = await tx.stripeDispute.findUnique({ where: { stripeDisputeId: dispute.id } });

        // Out-of-order delivery: .closed arrived before .created was ever
        // processed. Create the row directly from this event's own data
        // rather than dropping the dispute on the floor — affectedOrderIds
        // stays empty here (no pre-dispute snapshot was ever taken), so no
        // order transition happens for this rare case, but the dispute
        // itself is still real and visible to admin.
        if (!record) {
          const checkout = paymentIntentId
            ? await tx.checkout.findUnique({ where: { stripePaymentIntentId: paymentIntentId }, select: { id: true, buyerId: true } })
            : null;
          record = await tx.stripeDispute.create({
            data: {
              stripeDisputeId: dispute.id,
              paymentIntentId: paymentIntentId ?? null,
              checkoutId: checkout?.id ?? null,
              buyerId: checkout?.buyerId ?? null,
              amount: dispute.amount,
              currency: dispute.currency,
              reason: dispute.reason,
              status: dispute.status,
            },
          });
        }

        // Idempotent — a retried/duplicate .closed for an already-resolved
        // dispute must never re-run order transitions or re-alert ops.
        if (record.resolvedAt) {
          await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });
          return { received: true, eventId: event.id, type: event.type, alreadyResolved: true };
        }

        const lost = dispute.status === "lost";
        const affectedOrderIds = record.affectedOrderIds ?? [];
        const preDisputeStatuses = (record.preDisputeStatuses as Record<string, string> | null) ?? {};
        const earningsAlreadyReleasedOrderIds: string[] = [];

        for (const orderId of affectedOrderIds) {
          if (lost) {
            // The card network permanently took the funds — this order
            // will never be paid for. REFUNDED is the closest existing,
            // accurate label (money did not end up with the platform),
            // rather than inventing a new terminal status.
            await tx.order.updateMany({ where: { id: orderId, status: "DISPUTED" }, data: { status: "REFUNDED" } });

            // Real financial-exposure check, not a guess: if the vendor's
            // earnings for this order were already released to their
            // available balance (i.e. the order was already dispatched
            // before the dispute), the platform is now out that money with
            // no vendor-side clawback happening automatically. Whether Eki
            // claws back from the vendor or absorbs the loss is a real,
            // unanswered business/legal decision (the identical question
            // is already documented as open for Community Buy) — never
            // guessed here. This only makes the exposure loud instead of
            // silent.
            const alreadyReleased = await tx.walletTransaction.findFirst({
              where: { orderId, type: "PENDING_TO_AVAILABLE" },
              select: { id: true },
            });
            if (alreadyReleased) earningsAlreadyReleasedOrderIds.push(orderId);
          } else {
            // won / warning_closed / any other non-"lost" closure — the
            // charge was never actually taken from the platform. Restore
            // exactly the status the order had immediately before the
            // dispute froze it; never guess a "better" state than the one
            // that was actually interrupted.
            const restoreTo = preDisputeStatuses[orderId];
            if (restoreTo) {
              await tx.order.updateMany({ where: { id: orderId, status: "DISPUTED" }, data: { status: restoreTo as OrderStatus } });
            }
          }
        }

        await tx.stripeDispute.update({
          where: { id: record.id },
          data: { status: dispute.status, resolvedAt: new Date() },
        });

        // Community Buy Direct Charge hold — same lookup handleDisputeCreated
        // uses. The hold campaignPayoutService.holdForSystemReason() placed
        // is NOT auto-released here: every hold reason in this codebase
        // already requires an admin to manually review and release via the
        // existing release endpoint, regardless of cause — staying
        // consistent with that rather than inventing a new auto-release
        // path for this one reason.
        const communityBuyHold = !record.checkoutId && paymentIntentId
          ? await tx.communityBuyPaymentAuthorisation.findUnique({ where: { paymentIntentId }, select: { campaignId: true } })
          : null;

        if (!record.checkoutId && !communityBuyHold && paymentIntentId) await giftCardPurchaseDisputeClosed(tx, paymentIntentId, lost);

        await tx.webhookEvent.update({ where: { stripeEventId: event.id }, data: { status: "PROCESSED", processedAt: new Date() } });

        logger.info("Webhook processed: charge.dispute.closed", {
          eventId: event.id, disputeId: dispute.id, outcome: dispute.status, affectedOrderIds, earningsAlreadyReleasedOrderIds,
        });

        return {
          received: true, eventId: event.id, type: event.type,
          earningsAlreadyReleasedOrderIds, communityBuyCampaignId: communityBuyHold?.campaignId,
        };
      }, { isolationLevel: "Serializable" }));

      if (result.communityBuyCampaignId) {
        logger.info("Community Buy dispute closed — hold remains until an admin manually reviews and releases it", {
          eventId: event.id, campaignId: result.communityBuyCampaignId, outcome: dispute.status,
        });
      }

      if (result.earningsAlreadyReleasedOrderIds && result.earningsAlreadyReleasedOrderIds.length > 0) {
        logger.error("Stripe dispute LOST after vendor earnings already released — manual clawback decision required", {
          eventId: event.id, disputeId: dispute.id, orderIds: result.earningsAlreadyReleasedOrderIds,
        });
        const opsAlertEmail = process.env.OPS_ALERT_EMAIL;
        if (opsAlertEmail) {
          await enqueueEmail({
            to: opsAlertEmail,
            subject: "🚨 Dispute lost — vendor already paid (manual decision required)",
            html: `
              <h2>Dispute Lost After Payout</h2>
              <p>Order(s) ${result.earningsAlreadyReleasedOrderIds.join(", ")} lost their Stripe dispute — funds were permanently returned to the cardholder's bank — but the vendor's earnings for these orders were already released to their available balance before the dispute resolved.</p>
              <p>No automatic clawback has been performed. This requires a manual decision on whether to debit the vendor's wallet or absorb the loss.</p>
              <p>Dispute ID: ${dispute.id}</p>
            `,
          }).catch(() => {});
        }
      }

      return result;
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        return { received: true, duplicate: true, eventId: event.id, type: event.type };
      }
      logger.error("Webhook failed: charge.dispute.closed", { eventId: event.id, ...serializeError(error) });
      throw error;
    }
  }

  private async clearBuyerCart(tx: Prisma.TransactionClient, buyerId: string): Promise<void> {
    const cart = await tx.cart.findUnique({ where: { buyerId }, select: { id: true } });
    if (!cart) return;
    await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
  }

  private constructEvent(input: StripeWebhookInput): Stripe.Event {
    try {
      return stripe.webhooks.constructEvent(input.rawBody, input.signature, env.stripeWebhookSecret);
    } catch (primaryError) {
      if (env.stripeIdentityWebhookSecret) {
        try {
          return stripe.webhooks.constructEvent(input.rawBody, input.signature, env.stripeIdentityWebhookSecret);
        } catch {
          // both secrets failed — fall through
        }
      }
      logger.warn("Stripe webhook signature verification failed", serializeError(primaryError));
      throw new AppError("Invalid signature", 400);
    }
  }

  private isUniqueConstraintError(error: unknown): boolean {
    return (error as any)?.code === "P2002";
  }
}

export const stripeWebhookService = new StripeWebhookService();
