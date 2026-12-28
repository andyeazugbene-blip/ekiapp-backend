import { prisma } from "./lib/prisma";
import { getOrderAgainPage } from "./modules/public-stores/order-again";
import { getQuestionPage } from "./modules/public-stores/ask-seller";
import { getPublicPollPage } from "./modules/public-stores/poll-page";
import { getReviewCardPage } from "./modules/growth/review-cards.service";
import { getSupplierInvitePage } from "./modules/public-stores/supplier-page";
import { getSeasonCardPage, getSeasonPage } from "./modules/public-stores/season-page";
import { getCookingDayCardPage } from "./modules/public-stores/share-cards";
import { getWrappedCardPage } from "./modules/home-cook/kitchen-wrapped";
import { getProfitCalculatorPage, getSellStart } from "./modules/public-site/profit-calculator.page";
import cors from "cors";
import express from "express";
import { trafficClock } from "./modules/internal/home-cook-tick";
import { followCampaignLink } from "./modules/growth/campaigns.routes";
import { getResetPasswordPage } from "./modules/auth/reset-password.page";
import { getAppRedirect } from "./modules/public-stores/app-links";
import { getRobotsTxt, getSitemap } from "./modules/public-stores/public-seo";
import helmet from "helmet";
import path from "path";
import { bootstrapAdmin } from "./modules/admin/admin-bootstrap";
import { adminRolesService } from "./modules/admin/admin-roles.service";

// Imported for its init side-effect; Sentry stays disabled if SENTRY_DSN is unset.
import "./lib/sentry";
import { swaggerSpec } from "./lib/swagger";
import { errorHandler } from "./middlewares/error-handler";
import { notFoundHandler } from "./middlewares/not-found";
import { adminRateLimiter, generalRateLimiter, plansPageRateLimiter } from "./middlewares/rate-limit";
import { resolveCorsOrigins } from "./config/cors";
import { env } from "./config/env";
import { getPublicCommunityBuyPage } from "./modules/public-site/community-buy-page";
import { logger } from "./lib/logger";
import { requestIdMiddleware } from "./middlewares/request-id";
import { requestLogger } from "./middlewares/request-logger";
import { validateInputLength } from "./middlewares/validate-input-length";
import {
  getPublicAccountDeletionPage,
  getPublicFindOrderPage,
  getPublicHelpPage,
  getPublicSellPage,
  getPublicInvitePage,
  getIdentityReturnPage,
  getStripeConnectReturnPage,
  getPublicPrivacyPage,
  getPublicTermsPage,
  getPublicRefundPolicyPage,
  getPublicCookiePolicyPage,
  getPublicSubscriptionPolicyPage,
  getPublicAcceptableUsePage,
  getPublicVendorAgreementPage,
  getPublicVendorSubscriptionPage,
  getPublicVendorPortalPage,
  getPublicBuyerCartPage,
} from "./modules/public-site/public-site.page";
import { getPublicHomePage } from "./modules/public-site/home-page";
import { choosePlan, getPlansPage, openPlanBilling, planPayment } from "./modules/public-site/plans-page";
import { getSiteFile } from "./modules/public-site/site-files";
import {
  getPublicStoreCheckoutPage,
  getPublicStoreCartPage,
  getPublicStoreConfirmedPage,
  getPublicStoreDirectoryPage,
  getPublicStoreMealPage,
  getPublicStorePage,
  getPublicStoreProductPage,
  getPrivateTrackPage,
  redirectToFindOrder,
} from "./modules/public-stores/public-stores.page";
import { getEarningsStatement } from "./modules/vendors/earnings-statement.page";
import { getKitchenSheets } from "./modules/home-cook/kitchen-sheets.page";
import { getQrCardPage } from "./modules/public-stores/qr-card";
import { rememberShare } from "./modules/public-stores/share-results";
import { getPayPage } from "./modules/public-stores/pay-page";
import { getGiftCardShop } from "./modules/public-stores/gift-card-shop";
import { getGiftPage } from "./modules/public-stores/gift-page";
import { getStallPage } from "./modules/public-stores/stall-page";
import { getTogetherPage } from "./modules/public-stores/together-page";
import { getMealBoxPage, getMealPlanPage } from "./modules/public-stores/meal-box-pages";
import { getJoinGroupPage, getOrganiserPage, getPointPage, getStartGroupPage } from "./modules/public-stores/group-pages";
import { getBookingPage, getExperiencePage, getInvitePage } from "./modules/public-stores/booking-pages";
import { apiRouter, docsOpen } from "./routes";
import { realVisitor } from "./middlewares/real-visitor";
import { getReceiptPage } from "./modules/public-site/receipts-page";

