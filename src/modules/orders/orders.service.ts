import { eventsService, EVENT_NAMES } from "../events/events.service";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";
import type { NotificationType, Order, OrderStatus } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { AppError } from "../../shared/errors/app-error";
import { releaseVendorEarnings } from "../../shared/utils/wallet-release";
import { notificationsService } from "../notifications/notifications.service";
import { communicationService } from "../communications/communication.service";
import { returnStock } from "../products/kit-stock";
import { giftOfOrder, payerGift, sellerGift } from "../public-stores/gifts";
import { executeOrderRefund } from "../admin/admin-refunds.controller";
import { buyerHandoverOf, handoverOf } from "../home-cook/meal-handover";
import { handoverService } from "../home-cook/handover.service";
import { giftCardPaidOn } from "../gift-cards/gift-card-payment";
import { orderPaid, paidFor } from "./order-paid";
import { openChangeFor } from "../home-cook/kitchen-changes.service";
import type { ListBuyerOrdersQuery, ListVendorOrdersQuery } from "./orders.types";
import { VENDOR_STATUS_TRANSITIONS, BUYER_STATUS_TRANSITIONS } from "./orders.types";

const orderInclude = {
  items: {
    include: {
      product: {
        select: { id: true, title: true, images: true, currency: true, priceInCents: true },
      },
    },
  },
  payment: {
    select: {
      id: true,
      status: true,
      stripePaymentIntentId: true,
      provider: true,
      platformFeeAmount: true,
      vendorEarningsAmount: true,
      sellerPlanId: true,
      sellerPlanSlug: true,
      commissionTierId: true,
      commissionBps: true,
      withdrawalFeeBps: true,
    },
  },
  // Paid through a local company in Africa instead: who took it, and whether it arrived. Nothing private.
  paystackTransaction: { select: { provider: true, status: true } },
  deliveryZone: {
    select: { id: true, name: true, country: true },
  },
};

// ─── Notification helpers ────────────────────────────────────────────

const statusLabels: Record<string, string> = {
  CONFIRMED: "confirmed",
  PROCESSING: "being processed",
  DISPATCHED: "dispatched",
  IN_TRANSIT: "in transit",
  DELIVERED: "delivered",
  CANCELLED: "cancelled",
};

async function sendOrderStatusNotification(order: { id: string; buyerId: string; orderNumber: string }, newStatus: OrderStatus): Promise<void> {
  const label = statusLabels[newStatus];
  if (!label) return;

  await notificationsService.enqueue({
    userId: order.buyerId,
    type: "ORDER_PAID" as NotificationType,
    title: `Order ${label}`,
    body: `Your order ${order.orderNumber} is now ${label}.`,
    data: { type: "order_status", orderId: order.id, orderNumber: order.orderNumber, status: newStatus },
  });
}

async function sendEarningsReleasedNotification(vendorId: string, orderId: string, amount: number, currency: string): Promise<void> {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: { userId: true, storeName: true },
  });
  if (!vendor) return;

  await notificationsService.enqueue({
    userId: vendor.userId,
    type: "BALANCE_CREDITED" as NotificationType,
    title: "Earnings Released",
    body: `${amount / 100} ${currency} in earnings have been released to your wallet for order.`,
    data: { type: "earnings_released", orderId },
  });
}

/** The seller's name for each order, so a buyer sees who they bought from. */
async function sellerNames(orders: { vendorId: string | null }[]): Promise<Map<string, string>> {
  const ids = [...new Set(orders.flatMap((order) => order.vendorId ?? []))];
  if (ids.length === 0) return new Map();
  const vendors = await prisma.vendor.findMany({ where: { id: { in: ids } }, select: { id: true, storeName: true } });
  return new Map(vendors.map((vendor) => [vendor.id, vendor.storeName]));
}

