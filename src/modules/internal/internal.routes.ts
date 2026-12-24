import { adminSuspensionService } from "../admin/admin-suspension.service";
import { handoverService } from "../home-cook/handover.service";
import { kitchenChangesService } from "../home-cook/kitchen-changes.service";
import { remindExpiringChecks } from "../home-cook/expiring-checks";
import { mealPlansService } from "../home-cook/meal-plans.service";
import { bookingsService } from "../home-cook/bookings.service";
import { decideCookingDays } from "../home-cook/cooking-day-minimum";
import { groupOrdersService } from "../home-cook/group-orders.service";
import { experiencesService } from "../home-cook/experiences.service";
import { membershipTrialService } from "../subscriptions/membership-trial.service";
import { finishGiftCardRefunds } from "../gift-cards/gift-card-payment";
import { demandService } from "../home-cook/demand.service";
import { sendAppWelcomeReminders } from "../growth/app-welcome-reminder";
import { loyaltyService } from "../growth/loyalty.service";
import { Router, type Request, type Response } from "express";

import { logger } from "../../lib/logger";
import { constantTimeEqual } from "../../shared/utils/crypto";
import { prisma } from "../../lib/prisma";
import { verificationService } from "../verification/verification.service";
import { scheduledCommunicationService } from "../communications/scheduled-communication.service";
import { automationDetectors } from "../automation/automation.detectors";
import { renewalsService } from "../regular-deliveries/renewals.service";
import { communityCampaignsService } from "../community-buy/community-campaigns.service";
import { campaignContributionsService } from "../community-buy/campaign-contributions.service";
import { campaignSupplierProposalService } from "../community-buy/campaign-supplier-proposal.service";
import { campaignAuthorisationService } from "../community-buy/campaign-authorisation.service";
import { privacyExpirySweep } from "../community-buy/community-buy-privacy.service";
import { escrowService } from "../paystack/escrow.service";
import { closeStaleLocalOrders } from "../local-payments/local-payment.service";
import { retryOwedRefunds } from "../local-payments/local-refund.service";
import { escrowHealthService } from "../paystack/escrow-health.service";
import { reconciliationService } from "../ledger/reconciliation.service";
import { paymentAnomalyService } from "../ledger/payment-anomaly.service";
import { failPendingOrderAndReleaseStock } from "../orders/pending-order-stock.service";
import { isTap } from "../public-stores/tap-kind";
import { cancelUnpaidCheckout } from "../public-stores/unpaid-checkout";
import { fulfilmentDelayService } from "../community-buy/fulfilment-delay.service";
import { enqueueEmail } from "../../lib/email-queue";
import { checkPushReceipts } from "../../lib/expo-push";
import { supportRetentionService } from "../messages/support-retention.service";
import { orderAcceptanceNotificationsService } from "../orders/order-acceptance-notifications.service";
import { capturePendingReviewService } from "../community-buy/capture-pending-review.service";
import { membershipGraceService } from "../subscriptions/membership-grace.service";
import { eventOutboxService } from "../events/event-outbox.service";
import { registerCoreEventHandlers } from "../events/core-event-handlers";
import { notificationDeliveryService } from "../notifications/notification-delivery.service";
import { supplierOffersService } from "../community-buy/supplier-offers.service";
import { firstSaleCampaignService } from "../growth/first-sale-campaign.service";
import { stripeIdentityService } from "../verification/stripe-identity.service";
import { recordVendorTrialEndingEvents } from "../automation/vendor-trial-ending";
import { campaignsService } from "../growth/campaigns.service";
import { demandSearches } from "../home-cook/demand-searches";
import { withJobLock } from "./job-lock";
import { runHomeCookTick } from "./home-cook-tick";

export { withJobLock };

export const internalRouter = Router();
registerCoreEventHandlers();

