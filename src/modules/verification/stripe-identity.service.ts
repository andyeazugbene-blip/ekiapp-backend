import { eventsService, EVENT_NAMES } from "../events/events.service";
import { VendorVerificationStatus } from "@prisma/client";
import type Stripe from "stripe";

import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { communicationService } from "../communications/communication.service";
import { vendorActivationService } from "../vendors/vendor-activation.service";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";

const IDENTITY_SELECT = {
  id: true,
  verificationStatus: true,
  stripeVerificationSessionId: true,
  stripeIdentityStatus: true,
} as const;

/** What the vendor app shows for the identity step. */
export type VendorIdentityStep = "not_started" | "in_progress" | "processing" | "needs_input" | "verified";

type IdentitySessionLike = {
  id: string;
  status: string;
  last_error?: { code?: string | null; reason?: string | null } | null;
  metadata?: Record<string, string> | null;
};

type IdentityRow = {
  id: string;
  verificationStatus: VendorVerificationStatus;
  stripeVerificationSessionId: string | null;
  stripeIdentityStatus: string | null;
};

export function deriveIdentityStep(vendor: Omit<IdentityRow, "id">): VendorIdentityStep {
  if (vendor.verificationStatus === VendorVerificationStatus.VERIFIED) return "verified";
  if (vendor.verificationStatus === VendorVerificationStatus.REJECTED) return "needs_input";
  if (!vendor.stripeVerificationSessionId) return "not_started";
  if (vendor.stripeIdentityStatus === "processing") return "processing";
  if (vendor.stripeIdentityStatus === "canceled" || vendor.stripeIdentityStatus === "redacted") return "not_started";
  return "in_progress";
}

