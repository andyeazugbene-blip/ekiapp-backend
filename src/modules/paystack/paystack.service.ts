import { retryLostRace } from "../../lib/lost-race";
import crypto from "crypto";

import { Prisma } from "@prisma/client";

import { deliveryCharge } from "../delivery/delivery-charge";
import { prisma } from "../../lib/prisma";
import { assertNoBreak } from "../vendors/store-break";
import { paystack } from "../../lib/paystack";
import { logger } from "../../lib/logger";
import { AppError } from "../../shared/errors/app-error";
import { notificationsService } from "../notifications/notifications.service";
import { calculatePlatformFee } from "../../shared/pricing";
import { resolveVendorCommission } from "../subscriptions/subscription-plan-utils";
import { ledgerService } from "../ledger/ledger.service";
import { LedgerAccountType, LedgerDirection, LedgerOwnerType } from "@prisma/client";
import { takeStock, type KitPartSnapshot } from "../products/kit-stock";
import { dispatchNotificationsAfterCommit } from "../events/dispatch-notifications";
import { businessBuyer, linkShoppingLists, priceBasket } from "../supply/trade-prices";
import { assertSameAccountWorld, viewerIsTest } from "../../shared/test-accounts";

export interface InitializeEscrowInput {
  cartId: string;
  deliveryAddress: string;
  deliveryCountry: string;
}