function requireCronSecret(req: Request, res: Response): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    res.status(503).json({ error: "CRON_SECRET not configured" });
    return false;
  }
  // Vercel Cron (see vercel.json's "crons") calls via GET and automatically
  // sends `Authorization: Bearer $CRON_SECRET` — accept that alongside the
  // original custom header so either Vercel Cron or an external scheduler
  // (e.g. a GitHub Actions cron workflow) can trigger these jobs.
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const jobSecretHeader = req.headers["x-job-secret"];
  const jobSecretMatches = typeof jobSecretHeader === "string" && constantTimeEqual(jobSecretHeader, secret);
  const bearerMatches = typeof bearer === "string" && constantTimeEqual(bearer, secret);
  if (!jobSecretMatches && !bearerMatches) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

// ─── Individual jobs (return a plain result, never touch `res`) ───────────
// Kept separate from the HTTP handlers below so handleDailySweep can run
// all of them from one Vercel Cron entry — see the count-limit note there.

async function runVerificationProofCleanup() {
  return verificationService.cleanupVerificationProofs();
}

// Sends any admin-scheduled communications whose scheduledFor time has
// passed. Previously the only trigger was an admin manually clicking "Run
// Due Now" in the admin panel — "Schedule Later" silently did nothing
// unless someone remembered to come back and click that button.
// Also pulls real Expo push receipts and refreshes broadcast statuses (Sent ->
// Delivered / Partially delivered).
//
// Correction (2026-10-11, "automation timing is inconsistent" bug report):
// this comment used to claim vercel.json runs this "every 5 minutes" — it
// never did. vercel.json has exactly ONE cron, the combined daily sweep at
// 12:00 UTC (see handleDailySweep's own doc comment on the Hobby-plan cron
// count limit). That means every time-windowed job here — this one, and
// automation-sweep below (cart recovery, low-stock alerts, the first-sale
// nudge, etc.) — only ever runs once a day at a fixed clock time, so a
// real-world trigger can sit unactioned for up to ~24h, and lands at a
// different local-time offset for every vendor, which is exactly what
// reads as "delayed and inconsistent" from the receiving end. The fix
// needs no new app release and no code change here: each job already has
// its own authenticated route (GET/POST /api/internal/jobs/<path>, same
// CRON_SECRET bearer auth as the combined endpoint) specifically so an
// external scheduler (a paid Vercel plan's own more-frequent cron, or any
// third-party pinger like cron-job.org / GitHub Actions) can hit the
// time-sensitive ones — run-scheduled-communications and automation-sweep
// are the two that matter here — every 5-15 minutes without touching the
// heavier daily-only jobs at all. See docs/AUTOMATION_TIMING.md.
async function runScheduledCommunications() {
  return scheduledCommunicationService.sweep();
}

// Runs the Automation Engine detectors that don't depend on Regular
// Deliveries or Community Buy data (those are wired in with those modules).
async function runAutomationSweep() {
  return automationDetectors.runSweep();
}

// Durable event consumers are registered by name in the event module. The
// outbox remains idle for event names without an explicitly reviewed handler.
async function runEventOutboxSweep() {
  return eventOutboxService.dispatchRegisteredBatch(100);
}

async function runNotificationDeliverySweep() {
  return notificationDeliveryService.dispatchBatch(100);
}