export const app = express();

// Trust the first proxy (Vercel) for correct req.ip in rate limiting, and see past Cloudflare when it is in front.
app.set("trust proxy", 1);
app.use(realVisitor);

// Hide the default `X-Powered-By: Express` header on every response.
// Set once here, so it doesn't depend on which security header rules a page gets below.
app.disable("x-powered-by");

// Security headers. The API's own pages (/api/docs) bring their own scripts, and
// server-rendered public pages use inline scripts, so each has its own rules.
const publicHtmlPaths = new Set(["/", "/sell", "/sell/profit-calculator", "/find-order", "/help", "/support", "/privacy", "/terms", "/account-deletion", "/refund-policy", "/cookie-policy", "/subscription-policy", "/acceptable-use", "/vendor-agreement", "/vendor/subscription", "/vendor", "/cart", "/checkout", "/business-portal"]);
const isPublicPage = (req: { path: string }) =>
  req.path.startsWith("/store") || req.path.startsWith("/invite/") || req.path.startsWith("/community-buy/") || req.path.startsWith("/receipt/") || publicHtmlPaths.has(req.path);

// Stores and site pages show text that sellers wrote. If a mistake ever let some
// of it run as code, it still couldn't load an outside script, call another site,
// or put the page inside someone else's.
const publicPageHelmet = helmet({
  contentSecurityPolicy: {
    directives: {
      "script-src": ["'self'", "'unsafe-inline'"],
      "script-src-attr": ["'unsafe-inline'"],
      "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      "font-src": ["'self'", "data:", "https://fonts.gstatic.com"],
      "img-src": ["'self'", "data:", "blob:", "https:"],
      "connect-src": ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
});

// Private pages opened from a signed link run their own inline scripts and show
// uploaded photos. They hold order details, so everything else stays closed:
// no outside scripts, and nothing on the page can send data to another site.
const PRIVATE_LINK_PAGES = ["/track/", "/gift/", "/gift-cards", "/group/", "/group-organiser/", "/meal-box/", "/stall/", "/together/", "/pay/", "/booking/", "/kitchen-sheets/", "/statement/", "/question/", "/order-again/", "/reset-password", "/membership"];
const privateLinkHelmet = helmet({
  contentSecurityPolicy: { directives: { "script-src": ["'self'", "'unsafe-inline'"], "script-src-attr": ["'unsafe-inline'"], "img-src": ["'self'", "data:", "https:"], "connect-src": ["'self'"] } },
});

app.use((req, res, next) => {
  if (isPublicPage(req)) {
    publicPageHelmet(req, res, next);
    return;
  }
  if (req.path === "/api/docs") {
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: false,
    })(req, res, next);
    return;
  }
  if (PRIVATE_LINK_PAGES.some((start) => req.path.startsWith(start))) {
    privateLinkHelmet(req, res, next);
    return;
  }
  helmet()(req, res, next);
});

// Request ID (before everything else for tracing)
app.use(requestIdMiddleware);

