import {
  NotificationType,
  PayoutRequestStatus,
  Prisma,
  WalletTransactionType,
  type PayoutRequest,
} from "@prisma/client";

import { stripe } from "../../lib/stripe";
import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { calculateWithdrawalFee } from "../../shared/pricing";
import { notificationsService } from "../notifications/notifications.service";
import { eventsService } from "../events/events.service";
import { moneyText } from "../growth/seller-discounts";
import { resolveVendorWithdrawalFeeBps } from "../subscriptions/subscription-plan-utils";
import { AppError } from "../../shared/errors/app-error";
import { emailTemplates } from "../../lib/email-templates";
import { enqueueEmail } from "../../lib/email-queue";
import type {
  CreatePayoutRequestInput,
  ListPayoutRequestsQuery,
  RejectPayoutRequestInput,
} from "./payouts.types";

// Permissive on purpose — also used by listOwn/listOwnWithDetails (a
// suspended vendor must still be able to see their own payout history).
// createRequest uses getVendorForWrite below instead.
async function getVendorForUser(userId: string): Promise<{ id: string }> {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
  if (!vendor) throw new AppError("Vendor profile required", 403);
  return vendor;
}

async function putPayoutOnHold(payoutRequestId: string, holdReason: string): Promise<PayoutRequest> {
  return prisma.$transaction(async (tx) => {
    const held = await tx.payoutRequest.update({
      where: { id: payoutRequestId },
      data: { status: PayoutRequestStatus.ON_HOLD, holdReason },
    });
    await eventsService.enqueueTransactional(tx, {
      name: "payout_action_required",
      actorType: "system",
      entityType: "PayoutRequest",
      entityId: held.id,
      source: "stripe_connect_payout",
      payload: { payoutRequestId: held.id },
    }, { dedupeKey: `payout_action_required:${held.id}` });
    return held;
  });
}

async function enqueuePayoutConfirmed(tx: Prisma.TransactionClient, payout: PayoutRequest, adminId: string): Promise<void> {
  await eventsService.enqueueTransactional(tx, {
    name: "payout_confirmed",
    actorType: "admin",
    actorId: adminId,
    entityType: "PayoutRequest",
    entityId: payout.id,
    source: "payout_provider_confirmation",
    payload: { payoutRequestId: payout.id },
  }, { dedupeKey: `payout_confirmed:${payout.id}` });
}

// Acceptance audit fix: a suspended vendor must not be able to request a
// new payout — same 404-as-not-found convention used elsewhere for a
// suspended vendor's own write attempts.
//
// Policy (19 Oct 2026, explicit owner decision): a vendor may publish and
// sell live without identity verification — verification is required only
// here, at withdrawal time. Unlike publishing (products.service.ts), this
// IS the gate, so it throws a real, named error rather than the generic
// 404-as-not-found used for suspension.
async function getVendorForWrite(userId: string): Promise<{ id: string }> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: { id: true, isSuspended: true, verificationStatus: true, isTest: true },
  });
  if (!vendor || vendor.isSuspended) throw new AppError("Vendor profile not found", 404);
  // Demo earnings come from wallet credit nobody paid for: never withdrawable.
  if (vendor.isTest) throw new AppError("Demo accounts can't withdraw earnings.", 403, null, "DEMO_NO_PAYOUT");
  if (vendor.verificationStatus !== "VERIFIED") {
    throw new AppError(
      "Identity verification is required before requesting a payout.",
      403,
      null,
      "VENDOR_NOT_VERIFIED",
    );
  }
  return vendor;
}

async function getVendorUserId(vendorId: string): Promise<string | null> {
  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { userId: true } });
  return vendor?.userId ?? null;
}