export const paystackService = {
  /**
   * Initialize a domestic escrow checkout via Paystack.
   * Creates Order(s) in PENDING state, creates PaystackTransaction,
   * returns Paystack checkout URL for the buyer.
   */
  async initializeEscrowCheckout(
    buyerId: string,
    input: InitializeEscrowInput,
  ): Promise<{ authorizationUrl: string; reference: string; orderId: string; amount: number; currency: string }> {
    if (!paystack.isConfigured()) {
      throw new AppError("Paystack is not configured", 503);
    }

    // Load cart
    const cart = await prisma.cart.findUnique({
      where: { buyerId },
      include: { items: { include: { product: { include: { vendor: true } } } } },
    });
    if (!cart || cart.items.length === 0) {
      throw new AppError("Cart is empty", 400);
    }

    // Validate all products are active and in stock
    for (const item of cart.items) {
      if (!item.product.isActive) throw new AppError(`Product "${item.product.title}" is not available`, 400);
      if (item.product.stock < item.quantity) throw new AppError(`Insufficient stock for "${item.product.title}"`, 400);
    }

    // Domestic escrow is one vendor per secured order. Multi-vendor African
    // carts must be split before reaching this provider-specific checkout.
    const vendorIds = new Set(cart.items.map(i => i.product.vendorId));
    // PAY-03 fix: buyer-facing error copy uses "secured/protected payment"
    // (matching order-status screens), never "escrow" — the internal
    // escrowType/EscrowProviderConfig naming is unchanged, this is copy-only.
    if (vendorIds.size !== 1) {
      throw new AppError("Checkout supports one vendor per order. Please check out each vendor separately.", 400);
    }

    // For domestic escrow, all items must be from same configured country vendor
    const vendorCountries = new Set(cart.items.map(i => i.product.vendor.country?.toLowerCase()).filter(Boolean) as string[]);
    const domesticVendorCountry = [...vendorCountries][0] as string;
    if (!domesticVendorCountry) {
      throw new AppError("Checkout is not available because the vendor country is not configured", 409);
    }
    if (vendorCountries.size > 1) {
      throw new AppError("Checkout only supports items from a single vendor country", 400);
    }

    // Determine currency
    const currency = ["nigeria", "ng"].includes(domesticVendorCountry) ? "NGN" : "GHS";
    const countryCode = ["nigeria", "ng"].includes(domesticVendorCountry) ? "NG" : ["ghana", "gh"].includes(domesticVendorCountry) ? "GH" : "";
    const providerConfig = countryCode
      ? await prisma.escrowProviderConfig.findFirst({
          where: {
            countryCode,
            currency,
            provider: "paystack",
            enabled: true,
            payoutSupported: true,
          },
        })
      : null;
    if (!providerConfig) {
      throw new AppError("Checkout is not available for this vendor country yet", 409, { country: domesticVendorCountry, currency });
    }

    // Calculate totals (single vendor group for domestic)
    const vendorId = cart.items[0].product.vendorId;
    let subtotal = 0;
    const prices = await priceBasket(buyerId, cart.items);
    const business = await businessBuyer(buyerId, [vendorId]);
    const pricedItems = cart.items.map(item => {
      const { unitMinor, atTrade } = prices.get(item.productId)!;
      const total = unitMinor * item.quantity;
      subtotal += total;
      return {
        productId: item.productId,
        vendorId: item.product.vendorId,
        quantity: item.quantity,
        unitAmount: unitMinor,
        atTradePrice: atTrade,
        totalAmount: total,
        costAmount: item.product.costAmount,
        costCurrency: item.product.costCurrency ?? item.product.currency,
        currency,
        productTitle: item.product.title,
        isKit: item.product.isKit,
        kitParts: undefined as KitPartSnapshot[] | undefined,
      };
    });

    // The same delivery price as every other checkout: this seller's own zone first.
    const delivery = await deliveryCharge({
      vendorId,
      country: input.deliveryCountry,
      weightGrams: cart.items.reduce((sum, item) => sum + (item.product.weightGrams ?? 0) * item.quantity, 0),
      currency,
    });
    if (!delivery.ok) throw new AppError(`This store doesn't deliver to ${input.deliveryCountry}.`, 400, undefined, "DELIVERY_NOT_AVAILABLE");
    const zone = delivery.zone;
    const deliveryFee = delivery.feeMinor;
    const commission = await resolveVendorCommission(vendorId, subtotal);
    if (!commission.canReceiveOrders) {
      throw new AppError("This vendor's plan does not allow receiving orders", 403);
    }
    const platformFee = calculatePlatformFee(subtotal, commission.platformFeeBps);
    const grandTotal = subtotal + deliveryFee;
    const vendorEarnings = grandTotal - platformFee;

    // Generate unique reference
    const reference = `eki-escrow-${crypto.randomBytes(12).toString("hex")}`;

    // Get buyer email
    await assertSameAccountWorld(buyerId, [vendorId]);
    await assertNoBreak([vendorId]);
    const accountIsTest = await viewerIsTest(buyerId);
    const buyer = await prisma.user.findUnique({ where: { id: buyerId }, select: { email: true } });
    if (!buyer) throw new AppError("Buyer not found", 404);

    // Create order + paystack transaction in a single DB transaction
    const { orderId } = await retryLostRace(() => prisma.$transaction(async (tx) => {
      // Reserve stock
      for (const item of pricedItems) {
        const taken = await takeStock(tx, item, { id: buyerId, type: "user" });
        if (!taken.ok) {
          throw new AppError(`Insufficient stock for "${item.productTitle}"`, 409);
        }
        item.kitParts = taken.kitParts;
      }

      const orderNumber = `Eki-${crypto.randomBytes(3).toString("hex").slice(0, 5).toUpperCase()}`;

      const order = await tx.order.create({
        data: {
          buyerId,
          vendorId,
          orderNumber,
          isTest: accountIsTest,
          status: "PENDING",
          escrowType: "DOMESTIC_AFRICA",
          subtotalAmount: subtotal,
          deliveryFeeAmount: deliveryFee,
          platformFeeAmount: platformFee,
          vendorEarnings,
          sellerPlanId: commission.sellerPlanId,
          sellerPlanSlug: commission.sellerPlanSlug,
          commissionTierId: commission.commissionTierId,
          commissionBps: commission.platformFeeBps,
          withdrawalFeeBps: commission.withdrawalFeeBps,
          totalAmount: grandTotal,
          currency,
          deliveryAddress: input.deliveryAddress,
          deliveryZoneId: zone?.id,
          ...(business ? { businessBuyerId: business.id, businessBuyerName: business.name } : {}),
        },
      });
      if (business) await linkShoppingLists(tx, business.id, order.id, cart.items.map((item) => item.shoppingListId));

      // Create order items
      await tx.orderItem.createMany({
        data: pricedItems.map(item => ({
          orderId: order.id,
          productId: item.productId,
          vendorId: item.vendorId,
          quantity: item.quantity,
          unitAmount: item.unitAmount,
          totalAmount: item.totalAmount,
          costAmount: item.costAmount,
          costCurrency: item.costCurrency,
          currency: item.currency,
          productTitle: item.productTitle,
          atTradePrice: item.atTradePrice,
          kitParts: item.kitParts as Prisma.InputJsonValue | undefined,
        })),
      });

      // Create PaystackTransaction record
      await tx.paystackTransaction.create({
        data: {
          orderId: order.id,
          reference,
          amount: grandTotal,
          currency,
          status: "PENDING",
        },
      });

      return { orderId: order.id };
    }));

    void dispatchNotificationsAfterCommit();

    // Initialize Paystack payment
    const paystackResult = await paystack.initializeTransaction({
      email: buyer.email,
      amount: grandTotal, // already in smallest unit (kobo/pesewas)
      currency,
      reference,
      metadata: { orderId, buyerId, escrowType: "DOMESTIC_AFRICA" },
    });

    return {
      authorizationUrl: paystackResult.authorization_url,
      reference: paystackResult.reference,
      orderId,
      amount: grandTotal,
      currency,
    };
  },

  /**
   * Handle Paystack webhook (charge.success).
   * Marks order as PAYMENT_SECURED and notifies vendor.
   */
  async handleChargeSuccess(reference: string, paystackData: unknown): Promise<void> {
    const tx = await prisma.paystackTransaction.findUnique({ where: { reference } });
    if (!tx) {
      logger.warn("Paystack webhook: unknown reference", { reference });
      return;
    }

    if (tx.status === "SUCCESS") {
      logger.info("Paystack webhook: already processed", { reference });
      return; // Idempotent
    }

    // Database-level idempotency: use WebhookEvent with unique constraint
    try {
      await prisma.webhookEvent.create({
        data: {
          stripeEventId: `paystack:${reference}`, // reuse stripeEventId field for Paystack
          eventType: "paystack.charge.success",
          provider: "paystack",
          status: "PROCESSING",
          orderId: tx.orderId,
        },
      });
    } catch (error: unknown) {
      // Unique constraint violation = duplicate webhook
      if ((error as any)?.code === "P2002") {
        // Written down but never finished means the save after it failed. Carry on, or the paid order stays unpaid for good.
        const before = await prisma.webhookEvent.findUnique({ where: { stripeEventId: `paystack:${reference}` }, select: { status: true } });
        if (before?.status !== "PROCESSING") {
          logger.info("Paystack webhook: duplicate (unique constraint)", { reference });
          return;
        }
      } else {
        throw error;
      }
    }

    // Amount-tampering guard — mirrors the equivalent check on the Stripe
    // webhook path (stripe.service.ts: "Webhook: amount mismatch"), which
    // this Paystack path never had. Compares the platform's own
    // authoritative amount (set at checkout time, before any client input
    // could influence it) against what Paystack actually confirms was
    // charged, before marking anything paid.
    const confirmedAmount = typeof paystackData === "object" && paystackData !== null && "amount" in paystackData
      ? Number((paystackData as { amount: unknown }).amount)
      : NaN;
    if (confirmedAmount !== tx.amount) {
      logger.error("Paystack webhook: amount mismatch", { reference, expected: tx.amount, got: confirmedAmount });
      await prisma.webhookEvent.updateMany({
        where: { stripeEventId: `paystack:${reference}` },
        data: { status: "IGNORED", processedAt: new Date() },
      });
      return;
    }

    const firstTime = await retryLostRace(() => prisma.$transaction(async (db) => {
      // Mark transaction SUCCESS (conditional — mirrors the Stripe webhook's
      // updateMany guard so a replayed/out-of-order event can't reprocess).
      const txUpdate = await db.paystackTransaction.updateMany({
        where: { id: tx.id, status: { not: "SUCCESS" } },
        data: { status: "SUCCESS", paystackResponse: paystackData as object },
      });

      if (txUpdate.count > 0) {
        // Only PENDING orders transition — an already-secured/cancelled order
        // must not be silently overwritten by a replayed webhook.
        const orderUpdate = await db.order.updateMany({
          where: { id: tx.orderId, status: "PENDING" },
          data: { status: "PAYMENT_SECURED" },
        });

        if (orderUpdate.count > 0) {
          const securedOrder = await db.order.findUnique({
            where: { id: tx.orderId },
            select: { vendorId: true, vendorEarnings: true, platformFeeAmount: true, currency: true },
          });
          if (securedOrder?.vendorId && securedOrder.vendorEarnings > 0) {
            // Additive bookkeeping — money is held in Paystack escrow, not
            // yet released to the vendor (see escrow.service.ts), but per
            // this codebase's existing wallet convention (PAYMENT_PENDING_CREDIT
            // fires at "secured", not at release) the ledger mirrors that.
            await ledgerService.postEntriesSafely(db, {
              currency: securedOrder.currency,
              businessRefType: "Order",
              businessRefId: tx.orderId,
              providerRef: reference,
              description: `Paystack escrow payment secured for order ${tx.orderId}`,
              legs: [
                { accountType: LedgerAccountType.PROVIDER_CASH, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.DEBIT, amount: securedOrder.vendorEarnings + securedOrder.platformFeeAmount },
                { accountType: LedgerAccountType.VENDOR_PAYABLE, ownerType: LedgerOwnerType.VENDOR, ownerId: securedOrder.vendorId, direction: LedgerDirection.CREDIT, amount: securedOrder.vendorEarnings },
                { accountType: LedgerAccountType.PLATFORM_FEE_REVENUE, ownerType: LedgerOwnerType.PLATFORM, direction: LedgerDirection.CREDIT, amount: securedOrder.platformFeeAmount },
              ],
            });
          }
        }
      }

      // Every code path through here — success, replay, or no-op — must mark
      // the WebhookEvent PROCESSED. Leaving it stuck at PROCESSING (the prior
      // behavior) permanently blocks the row from ever being inspected as
      // resolved and gives no visibility that this event actually completed.
      await db.webhookEvent.updateMany({
        where: { stripeEventId: `paystack:${reference}` },
        data: { status: "PROCESSED", processedAt: new Date() },
      });
      return txUpdate.count > 0;
    }));
    if (!firstTime) return;

    // Notify vendor
    const order = await prisma.order.findUnique({
      where: { id: tx.orderId },
      select: { vendorId: true, orderNumber: true, totalAmount: true, currency: true },
    });

    if (order?.vendorId) {
      const vendor = await prisma.vendor.findUnique({
        where: { id: order.vendorId },
        select: { userId: true, storeName: true, contactPhone: true },
      });
      if (vendor) {
        // Push notification
        await notificationsService.enqueue({
          userId: vendor.userId,
          type: "ORDER_PAID",
          title: "Payment Secured 🔒",
          body: `Order ${order.orderNumber} — Payment of ${order.totalAmount / 100} ${order.currency} is secured. Prepare the order.`,
          data: { orderId: tx.orderId },
        });

        // SMS fallback
        if (vendor.contactPhone) {
          const { sendSms } = await import("../../lib/sms.js");
          sendSms({
            to: vendor.contactPhone,
            message: `Eki: Payment of ${order.totalAmount / 100} ${order.currency} secured for order ${order.orderNumber}. Open the app to confirm and prepare.`,
          }).catch(() => {}); // fire-and-forget
        }
      }
    }

    logger.info("Paystack escrow: payment secured", { reference, orderId: tx.orderId });
  },

  /**
   * Verify a Paystack transaction manually (fallback for mobile).
   */
  async verifyTransaction(reference: string, buyerId: string): Promise<{ status: string; orderId: string }> {
    const tx = await prisma.paystackTransaction.findUnique({ where: { reference } });
    if (!tx) throw new AppError("Transaction not found", 404);

    // Verify ownership
    const order = await prisma.order.findUnique({ where: { id: tx.orderId }, select: { buyerId: true } });
    if (!order || order.buyerId !== buyerId) throw new AppError("Forbidden", 403);

    if (tx.status === "SUCCESS") {
      return { status: "success", orderId: tx.orderId };
    }

    // Call Paystack verify API
    const result = await paystack.verifyTransaction(reference);

    if (result.status === "success" && (tx.status as string) !== "SUCCESS") {
      // Process it as if webhook came
      await this.handleChargeSuccess(reference, result);
      return { status: "success", orderId: tx.orderId };
    }

    return { status: result.status, orderId: tx.orderId };
  },
};
