import { prisma } from "../../lib/prisma";
import { eventsService, EVENT_NAMES } from "../events/events.service";
import { logger } from "../../lib/logger";
import { AppError } from "../../shared/errors/app-error";
import { releaseVendorEarnings } from "../../shared/utils/wallet-release";
import { notificationsService } from "../notifications/notifications.service";
import { computeDeadlineState, defaultRespondByAt, parseDisputeType } from "../disputes/dispute-v2.service";
import { executeOrderRefund } from "../admin/admin-refunds.controller";

export interface ResolveDisputeInput {
  resolution: "vendor" | "buyer" | "partial";
  note: string;
  refundAmount?: number;
  fraudulent?: boolean;
}

/**
 * True when this dispute's own refund went out through the African payment company but the dispute wasn't closed,
 * for example because the company answered late. Resolving it again must not send the money twice.
 */
async function refundAlreadySent(disputeId: string, orderId: string, input: ResolveDisputeInput): Promise<boolean> {
  const mark = `dispute_resolution:${disputeId}:`;
  const earlier = await prisma.refund.findFirst({
    where: { orderId, provider: { in: ["paystack", "nomba"] }, reason: { startsWith: mark }, status: { in: ["REQUESTED", "PROCESSING", "COMPLETED"] } },
    orderBy: { createdAt: "desc" },
  });
  if (!earlier) return false;
  if (earlier.status !== "COMPLETED") throw new AppError("A refund for this dispute has no answer yet. Record what happened in Refunds first.", 409, undefined, "REFUND_UNCLEAR");
  const sent = `${(earlier.amountMinor / 100).toFixed(2)} ${earlier.currency.toUpperCase()}`;
  if (input.resolution === "vendor") throw new AppError(`${sent} was already sent back to the buyer for this dispute, so it can't be resolved for the seller.`, 409);
  if (input.resolution === "partial" && input.refundAmount !== earlier.amountMinor) throw new AppError(`${sent} was already sent back to the buyer for this dispute. Resolve it with that amount.`, 409);
  // A part was sent and the buyer now gets everything: the rest still has to go.
  return earlier.reason === `${mark}${input.resolution}`;
}