/** Fires only once a payout is genuinely PAID — shared by the Stripe and manual paths so both notify identically. */
async function sendPayoutPaidNotificationAndReceipt(payout: PayoutRequest): Promise<void> {
  const vendorUserId = await getVendorUserId(payout.vendorId);
  if (vendorUserId && process.env.R26_PAYOUT_CONFIRMED_ENABLED !== "true") {
    await notificationsService.enqueue({
      userId: vendorUserId,
      type: NotificationType.PAYOUT_PAID,
      title: "Payout paid",
      body: `Your payout of ${moneyText(payout.netAmount ?? payout.amount, payout.currency)} has been paid.`,
      // NAV-04 fix: data.type is what the frontend's notification tap-router
      // matches on — this payload previously had no type at all, so tapping
      // did nothing regardless of what the frontend supported.
      data: { type: "payout_paid", payoutRequestId: payout.id },
    });
  }

  try {
    const vendorRecord = await prisma.vendor.findUnique({
      where: { id: payout.vendorId },
      select: { storeName: true, user: { select: { email: true, name: true } } },
    });
    if (vendorRecord?.user?.email) {
      const netAmount = payout.netAmount ?? payout.amount;
      const feeAmount = payout.withdrawalFeeAmount ?? (payout.amount - netAmount);
      const template = {
        subject: `Payout completed — ${(netAmount / 100).toFixed(2)} ${payout.currency}`,
        html: `<p>Hi ${vendorRecord.user.name ?? vendorRecord.storeName},</p>
<p>Your payout of <strong>${(netAmount / 100).toFixed(2)} ${payout.currency}</strong> has been completed.</p>
<p><strong>Details:</strong><br/>
Gross amount: ${(payout.amount / 100).toFixed(2)} ${payout.currency}<br/>
Fee: ${(feeAmount / 100).toFixed(2)} ${payout.currency}<br/>
Net amount: ${(netAmount / 100).toFixed(2)} ${payout.currency}</p>
<p>You can view your payout history in your Eki vendor dashboard.</p>`,
      };
      await enqueueEmail({ to: vendorRecord.user.email, subject: template.subject, html: template.html });
    }
  } catch (emailError) {
    logger.error("Failed to send payout completed email", {
      payoutId: payout.id,
      errorMessage: emailError instanceof Error ? emailError.message : String(emailError),
    });
  }
}