// CORS - restrict origins in production, allow all in dev.
const isProduction = process.env.NODE_ENV === "production";
const corsResolution = resolveCorsOrigins(process.env, isProduction);
if (corsResolution.rejected.length > 0) {
  logger.warn("CORS: ignored invalid origin entries (must be exact https origins, no wildcard/path)", { rejected: corsResolution.rejected });
}
if (corsResolution.source === "CORS_ORIGIN") {
  logger.warn("CORS: using legacy CORS_ORIGIN; rename it to CORS_ORIGINS");
}
const allowedOrigins = corsResolution.origins === true ? undefined : corsResolution.origins;

app.use(
  cors({
    origin: allowedOrigins ?? true,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    // X-Client-App/X-Client-Platform are sent by services/api/client.ts on
    // every request, including from the web build (Platform.OS === "web") —
    // missing from this list meant any browser-origin caller failed CORS
    // preflight outright (native app requests aren't subject to browser
    // CORS, so this only ever affected web).
    // x-2fa-code is sent by admin-web (lib/api.ts) on the automatic retry
    // of any 2FA-gated admin action (e.g. POST /admin/admins/invite) —
    // missing from this list meant the browser blocked that retry at the
    // CORS preflight stage, before it ever reached the server, which
    // surfaced to the admin as a bare "Network error" with no server log
    // at all (bug report 2026-10-05: "super admin can't invite by email").
    allowedHeaders: ["Content-Type", "Authorization", "X-Request-ID", "x-job-secret", "X-Client-App", "X-Client-Platform", "x-2fa-code"],
  }),
);

// Request logging
app.use(requestLogger);
// Ordinary visits keep timed jobs on time between the scheduled runs.
app.use(trafficClock);

// Body parsing (Stripe webhook needs raw body BEFORE json parser)
app.use("/api/stripe/webhook", express.raw({ type: "application/json" }));
app.use("/api/paystack/webhook", express.raw({ type: "application/json" }));
app.use("/api/nomba/webhook", express.raw({ type: "application/json" }));
app.use("/api/resend/webhook", express.raw({ type: "application/json" }));
app.use("/api/whatsapp/webhook", express.raw({ type: "application/json" }));
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

// Rate limiting + input validation
app.use("/api", generalRateLimiter);
app.use("/api", adminRateLimiter);
app.use(validateInputLength);

// Routes
app.use("/api", apiRouter);

// Root-level OpenAPI spec aliases (for Postman, Insomnia, openapi-generator)
// Closed on the live site, like the ones under /api.
if (docsOpen(process.env)) {
  app.get(["/openapi.json", "/api-json", "/swagger.json"], (_req, res) => res.json(swaggerSpec));
}

app.get("/assets/public-site/:version/:name", getSiteFile);
app.get("/assets/public-site/hero-phone-mockup.jpg", (_req, res) => {
  res.type("jpeg").sendFile(path.join(__dirname, "modules/public-site/hero-phone-mockup.jpg"));
});
app.get("/assets/public-site/hero-phone-mockup.png", (_req, res) => {
  res.type("png").sendFile(path.join(__dirname, "modules/public-site/hero-phone-mockup.png"));
});