export const ordersService = {
  async listBuyerOrders(
    buyerId: string,
    query: ListBuyerOrdersQuery,
  ): Promise<{ items: Order[]; nextCursor: string | null }> {
    const items = await prisma.order.findMany({
      where: {
        buyerId,
        guestLinkPending: false,
        ...(query.status ? { status: query.status } : { status: { notIn: ["PENDING", "FAILED"] } }),
      },
      include: orderInclude,
      orderBy: CURSOR_ORDER_BY,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    let nextCursor: string | null = null;
    if (items.length > query.limit) {
      const next = items.pop();
      nextCursor = next?.id ?? null;
    }

    // What the buyer paid, after an Eki offer that Eki paid for.
    const checkouts = new Map((await prisma.checkout.findMany({ where: { id: { in: items.flatMap((order) => order.checkoutId ?? []) } }, select: { id: true, metadata: true } })).map((row) => [row.id, row.metadata]));
    const names = await sellerNames(items);
    return { items: items.map((order) => Object.assign(order, { vendorName: names.get(order.vendorId ?? "") ?? null, paidAmount: paidFor(checkouts.get(order.checkoutId ?? ""), order).paidMinor })), nextCursor };
  },

  async getBuyerOrder(buyerId: string, orderId: string): Promise<Order> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: orderInclude,
    });

    if (!order) {
      throw new AppError("Order not found", 404);
    }
    if (order.buyerId !== buyerId) {
      throw new AppError("Forbidden", 403);
    }

    return Object.assign(order, { vendorName: (await sellerNames([order])).get(order.vendorId ?? "") ?? null, handover: await buyerHandoverOf(order), dateChange: await openChangeFor(order), giftCardPaid: await giftCardPaidOn(order.id), paidAmount: (await orderPaid(prisma, order)).paidMinor, gift: payerGift(await giftOfOrder(order.id), order.status) });
  },

  async listVendorOrders(
    userId: string,
    query: ListVendorOrdersQuery,
  ): Promise<{ items: Order[]; nextCursor: string | null }> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const items = await prisma.order.findMany({
      where: {
        vendorId: vendor.id,
        ...(query.status ? { status: query.status } : { status: { notIn: ["PENDING", "FAILED"] } }),
      },
      include: {
        ...orderInclude,
        buyer: {
          select: { id: true, name: true, email: true, avatar: true },
        },
      },
      orderBy: CURSOR_ORDER_BY,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    let nextCursor: string | null = null;
    if (items.length > query.limit) {
      const next = items.pop();
      nextCursor = next?.id ?? null;
    }

    return { items, nextCursor };
  },

  async getVendorOrder(userId: string, orderId: string): Promise<Order> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId, vendorId: vendor.id },
      include: {
        ...orderInclude,
        buyer: {
          select: { id: true, name: true, email: true, avatar: true },
        },
        // S21: a Regular Delivery order shows which renewal it came from.
        renewal: { select: { id: true, cycleDate: true, status: true, stockConfirmedAt: true } },
      },
    });

    if (!order) {
      throw new AppError("Order not found", 404);
    }

    return Object.assign(order, { handover: await handoverOf(order), gift: sellerGift(await giftOfOrder(order.id), order.status) });
  },

  async updateVendorOrderStatus(
    userId: string,
    orderId: string,
    newStatus: OrderStatus,
  ): Promise<Order> {
    // Acceptance audit fix: a suspended vendor must not be able to advance
    // an order's status — same 404-as-not-found convention used elsewhere
    // for a suspended vendor's own write attempts.
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true, isSuspended: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }
    if (vendor.isSuspended) {
      throw new AppError("Order not found", 404);
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId, vendorId: vendor.id },
      include: {
        items: { select: { vendorId: true } },
        payment: { select: { status: true } },
      },
    });

    if (!order) {
      throw new AppError("Order not found", 404);
    }

    const hasOnlyVendorItems = order.items.every((item) => item.vendorId === vendor.id);
    if (!hasOnlyVendorItems) {
      throw new AppError("Order contains items outside this vendor and cannot be managed from the vendor app", 409);
    }

    // VENDOR_STATUS_TRANSITIONS allows PENDING -> CONFIRMED/PROCESSING (the
    // same as PAID) with no payment check — a card order starts PENDING and
    // only moves to PAID once the Stripe webhook confirms it, so without
    // this guard a vendor could walk a never-actually-paid order (card
    // declined, 3-D Secure abandoned) all the way to DISPATCHED: the buyer
    // gets a "your order has shipped" notification for an order that was
    // never paid for, and releaseVendorEarnings() refusing to release
    // (it already checks payment.status itself) only gets logged, not
    // surfaced — the order is left stuck DISPATCHED either way. Cancelling
    // an unpaid order is still always allowed; nothing else is, until the
    // webhook actually confirms payment.
    if (newStatus !== "CANCELLED" && order.payment && order.payment.status !== "SUCCEEDED") {
      throw new AppError(
        "This order's payment has not been confirmed yet, so it cannot be confirmed, processed, or dispatched.",
        409,
        null,
        "PAYMENT_NOT_CONFIRMED",
      );
    }

    // These orders have no Payment row, so the check above can't see that nobody has paid yet.
    if (newStatus !== "CANCELLED" && order.escrowType === "DOMESTIC_AFRICA" && order.status === "PENDING") {
      throw new AppError("This order's payment has not been confirmed yet, so it cannot be confirmed, processed, or dispatched.", 409, null, "PAYMENT_NOT_CONFIRMED");
    }

    const allowedTransitions = VENDOR_STATUS_TRANSITIONS[order.status] ?? [];
    if (!allowedTransitions.includes(newStatus)) {
      throw new AppError(
        `Cannot transition from ${order.status} to ${newStatus}`,
        400,
      );
    }

    // Food changes hands in person: the buyer's code closes the order, and only then is the cook paid.
    if (order.fulfilment && newStatus === "DISPATCHED") {
      await handoverService.markReady(userId, orderId);
      return prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    }
    if (order.fulfilment && ["IN_TRANSIT", "DELIVERED", "COMPLETED"].includes(newStatus)) {
      throw new AppError("Enter the buyer's code to finish this order. Update the app if you don't see where.", 409, undefined, "CODE_NEEDED");
    }

    let updated: Order;
    if (newStatus === "CANCELLED" && order.payment?.status === "SUCCEEDED") {
      // Acceptance audit fix (Defect C): a vendor cancelling an order the
      // buyer already paid for previously just flipped the status — the
      // buyer's money was never returned. This reuses the exact same
      // provider-refund call the admin refund flow uses (Stripe/Paystack,
      // full amount, idempotency-keyed). The vendor's pending wallet credit
      // and its double-entry ledger legs are then reversed automatically by
      // the existing charge.refunded webhook handler (handleChargeRefunded)
      // the moment Stripe confirms the refund — the same reversal machinery
      // that already backs every other refund in this codebase, unchanged
      // here. If the refund fails, this throws and the order is NOT marked
      // cancelled — never a silent "cancelled" with no money moved.
      await executeOrderRefund(orderId, userId, undefined, "vendor_cancelled_paid_order", "CANCELLED");
      updated = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    } else {
      if (newStatus === "CONFIRMED" || newStatus === "DISPATCHED") {
        updated = await prisma.$transaction(async (tx) => {
          const result = await tx.order.update({
            where: { id: orderId },
            data: { status: newStatus },
            include: orderInclude,
          });
          if (newStatus === "CONFIRMED") {
            await eventsService.enqueueTransactional(tx, {
              name: EVENT_NAMES.order_accepted, actorType: "vendor", actorId: userId, entityType: "Order", entityId: orderId,
              source: "vendor_app", secondaryEntities: { buyerId: order.buyerId, vendorId: vendor.id },
              payload: { orderId, fromStatus: order.status },
            }, { dedupeKey: `order-confirmed:${orderId}`, schemaVersion: 1 });
          } else {
            await eventsService.enqueueTransactional(tx, {
              name: EVENT_NAMES.order_dispatched, actorType: "vendor", actorId: userId, entityType: "Order", entityId: orderId,
              source: "vendor_app", secondaryEntities: { buyerId: order.buyerId, vendorId: vendor.id },
              payload: { orderId, fromStatus: order.status },
            }, { dedupeKey: `order-dispatched:${orderId}`, schemaVersion: 1 });
          }
          return result;
        });
        void dispatchNotificationsAfterCommit();
      } else {
        updated = await prisma.order.update({
          where: { id: orderId },
          data: {
            status: newStatus,
            ...(newStatus === "DELIVERED" ? { deliveredAt: new Date() } : {}),
          },
          include: orderInclude,
        });
      }
    }

    const lifecycleEvent: Record<string, string> = {
      DELIVERED: EVENT_NAMES.order_delivered, COMPLETED: EVENT_NAMES.order_completed,
    };
    if (lifecycleEvent[newStatus]) {
      eventsService.emit({
        name: lifecycleEvent[newStatus], actorType: "vendor", actorId: userId, entityType: "Order", entityId: orderId,
        source: "vendor_app", secondaryEntities: { buyerId: order.buyerId, vendorId: vendor.id }, payload: { fromStatus: order.status },
      });
    }

    // Notify buyer about status change — awaited so Vercel serverless doesn't
    // terminate the function before the Expo push fetch completes.
    const replacedByV2Notification = (newStatus === "CONFIRMED" && process.env.R21_ORDER_CONFIRMED_ENABLED === "true")
      || (newStatus === "DISPATCHED" && process.env.R22_ORDER_DISPATCHED_ENABLED === "true");
    if (!replacedByV2Notification) {
      try {
        await sendOrderStatusNotification(order, newStatus);
      } catch (err) {
        logger.error("Failed to send order status notification", { orderId, newStatus, error: String(err) });
      }
    }

    // Communication module: shipped / delivered emails
    if ((newStatus === "DISPATCHED" && process.env.R22_ORDER_DISPATCHED_ENABLED !== "true") || newStatus === "DELIVERED") {
      const buyer = await prisma.user.findUnique({
        where: { id: order.buyerId },
        select: { name: true, email: true },
      });
      if (buyer) {
        const eventKey = newStatus === "DISPATCHED" ? "buyer_order_shipped" : "buyer_order_delivered";
        communicationService.send({
          eventKey,
          recipientId: order.buyerId,
          recipientEmail: buyer.email,
          variables: { name: buyer.name, order_number: order.orderNumber },
          // P0 fix: this push previously carried no order id at all, so even
          // once tap-routing recognized the event, there was nothing to
          // route TO. Real id, same one sendOrderStatusNotification() above
          // already uses for its own (differently-typed) push.
          data: { orderId: order.id },
        }).catch((err) => logger.warn("Order communication failed", { orderId, eventKey, error: String(err) }));
      }
    }

    // Release pending → available when vendor dispatches (ships) the order
    if (newStatus === "DISPATCHED") {
      try {
        const result = await releaseVendorEarnings(orderId);
        logger.info("Vendor earnings released on dispatch", { orderId, vendorId: vendor.id, amount: result.amount });
        try {
          await sendEarningsReleasedNotification(vendor.id, orderId, result.amount, order.currency);
        } catch (e) {
          logger.error("Failed to send earnings released notification", { orderId, error: String(e) });
        }
      } catch (err) {
        logger.error("Failed to release vendor earnings on dispatch", { orderId, error: String(err) });
      }
    }

    return updated;
  },

  async completeBuyerOrder(buyerId: string, orderId: string): Promise<Order> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: orderInclude,
    });

    if (!order) {
      throw new AppError("Order not found", 404);
    }
    if (order.buyerId !== buyerId) {
      throw new AppError("Forbidden", 403);
    }

    const allowedTransitions = BUYER_STATUS_TRANSITIONS[order.status] ?? [];
    if (!allowedTransitions.includes("COMPLETED")) {
      throw new AppError(
        `Cannot mark order as completed from ${order.status}`,
        400,
      );
    }

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: { status: "COMPLETED", deliveredAt: new Date() },
      include: orderInclude,
    });

    // Earnings already released on dispatch — no double-release here

    return updated;
  },

  /**
   * Acceptance audit fix (Defect F): buyer-initiated order cancellation was
   * entirely missing — a buyer had no way to back out of an order before the
   * vendor started fulfilling it. Only allowed from PENDING/PAID (the same
   * pre-CONFIRMED boundary VENDOR_STATUS_TRANSITIONS already enforces for
   * vendor-initiated cancellation — once a vendor has confirmed, neither
   * side can cancel via a simple status flip). If the order was already
   * paid, reuses the exact same real refund + reversal machinery Defect C
   * wired up for vendor-cancelled orders. If it was never paid, stock —
   * already reserved at checkout time — is restored, mirroring exactly what
   * a failed/cancelled PaymentIntent webhook already does
   * (stripe.service.ts's failSingleOrder).
   */
  async cancelBuyerOrder(buyerId: string, orderId: string): Promise<Order> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        buyerId: true,
        vendorId: true,
        status: true,
        orderNumber: true,
        payment: { select: { id: true, status: true } },
        items: { select: { productId: true, quantity: true, kitParts: true } },
      },
    });

    if (!order) {
      throw new AppError("Order not found", 404);
    }
    if (order.buyerId !== buyerId) {
      throw new AppError("Forbidden", 403);
    }

    const allowedTransitions = BUYER_STATUS_TRANSITIONS[order.status] ?? [];
    if (!allowedTransitions.includes("CANCELLED")) {
      throw new AppError(`This order can no longer be cancelled (current status: ${order.status})`, 409);
    }

    if (order.payment?.status === "SUCCEEDED") {
      await executeOrderRefund(orderId, buyerId, undefined, "buyer_cancelled_paid_order", "CANCELLED");
    } else {
      await prisma.$transaction(async (tx) => {
        // Guarded write — a concurrent duplicate cancel request claims 0
        // rows and no-ops rather than double-restoring stock.
        const claim = await tx.order.updateMany({ where: { id: orderId, status: "PENDING" }, data: { status: "CANCELLED" } });
        if (claim.count === 0) return;

        if (order.payment) {
          await tx.payment.updateMany({ where: { id: order.payment.id, status: "PENDING" }, data: { status: "FAILED", processedAt: new Date() } });
        }
        for (const item of order.items) {
          await returnStock(tx, item);
        }
      });
    }

    const updated = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });

    if (order.vendorId) {
      const vendor = await prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { userId: true } });
      if (vendor) {
        notificationsService.enqueue({
          userId: vendor.userId,
          type: "ORDER_PAID",
          title: "Order cancelled",
          body: `Order ${order.orderNumber} was cancelled by the buyer.`,
          data: { type: "order_status", orderId: order.id, orderNumber: order.orderNumber, status: "CANCELLED" },
        }).catch((err) => logger.warn("Buyer-cancel vendor notification failed", { orderId, error: String(err) }));
      }
    }

    return updated;
  },

  async updateDeliveryAddress(buyerId: string, orderId: string, deliveryAddress: string): Promise<Order> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, buyerId: true, status: true, fulfilment: true },
    });

    if (!order) {
      throw new AppError("Order not found", 404);
    }
    if (order.buyerId !== buyerId) {
      throw new AppError("Forbidden", 403);
    }
    // The kitchen agreed to this address and priced it, so it can't move elsewhere on its own.
    if (order.fulfilment) {
      throw new AppError("Message the cook to change how you get this food.", 409, null, "MEAL_ADDRESS_FIXED");
    }

    // Only allow address change before order is shipped
    const editableStatuses = ["PENDING", "PAID", "CONFIRMED", "PROCESSING"];
    if (!editableStatuses.includes(order.status)) {
      throw new AppError("Cannot change delivery address once order has been dispatched", 400);
    }

    return prisma.order.update({
      where: { id: orderId },
      data: { deliveryAddress },
      include: orderInclude,
    });
  },
};