// Regular Deliveries: generates renewals due today, then attempts payment
// for every renewal already sitting at READY_FOR_PAYMENT (vendor already
// confirmed stock and any price change was already approved/auto-approved
// on an earlier sweep).
async function runRenewalsSweep() {
  const generation = await renewalsService.generateDueRenewals();
  const reminded = await renewalsService.sendUpcomingRenewalReminders();
  const priceApprovalExpiry = await renewalsService.expirePriceApprovalTimeouts();
  // Foodstuff Subscription recovery: pausedUntil auto-resume, AWAITING_STOCK
  // timeout, advance price notices, automatic payment retry schedule.
  const recovery = await renewalsService.runRecoverySweep();

  // Reliability scenario #6 "provider timeout" recovery — a renewal left
  // ambiguous by a connection/API error during attemptPayment() (see that
  // function's comment) gets a real requery here, safely replaying the
  // same idempotency key rather than sitting stuck forever.
  const ambiguous = await prisma.renewal.findMany({
    where: { status: "PAYMENT_PROCESSING", paymentAttempts: { some: { status: "PENDING", stripePaymentIntentId: null } } },
    select: { id: true },
    take: 200,
  });
  let requeried = 0;
  for (const renewal of ambiguous) {
    try {
      const outcome = await renewalsService.requeryAmbiguousAttempt(renewal.id);
      if (outcome.handled) requeried++;
    } catch (err) {
      logger.error("Renewal ambiguous-payment requery failed", { renewalId: renewal.id, error: String(err) });
    }
  }

  const readyForPayment = await prisma.renewal.findMany({
    where: { status: "READY_FOR_PAYMENT" },
    select: { id: true },
    take: 200,
  });
  let charged = 0;
  let failed = 0;
  for (const renewal of readyForPayment) {
    try {
      await renewalsService.attemptPayment(renewal.id);
      const outcome = await prisma.renewal.findUnique({ where: { id: renewal.id }, select: { status: true } });
      if (outcome?.status === "ORDER_CREATED") charged++;
      else failed++;
    } catch (err) {
      failed++;
      logger.error("Renewal payment attempt failed", { renewalId: renewal.id, error: String(err) });
    }
  }
  return { ...generation, reminded, priceApprovalExpiry, ...recovery, requeried, attempted: readyForPayment.length, charged, failed };
}

// Community Buy: closes campaigns whose deadline has passed (deciding
// success/failure from reconciled PAID totals, never a progress bar —
// spec §8.7/§22), reminds participants of approaching deadlines, and
// submits any pending refunds from a previously-failed campaign.
async function runCommunityBuySweep() {
  // Phase 2 (organiser controls) — promotes any scheduled-but-not-yet-open
  // campaign to LIVE once its scheduledOpenAt passes. Runs before
  // closeDueCampaigns() so a campaign scheduled to open and close in the
  // same sweep window is at least briefly LIVE, not skipped entirely.
  const opened = await communityCampaignsService.openScheduledCampaigns();
  const closing = await communityCampaignsService.closeDueCampaigns();
  const rescueOutcome = await communityCampaignsService.evaluateRescueExpiry();
  const remindedParticipants = await communityCampaignsService.remindApproachingDeadlines();
  const refunds = await campaignContributionsService.processPendingRefunds();
  // Phase 5 (organiser<->supplier negotiation) — reminds/expires overdue
  // supplier proposals, same sweep, no new job registered.
  const supplierProposals = await campaignSupplierProposalService.remindAndExpireOverdue();

  // Reliability scenario #6 "provider timeout" recovery — the Community
  // Buy equivalent of the renewals requery above.
  const ambiguous = await prisma.campaignContribution.findMany({
    where: { status: "PAYMENT_PROCESSING", chargeAttempts: { some: { status: "PENDING", stripePaymentIntentId: null } } },
    select: { id: true },
    take: 200,
  });
  let requeried = 0;
  for (const contribution of ambiguous) {
    try {
      const outcome = await campaignContributionsService.requeryAmbiguousCharge(contribution.id);
      if (outcome.handled) requeried++;
    } catch (err) {
      logger.error("Pledge ambiguous-charge requery failed", { contributionId: contribution.id, error: String(err) });
    }
  }

  return {
    scheduledCampaignsOpened: opened.opened,
    closed: closing.closed,
    succeeded: closing.succeeded,
    campaignsFailed: closing.failed,
    rescueWindowsOpened: closing.rescued,
    rescueWindowsExpiredSucceeded: rescueOutcome.rescued,
    rescueWindowsExpiredFailed: rescueOutcome.failed,
    remindedParticipants,
    refundsProcessed: refunds.processed,
    refundsFailed: refunds.failed,
    supplierProposalsReminded: supplierProposals.reminded,
    supplierProposalsExpired: supplierProposals.expired,
    ambiguousChargesRequeried: requeried,
  };
}