// Public web routes (server-rendered pages outside /api).
app.get("/", getPublicHomePage);
app.get("/membership", (req, res, next) => {
  Promise.resolve(getPlansPage(req, res)).catch(next);
});
app.post("/membership/choose", plansPageRateLimiter, (req, res, next) => {
  Promise.resolve(choosePlan(req, res)).catch(next);
});
app.post("/membership/billing", plansPageRateLimiter, (req, res, next) => {
  Promise.resolve(openPlanBilling(req, res)).catch(next);
});
app.get("/membership/payment", (req, res, next) => {
  Promise.resolve(planPayment(req, res)).catch(next);
});
app.get("/sell", (req, res, next) => {
  Promise.resolve(getPublicSellPage(req, res)).catch(next);
});
app.get("/find-order", (req, res, next) => {
  Promise.resolve(getPublicFindOrderPage(req, res)).catch(next);
});
app.get("/help", (req, res, next) => {
  Promise.resolve(getPublicHelpPage(req, res)).catch(next);
});
app.get("/support", (req, res, next) => {
  Promise.resolve(getPublicHelpPage(req, res)).catch(next);
});
app.get("/privacy", (req, res, next) => {
  Promise.resolve(getPublicPrivacyPage(req, res)).catch(next);
});
app.get("/terms", (req, res, next) => {
  Promise.resolve(getPublicTermsPage(req, res)).catch(next);
});
app.get("/account-deletion", (req, res, next) => {
  Promise.resolve(getPublicAccountDeletionPage(req, res)).catch(next);
});
app.get("/refund-policy", (req, res, next) => {
  Promise.resolve(getPublicRefundPolicyPage(req, res)).catch(next);
});
app.get("/cookie-policy", (req, res, next) => {
  Promise.resolve(getPublicCookiePolicyPage(req, res)).catch(next);
});
app.get("/subscription-policy", (req, res, next) => {
  Promise.resolve(getPublicSubscriptionPolicyPage(req, res)).catch(next);
});
app.get("/acceptable-use", (req, res, next) => {
  Promise.resolve(getPublicAcceptableUsePage(req, res)).catch(next);
});
app.get("/vendor-agreement", (req, res, next) => {
  Promise.resolve(getPublicVendorAgreementPage(req, res)).catch(next);
});
app.get("/receipt/:token", (req, res, next) => {
  Promise.resolve(getReceiptPage(req, res)).catch(next);
});
app.get("/community-buy/:id", (req, res, next) => {
  Promise.resolve(getPublicCommunityBuyPage(req, res)).catch(next);
});
app.get("/invite/:code", (req, res, next) => {
  Promise.resolve(getPublicInvitePage(req, res)).catch(next);
});
// Stripe Connect refresh_url/return_url targets (vendor + Community Buy
// supplier onboarding) — see getStripeConnectReturnPage's doc comment.
app.get("/vendor/stripe-connect", (req, res, next) => {
  Promise.resolve(getStripeConnectReturnPage(req, res)).catch(next);
});
app.get("/organiser/stripe-connect", (req, res, next) => {
  Promise.resolve(getStripeConnectReturnPage(req, res)).catch(next);
});
// Stripe Identity return_url (vendor identity check).
app.get("/verification-callback", (req, res, next) => {
  Promise.resolve(getIdentityReturnPage(req, res)).catch(next);
});
app.get("/supplier/stripe-connect", (req, res, next) => {
  Promise.resolve(getStripeConnectReturnPage(req, res)).catch(next);
});
app.get("/vendor/subscription", (req, res, next) => {
  Promise.resolve(getPublicVendorSubscriptionPage(req, res)).catch(next);
});
app.get("/business-portal", (req, res, next) => {
  Promise.resolve(getPublicVendorSubscriptionPage(req, res)).catch(next);
});
app.get("/vendor", (req, res, next) => {
  Promise.resolve(getPublicVendorPortalPage(req, res)).catch(next);
});
app.get("/checkout",(req,res,next)=>{Promise.resolve(require("./modules/public-site/public-site.page").getPublicCheckoutPage(req,res)).catch(next)});
app.get("/cart", (req, res, next) => {
  Promise.resolve(getPublicBuyerCartPage(req, res)).catch(next);
});
app.get("/store", (req, res, next) => {
  Promise.resolve(getPublicStoreDirectoryPage(req, res)).catch(next);
});
app.use((req, res, next) => { void rememberShare(req, res, next); });
app.get("/store/:slug/product/:productId", (req, res, next) => {
  Promise.resolve(getPublicStoreProductPage(req, res)).catch(next);
});
app.get("/store/:slug/meal/:mealId", (req, res, next) => {
  Promise.resolve(getPublicStoreMealPage(req, res)).catch(next);
});
app.get("/sell/profit-calculator", (req, res, next) => {
  Promise.resolve(getProfitCalculatorPage(req, res)).catch(next);
});
app.get("/sell/start", (req, res, next) => {
  Promise.resolve(getSellStart(req, res)).catch(next);
});
// GL05: "Sell your own cooking" from a seller's page opens the invite with their own referral code.
app.get("/sell/from/:slug", (req, res, next) => {
  Promise.resolve((async () => {
    const vendor = await prisma.vendor.findUnique({ where: { storeSlug: String(req.params.slug).slice(0, 120) }, select: { storeSlug: true, isSuspended: true, isTest: true, user: { select: { referralCode: true } } } });
    const code = vendor && !vendor.isSuspended && !vendor.isTest ? vendor.user.referralCode : null;
    res.redirect(302, code ? `/invite/${encodeURIComponent(code)}?intent=sell&ref=1&from=${encodeURIComponent(vendor!.storeSlug)}` : "/sell");
  })()).catch(next);
});
app.get("/store/:slug/card/qr", (req, res, next) => {
  Promise.resolve(getQrCardPage(req, res)).catch(next);
});
app.get("/store/:slug/card/wrapped", (req, res, next) => {
  Promise.resolve(getWrappedCardPage(req, res)).catch(next);
});
app.get("/store/:slug/card/day/:dayId", (req, res, next) => {
  Promise.resolve(getCookingDayCardPage(req, res)).catch(next);
});
app.get("/store/:slug/card/review/:reviewId", (req, res, next) => {
  Promise.resolve(getReviewCardPage(req, res)).catch(next);
});
app.get("/store/:slug/card/season/:id", (req, res, next) => {
  Promise.resolve(getSeasonCardPage(req, res)).catch(next);
});
app.get("/store/:slug/season/:id", (req, res, next) => {
  Promise.resolve(getSeasonPage(req, res)).catch(next);
});
app.get("/store/:slug/group", (req, res, next) => {
  Promise.resolve(getStartGroupPage(req, res)).catch(next);
});
app.get("/store/:slug/box/:boxId", (req, res, next) => {
  Promise.resolve(getMealBoxPage(req, res)).catch(next);
});
app.get("/stall/:id", (req, res, next) => {
  Promise.resolve(getStallPage(req, res)).catch(next);
});
app.get("/together/:id", (req, res, next) => {
  Promise.resolve(getTogetherPage(req, res)).catch(next);
});
app.get("/meal-box/:token", (req, res, next) => {
  Promise.resolve(getMealPlanPage(req, res)).catch(next);
});
app.get("/store/:slug/collect/:pointId", (req, res, next) => {
  Promise.resolve(getPointPage(req, res)).catch(next);
});
app.get("/store/:slug/poll/:pollId", (req, res, next) => {
  Promise.resolve(getPublicPollPage(req, res)).catch(next);
});
app.get("/store/:slug/checkout", (req, res, next) => {
  Promise.resolve(getPublicStoreCheckoutPage(req, res)).catch(next);
});
app.get("/store/:slug/cart", (req, res, next) => {
  Promise.resolve(getPublicStoreCartPage(req, res)).catch(next);
});
app.get("/store/:slug/confirmed", (req, res, next) => {
  Promise.resolve(getPublicStoreConfirmedPage(req, res)).catch(next);
});
app.get("/store/:slug/order/:orderNumber", (req, res) => {
  redirectToFindOrder(req, res);
});
app.get("/store/:slug/track/:orderNumber", (req, res) => {
  redirectToFindOrder(req, res);
});
app.get("/track/:token", (req, res, next) => {
  Promise.resolve(getPrivateTrackPage(req, res)).catch(next);
});
app.get("/order-again/:token", (req, res, next) => {
  Promise.resolve(getOrderAgainPage(req, res)).catch(next);
});
app.get("/question/:token", (req, res, next) => {
  Promise.resolve(getQuestionPage(req, res)).catch(next);
});
app.get("/gift/:token", (req, res, next) => {
  Promise.resolve(getGiftPage(req, res)).catch(next);
});
app.get("/gift-cards", (req, res, next) => {
  Promise.resolve(getGiftCardShop(req, res)).catch(next);
});
app.get("/group/:token", (req, res, next) => {
  Promise.resolve(getJoinGroupPage(req, res)).catch(next);
});
app.get("/group-organiser/:token", (req, res, next) => {
  Promise.resolve(getOrganiserPage(req, res)).catch(next);
});
app.get("/pay/:token", (req, res, next) => {
  Promise.resolve(getPayPage(req, res)).catch(next);
});
app.get("/booking/:token", (req, res, next) => {
  Promise.resolve(getBookingPage(req, res)).catch(next);
});
app.get("/supplier/:code", (req, res, next) => {
  Promise.resolve(getSupplierInvitePage(req, res)).catch(next);
});
app.get("/invite/:token", (req, res, next) => {
  Promise.resolve(getInvitePage(req, res)).catch(next);
});
app.get("/store/:slug/experience/:id", (req, res, next) => {
  Promise.resolve(getExperiencePage(req, res)).catch(next);
});
app.get("/statement/:token", (req, res, next) => {
  Promise.resolve(getEarningsStatement(req, res)).catch(next);
});
app.get("/kitchen-sheets/:token", (req, res, next) => {
  Promise.resolve(getKitchenSheets(req, res)).catch(next);
});
app.get("/reset-password", (req, res, next) => {
  Promise.resolve(getResetPasswordPage(req, res)).catch(next);
});
// Invitations sent before the Admin address was fixed point here.
app.get("/set-password", (req, res) => {
  const token = typeof req.query.token === "string" && /^[a-f0-9]{64}$/.test(req.query.token) ? `?token=${req.query.token}` : "";
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
  res.redirect(302, `${env.adminWebUrl}/set-password${token}`);
});
app.get("/get-app", getAppRedirect);
app.get("/c/:token", (req, res, next) => {
  Promise.resolve(followCampaignLink(req, res)).catch(next);
});
app.get("/robots.txt", getRobotsTxt);
app.get("/sitemap.xml", (req, res, next) => {
  Promise.resolve(getSitemap(req, res)).catch(next);
});
app.get("/store/:slug", (req, res, next) => {
  Promise.resolve(getPublicStorePage(req, res)).catch(next);
});

