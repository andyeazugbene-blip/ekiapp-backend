import { Router } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { requireVendorProfileOrAdmin } from "../../middlewares/require-capability";
import { asyncHandler } from "../../shared/utils/async-handler";
import { plansLinkService } from "../public-site/plans-link.service";
import { membershipTrialService } from "./membership-trial.service";
import {
  activateSubscription,
  cancelSubscription,
  createBillingPortalSession,
  createCheckoutSession,
  createWebCheckoutSession,
  getCheckoutStatus,
  getPlanLimits,
  getPlans,
  getSubscription,
  getVendorAccount,
} from "./subscriptions.controller";

export const subscriptionsRouter = Router();

// Public: list available plans
subscriptionsRouter.get("/plans", asyncHandler(getPlans));
subscriptionsRouter.post("/web-checkout", asyncHandler(createWebCheckoutSession));
subscriptionsRouter.post("/billing-portal", authenticate, asyncHandler(createBillingPortalSession));

// Authenticated (vendor)
subscriptionsRouter.use(authenticate);
subscriptionsRouter.get("/me", asyncHandler(getSubscription));
subscriptionsRouter.get("/me/limits", asyncHandler(getPlanLimits));
subscriptionsRouter.get("/membership", requireVendorProfileOrAdmin(), asyncHandler(async (request, response) => {
  response.json(await membershipTrialService.status(request.user!.id));
}));
subscriptionsRouter.post("/membership/trial", requireVendorProfileOrAdmin(), asyncHandler(async (request, response) => {
  response.status(201).json(await membershipTrialService.start(request.user!.id, request));
}));
subscriptionsRouter.put("/membership/keep", requireVendorProfileOrAdmin(), asyncHandler(async (request, response) => {
  response.json(await membershipTrialService.chooseKeep(request.user!.id, request.body?.ids));
}));
subscriptionsRouter.post("/membership/swap", requireVendorProfileOrAdmin(), asyncHandler(async (request, response) => {
  response.json(await membershipTrialService.swapOut(request.user!.id, request.body?.id, request));
}));
// A one-time link to the plans page, so nobody signs in again in the browser.
subscriptionsRouter.post("/membership/plans-link", requireVendorProfileOrAdmin(), asyncHandler(async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.status(201).json(await plansLinkService.create(request.user!.id));
}));
subscriptionsRouter.post("/membership/restore", requireVendorProfileOrAdmin(), asyncHandler(async (request, response) => {
  response.json(await membershipTrialService.restore(request.user!.id));
}));
subscriptionsRouter.post("/activate", requireVendorProfileOrAdmin(), asyncHandler(activateSubscription));
subscriptionsRouter.post("/checkout", asyncHandler(createCheckoutSession));
subscriptionsRouter.get("/checkout-status", asyncHandler(getCheckoutStatus));
subscriptionsRouter.post("/cancel", asyncHandler(cancelSubscription));

export const vendorAccountRouter = Router();
vendorAccountRouter.use(authenticate);
vendorAccountRouter.get("/account", asyncHandler(getVendorAccount));