// Community Buy M2 — AUTHORISE_THEN_CAPTURE mode's own job set (spec
// §17.2), completely separate from runCommunityBuySweep() above: a
// PLEDGE_THEN_CHARGE campaign never reaches any of the statuses these
// queries filter on, so this never touches an old-mode campaign.
async function runCommunityBuyAuthorisationSweep() {
  const holdWindows = await campaignAuthorisationService.openHoldWindows();
  const decisions = await campaignAuthorisationService.evaluateAuthorisationDecisions();
  const decisionTimeouts = await campaignAuthorisationService.evaluateDecisionTimeouts();
  const reconfirmationTimeouts = await campaignAuthorisationService.evaluateReconfirmationTimeouts();
  const holdExpiry = await campaignAuthorisationService.holdExpiryMonitor();
  const paymentRecovery = await campaignAuthorisationService.paymentRecoveryTimeout();
  return {
    campaignsMovedToHoldWindow: holdWindows.campaignsProcessed,
    holdsCreated: holdWindows.holdsCreated,
    decisionsEvaluated: decisions.evaluated,
    decisionsProceeded: decisions.proceeded,
    decisionsRequired: decisions.decisionRequired,
    decisionTimeoutsCancelled: decisionTimeouts.cancelled,
    reconfirmationTimeoutsCancelled: reconfirmationTimeouts.cancelled,
    holdsFlaggedExpiring: holdExpiry.flagged,
    declinedHoldsReleasedOnRecoveryTimeout: paymentRecovery.released,
  };
}

// M4 — spec §17.2 "privacy_expiry", daily. Revokes anything past its own
// expiry (open DeliveryReference rows, emergency-disclosure grants) —
// independent of both Community Buy sweeps above, since it has nothing to
// do with campaign/payment state.
async function runPrivacyExpirySweep() {
  return privacyExpirySweep();
}

// Paystack domestic escrow: auto-cancel+refund orders where the vendor
// never confirmed within the timeout window, and auto-release payouts for
// dispatched orders past the buyer-confirmation window with no dispute.
//
// These previously only ran via BullMQ workers (src/workers/escrow-*.ts)
// started from startWorkers() in src/server.ts — which is NEVER invoked on
// Vercel (the deployed entrypoint is src/app.ts, per vercel.json). Real
// vendor money was sitting in escrow with no automatic release or timeout
// mechanism running in production at all. Folding the same service calls
// into this cron sweep is the smallest safe fix: 15-minute responsiveness
// becomes once-daily, which is still correct for 24h/48h windows and is
// infinitely better than never running.
async function runEscrowSweep() {
  const cancelled = await escrowService.processVendorTimeouts();
  const released = await escrowService.processAutoReleases();
  const unpaid = await closeStaleLocalOrders();
  const refunds = await retryOwedRefunds();
  return { vendorTimeoutsCancelled: cancelled, autoReleased: released, unpaidClosed: unpaid.closed, latePaymentsFound: unpaid.paid, refundsSent: refunds.sent, refundsFailed: refunds.failed };
}

// Same dead-worker problem as runEscrowSweep — alerts ops when outstanding
// escrow balance exceeds a threshold. Alert-only, no money movement.
async function runEscrowBalanceCheck() {
  await escrowHealthService.checkAndAlert();
  return { checked: true };
}

// Restores stock + fails PENDING orders whose payment never completed
// within 30 minutes. Same dead-worker gap as the escrow jobs above — without
// this, abandoned checkouts permanently held decremented stock in production.
async function runCartCleanup() {
  const cutoff = new Date(Date.now() - 30 * 60 * 1000);
  const staleOrders = await prisma.order.findMany({
    where: { status: "PENDING", createdAt: { lt: cutoff }, payment: { status: "PENDING" } },
    include: { items: { select: { productId: true, quantity: true, kitParts: true } }, payment: { select: { id: true } }, checkout: { select: { metadata: true } } },
  });
  let restored = 0;
  for (const order of staleOrders) {
    try {
      if (!order.payment) continue;
      // A tapped card must be closed at Stripe first, or it could still be charged with no order behind it.
      if (order.checkoutId && isTap(order.checkout?.metadata)) {
        if (await cancelUnpaidCheckout(order.checkoutId)) restored++;
        continue;
      }
      const released = await prisma.$transaction((tx) =>
        failPendingOrderAndReleaseStock(tx, {
          orderId: order.id,
          paymentId: order.payment!.id,
          items: order.items,
        }),
      );
      if (released) restored++;
    } catch (err) {
      logger.error("Cart cleanup: failed to restore order", { orderId: order.id, error: String(err) });
    }
  }
  return { staleOrdersFound: staleOrders.length, ordersRestored: restored };
}