// Apple App Site Association for deep linking (Universal Links)
app.get("/.well-known/apple-app-site-association", (_req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.status(200).json({
    applinks: {
      apps: [],
      details: [
        {
          // appID must be <AppleTeamID>.<BundleID> — 83BMQKN6K7 is the real
          // Apple Developer Team ID (EHIMA GROUP LTD), confirmed directly
          // from a signed EAS iOS build's credentials output. The previous
          // value here was the numeric App Store Connect app ID
          // (6776307497, matches eas.json's ascAppId), which is a different
          // identifier — Apple validates the team-ID prefix against the
          // app's actual code-signing team, so the wrong value silently
          // failed Universal Links validation on real devices (tapping a
          // culinarytales.app link always fell back to Safari).
          appID: "83BMQKN6K7.com.ekiapp.mobilee",
          // /community-buy/* — Community Buy share links
          // (getPublicCommunityBuyUrl() in the mobile app) point at
          // /community-buy/:campaignId and were missing from this list.
          paths: ["/store/*", "/product/*", "/order/*", "/chat/*", "/invite/*", "/find-order", "/community-buy/*"],
        },
      ],
    },
  });
});
app.get("/apple-app-site-association", (_req, res) => {
  res.redirect(301, "/.well-known/apple-app-site-association");
});

// Bootstrap admin on first request (before error handlers)
let bootstrapped = false;
app.use((_req, _res, next) => {
  if (!bootstrapped) {
    bootstrapped = true;
    bootstrapAdmin().catch(() => {});
    adminRolesService.seedDefaultRoles().catch(() => {});
  }
  next();
});

// Error handling
app.use(notFoundHandler);
app.use(errorHandler);


// Default export for Vercel serverless compatibility
export default app;
