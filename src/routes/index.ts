import { Router } from "express";

import { swaggerSpec } from "../lib/swagger";
import { addressesRouter } from "../modules/addresses/addresses.routes";
import { adminRouter } from "../modules/admin/admin.routes";
import { campaignsRouter } from "../modules/campaigns/campaigns.routes";
import { authRouter } from "../modules/auth/auth.routes";
import { automationVendorRouter } from "../modules/automation/automation.routes";
import { gdprRouter } from "../modules/auth/gdpr.routes";
import { buyerWalletRouter } from "../modules/buyer-wallet/buyer-wallet.routes";
import { cartRouter } from "../modules/cart/cart.routes";
import { deliveryRouter } from "../modules/delivery/delivery.routes";
import { healthRouter } from "../modules/health/health.routes";
import { internalRouter } from "../modules/internal/internal.routes";
import { resendWebhookRouter } from "../modules/communications/resend-webhook.routes";
import { whatsAppWebhookRouter } from "../modules/communications/whatsapp-webhook.routes";
import { unsubscribeRouter } from "../modules/communications/unsubscribe.routes";
import { messagesRouter } from "../modules/messages/messages.routes";
import { notificationsRouter } from "../modules/notifications/notifications.routes";
import { ordersRouter } from "../modules/orders/orders.routes";
import { disputesRouter } from "../modules/disputes/disputes.routes";
import { paymentsRouter } from "../modules/payments/payments.routes";
import { payoutRequestsRouter } from "../modules/payouts/payouts.routes";
import { productsRouter } from "../modules/products/products.routes";
import { promosRouter, bundlesRouter, flashSalesRouter } from "../modules/promos/promos.routes";
import { privateLinksRouter, publicStoresRouter } from "../modules/public-stores/public-stores.routes";
import {
  adminRenewalsRouter,
  adminSubscriptionsRouter,
  buyerPaymentMethodsRouter,
  buyerSubscriptionsRouter,
  regularDeliveriesVendorRouter,
  renewalsRouter,
  subscriptionOffersRouter,
} from "../modules/regular-deliveries/regular-deliveries.routes";
import { growthRouter } from "../modules/growth/growth.routes";
import { appWelcomeSellerRouter, earlyAccessSellerRouter, loyaltyRouter, loyaltySellerRouter, newBuyerOfferSellerRouter, webOrdersRouter } from "../modules/growth/app-welcome.routes";
import { followsRouter } from "../modules/follows/follows.routes";
import { campaignsSellerRouter, reviewCardsSellerRouter, seasonsSellerRouter, storeMessagesRouter } from "../modules/growth/campaigns.routes";
import { supplyRouter } from "../modules/supply/supply.routes";
import { homeCookRouter } from "../modules/home-cook/home-cook.routes";
import { communityBuyRouter, organiserRouter, supplierRouter } from "../modules/community-buy/community-buy.routes";
import { paystackRouter } from "../modules/paystack/paystack.routes";
import { localPaymentsRouter, nombaRouter } from "../modules/local-payments/local-payments.routes";
import { pushTokensRouter } from "../modules/push-tokens/push-tokens.routes";
import { referralsRouter } from "../modules/referrals/referrals.routes";
import { reportsRouter } from "../modules/reports/reports.routes";
import { reviewsRouter } from "../modules/reviews/reviews.routes";
import { adminRewardsRouter, rewardsRouter as rewardsRouter_ } from "../modules/rewards/rewards.routes";
import { giftCardsRouter as giftCardsRouter_ } from "../modules/gift-cards/gift-cards.routes";
import { shipmentsRouter } from "../modules/shipments/shipments.routes";
import { stripeRouter } from "../modules/stripe/stripe.routes";
import { subscriptionsRouter } from "../modules/subscriptions/subscriptions.routes";
import { vendorAccountRouter } from "../modules/subscriptions/subscriptions.routes";
import { uploadsRouter } from "../modules/uploads/uploads.routes";
import { vendorsRouter } from "../modules/vendors/vendors.routes";

/** The full list of endpoints helps an attacker more than a visitor, so the live site keeps it closed. */
export const docsOpen = (settings: NodeJS.ProcessEnv): boolean =>
  settings.DISABLE_DOCS !== "true" && (settings.NODE_ENV !== "production" || settings.ENABLE_DOCS === "true");

export const apiRouter = Router();