// Daily Stripe reconciliation — the architecture doc requires this to run
// on a real schedule, not admin-triggered-only. Covers the previous full
// UTC day; ReconciliationRun/ReconciliationDifference already existed with
// zero automatic writer before this. Paystack is intentionally excluded —
// its provider adapter still throws PROVIDER_NOT_IMPLEMENTED for
// reconcileTransactions (Stripe is the sole launch provider).
async function runReconciliationSweep() {
  const periodEnd = new Date();
  periodEnd.setUTCHours(0, 0, 0, 0);
  const periodStart = new Date(periodEnd.getTime() - 24 * 60 * 60 * 1000);

  const run = await reconciliationService.runReconciliation("stripe", periodStart, periodEnd);

  const openDifferences = run.differences?.filter((d) => d.status === "OPEN") ?? [];
  if (openDifferences.length > 0) {
    const opsAlertEmail = process.env.OPS_ALERT_EMAIL;
    if (opsAlertEmail) {
      await enqueueEmail({
        to: opsAlertEmail,
        subject: `⚠️ Reconciliation found ${openDifferences.length} difference(s) for ${periodStart.toISOString().slice(0, 10)}`,
        html: `
          <h2>Daily Stripe Reconciliation</h2>
          <p>Run ${run.id} for ${periodStart.toISOString()} – ${periodEnd.toISOString()} found ${openDifferences.length} unresolved difference(s).</p>
          <ul>
            ${openDifferences.map((d) => `<li>${d.kind} · ${d.businessRefType} ${d.businessRefId} · provider ref ${d.providerRef} · expected ${d.expectedAmount ?? "—"} · actual ${d.actualAmount ?? "—"}</li>`).join("")}
          </ul>
          <p>Review in Admin → Ledger Reconciliation.</p>
        `,
      });
    }
  }

  return { runId: run.id, status: run.status, totalChecked: run.totalChecked, differencesFound: run.differences?.length ?? 0 };
}

// Real-data-only duplicate-payment / financial-inconsistency scan
// (architecture doc §15.3 / §19 "Duplicate-payment risk").
async function runPaymentAnomalyScan() {
  return paymentAnomalyService.scan();
}

// Real-data-only supplier-fulfilment delay scan (architecture doc §15.3 /
// §19 "Supplier fulfilment delayed").
async function runFulfilmentDelayScan() {
  return fulfilmentDelayService.scan();
}

// A ticket status of "ok" from Expo's push send only means Expo queued the
// request — it is not proof APNs/FCM actually delivered anything. This
// checks the real receipts for tickets sent >5 minutes ago and classifies
// genuine delivery failures (see checkPushReceipts).
async function runPushReceiptCheck() {
  return checkPushReceipts();
}

// Handoff O-02 "order.unacknowledged" / O-04 "order.dispatch.due" — P1,
// time-sensitive (see .github/workflows/automation-scheduler.yml, which
// calls these every 10 minutes once CRON_SECRET is configured).
async function runOrderUnacknowledgedSweep() {
  return orderAcceptanceNotificationsService.runUnacknowledgedOrderSweep();
}
async function runOrderDispatchDueSweep() {
  return orderAcceptanceNotificationsService.runDispatchDueSweep();
}

// Handoff CB-18 "capture.pending_review" — see capture-pending-review
// .service.ts's doc comment for why this is notification-only, never a
// retry/resolution of the underlying Stripe capture.
async function runCapturePendingReviewSweep() {
  return capturePendingReviewService.runSweep();
}

