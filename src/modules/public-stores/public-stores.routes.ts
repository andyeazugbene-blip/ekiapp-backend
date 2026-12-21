import { Router } from "express";

import { optionalAuthenticate } from "../../middlewares/authenticate";
import { emailCodeRateLimiter } from "../../middlewares/rate-limit";
import { asyncHandler } from "../../shared/utils/async-handler";
import {
  confirmWebStoreFollow,
  createPublicStoreCheckoutSession,
  getPublicMenu,
  getPublicStorePromo,
  getPublicStore,
  requestGlobalPublicStoreOrderLookup,
  removeWebStoreFollow,
  requestPublicStoreOrderLookup,
  requestWebStoreFollow,
  trackPublicStoreEvent,
  listPublicStoreProducts,
  quotePublicMeals,
  verifyPublicStoreOrderLookup,
  verifyGlobalPublicStoreOrderLookup,
} from "./public-stores.controller";

/**
 * Public storefront router — no authentication required.
 * Mounted at /api/public/stores.
 */
export const publicStoresRouter = Router();

publicStoresRouter.post("/order-lookup/request", asyncHandler(requestGlobalPublicStoreOrderLookup));
publicStoresRouter.post("/order-lookup/verify", asyncHandler(verifyGlobalPublicStoreOrderLookup));
publicStoresRouter.post("/follow/remove", asyncHandler(removeWebStoreFollow));
publicStoresRouter.post("/:slug/follow/request", emailCodeRateLimiter, asyncHandler(requestWebStoreFollow));
publicStoresRouter.post("/:slug/follow/confirm", emailCodeRateLimiter, asyncHandler(confirmWebStoreFollow));
publicStoresRouter.get("/:slug", asyncHandler(getPublicStore));
publicStoresRouter.get("/:slug/products", asyncHandler(listPublicStoreProducts));
publicStoresRouter.get("/:slug/promo/:code", asyncHandler(getPublicStorePromo));
publicStoresRouter.post("/:slug/events", optionalAuthenticate, asyncHandler(trackPublicStoreEvent));
publicStoresRouter.get("/:slug/menu", asyncHandler(getPublicMenu));
publicStoresRouter.post("/:slug/menu/quote", asyncHandler(quotePublicMeals));
publicStoresRouter.post("/:slug/checkout", optionalAuthenticate, asyncHandler(createPublicStoreCheckoutSession));
publicStoresRouter.post("/:slug/order-lookup/request", asyncHandler(requestPublicStoreOrderLookup));
publicStoresRouter.post("/:slug/order-lookup/verify", asyncHandler(verifyPublicStoreOrderLookup));
