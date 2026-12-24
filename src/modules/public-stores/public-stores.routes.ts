import { postOrderMessage, postQuestionReply } from "./ask-seller";
import { Router } from "express";

import { optionalAuthenticate } from "../../middlewares/authenticate";
import { appPassRateLimiter, emailCodeRateLimiter, guestCheckoutRateLimiter, paymentsRateLimiter, pollVoteRateLimiter } from "../../middlewares/rate-limit";
import { launchSettingsService } from "../admin/launch-settings.service";
import { asyncHandler } from "../../shared/utils/async-handler";
import {
  confirmWebStoreFollow,
  createPublicStoreCheckoutSession,
  getPublicMenu,
  postEarlyPass,
  getPublicStorePromo,
  getPublicStore,
  requestGlobalPublicStoreOrderLookup,
  removeWebStoreFollow,
  requestPublicStoreOrderLookup,
  requestWebStoreFollow,
  postQuestionCode,
  postQuestion,
  trackPublicStoreEvent,
  listPublicStoreProducts,
  quotePublicDelivery,
  quotePublicMeals,
  verifyPublicStoreOrderLookup,
  verifyGlobalPublicStoreOrderLookup,
  postOrderAction,
  postWebReview,
  postWebReviewPhoto,
  requestDemandAlert,
  confirmDemandAlert,
  confirmNewBuyerCode,
  quoteNewBuyerOffer,
  requestNewBuyerCode,
  getPublicPoll,
  votePublicPoll,
} from "./public-stores.controller";
import { postGiftCardCheck } from "./gift-card-box";
import { postBuyGiftCard } from "./gift-card-shop";
import { postGiftArrived } from "./gift-page";
import { postCloseGroup, postStartGroup } from "./group-pages";
import { postStallOrder } from "./stall-page";
import { postTogetherOrder, postTogetherPrice } from "./together-page";
import { postMealBoxQuote, postMealBoxStart, postMealPlanAction } from "./meal-box-pages";
import { postPay } from "./pay-page";
import { getBookingCalendar, getTicketCalendar, postBookingAction, postBookingCode, postBookingRequest, postSessionCheckout, postTicketAction } from "./booking-pages";

/** Private links: whoever holds the signed token may act on that one order or payment. Mounted at /api/public. */
export const privateLinksRouter = Router();
/** What the app shows before anyone signs in. */
privateLinksRouter.get("/app-features", asyncHandler(async (_request, response) => {
  const [homeCook, suggestions] = await Promise.all([launchSettingsService.isOn("HOME_COOK"), launchSettingsService.isOn("SELLER_SUGGESTIONS")]);
  response.setHeader("cache-control", "public, max-age=60");
  response.status(200).json({ homeCook, sellerSuggestions: !homeCook || suggestions });
}));
privateLinksRouter.post("/orders/:token/actions", paymentsRateLimiter, asyncHandler(postOrderAction));
privateLinksRouter.post("/questions/:token", paymentsRateLimiter, asyncHandler(postQuestionReply));
privateLinksRouter.post("/gifts/:token/arrived", paymentsRateLimiter, asyncHandler(postGiftArrived));
privateLinksRouter.post("/gift-cards/check", paymentsRateLimiter, asyncHandler(postGiftCardCheck));
privateLinksRouter.post("/gift-cards/buy", paymentsRateLimiter, optionalAuthenticate, asyncHandler(postBuyGiftCard));
privateLinksRouter.post("/groups/:token/close", paymentsRateLimiter, asyncHandler(postCloseGroup));
privateLinksRouter.post("/meal-boxes/:token/:action", paymentsRateLimiter, asyncHandler(postMealPlanAction));
privateLinksRouter.post("/orders/:token/message", paymentsRateLimiter, asyncHandler(postOrderMessage));
privateLinksRouter.post("/orders/:token/review-photo", paymentsRateLimiter, asyncHandler(postWebReviewPhoto));
privateLinksRouter.post("/orders/:token/review", paymentsRateLimiter, asyncHandler(postWebReview));
privateLinksRouter.post("/pay/:token", paymentsRateLimiter, optionalAuthenticate, asyncHandler(postPay));
privateLinksRouter.post("/bookings/:token/:action", paymentsRateLimiter, asyncHandler(postBookingAction));
privateLinksRouter.post("/stalls/:id/order", paymentsRateLimiter, optionalAuthenticate, asyncHandler(postStallOrder));
privateLinksRouter.post("/together/:id/price", optionalAuthenticate, asyncHandler(postTogetherPrice));
privateLinksRouter.post("/together/:id/order", paymentsRateLimiter, optionalAuthenticate, asyncHandler(postTogetherOrder));
privateLinksRouter.post("/sessions/:id/checkout", paymentsRateLimiter, asyncHandler(postSessionCheckout));
privateLinksRouter.post("/orders/:token/tickets/:action", paymentsRateLimiter, asyncHandler(postTicketAction));
privateLinksRouter.get("/orders/:token/calendar.ics", asyncHandler(getTicketCalendar));
privateLinksRouter.get("/bookings/:token/calendar.ics", asyncHandler(getBookingCalendar));