// Handoff M-06 "membership.capabilities.paused" — see membership-grace
// .service.ts's doc comment.
async function runMembershipCapabilitiesPausedSweep() {
  return membershipGraceService.runCapabilitiesPausedSweep();
}

// ─── HTTP handlers ──────────────────────────────────────────────────────
// GET for Vercel Cron (which only issues GET requests); POST kept for any
// external/manual trigger using the original x-job-secret header.

function makeJobHandler(name: string, run: () => Promise<Record<string, unknown>>) {
  return async (req: Request, res: Response): Promise<void> => {
    if (!requireCronSecret(req, res)) return;
    try {
      const result = await withJobLock(name, run);
      logger.info(`Cron: ${name} completed`, result);
      res.json({ ok: true, ...result });
    } catch (err) {
      logger.error(`Cron: ${name} failed`, { error: String(err) });
      res.status(500).json({ error: `${name} failed` });
    }
  };
}

const jobs: [string, string, () => Promise<Record<string, unknown>>][] = [
  ["verification-proof-cleanup", "verification proof cleanup", runVerificationProofCleanup],
  ["vendor-identity-sync", "settle vendor identity checks from Stripe", () => stripeIdentityService.syncPendingVendors()],
  ["event-outbox", "transactional event outbox", runEventOutboxSweep],
  ["notification-deliveries", "notification push deliveries", runNotificationDeliverySweep],
  ["run-scheduled-communications", "scheduled communications run", runScheduledCommunications],
  ["automation-sweep", "automation sweep", runAutomationSweep],
  ["renewals-sweep", "renewals sweep", runRenewalsSweep],
  ["community-buy-sweep", "Community Buy sweep", runCommunityBuySweep],
  ["community-buy-authorisation-sweep", "Community Buy AUTHORISE_THEN_CAPTURE sweep", runCommunityBuyAuthorisationSweep],
  ["privacy-expiry-sweep", "Community Buy privacy expiry sweep", runPrivacyExpirySweep],
  ["home-cook-minimums", "Home Cook: cooking days that needed a minimum", () => decideCookingDays()],
  ["home-cook-changes", "Home Cook: unanswered new dates and unfinished refunds", () => kitchenChangesService.sweep()],
  ["home-cook-bookings", "Home Cook: requests running out, balance reminders, booking refunds", () => bookingsService.sweep()],
  ["home-cook-events", "Home Cook: event minimums and finished events", () => experiencesService.sweep()],
  ["home-cook-meal-boxes", "Home Cook: regular meal boxes", () => mealPlansService.sweep()],
  ["home-cook-expiring-checks", "Home Cook: insurance, permits and venue checks that run out", () => remindExpiringChecks()],
  ["membership-trials", "Membership: card-free trial reminders and trial end", () => membershipTrialService.sweep()],
  ["gift-card-refunds", "Gift cards: refunds that were cut off", () => finishGiftCardRefunds()],
  ["demand-alerts", "Waitlists: tell waiting buyers once a meal is back", () => demandService.sweep()],
  ["home-cook-tick", "Home Cook: everything due in the next few minutes", () => runHomeCookTick()],
  ["seller-campaigns", "Seller campaigns that are due", () => campaignsService.runDue()],
  ["demand-search-cleanup", "Searches: delete anything older than 90 days", () => demandSearches.cleanUp()],
  ["loyalty-stamps", "Loyalty: stamps for finished orders, take back refunded ones", () => loyaltyService.sweep()],
  ["app-welcome-reminders", "App invite: the one day-7 reminder, only with the store's email permission", () => sendAppWelcomeReminders()],
  ["home-cook-old-groups", "Home Cook: clear names and addresses from old group orders", () => groupOrdersService.forget()],
  ["home-cook-handover", "Home Cook: pay handed-over orders", () => handoverService.settle()],
  ["escrow-sweep", "escrow timeout/auto-release sweep", runEscrowSweep],
  ["escrow-balance-check", "escrow balance check", runEscrowBalanceCheck],
  ["cart-cleanup", "cart cleanup", runCartCleanup],
  // "stock-alerts" retired (Phase 3 automation fix): it duplicated
  // detectLowStockAlert() inside "automation-sweep" below — every low-stock
  // product fired both a raw, un-dedup'd, non-toggleable email here AND a
  // real, dedup'd, vendor-toggleable AutomationRun via the automation
  // engine, every single day. The automation engine's version is the
  // correct one (real per-day dedupe key, respects the vendor's Low-Stock
  // Alerts toggle, multi-channel). See also src/workers/stock-alerts.worker.ts,
  // removed for the same reason.
  ["reconciliation-sweep", "daily Stripe reconciliation", runReconciliationSweep],
  ["payment-anomaly-scan", "duplicate-payment / financial-inconsistency scan", runPaymentAnomalyScan],
  ["fulfilment-delay-scan", "supplier-fulfilment delay scan", runFulfilmentDelayScan],
  // "vendor-share-reminder-sweep" removed 2026-10-25 — migrated to
  // STORE_SHARE_REMINDER inside the real "automation-sweep" entry below
  // (automationDetectors.runSweep), same as LOW_STOCK_ALERT's earlier migration.
  ["order-unacknowledged-sweep", "unacknowledged paid-order reminder sweep", runOrderUnacknowledgedSweep],
  ["order-dispatch-due-sweep", "dispatch-due reminder sweep", runOrderDispatchDueSweep],
  ["community-buy-capture-pending-review-sweep", "Community Buy stuck-capture review alert", runCapturePendingReviewSweep],
  ["membership-capabilities-paused-sweep", "Eki Membership grace-expiry pause notification", runMembershipCapabilitiesPausedSweep],
  ["push-receipt-check", "Expo push receipt check", runPushReceiptCheck],
  // Dry-run by default; purges only when SUPPORT_RETENTION_ENABLED (see support-retention.service.ts).
  ["support-retention-sweep", "support conversation retention sweep", () => supportRetentionService.sweep()],
  // Timed suspensions (Handbook 4.3): lift those whose end date has passed.
  ["suspension-expiry", "timed suspension expiry", () => adminSuspensionService.liftExpired()],
  ["first-sale-campaign-sweep", "First Sale Campaign outcomes", () => firstSaleCampaignService.sweep()],
  ["demand-matching", "match foodstuff demand to suppliers", () => supplierOffersService.matchDemandToSuppliers()],
  ["demand-digest", "daily foodstuff request digest", () => supplierOffersService.sendDemandDigest()],
  ["vendor-trial-ending-events", "record vendor trials ending soon", () => recordVendorTrialEndingEvents()],
];

