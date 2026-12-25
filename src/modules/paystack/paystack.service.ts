import { retryLostRace } from "../../lib/lost-race";
import crypto from "crypto";

import { Prisma } from "@prisma/client";

import { deliveryCharge } from "../delivery/delivery-charge";
import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { assertNoBreak } from "../vendors/store-break";
import { nomba } from "../../lib/nomba";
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
import { closeUnpaidLocalOrder, settleNombaPayment } from "../local-payments/local-payment.service";
import { asLocalProvider, isProviderReady, localMarket, PROVIDER_NAME } from "../local-payments/local-provider";
import { refundLocalPayment, SYSTEM_ACTOR } from "../local-payments/local-refund.service";

export interface InitializeEscrowInput {
  cartId: string;
  deliveryAddress: string;
  deliveryCountry: string;
  /** The total on the buyer's screen, in minor units. Nothing is charged if it is no longer right. */
  expectedTotal?: number;
}

/** Where the payment page sends the buyer back to. */
function returnUrl(reference: string): string {
  const base = (process.env.PUBLIC_API_URL ?? `${env.publicStoreBaseUrl}/api`).replace(/\/+$/, "");
  return `${base}/local-payments/return?ref=${encodeURIComponent(reference)}`;
}

/** How much of these products this buyer's own unpaid orders are holding, so coming back to pay for the last one still works. */
async function heldByBuyer(buyerId: string, productId: string): Promise<number> {
  const held = await prisma.orderItem.aggregate({
    where: { productId, order: { buyerId, status: "PENDING", escrowType: "DOMESTIC_AFRICA", createdAt: { gt: new Date(Date.now() - 30 * 60_000) }, paystackTransaction: { is: { provider: "nomba", status: "PENDING", checkoutUrl: { not: null } } } } },
    _sum: { quantity: true },
  });
  return held._sum.quantity ?? 0;
}

/** This buyer's unpaid order for exactly the same things, made in the last half hour. */
async function openCheckout(buyerId: string, vendorId: string, deliveryAddress: string, totalAmount: number, items: { productId: string; quantity: number }[]) {
  const recent = await prisma.order.findMany({
    where: {
      buyerId, vendorId, deliveryAddress, totalAmount, status: "PENDING", escrowType: "DOMESTIC_AFRICA", createdAt: { gt: new Date(Date.now() - 30 * 60_000) },
      paystackTransaction: { is: { provider: "nomba", status: "PENDING", checkoutUrl: { not: null } } },
    },
    include: { items: { select: { productId: true, quantity: true } }, paystackTransaction: true },
    orderBy: { createdAt: "desc" }, take: 5,
  });
  const list = (lines: { productId: string; quantity: number }[]) => lines.map((line) => `${line.productId}:${line.quantity}`).sort().join("|");
  const same = recent.find((order) => list(order.items) === list(items));
  const payment = same?.paystackTransaction;
  return same && payment?.checkoutUrl
    ? { authorizationUrl: payment.checkoutUrl, reference: payment.reference, orderId: same.id, amount: payment.amount, currency: payment.currency }
    : null;
}

/** What was just paid for leaves the basket. Anything else in it stays. */
async function clearPaidItems(orderId: string): Promise<void> {
  try {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { buyerId: true, items: { select: { productId: true } } } });
    if (order?.items) await prisma.cartItem.deleteMany({ where: { cart: { buyerId: order.buyerId }, productId: { in: order.items.map((item) => item.productId) } } });
  } catch (error) {
    logger.error("Basket could not be cleared after payment", { orderId, error: String(error) });
  }
}

