import type { NotificationType, Shipment } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { AppError } from "../../shared/errors/app-error";
import { notificationsService } from "../notifications/notifications.service";
import { EVENT_NAMES, eventsService } from "../events/events.service";
import type { CreateShipmentInput, ListShipmentsQuery, UpdateShipmentInput } from "./shipments.types";

export const shipmentsService = {
  async createShipment(
    userId: string,
    orderId: string,
    input: CreateShipmentInput,
  ): Promise<Shipment> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    // Verify vendor owns items in this order
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: { select: { vendorId: true } } },
    });
    if (!order) {
      throw new AppError("Order not found", 404);
    }
    const hasItems = order.items.some((item) => item.vendorId === vendor.id);
    if (!hasItems) {
      throw new AppError("Forbidden", 403);
    }
    if (order.fulfilment) throw new AppError("This order is handed over in person, so it has no parcel to track.", 409);

    // Check if shipment already exists
    const existing = await prisma.shipment.findUnique({ where: { orderId } });
    if (existing) {
      throw new AppError("Shipment already exists for this order", 409);
    }

    // Order must be in a dispatchable state
    if (!["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED"].includes(order.status)) {
      throw new AppError("Order is not in a shippable state", 400);
    }

    const shipment = await prisma.$transaction(async (tx) => {
      const created = await tx.shipment.create({
        data: {
          orderId,
          vendorId: vendor.id,
          trackingNumber: input.trackingNumber,
          carrier: input.carrier,
          status: "PROCESSING",
          estimatedDeliveryAt: input.estimatedDeliveryAt ? new Date(input.estimatedDeliveryAt) : null,
          dispatchedAt: new Date(),
        },
      });

      await tx.order.updateMany({
        where: { id: orderId, status: { in: ["PAID", "CONFIRMED", "PROCESSING"] } },
        data: { status: "DISPATCHED" },
      });

      return created;
    });

    return shipment;
  },

  async updateShipment(
    userId: string,
    shipmentId: string,
    input: UpdateShipmentInput,
  ): Promise<Shipment> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const shipment = await prisma.shipment.findUnique({ where: { id: shipmentId } });
    if (!shipment) {
      throw new AppError("Shipment not found", 404);
    }
    if (shipment.vendorId !== vendor.id) {
      throw new AppError("Forbidden", 403);
    }

    const data: Record<string, unknown> = {};
    if (input.trackingNumber !== undefined) data.trackingNumber = input.trackingNumber;
    if (input.carrier !== undefined) data.carrier = input.carrier;
    if (input.status !== undefined) {
      data.status = input.status;
      if (input.status === "DELIVERED") {
        data.deliveredAt = new Date();
      }
      if (input.status === "IN_TRANSIT" && !shipment.dispatchedAt) {
        data.dispatchedAt = new Date();
      }
    }
    if (input.estimatedDeliveryAt !== undefined) {
      data.estimatedDeliveryAt = input.estimatedDeliveryAt ? new Date(input.estimatedDeliveryAt) : null;
    }

    const nextOrderStatus =
      input.status === "IN_TRANSIT"
        ? "IN_TRANSIT"
        : input.status === "DELIVERED"
          ? "DELIVERED"
          : null;

    let orderStatusApplied = false;

    const updated = await prisma.$transaction(async (tx) => {
      let nextShipment: Shipment;
      if (input.status !== undefined) {
        const claimed = await tx.shipment.updateMany({
          where: { id: shipmentId, vendorId: vendor.id, status: shipment.status, updatedAt: shipment.updatedAt },
          data,
        });
        if (claimed.count !== 1) throw new AppError("Shipment changed while it was being updated", 409);
        nextShipment = await tx.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
      } else {
        nextShipment = await tx.shipment.update({ where: { id: shipmentId }, data });
      }

      if (nextOrderStatus) {
        const orderUpdate = await tx.order.updateMany({
          where: {
            id: shipment.orderId,
            vendorId: vendor.id,
            status: { in: ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT"] },
          },
          data: {
            status: nextOrderStatus,
            ...(nextOrderStatus === "DELIVERED" ? { deliveredAt: new Date() } : {}),
          },
        });

        // Buyer notification (in-app row + push) is sent once, after the
        // transaction commits, via notificationsService.enqueue below — only
        // when the order actually transitioned. Do not also insert a raw
        // Notification row here: that previously sent the buyer a second,
        // mislabeled ("ADMIN_BROADCAST") duplicate for the same change.
        orderStatusApplied = orderUpdate.count === 1;
      }

      // R24 maps only the real, authenticated vendor-reported DELAYED state.
      // A generic elapsed-time estimate or the Community Buy EXCEPTION state
      // is not treated as an ordinary order delivery exception.
      if (input.status === "DELAYED" && shipment.status !== "DELAYED") {
        const order = await tx.order.findUnique({
          where: { id: shipment.orderId },
          select: { buyerId: true, orderNumber: true },
        });
        if (order) {
          await eventsService.enqueueTransactional(tx, {
            name: EVENT_NAMES.shipment_delayed,
            actorType: "vendor",
            actorId: userId,
            entityType: "Shipment",
            entityId: shipment.id,
            secondaryEntities: { orderId: shipment.orderId, buyerId: order.buyerId, vendorId: vendor.id },
            source: "vendor_shipments_api",
            payload: {
              orderId: shipment.orderId,
              shipmentId: shipment.id,
              vendorId: vendor.id,
              fromStatus: shipment.status,
              toStatus: "DELAYED",
              orderNumber: order.orderNumber,
            },
          }, { dedupeKey: `shipment-delayed:${shipment.id}:${shipment.updatedAt.getTime()}`, schemaVersion: 1 });
        }
      }

      return nextShipment;
    });

    // Earnings already released on DISPATCHED — no release here

    if (nextOrderStatus && orderStatusApplied) {
      const order = await prisma.order.findUnique({
        where: { id: shipment.orderId },
        select: { buyerId: true, orderNumber: true },
      });
      if (order) {
        const label = nextOrderStatus.toLowerCase().replace("_", " ");
        await notificationsService.enqueue({
          userId: order.buyerId,
          type: "ORDER_PAID" as NotificationType,
          title: `Order ${label}`,
          body: `Your order ${order.orderNumber} is now ${label}.`,
          data: { type: "order_status", orderId: shipment.orderId, orderNumber: order.orderNumber, status: nextOrderStatus },
        });
      }
    }

    return updated;
  },

  async listVendorShipments(
    userId: string,
    query: ListShipmentsQuery,
  ): Promise<{ items: Shipment[]; nextCursor: string | null }> {
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) {
      throw new AppError("Vendor profile required", 403);
    }

    const items = await prisma.shipment.findMany({
      where: {
        vendorId: vendor.id,
        ...(query.status ? { status: query.status } : {}),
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

  async getShipmentByOrder(userId: string, orderId: string): Promise<Shipment | null> {
    // Buyer can view shipment for their own order
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { buyerId: true, guestLinkPending: true, items: { select: { vendorId: true } } },
    });
    if (!order) {
      throw new AppError("Order not found", 404);
    }

    // Allow buyer or vendor
    const vendor = await prisma.vendor.findUnique({
      where: { userId },
      select: { id: true },
    });
    const isVendor = vendor && order.items.some((item) => item.vendorId === vendor.id);
    const isBuyer = order.buyerId === userId && !order.guestLinkPending;

    if (!isBuyer && !isVendor) {
      throw new AppError("Forbidden", 403);
    }

    const shipment = await prisma.shipment.findUnique({ where: { orderId } });
    // No shipment yet — valid state, return null instead of an error
    return shipment ?? null;
  },
};