/**
 * Public storefront router — no authentication required.
 * Mounted at /api/public/stores.
 */
export const publicStoresRouter = Router();

publicStoresRouter.post("/order-lookup/request", emailCodeRateLimiter, asyncHandler(requestGlobalPublicStoreOrderLookup));
publicStoresRouter.post("/order-lookup/verify", emailCodeRateLimiter, asyncHandler(verifyGlobalPublicStoreOrderLookup));
publicStoresRouter.post("/follow/remove", asyncHandler(removeWebStoreFollow));
publicStoresRouter.post("/:slug/follow/request", emailCodeRateLimiter, asyncHandler(requestWebStoreFollow));
publicStoresRouter.post("/:slug/follow/confirm", emailCodeRateLimiter, asyncHandler(confirmWebStoreFollow));
publicStoresRouter.post("/:slug/questions/code", emailCodeRateLimiter, asyncHandler(postQuestionCode));
publicStoresRouter.post("/:slug/questions/send", emailCodeRateLimiter, asyncHandler(postQuestion));
publicStoresRouter.post("/:slug/bookings/code", emailCodeRateLimiter, asyncHandler(postBookingCode));
publicStoresRouter.post("/:slug/alerts/request", emailCodeRateLimiter, asyncHandler(requestDemandAlert));
publicStoresRouter.post("/:slug/alerts/confirm", emailCodeRateLimiter, asyncHandler(confirmDemandAlert));
publicStoresRouter.post("/:slug/new-buyer/code", emailCodeRateLimiter, asyncHandler(requestNewBuyerCode));
publicStoresRouter.post("/:slug/new-buyer/confirm", emailCodeRateLimiter, asyncHandler(confirmNewBuyerCode));
publicStoresRouter.post("/:slug/new-buyer/quote", appPassRateLimiter, optionalAuthenticate, asyncHandler(quoteNewBuyerOffer));
publicStoresRouter.get("/:slug/polls/:pollId", optionalAuthenticate, asyncHandler(getPublicPoll));
publicStoresRouter.post("/:slug/polls/:pollId/vote", pollVoteRateLimiter, optionalAuthenticate, asyncHandler(votePublicPoll));
publicStoresRouter.post("/:slug/bookings", emailCodeRateLimiter, asyncHandler(postBookingRequest));
publicStoresRouter.post("/:slug/groups", paymentsRateLimiter, asyncHandler(postStartGroup));
publicStoresRouter.post("/:slug/boxes/:boxId/quote", asyncHandler(postMealBoxQuote));
publicStoresRouter.post("/:slug/boxes/:boxId/start", paymentsRateLimiter, optionalAuthenticate, asyncHandler(postMealBoxStart));
publicStoresRouter.get("/:slug", asyncHandler(getPublicStore));
publicStoresRouter.get("/:slug/products", asyncHandler(listPublicStoreProducts));
publicStoresRouter.get("/:slug/promo/:code", asyncHandler(getPublicStorePromo));
publicStoresRouter.post("/:slug/events", optionalAuthenticate, asyncHandler(trackPublicStoreEvent));
publicStoresRouter.get("/:slug/menu", optionalAuthenticate, asyncHandler(getPublicMenu));
publicStoresRouter.post("/:slug/delivery/quote", asyncHandler(quotePublicDelivery));
publicStoresRouter.post("/:slug/menu/quote", optionalAuthenticate, asyncHandler(quotePublicMeals));
publicStoresRouter.post("/:slug/early-pass", appPassRateLimiter, asyncHandler(postEarlyPass));
publicStoresRouter.post("/:slug/checkout", guestCheckoutRateLimiter, optionalAuthenticate, asyncHandler(createPublicStoreCheckoutSession));
publicStoresRouter.post("/:slug/order-lookup/request", emailCodeRateLimiter, asyncHandler(requestPublicStoreOrderLookup));
publicStoresRouter.post("/:slug/order-lookup/verify", emailCodeRateLimiter, asyncHandler(verifyPublicStoreOrderLookup));