/** Everything a local payment for this buyer's basket needs: who takes it, the items, the delivery and the total. */
async function priceLocalBasket(buyerId: string, deliveryCountry: string) {
  if (!paystack.isConfigured() && !nomba.isConfigured()) {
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
    if (item.product.stock < item.quantity && item.product.stock + await heldByBuyer(buyerId, item.productId) < item.quantity) throw new AppError(`Insufficient stock for "${item.product.title}"`, 400);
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
  const market = localMarket(domesticVendorCountry);
  const currency = market?.currency ?? "GHS";
  // Admin allows one company per country at a time, so there is never a choice to make here.
  const providerConfig = market
    ? await prisma.escrowProviderConfig.findFirst({
        where: {
          countryCode: market.countryCode,
          currency,
          provider: { in: ["nomba", "paystack"] },
          enabled: true,
          payoutSupported: true,
        },
        orderBy: { provider: "asc" },
      })
    : null;
  if (!providerConfig) {
    throw new AppError("Checkout is not available for this vendor country yet", 409, { country: domesticVendorCountry, currency });
  }
  const provider = asLocalProvider(providerConfig.provider);
  if (!isProviderReady(provider)) throw new AppError(`${PROVIDER_NAME[provider]} is not configured`, 503);
  // Prices are charged as they stand, so a store priced in another currency can't be paid this way.
  if (cart.items.some((item) => item.product.currency.toUpperCase() !== currency)) {
    throw new AppError(`This store's prices aren't in ${currency}, so it can't be paid this way`, 409, undefined, "PRICE_CURRENCY");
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
    country: deliveryCountry,
    weightGrams: cart.items.reduce((sum, item) => sum + (item.product.weightGrams ?? 0) * item.quantity, 0),
    currency,
  });
  if (!delivery.ok) throw new AppError(`This store doesn't deliver to ${deliveryCountry}.`, 400, undefined, "DELIVERY_NOT_AVAILABLE");
  const zone = delivery.zone;
  const deliveryFee = delivery.feeMinor;
  const commission = await resolveVendorCommission(vendorId, subtotal);
  if (!commission.canReceiveOrders) {
    throw new AppError("This vendor's plan does not allow receiving orders", 403);
  }
  const platformFee = calculatePlatformFee(subtotal, commission.platformFeeBps);
  const grandTotal = subtotal + deliveryFee;
  const vendorEarnings = grandTotal - platformFee;
  return { cart, vendorId, market, provider, currency, pricedItems, business, zone, subtotal, deliveryFee, commission, platformFee, grandTotal, vendorEarnings };
}