// Swagger UI: for developers. Closed on the live site unless ENABLE_DOCS=true, and anywhere with DISABLE_DOCS=true.
// Serves a custom HTML page that loads Swagger UI from CDN (serverless-compatible)
const enableDocs = docsOpen(process.env);
if (enableDocs) {
  const serveSpec = (_req: import("express").Request, res: import("express").Response) => {
    res.json(swaggerSpec);
  };

  apiRouter.get("/docs.json", serveSpec);
  // OpenAPI aliases — all return the same spec
  apiRouter.get("/openapi.json", serveSpec);
  apiRouter.get("/api-json", serveSpec);
  apiRouter.get("/swagger.json", serveSpec);

  apiRouter.get("/docs", (_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Italian Marketplace API</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = function() {
      SwaggerUIBundle({
        url: '/api/docs.json',
        dom_id: '#swagger-ui',
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: 'StandaloneLayout'
      });
    };
  </script>
</body>
</html>`);
  });
}

apiRouter.use(healthRouter);
apiRouter.use("/auth", authRouter);
apiRouter.use("/me", gdprRouter);
apiRouter.use("/admin", adminRouter);
apiRouter.use("/public/stores", publicStoresRouter);
apiRouter.use("/public", privateLinksRouter);
apiRouter.use("/vendors", vendorsRouter);
apiRouter.use("/products", productsRouter);
apiRouter.use("/cart", cartRouter);
apiRouter.use("/delivery", deliveryRouter);
apiRouter.use("/orders", ordersRouter);
apiRouter.use("/disputes", disputesRouter);
apiRouter.use("/payments", paymentsRouter);
apiRouter.use("/payout-requests", payoutRequestsRouter);
apiRouter.use("/notifications", notificationsRouter);
apiRouter.use("/conversations", messagesRouter);
apiRouter.use("/addresses", addressesRouter);
apiRouter.use("/uploads", uploadsRouter);
apiRouter.use("/shipments", shipmentsRouter);
apiRouter.use("/wallet", buyerWalletRouter);
apiRouter.use("/promo-codes", promosRouter);
apiRouter.use("/promos", promosRouter);
apiRouter.use("/bundles", bundlesRouter);
apiRouter.use("/flash-sales", flashSalesRouter);
apiRouter.use("/referrals", referralsRouter);
apiRouter.use("/subscriptions", subscriptionsRouter);
apiRouter.use("/vendor", vendorAccountRouter);
apiRouter.use("/vendor", automationVendorRouter);
apiRouter.use("/vendor", regularDeliveriesVendorRouter);
apiRouter.use("/growth/app-welcome", appWelcomeSellerRouter);
apiRouter.use("/growth/loyalty", loyaltySellerRouter);
apiRouter.use("/growth/early-access", earlyAccessSellerRouter);
apiRouter.use("/growth/new-buyer-offer", newBuyerOfferSellerRouter);
apiRouter.use("/loyalty", loyaltyRouter);
apiRouter.use("/growth/campaigns", campaignsSellerRouter);
apiRouter.use("/growth/seasons", seasonsSellerRouter);
apiRouter.use("/growth/review-cards", reviewCardsSellerRouter);
apiRouter.use("/store-messages", storeMessagesRouter);
apiRouter.use("/growth", growthRouter);
apiRouter.use("/web-orders", webOrdersRouter);
apiRouter.use("/follows", followsRouter);
apiRouter.use("/home-cook", homeCookRouter);
apiRouter.use("/supply", supplyRouter);
apiRouter.use("/subscription-offers", subscriptionOffersRouter);
apiRouter.use("/renewals", renewalsRouter);
apiRouter.use("/buyer/payment-methods", buyerPaymentMethodsRouter);
apiRouter.use("/buyer/subscriptions", buyerSubscriptionsRouter);
// Admin RD controls — part of the single main admin panel (Final Client Decisions 2 + 3).
apiRouter.use("/admin/subscriptions", adminSubscriptionsRouter);
apiRouter.use("/admin/renewals", adminRenewalsRouter);
apiRouter.use("/community-buy", communityBuyRouter);
apiRouter.use("/organiser", organiserRouter);
apiRouter.use("/supplier", supplierRouter);
apiRouter.use("/push-tokens", pushTokensRouter);
apiRouter.use("/paystack", paystackRouter);
apiRouter.use("/nomba", nombaRouter);
apiRouter.use("/local-payments", localPaymentsRouter);
apiRouter.use("/reports", reportsRouter);
apiRouter.use("/reviews", reviewsRouter);
apiRouter.use("/rewards", rewardsRouter_);
apiRouter.use("/gift-cards", giftCardsRouter_);
apiRouter.use("/campaigns", campaignsRouter);
apiRouter.use("/stripe", stripeRouter);
apiRouter.use("/internal", internalRouter);
// Public, token-authenticated marketing unsubscribe (email link + RFC 8058 one-click).
apiRouter.use("/resend", resendWebhookRouter);
apiRouter.use("/whatsapp", whatsAppWebhookRouter);
apiRouter.use("/unsubscribe", unsubscribeRouter);