export const stripeIdentityService = {
  /**
   * Ask Stripe for the vendor's current session and apply the result. The
   * webhook is the normal route; this recovers a vendor whose event was never
   * delivered (endpoint not subscribed, wrong secret, outage), who would
   * otherwise stay "pending" forever after completing the check.
   */
  async syncVendorFromStripe(vendor: IdentityRow): Promise<{ session: Stripe.Identity.VerificationSession | null }> {
    if (!vendor.stripeVerificationSessionId || vendor.verificationStatus === VendorVerificationStatus.VERIFIED) {
      return { session: null };
    }
    const session = await stripe.identity.verificationSessions.retrieve(vendor.stripeVerificationSessionId);
    if (session.metadata?.vendorId !== vendor.id) {
      logger.warn("Stripe Identity session does not belong to this vendor", { vendorId: vendor.id, sessionId: session.id });
      return { session: null };
    }
    // A session nobody has submitted yet is also "requires_input"; only
    // last_error tells an unfinished check from a failed one.
    const unsubmitted = session.status === "requires_input" && !session.last_error;
    if (!unsubmitted && session.status !== vendor.stripeIdentityStatus) {
      await this.handleVerificationCompleted(session, "stripe_identity_sync");
    }
    return { session };
  },

  /** Admin "Refresh from Stripe". Reports a failed read instead of hiding it. */
  async refreshFromStripeForAdmin(vendorId: string): Promise<{ error?: string }> {
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: IDENTITY_SELECT });
    if (!vendor) return {};
    try {
      await this.syncVendorFromStripe(vendor);
      return {};
    } catch (error) {
      logger.error("Admin Stripe Identity refresh failed", { vendorId, error: String(error) });
      return { error: "Could not reach Stripe. Showing the last stored state." };
    }
  },

  /** Daily: settle every vendor still waiting on a Stripe Identity session. */
  async syncPendingVendors(limit = 100): Promise<{ checked: number; failed: number }> {
    const vendors = await prisma.vendor.findMany({
      where: {
        verificationStatus: VendorVerificationStatus.PENDING,
        stripeVerificationSessionId: { not: null },
        OR: [{ stripeIdentityStatus: null }, { stripeIdentityStatus: { notIn: ["canceled", "redacted"] } }],
      },
      select: IDENTITY_SELECT,
      orderBy: { updatedAt: "desc" },
      take: limit,
    });
    let failed = 0;
    for (const vendor of vendors) {
      try {
        await this.syncVendorFromStripe(vendor);
      } catch (error) {
        failed++;
        logger.warn("Stripe Identity sync failed", { vendorId: vendor.id, error: String(error) });
      }
    }
    return { checked: vendors.length, failed };
  },

  async createVerificationSession(userId: string): Promise<{ url: string; sessionId: string }> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { ...IDENTITY_SELECT, storeName: true, user: { select: { email: true } } },
    });

    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }
    // Starting a new session writes PENDING below, which would un-verify them.
    if (vendor.verificationStatus === VendorVerificationStatus.VERIFIED) {
      throw new AppError("Your account is already verified", 409, undefined, "ALREADY_VERIFIED");
    }

    // Settle the previous session first: the vendor may already have passed, or
    // Stripe may still be checking, and a new session would discard that.
    const previous = await this.syncVendorFromStripe(vendor).catch((error) => {
      logger.warn("Could not read the previous Stripe Identity session", { vendorId: vendor.id, error: String(error) });
      return { session: null };
    });
    if (previous.session?.status === "verified") {
      throw new AppError("Your account is already verified", 409, undefined, "ALREADY_VERIFIED");
    }
    if (previous.session?.status === "processing") {
      throw new AppError("Stripe is still checking your documents. This usually takes a few minutes.", 409, undefined, "VERIFICATION_PROCESSING");
    }
    // Opened but never submitted: carry on with the same one.
    if (previous.session?.status === "requires_input" && !previous.session.last_error && previous.session.url) {
      return { url: previous.session.url, sessionId: previous.session.id };
    }

    const session = await stripe.identity.verificationSessions.create({
      type: "document",
      metadata: {
        vendorId: vendor.id,
        userId,
        storeName: vendor.storeName,
      },
      options: {
        document: {
          require_matching_selfie: true,
        },
      },
      return_url: `${env.frontendUrl}/verification-callback`,
    }).catch((error: unknown) => {
      logger.error("Stripe Identity session create failed", {
        vendorId: vendor.id,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      // 424, not 5xx: the app replaces every 5xx message with a generic one.
      throw new AppError("We couldn't start the identity check with Stripe. Please try again, or contact Eki support.", 424, undefined, "STRIPE_IDENTITY_UNAVAILABLE");
    });

    if (!session.url) {
      throw new AppError("Failed to create verification session", 500);
    }

    await prisma.vendor.update({
      where: { id: vendor.id },
      data: {
        stripeVerificationSessionId: session.id,
        verificationStatus: "PENDING",
        stripeIdentityStatus: null,
        verificationFailureReason: null,
      },
    });

    logger.info("Stripe Identity session created", {
      vendorId: vendor.id,
      sessionId: session.id,
    });

    return { url: session.url, sessionId: session.id };
  },

  async handleVerificationCompleted(
    session: IdentitySessionLike,
    source: "stripe_identity_webhook" | "stripe_identity_sync" = "stripe_identity_webhook",
  ): Promise<void> {
    const vendorId = session.metadata?.vendorId;

    if (!vendorId) {
      logger.warn("Stripe Identity webhook missing vendorId metadata", { sessionId: session.id });
      return;
    }

    const vendor = await prisma.vendor.findUnique({
      where: { id: vendorId },
      select: IDENTITY_SELECT,
    });

    if (!vendor) {
      logger.warn("Stripe Identity webhook: vendor not found", { vendorId, sessionId: session.id });
      return;
    }

    if (session.status === "verified") {
      // Webhook and sync can both report the same pass; apply it once.
      if (
        vendor.verificationStatus === VendorVerificationStatus.VERIFIED &&
        vendor.stripeVerificationSessionId === session.id &&
        vendor.stripeIdentityStatus === "verified"
      ) {
        return;
      }
      const updatedVendor = await prisma.$transaction(async (tx) => {
        const updated = await tx.vendor.update({
          where: { id: vendorId },
          data: {
            verificationStatus: VendorVerificationStatus.VERIFIED,
            stripeVerificationSessionId: session.id,
            stripeIdentityStatus: "verified",
            stripeIdentityUpdatedAt: new Date(),
            verifiedAt: new Date(),
            verificationFailureReason: null,
          },
          select: { id: true, userId: true, storeName: true, user: { select: { email: true } } },
        });
        await eventsService.enqueueTransactional(tx, {
          name: EVENT_NAMES.verification_completed, actorType: "stripe", entityType: "Vendor", entityId: vendorId,
          source, payload: { vendorId, sessionId: session.id },
        }, { dedupeKey: `verification-approved:${session.id}`, schemaVersion: 1 });
        return updated;
      });

      logger.info("Vendor verified via Stripe Identity", { vendorId, sessionId: session.id });
      void dispatchNotificationsAfterCommit();
      await recordAudit({
        actorId: "system:stripe-identity-webhook",
        action: "VENDOR_VERIFIED",
        entityType: "Vendor",
        entityId: vendorId,
        metadata: { sessionId: session.id, source },
      }).catch((err) => logger.warn("Verification audit write failed", { vendorId, error: String(err) }));

      if (process.env.R08_VERIFICATION_APPROVED_ENABLED !== "true") communicationService.send({
        eventKey: "vendor_verification_approved",
        recipientId: updatedVendor.userId,
        recipientEmail: updatedVendor.user.email,
        variables: { store_name: updatedVendor.storeName },
        dedupeKey: `VENDOR_VERIFICATION_APPROVED:${session.id}`,
      }).catch((err) => logger.warn("Stripe Identity verified communication failed", { vendorId, error: String(err) }));

      // Vendor-activation spec: automatic verification must automatically
      // publish eligible pending listings — never left as a manual step.
      // Awaited: on serverless, work left running after the webhook responds
      // can be stopped. This call never throws into the webhook.
      await vendorActivationService.publishEligibleProducts(vendorId);

      return;
    }

    if (session.status === "requires_input") {
      // A late or repeated failure must not undo a result already reached: a
      // verified vendor stays verified, and a superseded session can't fail
      // the attempt the vendor is on now.
      const isSupersededSession = !!vendor.stripeVerificationSessionId && vendor.stripeVerificationSessionId !== session.id;
      if (vendor.verificationStatus === VendorVerificationStatus.VERIFIED || isSupersededSession) {
        logger.info("Stripe Identity failure ignored: outcome already superseded", { vendorId, sessionId: session.id });
        return;
      }

      const reason = session.last_error?.reason ?? session.last_error?.code ?? "Verification failed";

      const updatedVendor = await prisma.$transaction(async (tx) => {
        const updated = await tx.vendor.update({
          where: { id: vendorId },
          data: {
          // requires_input is "the vendor must retry/provide more input", NOT a
          // final rejection by Stripe. The coarse Eki enum stays REJECTED only
          // because the vendor app reads it to show the retry prompt; admin
          // reads stripeIdentityStatus ("requires_input") and presents it as
          // "Needs input" (vendor-provider-readiness.deriveIdentityState).
          verificationStatus: VendorVerificationStatus.REJECTED,
          stripeVerificationSessionId: session.id,
          stripeIdentityStatus: "requires_input",
          stripeIdentityUpdatedAt: new Date(),
          verificationFailureReason: reason,
          },
          select: { id: true, userId: true, storeName: true, user: { select: { email: true } } },
        });
        await eventsService.enqueueTransactional(tx, {
          name: EVENT_NAMES.verification_requires_input, actorType: "stripe", entityType: "Vendor", entityId: vendorId,
          source, payload: { vendorId, sessionId: session.id },
        }, { dedupeKey: `verification-requires-input:${session.id}`, schemaVersion: 1 });
        return updated;
      });

      logger.info("Vendor verification failed via Stripe Identity", {
        vendorId,
        sessionId: session.id,
        reason,
      });
      await recordAudit({
        actorId: "system:stripe-identity-webhook",
        action: "VENDOR_VERIFICATION_FAILED",
        entityType: "Vendor",
        entityId: vendorId,
        reason,
        metadata: { sessionId: session.id, source },
      }).catch((err) => logger.warn("Verification-failure audit write failed", { vendorId, error: String(err) }));

      void dispatchNotificationsAfterCommit();
      if (process.env.R07_VERIFICATION_REQUIRES_CORRECTION_ENABLED !== "true") communicationService.send({
        eventKey: "vendor_verification_rejected",
        recipientId: updatedVendor.userId,
        recipientEmail: updatedVendor.user.email,
        variables: { store_name: updatedVendor.storeName, reason },
        dedupeKey: `VENDOR_VERIFICATION_REJECTED:${session.id}`,
      }).catch((err) => logger.warn("Stripe Identity rejected communication failed", { vendorId, error: String(err) }));

      return;
    }

    if (session.status === "processing" || session.status === "canceled" || session.status === "redacted") {
      // Non-terminal / housekeeping states: record Stripe's status for the
      // admin readiness view without changing the Eki verification outcome
      // (a redacted session must not un-verify a vendor). An older session's
      // event must not replace the one the vendor is on now.
      if (vendor.stripeVerificationSessionId && vendor.stripeVerificationSessionId !== session.id) return;
      await prisma.vendor.update({
        where: { id: vendorId },
        data: { stripeVerificationSessionId: session.id, stripeIdentityStatus: session.status, stripeIdentityUpdatedAt: new Date() },
      });
      return;
    }

    logger.info("Stripe Identity webhook: unhandled session status", {
      vendorId,
      sessionId: session.id,
      status: session.status,
    });
  },

  async getVerificationStatus(userId: string): Promise<{
    verificationStatus: VendorVerificationStatus;
    stripeVerificationSessionId: string | null;
    verifiedAt: Date | null;
    verificationFailureReason: string | null;
    step: VendorIdentityStep;
  }> {
    const load = () =>
      prisma.vendor.findUnique({
        where: { userId },
        select: { ...IDENTITY_SELECT, verifiedAt: true, verificationFailureReason: true },
      });
    let vendor = await load();

    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    try {
      const { session } = await this.syncVendorFromStripe(vendor);
      if (session) vendor = (await load()) ?? vendor;
    } catch (error) {
      // Stripe being unreachable must not break the screen; show what we hold.
      logger.warn("Stripe Identity status read failed", { vendorId: vendor.id, error: String(error) });
    }

    return {
      verificationStatus: vendor.verificationStatus,
      stripeVerificationSessionId: vendor.stripeVerificationSessionId,
      verifiedAt: vendor.verifiedAt,
      verificationFailureReason: vendor.verificationFailureReason,
      step: deriveIdentityStep(vendor),
    };
  },
};