export const paystackService = {
  /** How this basket can be paid inside its own country, with the exact total. Null when it can't, for any reason. */
  async localOption(buyerId: string, deliveryCountry: string) {
    const to = localMarket(deliveryCountry);
    if (!to) return null;
    try {
      const priced = await priceLocalBasket(buyerId, deliveryCountry);
      if (priced.market?.countryCode !== to.countryCode) return null;
      return { provider: priced.provider, countryCode: to.countryCode, currency: priced.currency, subtotal: priced.subtotal, delivery: priced.deliveryFee, total: priced.grandTotal };
    } catch (error) {
      if (error instanceof AppError) return null;
      throw error;
    }
  },

  /**
   * Initialize a domestic escrow checkout via Paystack.
   * Creates Order(s) in PENDING state, creates PaystackTransaction,
   * returns Paystack checkout URL for the buyer.
   */
  async initializeEscrowCheckout(
    buyerId: string,
    input: InitializeEscrowInput,
  ): Promise<{ authorizationUrl: string; reference: string; orderId: string; amount: number; currency: string }> {
    const { cart, vendorId, provider, currency, pricedItems, business, zone, subtotal, deliveryFee, commission, platformFee, grandTotal, vendorEarnings } =
      await priceLocalBasket(buyerId, input.deliveryCountry);
    if (input.expectedTotal !== undefined && input.expectedTotal !== grandTotal) {
      throw new AppError("The price changed. Check the new total, then pay.", 409, undefined, "TOTAL_CHANGED");
    }

    // Generate unique reference
    const reference = `eki-escrow-${crypto.randomBytes(12).toString("hex")}`;

    // Get buyer email
    await assertSameAccountWorld(buyerId, [vendorId]);
    await assertNoBreak([vendorId]);
    const accountIsTest = await viewerIsTest(buyerId);
    const buyer = await prisma.user.findUnique({ where: { id: buyerId }, select: { email: true } });
    if (!buyer) throw new AppError("Buyer not found", 404);

    // Tapping Pay again, or coming back to it, opens the page already made instead of a second order.
    const already = provider === "nomba" ? await openCheckout(buyerId, vendorId, input.deliveryAddress, grandTotal, pricedItems) : null;
    if (already) return already;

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
          provider,
        },
      });

      return { orderId: order.id };
    }));

    void dispatchNotificationsAfterCommit();

    if (provider === "nomba") {
      try {
        const checkout = await nomba.createCheckout({
          reference, amountKobo: grandTotal, email: buyer.email, callbackUrl: returnUrl(reference), metadata: { orderId },
        });
        await prisma.paystackTransaction.update({ where: { reference }, data: { providerOrderId: checkout.orderId || null, checkoutUrl: checkout.url } });
        return { authorizationUrl: checkout.url, reference, orderId, amount: grandTotal, currency };
      } catch (error) {
        logger.error("Nomba checkout could not be opened", { orderId, error: error instanceof Error ? error.message : String(error) });
        // The buyer never got a page to pay on, so nothing can have been paid.
        await closeUnpaidLocalOrder(orderId).catch((closeError) => logger.error("Unpaid order could not be closed", { orderId, error: String(closeError) }));
        throw new AppError("We couldn't open the payment page. You haven't been charged. Please try again.", 502, undefined, "PAYMENT_PAGE_FAILED");
      }
    }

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
  async handleChargeSuccess(reference: string, paystackData: unknown, from: { provider: "paystack" | "nomba"; transactionId?: string } = { provider: "paystack" }): Promise<void> {
    const tx = await prisma.paystackTransaction.findUnique({ where: { reference } });
    if (!tx) {
      logger.warn("Paystack webhook: unknown reference", { reference });
      return;
    }
    if (asLocalProvider(tx.provider) !== from.provider) {
      logger.error("Payment message came from the wrong company", { reference, from: from.provider });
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
          stripeEventId: `${from.provider}:${reference}`, // reuse stripeEventId field for Paystack
          eventType: `${from.provider}.charge.success`,
          provider: from.provider,
          status: "PROCESSING",
          orderId: tx.orderId,
        },
      });
    } catch (error: unknown) {
      // Unique constraint violation = duplicate webhook
      if ((error as any)?.code === "P2002") {
        // Written down but never finished means the save after it failed. Carry on, or the paid order stays unpaid for good.
        const before = await prisma.webhookEvent.findUnique({ where: { stripeEventId: `${from.provider}:${reference}` }, select: { status: true } });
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
        where: { stripeEventId: `${from.provider}:${reference}` },
        data: { status: "IGNORED", processedAt: new Date() },
      });
      return;
    }

    const firstTime = await retryLostRace(() => prisma.$transaction(async (db) => {
      // Mark transaction SUCCESS (conditional — mirrors the Stripe webhook's
      // updateMany guard so a replayed/out-of-order event can't reprocess).
      const txUpdate = await db.paystackTransaction.updateMany({
        where: { id: tx.id, status: { not: "SUCCESS" } },
        data: { status: "SUCCESS", paystackResponse: paystackData as object, ...(from.transactionId ? { providerTransactionId: from.transactionId } : {}) },
      });
      let late = false;

      if (txUpdate.count > 0) {
        // Only PENDING orders transition — an already-secured/cancelled order
        // must not be silently overwritten by a replayed webhook.
        const orderUpdate = await db.order.updateMany({
          where: { id: tx.orderId, status: "PENDING" },
          data: { status: "PAYMENT_SECURED" },
        });
        late = orderUpdate.count === 0;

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
              description: `${PROVIDER_NAME[from.provider]} payment secured for order ${tx.orderId}`,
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
        where: { stripeEventId: `${from.provider}:${reference}` },
        data: { status: "PROCESSED", processedAt: new Date() },
      });
      return late ? "late" : txUpdate.count > 0;
    }));
    if (!firstTime) return;
    if (firstTime === "late") {
      // Paid on a page left open after the order closed. The goods are no longer held, so the money goes back.
      logger.warn("Payment arrived after its order closed, refunding", { reference, orderId: tx.orderId });
      await refundLocalPayment({ orderId: tx.orderId, actorId: SYSTEM_ACTOR, reason: "Paid after the order was closed", finalStatus: "CANCELLED" })
        .catch((error) => logger.error("Late payment refund failed, it will be tried again", { orderId: tx.orderId, error: String(error) }));
      return;
    }
    await clearPaidItems(tx.orderId);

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
  async verifyTransaction(reference: string, buyerId: string): Promise<{ status: string; orderId: string; payUrl?: string }> {
    const tx = await prisma.paystackTransaction.findUnique({ where: { reference } });
    if (!tx) throw new AppError("Transaction not found", 404);

    // Verify ownership
    const order = await prisma.order.findUnique({ where: { id: tx.orderId }, select: { buyerId: true } });
    if (!order || order.buyerId !== buyerId) throw new AppError("Forbidden", 403);

    // Paid after the order closed: the money goes back, so it must not look like a finished order.
    const paid = async () => {
      const now = await prisma.order.findUnique({ where: { id: tx.orderId }, select: { status: true } });
      return { status: now && ["FAILED", "CANCELLED", "REFUNDED"].includes(now.status) ? "returned" : "success", orderId: tx.orderId };
    };
    if (tx.status === "SUCCESS" || tx.status === "REVERSED") return paid();

    if (asLocalProvider(tx.provider) === "nomba") {
      // Nomba not answering says nothing about the money, so the buyer is told it isn't confirmed yet.
      const state = await settleNombaPayment(reference).catch((error: unknown) => {
        logger.warn("Nomba could not be asked about a payment", { reference, error: error instanceof Error ? error.message : String(error) });
        return "open" as const;
      });
      if (state === "paid") return paid();
      if (state === "failed" || (tx.status === "FAILED" && state !== "held")) return { status: "failed", orderId: tx.orderId };
      return { status: "pending", orderId: tx.orderId, ...(state !== "held" && tx.checkoutUrl ? { payUrl: tx.checkoutUrl } : {}) };
    }

    // Call Paystack verify API
    const result = await paystack.verifyTransaction(reference);

    if (result.status === "success" && (tx.status as string) !== "SUCCESS") {
      // Process it as if webhook came
      await this.handleChargeSuccess(reference, result);
      return paid();
    }

    return { status: result.status, orderId: tx.orderId };
  },
};