export const disputeService = {
  /**
   * Buyer opens a dispute on a DISPATCHED escrow order.
   * Freezes the auto-release clock.
   */
  async openDispute(buyerId: string, orderId: string, reason: string, extra: { type?: unknown; claim?: unknown } = {}): Promise<{ disputeId: string }> {
    const disputeType = parseDisputeType(extra.type);
    const claim = typeof extra.claim === "string" && extra.claim.trim() ? extra.claim.trim().slice(0, 4000) : null;
    if (!reason || reason.trim().length < 5) {
      throw new AppError("Please provide a reason (at least 5 characters)", 400);
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, buyerId: true, vendorId: true, status: true, escrowType: true, orderNumber: true },
    });

    if (!order) throw new AppError("Order not found", 404);
    if (order.buyerId !== buyerId) throw new AppError("Forbidden", 403);

    const isEscrow = order.escrowType === "DOMESTIC_AFRICA";

    // For escrow: only allow DISPATCHED orders that haven't had OTP confirmed
    // For non-escrow: allow DISPATCHED, IN_TRANSIT, DELIVERED orders
    const allowedStatuses = isEscrow ? ["DISPATCHED", "IN_TRANSIT"] : ["DISPATCHED", "IN_TRANSIT", "DELIVERED"];
    if (!allowedStatuses.includes(order.status)) {
      throw new AppError(isEscrow ? "Can only dispute orders that have been dispatched" : "Can only report issues for active orders", 400);
    }

    // Escrow-only: Check if OTP was already confirmed
    if (isEscrow) {
      const otp = await prisma.deliveryOtp.findUnique({ where: { orderId } });
      if (otp?.confirmedAt) {
        throw new AppError("Cannot dispute — delivery was already confirmed with the OTP code. Transaction is final.", 400);
      }
    }

    // Check for existing dispute
    const existing = await prisma.dispute.findUnique({ where: { orderId } });
    if (existing) throw new AppError("A dispute already exists for this order", 409);

    const dispute = await prisma.$transaction(async (tx) => {
      // Create dispute
      const d = await tx.dispute.create({
        data: {
          orderId,
          buyerId,
          vendorId: order.vendorId ?? "",
          reason: reason.trim(),
          type: disputeType,
          claim,
          respondByAt: defaultRespondByAt(),
          status: "OPEN",
        },
      });

      // Mark order as DISPUTED
      await tx.order.update({
        where: { id: orderId },
        data: { status: "DISPUTED", disputedAt: new Date() },
      });

      return d;
    });

    // The create is guarded by the unique orderId + existing-dispute check, so this runs once per dispute.
    eventsService.emit({
      name: EVENT_NAMES.dispute_opened, actorType: "user", actorId: buyerId, entityType: "Dispute", entityId: dispute.id,
      secondaryEntities: { orderId, vendorId: order.vendorId }, source: "api",
      payload: { eventKey: `dispute_opened:${dispute.id}`, type: disputeType, escrow: isEscrow },
    });

    // Notify vendor
    if (order.vendorId) {
      const vendor = await prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { userId: true } });
      if (vendor) {
        await notificationsService.enqueue({
          userId: vendor.userId,
          type: "ORDER_PAID",
          title: isEscrow ? "Dispute Opened ⚠️" : "Issue Reported ⚠️",
          // PAY-03 fix: "escrow" is never used in user-facing copy — the app
          // consistently calls this "payment protection" (see order-status
          // screens: order-confirmation.tsx, orders.tsx, track-order.tsx).
          body: isEscrow
            ? `A buyer has raised a dispute for order ${order.orderNumber}. The vendor is not paid until this is resolved.`
            : `A buyer has reported an issue for order ${order.orderNumber}. Please review and respond.`,
          data: { orderId, disputeId: dispute.id },
        });
      }
    }

    logger.info(isEscrow ? "Escrow dispute opened" : "Support issue opened", { orderId, disputeId: dispute.id, buyerId });
    return { disputeId: dispute.id };
  },

  /**
   * Admin lists all disputes (with optional status filter).
   */
  async listDisputes(query: { status?: string; q?: string; vendorId?: string; limit: number; cursor?: string }) {
    const where: Record<string, unknown> = {};
    if (query.status) where.status = query.status;
    if (query.vendorId) where.vendorId = query.vendorId;
    if (query.q) {
      where.OR = [
        { reason: { contains: query.q, mode: "insensitive" } },
        { order: { orderNumber: { contains: query.q, mode: "insensitive" } } },
        { id: query.q },
      ];
    }
    const [items, total] = await Promise.all([
      prisma.dispute.findMany({
        where: where as never,
        orderBy: { createdAt: "desc" },
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        include: {
          order: { select: { orderNumber: true, totalAmount: true, currency: true, vendorEarnings: true } },
        },
      }),
      prisma.dispute.count({ where: where as never }),
    ]);

    let nextCursor: string | null = null;
    if (items.length > query.limit) {
      const next = items.pop();
      nextCursor = next?.id ?? null;
    }

    // Human names first (Handbook 2.1 L134): resolve buyer + store names in two batched lookups.
    const buyerIds = [...new Set(items.map((d) => d.buyerId))];
    const vendorIds = [...new Set(items.map((d) => d.vendorId))];
    const [buyers, vendors] = await Promise.all([
      prisma.user.findMany({ where: { id: { in: buyerIds } }, select: { id: true, name: true, email: true } }),
      prisma.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, storeName: true } }),
    ]);
    const buyerById = new Map(buyers.map((u) => [u.id, u]));
    const vendorById = new Map(vendors.map((v) => [v.id, v.storeName]));

    return {
      items: items.map((d) => ({
        ...d,
        // Overdue is computed state (handbook has no proactive-processing requirement): lets the queue sort/flag it.
        deadline: computeDeadlineState(d),
        buyerName: buyerById.get(d.buyerId)?.name ?? null,
        buyerEmail: buyerById.get(d.buyerId)?.email ?? null,
        vendorName: vendorById.get(d.vendorId) ?? null,
      })),
      nextCursor,
      total,
    };
  },

  /**
   * Admin gets dispute detail.
   */
  async getDispute(disputeId: string) {
    const dispute = await prisma.dispute.findUnique({
      where: { id: disputeId },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            totalAmount: true,
            vendorEarnings: true,
            currency: true,
            buyerId: true,
            vendorId: true,
            deliveryAddress: true,
            createdAt: true,
            items: { select: { productTitle: true, quantity: true, totalAmount: true } },
          },
        },
      },
    });
    if (!dispute) throw new AppError("Dispute not found", 404);
    const [buyer, vendor] = await Promise.all([
      prisma.user.findUnique({ where: { id: dispute.buyerId }, select: { id: true, name: true, email: true } }),
      prisma.vendor.findUnique({ where: { id: dispute.vendorId }, select: { id: true, storeName: true, userId: true } }),
    ]);
    return { ...dispute, buyer, vendor };
  },

  /**
   * Admin resolves a dispute.
   * - "vendor" → release payment to vendor
   * - "buyer" → full refund to buyer
   * - "partial" → partial refund + partial release
   */
  async resolveDispute(disputeId: string, adminId: string, input: ResolveDisputeInput): Promise<{ status: string }> {
    const dispute = await prisma.dispute.findUnique({
      where: { id: disputeId },
      include: {
        order: {
          select: {
            id: true,
            buyerId: true,
            vendorId: true,
            totalAmount: true,
            vendorEarnings: true,
            currency: true,
            orderNumber: true,
          },
        },
      },
    });

    if (!dispute) throw new AppError("Dispute not found", 404);
    if (dispute.status !== "OPEN") throw new AppError("Dispute is already resolved", 409);

    let resolvedStatus: "RESOLVED_VENDOR" | "RESOLVED_BUYER" | "RESOLVED_PARTIAL";

    // Any resolution that owes the buyer money must actually move that money
    // BEFORE the dispute/order are marked resolved. Previously the DB
    // transaction below committed status: REFUNDED first, then attempted the
    // real Paystack refund afterward with only a log line on failure — a
    // dispute could show "resolved, buyer refunded" while no refund had
    // happened (provider error), with no way to retry (re-resolving an
    // already-resolved dispute correctly 409s). Same shape as the four-eyes
    // approval execution-ordering bug fixed earlier: execute the real
    // side-effect first, only commit the terminal state on success.
    const needsRefund = input.resolution === "buyer" || (input.resolution === "partial" && !!input.refundAmount);
    const alreadySent = await refundAlreadySent(disputeId, dispute.orderId, input);
    if (needsRefund && !alreadySent) {
      // Acceptance audit fix (Defect E): this used to call
      // paystack.refundTransaction() directly against the order's
      // PaystackTransaction reference — a Stripe-paid order has none, so
      // resolving any dispute in the buyer's favour was structurally
      // impossible for a Stripe order (always hit the "no payment
      // reference found" guard below). executeOrderRefund() already
      // branches on the order's actual payment provider (Stripe or
      // Paystack via the same idempotency-keyed, audited call the admin
      // refund flow uses) — reuse it instead of duplicating
      // provider-specific refund logic here.
      const amount = input.resolution === "buyer" ? undefined : input.refundAmount;
      try {
        // allowDisputedOrder: true — this order is DISPUTED precisely
        // because dispute.service.ts's own openDispute() set it that way;
        // resolving that same dispute is the one legitimate case allowed
        // to refund a DISPUTED order (see executeOrderRefund's guard).
        await executeOrderRefund(dispute.orderId, adminId, amount, `dispute_resolution:${disputeId}:${input.resolution}`, "REFUNDED", true);
        logger.info("Dispute refund issued", { disputeId, orderId: dispute.orderId, amount });
      } catch (err) {
        const message = err instanceof AppError ? err.message : String(err);
        const statusCode = err instanceof AppError ? err.statusCode : 502;
        logger.error("Dispute refund failed — dispute left OPEN for retry", { disputeId, error: message });
        // Without a clear answer the money may be on its way, so never invite another try.
        const unclear = err instanceof AppError && err.code === "REFUND_UNCLEAR";
        const next = unclear ? "The dispute stays open. Once the answer is recorded, resolve it again." : "The dispute was not resolved — you can retry.";
        throw new AppError(`Refund failed: ${message} ${next}`, statusCode, undefined, err instanceof AppError ? err.code : undefined);
      }
    }

    await prisma.$transaction(async (tx) => {
      if (input.resolution === "vendor") {
        resolvedStatus = "RESOLVED_VENDOR";

        // Release to vendor — mark order COMPLETED
        await tx.order.update({
          where: { id: dispute.orderId },
          data: { status: "COMPLETED", deliveredAt: new Date() },
        });
      } else if (input.resolution === "buyer") {
        resolvedStatus = "RESOLVED_BUYER";

        // Full refund already issued above — mark order REFUNDED
        await tx.order.update({
          where: { id: dispute.orderId },
          data: { status: "REFUNDED" },
        });
      } else {
        resolvedStatus = "RESOLVED_PARTIAL";

        // Partial refund (if any) already issued above
        await tx.order.update({
          where: { id: dispute.orderId },
          data: { status: "COMPLETED", deliveredAt: new Date() },
        });
      }

      // Update dispute
      await tx.dispute.update({
        where: { id: disputeId },
        data: {
          status: resolvedStatus!,
          resolution: input.note,
          decisionReason: input.note,
          fraudulent: input.fraudulent ?? false,
          refundAmount: input.refundAmount ?? null,
          resolvedById: adminId,
          resolvedAt: new Date(),
        },
      });

      // Trust penalty if fraudulent
      if (input.fraudulent) {
        await tx.user.update({
          where: { id: dispute.buyerId },
          data: { trustScore: { decrement: 20 } },
        });
      }
    });

    // The transaction above only ran for a dispute that was OPEN when read; eventKey lets consumers dedupe a replay.
    eventsService.emit({
      name: EVENT_NAMES.dispute_resolved, actorType: "admin", actorId: adminId, entityType: "Dispute", entityId: disputeId,
      secondaryEntities: { orderId: dispute.orderId }, source: "admin_resolve",
      amountMinor: input.refundAmount ?? null, currency: dispute.order.currency,
      payload: { eventKey: `dispute_resolved:${disputeId}`, resolution: input.resolution, resultStatus: resolvedStatus!, fraudulent: input.fraudulent === true },
    });

    // If resolved in vendor's favour, release wallet earnings and initiate payout
    if (input.resolution === "vendor") {
      releaseVendorEarnings(dispute.orderId).catch((err) => {
        logger.error("Dispute wallet release failed", { disputeId, error: String(err) });
      });
      const { escrowService } = await import("./escrow.service.js");
      escrowService.initiateVendorPayout(dispute.orderId).catch((err) => {
        logger.error("Dispute vendor payout failed", { disputeId, error: String(err) });
      });
    }

    // Notify both parties
    await notificationsService.enqueue({
      userId: dispute.buyerId,
      type: "ORDER_PAID",
      title: "Dispute Resolved",
      body: `Your dispute for order ${dispute.order.orderNumber} has been resolved.`,
      data: { orderId: dispute.orderId, disputeId },
    });

    if (dispute.order.vendorId) {
      const vendor = await prisma.vendor.findUnique({ where: { id: dispute.order.vendorId }, select: { userId: true } });
      if (vendor) {
        await notificationsService.enqueue({
          userId: vendor.userId,
          type: "ORDER_PAID",
          title: "Dispute Resolved",
          body: `Dispute for order ${dispute.order.orderNumber} has been resolved.`,
          data: { orderId: dispute.orderId, disputeId },
        });
      }
    }

    logger.info("Dispute resolved", { disputeId, resolution: input.resolution, adminId });
    return { status: resolvedStatus! };
  },
};