for (const [path, name, run] of jobs) {
  const handler = makeJobHandler(name, run);
  internalRouter.get(`/jobs/${path}`, handler);
  internalRouter.post(`/jobs/${path}`, handler);
}

// Single combined entry point for Vercel Cron itself. Vercel's Hobby plan
// caps the *number* of cron jobs in vercel.json (not just their frequency)
// — registering one job here that runs everything in sequence keeps this
// working regardless of the account's plan tier, while the routes above
// stay available individually for manual/targeted triggering or a future
// move to a paid plan with per-job schedules.
async function handleDailySweep(req: Request, res: Response): Promise<void> {
  if (!requireCronSecret(req, res)) return;
  const results: Record<string, unknown> = {};
  for (const [path, name, run] of jobs) {
    try {
      // Same per-job-name advisory lock as the individual endpoints below —
      // if an external scheduler's own hit to /jobs/automation-sweep (or
      // another daily-sweep invocation) is already running this exact job,
      // this one skips it rather than racing it.
      results[path] = await withJobLock(name, run);
    } catch (err) {
      logger.error(`Cron: ${name} failed (daily sweep)`, { error: String(err) });
      results[path] = { error: String(err) };
    }
  }
  logger.info("Cron: daily sweep completed", results);
  res.json({ ok: true, results });
}

internalRouter.get("/jobs/daily-sweep", handleDailySweep);
internalRouter.post("/jobs/daily-sweep", handleDailySweep);