export const payoutsService = {
  /**
   * Create payout request with atomic balance check.
   * Uses a transaction to prevent concurrent requests from overdrawing.
   */
  async createRequest(userId: string, input: CreatePayoutRequestInput): Promise<PayoutRequest> {
    const vendor = await getVendorForWrite(userId);

    const payoutMethod = await prisma.payoutMethod.findUnique({ where: { id: input.payoutMethodId } });
    if (!payoutMethod || payoutMethod.vendorId !== vendor.id) {
      throw new AppError("Payout method not found", 404);
    }

    // Atomic: check balance and create request in one transaction
    const created = await prisma.$transaction(async (tx) => {
      // One request at a time per wallet, so a double tap can't ask for the same money twice.
      await tx.$queryRaw`SELECT "id" FROM "Wallet" WHERE "vendorId" = ${vendor.id} FOR UPDATE`;
      const wallet = await tx.wallet.findUnique({ where: { vendorId: vendor.id } });
      if (!wallet) throw new AppError("Vendor wallet not found", 404);
      if (input.amount > wallet.availableBalance) {
        throw new AppError("Insufficient available balance", 400);
      }
      // Money leaves the wallet only when a payout is sent, so what is already asked for still counts here.
      const waiting = await tx.payoutRequest.aggregate({
        where: { vendorId: vendor.id, status: { in: [PayoutRequestStatus.PENDING, PayoutRequestStatus.APPROVED] } },
        _sum: { amount: true },
      });
      const asked = waiting._sum.amount ?? 0;
      if (input.amount + asked > wallet.availableBalance) {
        const left = Math.max(0, wallet.availableBalance - asked);
        throw new AppError(
          `You already asked to withdraw ${moneyText(asked, wallet.currency)}. ${left > 0 ? `You can ask for up to ${moneyText(left, wallet.currency)} more.` : "Wait for that payout before asking again."}`,
          409,
          { askedInCents: asked, leftInCents: left },
          "PAYOUT_ALREADY_ASKED",
        );
      }
      const withdrawalFeeBps = await resolveVendorWithdrawalFeeBps(vendor.id, tx);
      const withdrawalFeeAmount = calculateWithdrawalFee(input.amount, withdrawalFeeBps);
      const netAmount = Math.max(0, input.amount - withdrawalFeeAmount);

      return tx.payoutRequest.create({
        data: {
          vendorId: vendor.id,
          payoutMethodId: payoutMethod.id,
          amount: input.amount,
          withdrawalFeeAmount,
          withdrawalFeeBps,
          netAmount,
          currency: wallet.currency,
          status: PayoutRequestStatus.PENDING,
          notes: input.notes,
        },
      });
    });

    await notificationsService.enqueue({
      userId,
      type: NotificationType.PAYOUT_REQUESTED,
      title: "Payout requested",
      body: `Your payout of ${moneyText(created.netAmount ?? created.amount, created.currency)}, after the withdrawal fee, is being checked.`,
      // NAV-04 fix — see PAYOUT_PAID above for context.
      data: { type: "payout_requested", payoutRequestId: created.id, amount: created.amount, netAmount: created.netAmount, currency: created.currency },
    });

    return created;
  },

  async listOwn(userId: string): Promise<PayoutRequest[]> {
    const vendor = await getVendorForUser(userId);
    return prisma.payoutRequest.findMany({
      where: { vendorId: vendor.id },
      orderBy: CURSOR_ORDER_BY,
    });
  },

  async adminList(query: ListPayoutRequestsQuery): Promise<any[]> {
    const items = await prisma.payoutRequest.findMany({
      where: query.status ? { status: query.status } : {},
      include: { vendor: { select: { id: true, storeName: true, userId: true } }, payoutMethod: { select: { id: true, type: true, label: true, details: true } } },
      orderBy: CURSOR_ORDER_BY,
    });
    // The list says how each payout is sent (Stripe sends itself). Account numbers stay out of
    // it: they are read one request at a time, when someone is about to pay it.
    return items.map((item) => {
      const details = (item.payoutMethod.details ?? {}) as Record<string, unknown>;
      return { ...item, payoutMethod: { ...item.payoutMethod, details: { provider: details.provider ?? null } } };
    });
  },

  async adminGet(id: string): Promise<any> {
    const item = await prisma.payoutRequest.findUnique({
      where: { id },
      include: {
        vendor: { select: { id: true, storeName: true, userId: true, contactEmail: true, country: true, stripeAccountId: true } },
        payoutMethod: true,
        walletTransactions: true,
      },
    });
    if (!item) throw new AppError("Payout request not found", 404);
    return item;
  },

  /**
   * Approve: conditional update (only if PENDING).
   */
  async adminApprove(adminId: string, payoutRequestId: string): Promise<PayoutRequest> {
    const result = await prisma.payoutRequest.updateMany({
      where: { id: payoutRequestId, status: PayoutRequestStatus.PENDING },
      data: { status: PayoutRequestStatus.APPROVED, approvedById: adminId, approvedAt: new Date() },
    });

    if (result.count === 0) {
      const current = await prisma.payoutRequest.findUnique({ where: { id: payoutRequestId } });
      if (!current) throw new AppError("Payout request not found", 404);
      if (current.status === PayoutRequestStatus.APPROVED) throw new AppError("Already approved", 409);
      throw new AppError(`Cannot approve payout in status ${current.status}`, 409);
    }

    const payout = await prisma.payoutRequest.findUniqueOrThrow({ where: { id: payoutRequestId } });

    const vendorUserId = await getVendorUserId(payout.vendorId);
    if (vendorUserId) {
      await notificationsService.enqueue({
        userId: vendorUserId,
        type: NotificationType.PAYOUT_APPROVED,
        title: "Payout approved",
        body: `Your payout of ${moneyText(payout.netAmount ?? payout.amount, payout.currency)} has been approved.`,
        // NAV-04 fix — see PAYOUT_PAID above for context.
        data: { type: "payout_approved", payoutRequestId: payout.id },
      });
    }

    // ─── Send email receipt to vendor ─────────────────────────────────────
    try {
      const vendorRecord = await prisma.vendor.findUnique({
        where: { id: payout.vendorId },
        select: {
          storeName: true,
          user: { select: { email: true, name: true } },
        },
      });

      if (vendorRecord?.user?.email) {
        const netAmount = payout.netAmount ?? payout.amount;
        const feeAmount = payout.withdrawalFeeAmount ?? (payout.amount - netAmount);
        const template = emailTemplates.payoutApproved({
          name: vendorRecord.user.name ?? vendorRecord.storeName,
          storeName: vendorRecord.storeName,
          amount: payout.amount,
          netAmount,
          feeAmount,
          currency: payout.currency,
          payoutId: payout.id,
        });
        await enqueueEmail({
          to: vendorRecord.user.email,
          subject: template.subject,
          html: template.html,
        });
      }
    } catch (emailError) {
      // Email failure must not break the payout approval flow
      logger.error("Failed to send payout receipt email", {
        payoutId: payout.id,
        vendorId: payout.vendorId,
        errorMessage: emailError instanceof Error ? emailError.message : String(emailError),
      });
    }

    return payout;
  },

  /**
   * 21 Oct 2026: a Stripe auto-transfer that fails (decline, account
   * disconnected, timeout) lands ON_HOLD with its wallet debit already
   * applied (adminMarkPaid's isFirstAttempt gate) — ON_HOLD was previously
   * not a rejectable status at all, so a payout stuck there (e.g. the
   * vendor's Stripe account is permanently broken) had no recovery path:
   * the money stayed debited from availableBalance forever with no way to
   * get it back so the vendor could be paid a different way. Now ON_HOLD
   * can be rejected too, reversing that debit back to availableBalance so
   * the admin can switch the vendor to a manual payout method and the
   * vendor can request again. PENDING and APPROVED were never debited, so
   * rejecting them moves no money: an approved payout whose balance has since
   * been refunded away would otherwise be stuck.
   * PROCESSING is deliberately excluded — that means a transfer attempt
   * may be genuinely in flight; retry adminMarkPaid first, it's idempotent.
   */
  async adminReject(adminId: string, payoutRequestId: string, input: RejectPayoutRequestInput): Promise<PayoutRequest> {
    const before = await prisma.payoutRequest.findUnique({ where: { id: payoutRequestId } });
    if (!before) throw new AppError("Payout request not found", 404);

    const result = await prisma.payoutRequest.updateMany({
      where: { id: payoutRequestId, status: before.status, AND: { status: { in: [PayoutRequestStatus.PENDING, PayoutRequestStatus.APPROVED, PayoutRequestStatus.ON_HOLD] } } },
      data: { status: PayoutRequestStatus.REJECTED, approvedById: adminId, approvedAt: new Date(), rejectionReason: input.reason ?? null },
    });

    if (result.count === 0) {
      const current = await prisma.payoutRequest.findUniqueOrThrow({ where: { id: payoutRequestId } });
      throw new AppError(`Cannot reject payout in status ${current.status}`, 409);
    }

    if (before.status === PayoutRequestStatus.ON_HOLD) {
      await prisma.$transaction(async (tx) => {
        const wallet = await tx.wallet.findUniqueOrThrow({ where: { vendorId: before.vendorId } });
        await tx.wallet.update({ where: { id: wallet.id }, data: { availableBalance: { increment: before.amount } } });
        await tx.walletTransaction.create({
          data: {
            walletId: wallet.id, vendorId: before.vendorId, payoutRequestId: before.id,
            type: WalletTransactionType.ADJUSTMENT_CREDIT, amount: before.amount, currency: before.currency,
            description: `Payout request ${before.id} rejected from ON_HOLD — reversing its held debit`,
          },
        });
      });
      logger.info("Rejected ON_HOLD payout — wallet debit reversed", { payoutId: before.id, vendorId: before.vendorId, amount: before.amount });
    }

    const payout = await prisma.payoutRequest.findUniqueOrThrow({ where: { id: payoutRequestId } });

    const vendorUserId = await getVendorUserId(payout.vendorId);
    if (vendorUserId) {
      await notificationsService.enqueue({
        userId: vendorUserId,
        type: NotificationType.PAYOUT_REJECTED,
        title: "Payout rejected",
        body: payout.rejectionReason ? `Your payout was rejected: ${payout.rejectionReason}` : "Your payout has been rejected.",
        // NAV-04 fix — see PAYOUT_PAID above for context.
        data: { type: "payout_rejected", payoutRequestId: payout.id },
      });
    }

    return payout;
  },

  /**
   * Mark payout as paid.
   *
   * P0 fix (2026-09): status must never read PAID before the real transfer
   * has actually succeeded. Previously the DB transition to PAID, the wallet
   * balance decrement, and the ledger entry all committed BEFORE the Stripe
   * Connect transfer was even attempted — a thrown/failed transfer left the
   * request permanently recorded as "paid" (and told the vendor so) with no
   * real money movement and no recovery path.
   *
   * Only the Stripe-auto-transfer path is money-provider-ambiguous, so only
   * that path changes shape. Manual payout methods (bank/PayPal, where the
   * admin performs the transfer themselves outside Stripe and supplies
   * transferProof as evidence) keep their original, correct behavior — the
   * admin's own confirmation IS the provider confirmation for those; there is
   * no external API call on that path to fail ambiguously.
   *
   * For Stripe: APPROVED (first attempt) or ON_HOLD/PROCESSING (retry after
   * a prior failure or an interrupted attempt) → PROCESSING → real Stripe
   * transfer, with a deterministic idempotency key so a retry can never
   * create a duplicate transfer → PAID only once Stripe confirms, storing
   * the real transferId. Any thrown error (decline, timeout, network) moves
   * to ON_HOLD with the reason preserved — never assumed failed, never
   * assumed paid; safe to retry by calling this again, which replays the
   * same idempotency key.
   *
   * The wallet debit + ledger entry are posted exactly once, at the first
   * APPROVED → PROCESSING transition (atomic, balance-gated) — a retry from
   * ON_HOLD/PROCESSING must never re-debit.
   */
  async adminMarkPaid(adminId: string, payoutRequestId: string, transferProof?: string): Promise<PayoutRequest> {
    const existing = await prisma.payoutRequest.findUnique({ where: { id: payoutRequestId } });
    if (!existing) throw new AppError("Payout request not found", 404);
    if (existing.status === PayoutRequestStatus.PAID) return existing; // idempotent no-op — matches releaseSupplierPayment's pattern.

    const method = await prisma.payoutMethod.findUnique({ where: { id: existing.payoutMethodId } });
    const methodDetails = (method?.details ?? {}) as Record<string, unknown>;
    const isStripe = (method?.type ?? "OTHER") === "OTHER" && methodDetails.provider === "stripe";
    const isPaypal = (method?.type ?? "OTHER") === "OTHER" && methodDetails.provider === "paypal";

    if (!isStripe) {
      // ─── Manual payout methods — unchanged behavior ──────────────────────
      // No provider call of ours can fail ambiguously here; the admin's own
      // transferProof is the confirmation. Only APPROVED can start this path.
      try {
        const payout = await prisma.$transaction(async (tx) => {
          const notesParts: string[] = [];
          if (transferProof) notesParts.push(`Transfer proof: ${transferProof}`);
          const transitionResult = await tx.payoutRequest.updateMany({
            where: { id: payoutRequestId, status: PayoutRequestStatus.APPROVED },
            data: {
              status: PayoutRequestStatus.PAID,
              paidById: adminId,
              paidAt: new Date(),
              notes: notesParts.length > 0 ? notesParts.join("; ") : undefined,
            },
          });
          if (transitionResult.count === 0) {
            const current = await tx.payoutRequest.findUniqueOrThrow({ where: { id: payoutRequestId } });
            if (current.status === PayoutRequestStatus.PAID) throw new AppError("Payout already marked paid", 409);
            throw new AppError(`Payout must be approved before being marked paid (currently ${current.status})`, 400);
          }
          const payoutRecord = await tx.payoutRequest.findUniqueOrThrow({ where: { id: payoutRequestId } });
          await enqueuePayoutConfirmed(tx, payoutRecord, adminId);
          const walletUpdate = await tx.wallet.updateMany({
            where: { vendorId: payoutRecord.vendorId, availableBalance: { gte: payoutRecord.amount } },
            data: { availableBalance: { decrement: payoutRecord.amount } },
          });
          if (walletUpdate.count === 0) throw new AppError("Insufficient available balance", 400);
          const wallet = await tx.wallet.findUniqueOrThrow({ where: { vendorId: payoutRecord.vendorId } });
          await tx.walletTransaction.create({
            data: {
              walletId: wallet.id,
              vendorId: payoutRecord.vendorId,
              payoutRequestId: payoutRecord.id,
              type: WalletTransactionType.PAYOUT_DEBIT,
              amount: payoutRecord.amount,
              currency: payoutRecord.currency,
              description: `Payout paid: ${payoutRecord.id}`,
            },
          });
          return payoutRecord;
        });
        if (isPaypal) logger.info("PayPal payout marked paid — manual processing performed by admin", { payoutId: payout.id, vendorId: payout.vendorId });
        await sendPayoutPaidNotificationAndReceipt(payout);
        return payout;
      } catch (error) {
        if ((error as any)?.code === "P2002") throw new AppError("Payout already processed", 409);
        throw error;
      }
    }

    // ─── Stripe Connect auto-transfer path ─────────────────────────────────
    const startableStatuses: PayoutRequestStatus[] = [PayoutRequestStatus.APPROVED, PayoutRequestStatus.ON_HOLD, PayoutRequestStatus.PROCESSING];
    if (!startableStatuses.includes(existing.status)) {
      throw new AppError(`Payout must be approved (or on hold/processing) before being marked paid — currently ${existing.status}`, 400);
    }
    const isFirstAttempt = existing.status === PayoutRequestStatus.APPROVED;

    let processing: PayoutRequest;
    try {
      processing = await prisma.$transaction(async (tx) => {
        const transitionResult = await tx.payoutRequest.updateMany({
          where: { id: payoutRequestId, status: existing.status },
          data: { status: PayoutRequestStatus.PROCESSING, paidById: adminId },
        });
        if (transitionResult.count === 0) {
          const current = await tx.payoutRequest.findUniqueOrThrow({ where: { id: payoutRequestId } });
          throw new AppError(`Payout is no longer in a startable state (now ${current.status})`, 409);
        }
        const payoutRecord = await tx.payoutRequest.findUniqueOrThrow({ where: { id: payoutRequestId } });

        if (isFirstAttempt) {
          // Hard balance gate — only ever applied once, on the real first attempt.
          const walletUpdate = await tx.wallet.updateMany({
            where: { vendorId: payoutRecord.vendorId, availableBalance: { gte: payoutRecord.amount } },
            data: { availableBalance: { decrement: payoutRecord.amount } },
          });
          if (walletUpdate.count === 0) throw new AppError("Insufficient available balance", 400);
          const wallet = await tx.wallet.findUniqueOrThrow({ where: { vendorId: payoutRecord.vendorId } });
          await tx.walletTransaction.create({
            data: {
              walletId: wallet.id,
              vendorId: payoutRecord.vendorId,
              payoutRequestId: payoutRecord.id,
              type: WalletTransactionType.PAYOUT_DEBIT,
              amount: payoutRecord.amount,
              currency: payoutRecord.currency,
              description: `Payout paid: ${payoutRecord.id}`,
            },
          });
        }
        return payoutRecord;
      });
    } catch (error) {
      if ((error as any)?.code === "P2002") throw new AppError("Payout already processed", 409);
      throw error;
    }

    const vendor = await prisma.vendor.findUnique({
      where: { id: processing.vendorId },
      select: { stripeAccountId: true, stripePayoutsEnabled: true },
    });
    if (!vendor?.stripeAccountId || !vendor?.stripePayoutsEnabled) {
      const held = await putPayoutOnHold(payoutRequestId, "Vendor's Stripe Connect account is not connected or not enabled for payouts.");
      logger.warn("Stripe Connect: vendor not eligible for auto-transfer — held for manual review", { payoutId: processing.id, vendorId: processing.vendorId });
      return held;
    }

    let transferId: string;
    try {
      const netAmount = processing.netAmount ?? processing.amount;
      const transfer = await stripe.transfers.create(
        {
          amount: netAmount,
          currency: processing.currency.toLowerCase(),
          destination: vendor.stripeAccountId,
          description: `Payout ${processing.id}`,
        },
        // Deterministic per payout request — a retry after a timeout/crash
        // (including one where the DB write below never happened) safely
        // replays this exact key: Stripe returns the original transfer
        // instead of creating a second, real duplicate.
        { idempotencyKey: `payout-transfer:${processing.id}` },
      );
      transferId = transfer.id;
    } catch (stripeError) {
      // Timeout, decline, or any other error — never assume success, never
      // assume the transfer definitely didn't happen either. ON_HOLD is
      // safe to retry: retrying replays the same idempotency key above.
      const message = stripeError instanceof Error ? stripeError.message : String(stripeError);
      const held = await putPayoutOnHold(payoutRequestId, `Transfer failed or could not be confirmed: ${message}`);
      logger.error("Stripe Connect auto-transfer failed — held for retry", { payoutId: processing.id, vendorId: processing.vendorId, error: message });
      return held;
    }

    const paid = await prisma.$transaction(async (tx) => {
      const payout = await tx.payoutRequest.update({
        where: { id: payoutRequestId },
        data: { status: PayoutRequestStatus.PAID, paidAt: new Date(), stripeTransferId: transferId, holdReason: null },
      });
      await enqueuePayoutConfirmed(tx, payout, adminId);
      return payout;
    });
    logger.info("Stripe Connect auto-transfer completed", { payoutId: paid.id, vendorId: paid.vendorId, stripeTransferId: transferId });

    await sendPayoutPaidNotificationAndReceipt(paid);
    return paid;
  },

  /**
   * Vendor: get payout request history with pagination.
   */
  async listOwnWithDetails(userId: string): Promise<any[]> {
    const vendor = await getVendorForUser(userId);
    const items = await prisma.payoutRequest.findMany({
      where: { vendorId: vendor.id },
      include: {
        payoutMethod: { select: { id: true, type: true, label: true } },
        walletTransactions: {
          select: { id: true, type: true, amount: true, createdAt: true },
        },
      },
      orderBy: CURSOR_ORDER_BY,
    });
    return items;
  },
};
