import type { DeliveryMethod, DeliveryZone } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { currencyFromCountry } from "../../shared/currency";
import { AppError } from "../../shared/errors/app-error";
import { eventsService, EVENT_NAMES } from "../events/events.service";
import { vendorActivationService } from "../vendors/vendor-activation.service";
import { vendorMilestoneNotificationsService } from "../vendors/vendor-milestone-notifications.service";
import type {
  CreateDeliveryMethodInput,
  CreateDeliveryZoneInput,
  UpdateDeliveryMethodInput,
  UpdateDeliveryZoneInput,
} from "./delivery-zones.types";

type ZoneWithMethods = DeliveryZone & { deliveryMethods: DeliveryMethod[] };

const MAX_ZONES = 2_000;

export const deliveryZonesService = {
  // ─── Public ──────────────────────────────────────────────────────────────────

  /** One seller's zones. Older app versions ask without a seller and pick theirs out, so that still answers, up to a limit. */
  async listActiveZones(vendorId?: string): Promise<ZoneWithMethods[]> {
    return prisma.deliveryZone.findMany({
      where: { isActive: true, ...(vendorId ? { vendorId } : {}) },
      take: MAX_ZONES,
      include: { deliveryMethods: { where: { isActive: true }, orderBy: { priceAmount: "asc" } } },
      orderBy: { country: "asc" },
    });
  },

  // ─── Vendor ──────────────────────────────────────────────────────────────────

  async listVendorZones(userId: string): Promise<ZoneWithMethods[]> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);

    return prisma.deliveryZone.findMany({
      where: { vendorId: vendor.id },
      include: { deliveryMethods: { orderBy: { priceAmount: "asc" } } },
      orderBy: { country: "asc" },
    });
  },

  async createVendorZone(userId: string, input: CreateDeliveryZoneInput): Promise<DeliveryZone> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);

    // Onboarding-funnel instrumentation (2026-10-11): this is the exact
    // backend-side moment the vendor app's own activation checklist
    // ("Set delivery" step, app/(vendor)/activation.tsx) considers done —
    // listZones().length > 0. Only the FIRST zone counts as reaching this
    // funnel step; a vendor adding a second zone later must not look like
    // a second "delivery configured" event to the drop-off dashboard.
    const hadZoneBefore = (await prisma.deliveryZone.count({ where: { vendorId: vendor.id } })) > 0;

    const zone = await prisma.deliveryZone.create({
      data: {
        vendorId: vendor.id,
        name: input.name,
        country: input.country,
        flag: input.flag,
        baseFeeAmount: input.baseFeeAmount,
        feePerKgAmount: input.feePerKgAmount,
        maxWeightGrams: input.maxWeightGrams ?? null,
        estimatedDays: input.estimatedDays ?? null,
        notes: input.notes ?? null,
        // Always derive from country — never trust a client-supplied currency
        // for a delivery zone. A mismatched currency here (e.g. a "United
        // States" zone saved as EUR) blocks checkout for every buyer whose
        // cart is priced in the zone's actual country currency.
        currency: currencyFromCountry(input.country),
        isActive: input.isActive ?? true,
      },
    });

    if (!hadZoneBefore) {
      eventsService.emit({
        name: EVENT_NAMES.delivery_configured, actorType: "vendor", actorId: userId, entityType: "Vendor", entityId: vendor.id,
        source: "vendor_app",
      });
      // Handoff V-05 "store.ready" — the delivery-side half of the
      // product+delivery-zone pair; see products.service.ts for the other
      // call site and vendor-milestone-notifications.service.ts for why
      // calling it from both is safe (idempotent real-state check).
      void vendorMilestoneNotificationsService.recordStoreReady(vendor.id);
      if (process.env.R09_PUBLICATION_CONFIRMED_ENABLED !== "true") {
        void vendorMilestoneNotificationsService.maybeSendStoreReady(vendor.id);
      }
    }

    // Vendor-activation spec: store readiness = verified + >=1 active
    // delivery zone. If verification already succeeded before delivery was
    // configured, THIS is the moment any PENDING_ACTIVATION listings
    // become eligible — publishEligibleProducts() is a no-op otherwise.
    void vendorActivationService.publishEligibleProducts(vendor.id);

    return zone;
  },

  async updateVendorZone(
    userId: string,
    zoneId: string,
    input: UpdateDeliveryZoneInput,
  ): Promise<DeliveryZone> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);

    const zone = await prisma.deliveryZone.findUnique({ where: { id: zoneId } });
    if (!zone) throw new AppError("Delivery zone not found", 404);
    if (zone.vendorId !== vendor.id) throw new AppError("Forbidden", 403);

    // If the country changes, the currency must follow it — never accept a
    // client-supplied currency independent of country (see createVendorZone).
    const { currency: _ignoredCurrency, ...rest } = input;
    const data = input.country ? { ...rest, currency: currencyFromCountry(input.country) } : rest;

    return prisma.deliveryZone.update({ where: { id: zoneId }, data });
  },

  async deleteVendorZone(userId: string, zoneId: string): Promise<void> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);

    const zone = await prisma.deliveryZone.findUnique({ where: { id: zoneId } });
    if (!zone) throw new AppError("Delivery zone not found", 404);
    if (zone.vendorId !== vendor.id) throw new AppError("Forbidden", 403);

    await prisma.deliveryZone.delete({ where: { id: zoneId } });
  },

  // ─── Delivery Methods ────────────────────────────────────────────────────────

  async addMethod(
    userId: string,
    zoneId: string,
    input: CreateDeliveryMethodInput,
  ): Promise<DeliveryMethod> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);

    const zone = await prisma.deliveryZone.findUnique({ where: { id: zoneId } });
    if (!zone) throw new AppError("Delivery zone not found", 404);
    if (zone.vendorId !== vendor.id) throw new AppError("Forbidden", 403);

    if (input.minDays > input.maxDays) {
      throw new AppError("minDays cannot exceed maxDays", 400);
    }

    return prisma.deliveryMethod.create({
      data: {
        deliveryZoneId: zoneId,
        label: input.label,
        priceAmount: input.priceAmount,
        minDays: input.minDays,
        maxDays: input.maxDays,
        isActive: input.isActive ?? true,
      },
    });
  },

  async updateMethod(
    userId: string,
    methodId: string,
    input: UpdateDeliveryMethodInput,
  ): Promise<DeliveryMethod> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);

    const method = await prisma.deliveryMethod.findUnique({
      where: { id: methodId },
      include: { deliveryZone: { select: { vendorId: true } } },
    });
    if (!method) throw new AppError("Delivery method not found", 404);
    if (method.deliveryZone.vendorId !== vendor.id) throw new AppError("Forbidden", 403);

    return prisma.deliveryMethod.update({ where: { id: methodId }, data: input });
  },

  async deleteMethod(userId: string, methodId: string): Promise<void> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);

    const method = await prisma.deliveryMethod.findUnique({
      where: { id: methodId },
      include: { deliveryZone: { select: { vendorId: true } } },
    });
    if (!method) throw new AppError("Delivery method not found", 404);
    if (method.deliveryZone.vendorId !== vendor.id) throw new AppError("Forbidden", 403);

    await prisma.deliveryMethod.delete({ where: { id: methodId } });
  },
};
