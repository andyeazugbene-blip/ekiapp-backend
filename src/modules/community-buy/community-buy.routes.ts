import { Router } from "express";

import {
  confirmPhoneCode,
  createDemandRequest,
  createOfferCampaign,
  createSupplierOffer,
  getMySupplierOffer,
  getOrganiserChecks,
  listMySupplierOffers,
  listOffersForOrganiser,
  reconfirmOfferExtension,
  listSupplierOfferOrders,
  registerCampaignInterest,
  sendPhoneCode,
  submitOfferCampaign,
  submitSupplierOffer,
  updateOfferCampaign,
  updateSupplierOffer,
  withdrawOfferCampaign,
  withdrawSupplierOffer,
} from "./supplier-offers.controller";

import { authenticate } from "../../middlewares/authenticate";
import { requireAppFeature } from "../../middlewares/require-app-feature";
import { requireApprovedSupplier, requireApprovedSupplierForOwnCampaign } from "../../middlewares/require-capability";
import { asyncHandler } from "../../shared/utils/async-handler";
import { launchSettingsService } from "../admin/launch-settings.service";
import { publicInterestRateLimiter } from "../../middlewares/rate-limit";
import { registerPublicCampaignInterest } from "../public-site/community-buy-page";
import {
  acceptSupplierInvitation,
  applyAsOrganiser,
  applyAsSupplier,
  pauseSupplierAccount,
  resumeSupplierAccount,
  commitToCampaign,
  confirmContributionSetup,
  confirmFulfilmentInventory,
  confirmSupplierCommitment,
  decideCampaign,
  declineSupplierCommitment,
  submitSupplierProposal,
  listMySupplierProposals,
  resubmitSupplierProposal,
  withdrawSupplierProposal,
  listCampaignSupplierProposalsForOrganiser,
  acceptSupplierProposal,
  rejectSupplierProposal,
  getCampaignAuthorisationSummary,
  getMyCampaignPayout,
  getMyPaymentProgress,
  pledgeContribution,
  reconfirmCampaign,
  addFulfilmentEvidence,
  retryContributionHold,
  startContributionCardUpdate,
  getContributionHoldAction,
  refreshContributionHold,
  withdrawContribution,
  createSupportCase,
  createOrganiserCampaign,
  createOrganiserTopUp,
  createSupplierInvitation,
  declineSupplierInvitation,
  endCampaignRescue,
  getCampaign,
  getCampaignRefundProgress,
  getCampaignUpdates,
  getContribution,
  getMyOrganiserProfile,
  getMySupplierPayment,
  getMySupplierProfile,
  getMySupportCase,
  getMyCommunityBuyOrganiserFee,
  getOrganiserFulfilment,
  getParticipantFulfilment,
  confirmFulfilmentReceipt,
  reportFulfilmentProblem,
  reportFulfilmentException,
  getMyDeliveryReference,
  verifySupplierCollectionCode,
  verifyOrganiserCollectionCode,
  getFulfilmentEvents,
  adminGetFulfilmentEvents,
  getPublicMarketConfig,
  getSupplierEmergencyContact,
  getSupplierFulfilment,
  getSupplierInvitation,
  getSupplierManifest,
  getSupplierFulfilmentDeliveries,
  getSupplierStripeConnectStatus,
  joinCampaign,
  legacyCancelFailedCampaignShim,
  legacyFulfilCampaignAnywayShim,
  listCampaignParticipants,
  listCampaigns,
  listMyContributions,
  listMySupportCases,
  listMyOrganiserCampaigns,
  listMySupplierCampaigns,
  listPublicMarketConfigs,
  listSupplierInvitations,
  listVerifiedSuppliers,
  markFulfilmentCollected,
  markFulfilmentDispatched,
  markFulfilmentReady,
  onboardSupplierStripeConnect,
  onboardOrganiserStripeConnect,
  getOrganiserStripeConnectStatus,
  refreshOrganiserStripeConnect,
  getMyOrganiserPayout,
  organiserConfirmFulfilmentCompletion,
  pauseOrganiserCampaign,
  resumeOrganiserCampaign,
  requestCampaignChange,
  requestCampaignCancellation,
  updateMyOrganiserProfile,
  postCampaignUpdate,
  publishOrganiserCampaign,
  reassignCampaignSupplier,
  refreshSupplierStripeConnect,
  requestCampaignExtension,
  retryContributionCharge,
  revokeSupplierInvitation,
  sendSupplierContactMessage,
  setFulfilmentPlan,
  startFulfilmentPacking,
  submitOrganiserCampaign,
  updateOrganiserCampaign,
  deleteOrganiserDraft,
  requestMarketNotification,
  setCampaignInventoryStatus,
  askCampaignQuestion,
  getOrganiserHistory,
  createContributionReceiptLink,
} from "./community-buy.controller";
import { hideStaffFields } from "./campaign-views";

// Public discovery + participant actions — mounted at /community-buy.
export const communityBuyRouter = Router();
communityBuyRouter.use(hideStaffFields);
communityBuyRouter.post("/campaigns/:id/interest", requireAppFeature("APP_COMMUNITY_BUY"), publicInterestRateLimiter, asyncHandler(async (request, response) => {
  response.status(201).json(await registerPublicCampaignInterest(String(request.params.id), (request.body as { email?: unknown } | undefined)?.email));
}));
communityBuyRouter.post("/markets/:country/notify-me", authenticate, asyncHandler(requestMarketNotification));
communityBuyRouter.post("/contributions/:id/receipt-link", authenticate, asyncHandler(createContributionReceiptLink));
communityBuyRouter.get("/launch-settings", asyncHandler(async (_request, response) => { response.json(await launchSettingsService.publicView()); }));
communityBuyRouter.get("/markets", asyncHandler(listPublicMarketConfigs));
communityBuyRouter.get("/markets/:country", asyncHandler(getPublicMarketConfig));
communityBuyRouter.get("/campaigns", authenticate, asyncHandler(listCampaigns));
communityBuyRouter.get("/my-contributions", authenticate, asyncHandler(listMyContributions));
communityBuyRouter.get("/support-cases", authenticate, asyncHandler(listMySupportCases));
communityBuyRouter.get("/support-cases/:id", authenticate, asyncHandler(getMySupportCase));
communityBuyRouter.get("/campaigns/:id", authenticate, asyncHandler(getCampaign));
communityBuyRouter.get("/campaigns/:id/fulfilment", asyncHandler(getParticipantFulfilment));
// M5 — participant-authorized evidence actions (requires an owned PAID contribution; enforced in the service, not here).
communityBuyRouter.post("/campaigns/:id/fulfilment/confirm-receipt", authenticate, asyncHandler(confirmFulfilmentReceipt));
communityBuyRouter.post("/campaigns/:id/fulfilment/report-problem", authenticate, asyncHandler(reportFulfilmentProblem));
// Phase 6 (delivery + collection/tracking) — participant's own delivery status/collection code.
communityBuyRouter.get("/campaigns/:id/fulfilment/my-delivery", authenticate, asyncHandler(getMyDeliveryReference));
communityBuyRouter.get("/campaigns/:id/fulfilment/events", authenticate, asyncHandler(getFulfilmentEvents));
communityBuyRouter.get("/campaigns/:id/updates", authenticate, asyncHandler(getCampaignUpdates));
// Organiser or supplier posts a real broadcast update — authorization
// (must be this campaign's organiser or supplier) is enforced in the
// service, not here, since either role is valid.
communityBuyRouter.post("/campaigns/:id/updates", authenticate, asyncHandler(postCampaignUpdate));
// Pledge — saves quantity + a reference to an already-collected payment
// method (see /buyer/payment-methods for the SetupIntent flow itself).
// No money moves until the campaign succeeds; see community-buy.
// controller.ts's pledgeContribution and its file-header comment.
communityBuyRouter.post("/campaigns/:id/contributions", authenticate, requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(pledgeContribution));
communityBuyRouter.get("/contributions/:id", authenticate, asyncHandler(getContribution));
communityBuyRouter.post("/contributions/:id/retry-charge", authenticate, asyncHandler(retryContributionCharge));

// M2 — AUTHORISE_THEN_CAPTURE participant flow (spec §16). Deliberately
// separate from the pledge/retry-charge routes above — see
// campaign-authorisation.service.ts's commit() doc comment.
communityBuyRouter.post("/campaigns/:id/commit", authenticate, requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(commitToCampaign));
communityBuyRouter.get("/campaigns/:id/authorisation-summary", authenticate, asyncHandler(getCampaignAuthorisationSummary));
communityBuyRouter.post("/contributions/:id/confirm-setup", authenticate, asyncHandler(confirmContributionSetup));
communityBuyRouter.post("/contributions/:id/withdraw", authenticate, asyncHandler(withdrawContribution));
communityBuyRouter.post("/contributions/:id/retry-hold", authenticate, asyncHandler(retryContributionHold));
communityBuyRouter.post("/contributions/:id/update-card", authenticate, asyncHandler(startContributionCardUpdate));
communityBuyRouter.get("/contributions/:id/hold-action", authenticate, asyncHandler(getContributionHoldAction));
communityBuyRouter.post("/contributions/:id/refresh-hold", authenticate, asyncHandler(refreshContributionHold));

// Buyers/organisers join a live campaign — kept on the same router since
// it's participant-facing, not an organiser-only action.
communityBuyRouter.post("/campaigns/:id/join", authenticate, requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(joinCampaign));
communityBuyRouter.post("/campaigns/:id/support-cases", authenticate, asyncHandler(createSupportCase));

// Supplier invitations — public-by-token (mandate item 7: the invitee may
// have no Eki account yet, so there is nothing to authenticate against
// until accept() itself creates one).
communityBuyRouter.get("/supplier-invitations/:token", asyncHandler(getSupplierInvitation));
communityBuyRouter.post("/supplier-invitations/:token/accept", asyncHandler(acceptSupplierInvitation));
communityBuyRouter.post("/supplier-invitations/:token/decline", asyncHandler(declineSupplierInvitation));

// Organiser — mounted at /organiser.
export const organiserRouter = Router();
organiserRouter.use(hideStaffFields);
organiserRouter.use(authenticate);

// Phase 1: Community Buys built on an approved supplier offer.
organiserRouter.get("/offers", asyncHandler(listOffersForOrganiser));
organiserRouter.post("/demand-requests", requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(createDemandRequest));
organiserRouter.get("/checks", asyncHandler(getOrganiserChecks));
organiserRouter.post("/checks/phone/send", asyncHandler(sendPhoneCode));
organiserRouter.post("/checks/phone/confirm", asyncHandler(confirmPhoneCode));
organiserRouter.post("/offer-campaigns", requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(createOfferCampaign));
organiserRouter.patch("/offer-campaigns/:id", asyncHandler(updateOfferCampaign));
organiserRouter.post("/offer-campaigns/:id/submit", requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(submitOfferCampaign));
organiserRouter.post("/offer-campaigns/:id/withdraw", asyncHandler(withdrawOfferCampaign));
organiserRouter.post("/campaigns/:id/interest", requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(registerCampaignInterest));
organiserRouter.get("/history", asyncHandler(getOrganiserHistory));
organiserRouter.get("/profile", asyncHandler(getMyOrganiserProfile));
organiserRouter.patch("/profile", asyncHandler(updateMyOrganiserProfile));
organiserRouter.post("/applications", asyncHandler(applyAsOrganiser));
organiserRouter.get("/suppliers", asyncHandler(listVerifiedSuppliers));
organiserRouter.get("/campaigns", asyncHandler(listMyOrganiserCampaigns));
organiserRouter.post("/campaigns", requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(createOrganiserCampaign));
organiserRouter.patch("/campaigns/:id", asyncHandler(updateOrganiserCampaign));
organiserRouter.delete("/campaigns/:id", asyncHandler(deleteOrganiserDraft));
// Necessary companion to supplier decline — moves a still-draft campaign
// to a different supplier so a decline is never a dead end.
organiserRouter.post("/campaigns/:id/supplier", asyncHandler(reassignCampaignSupplier));
// Supplier invitations (item 7) — create/list/revoke are organiser-only.
organiserRouter.post("/campaigns/:id/supplier-invitations", asyncHandler(createSupplierInvitation));
organiserRouter.get("/campaigns/:id/supplier-invitations", asyncHandler(listSupplierInvitations));
organiserRouter.post("/supplier-invitations/:id/revoke", asyncHandler(revokeSupplierInvitation));
organiserRouter.post("/campaigns/:id/submit", requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(submitOrganiserCampaign));
organiserRouter.post("/campaigns/:id/publish", requireAppFeature("APP_COMMUNITY_BUY"), asyncHandler(publishOrganiserCampaign));
// Phase 2 (organiser controls) — pause/resume reuse admin pause()/resume()'s
// exact status transitions, scoped to the organiser's own campaign.
organiserRouter.post("/campaigns/:id/pause", asyncHandler(pauseOrganiserCampaign));
organiserRouter.post("/campaigns/:id/resume", asyncHandler(resumeOrganiserCampaign));
// Phase 2 (organiser controls) — general change request, filed through the
// existing support-case model/admin-review flow. Separate from the
// rescue-window extension-request route above.
organiserRouter.post("/campaigns/:id/change-request", asyncHandler(requestCampaignChange));
// Phase 4 (cancellation under review) — organiser-initiated cancellation.
// Resolves immediately if no funds have been captured yet, otherwise
// routes to admin review. Separate from both routes above.
organiserRouter.post("/campaigns/:id/cancellation-request", asyncHandler(requestCampaignCancellation));
// Phase 5 (organiser<->supplier negotiation) — accept/reject are flat
// (not nested under campaigns) since ownership is derived from the
// proposal itself, same precedent as supplier-invitations/:id/revoke below.
organiserRouter.get("/campaigns/:id/proposals", asyncHandler(listCampaignSupplierProposalsForOrganiser));
organiserRouter.post("/proposals/:id/accept", asyncHandler(acceptSupplierProposal));
organiserRouter.post("/proposals/:id/reject", asyncHandler(rejectSupplierProposal));
// Rescue-window actions — doc §8. "Fulfil anyway below minimum" does not
// exist; the only paths out of RESCUE_WINDOW are a real top-up purchase,
// inviting more participants (no endpoint — just sharing), a single
// admin-approved extension, or ending the campaign into refunds.
organiserRouter.post("/campaigns/:id/rescue/top-up", asyncHandler(createOrganiserTopUp));
organiserRouter.post("/campaigns/:id/rescue/extension-request", asyncHandler(requestCampaignExtension));
organiserRouter.post("/campaigns/:id/rescue/end", asyncHandler(endCampaignRescue));
// M2 — spec §16 "POST /community-buys/:id/decision", AUTHORISE_THEN_CAPTURE
// mode only (DECISION_REQUIRED never occurs for a PLEDGE_THEN_CHARGE
// campaign, so this is a 409 there regardless).
organiserRouter.post("/campaigns/:id/decision", asyncHandler(decideCampaign));
organiserRouter.get("/campaigns/:id/participants", asyncHandler(listCampaignParticipants));
organiserRouter.get("/campaigns/:id/refund-progress", asyncHandler(getCampaignRefundProgress));
organiserRouter.get("/campaigns/:id/fulfilment", asyncHandler(getOrganiserFulfilment));
organiserRouter.post("/campaigns/:id/fulfilment/confirm-completion", asyncHandler(organiserConfirmFulfilmentCompletion));
// Phase 6 — self-fulfilled campaigns only (verifyCollectionCodeForOrganiser rejects any other campaign).
organiserRouter.post("/campaigns/:id/fulfilment/collection/verify", asyncHandler(verifyOrganiserCollectionCode));
organiserRouter.get("/campaigns/:id/organiser-fee", asyncHandler(getMyCommunityBuyOrganiserFee));
// Diaspora escrow reconciliation (final V1 settlement doc §N) — organiser
// Stripe Connect onboarding + own payout view, mirroring the supplier
// equivalents below exactly.
organiserRouter.post("/stripe-connect/onboard", asyncHandler(onboardOrganiserStripeConnect));
organiserRouter.get("/stripe-connect/status", asyncHandler(getOrganiserStripeConnectStatus));
organiserRouter.post("/stripe-connect/refresh", asyncHandler(refreshOrganiserStripeConnect));
organiserRouter.get("/campaigns/:id/payout", asyncHandler(getMyOrganiserPayout));

// TEMPORARY compatibility shim for the currently-deployed mobile app — see
// the long comment in community-buy.controller.ts. Remove once the new
// mobile UI is live and legacy usage has dropped to zero in production.
organiserRouter.post("/campaigns/:id/fulfil-anyway", asyncHandler(legacyFulfilCampaignAnywayShim));
organiserRouter.post("/campaigns/:id/cancel", asyncHandler(legacyCancelFailedCampaignShim));

// Supplier — mounted at /supplier. Community Buy Workstream 1: the
// Supplier Centre landing (profile) and applying are open to ANY
// authenticated user — no Vendor, no verification, no role required (spec
// AT-03: opening Supplier Centre without approval shows a setup state, not
// an authorization error). Only genuinely protected supplier ACTIONS
// (accepting/declining obligations, fulfilment, payment views) require an
// approved SupplierAccount, via requireApprovedSupplier() below.
export const supplierRouter = Router();
supplierRouter.use(hideStaffFields);
supplierRouter.use(authenticate);

// Phase 1: bulk offers. Any account can prepare one; approval decides what organisers see.
supplierRouter.get("/offers", asyncHandler(listMySupplierOffers));
supplierRouter.post("/offers", asyncHandler(createSupplierOffer));
supplierRouter.get("/offers/:id", asyncHandler(getMySupplierOffer));
supplierRouter.patch("/offers/:id", asyncHandler(updateSupplierOffer));
supplierRouter.post("/offers/:id/submit", asyncHandler(submitSupplierOffer));
supplierRouter.post("/offers/:id/withdraw", asyncHandler(withdrawSupplierOffer));
supplierRouter.get("/offer-orders", asyncHandler(listSupplierOfferOrders));
supplierRouter.post("/offer-extensions/:id/reconfirm", asyncHandler(reconfirmOfferExtension));
supplierRouter.post("/campaigns/:id/inventory-status", asyncHandler(setCampaignInventoryStatus));
supplierRouter.post("/campaigns/:id/question", asyncHandler(askCampaignQuestion));
supplierRouter.get("/profile", asyncHandler(getMySupplierProfile));
supplierRouter.post("/applications", asyncHandler(applyAsSupplier));
// M5 (spec §6.4 "paused: voluntarily unavailable for new work") — self-service only, no requireApprovedSupplier() gate needed since pause()/resume() enforce their own precondition (APPROVED/PAUSED respectively).
supplierRouter.post("/pause", asyncHandler(pauseSupplierAccount));
supplierRouter.post("/resume", asyncHandler(resumeSupplierAccount));
// Stripe Connect onboarding (mandate item 2) — same gate as the profile/
// application routes above (any authenticated user with a SupplierAccount
// row): a supplier must be able to get payouts-ready while still under
// review, not only after approval.
supplierRouter.post("/stripe-connect/onboard", asyncHandler(onboardSupplierStripeConnect));
supplierRouter.get("/stripe-connect/status", asyncHandler(getSupplierStripeConnectStatus));
supplierRouter.post("/stripe-connect/refresh", asyncHandler(refreshSupplierStripeConnect));
// Figma S31/S32 correction — listing/continuing OWN campaigns must survive
// pause/restriction ("existing campaigns stay unaffected"); only taking on
// NEW work (commitment/decline/proposals) stays gated to strictly APPROVED.
supplierRouter.get("/campaigns", requireApprovedSupplierForOwnCampaign(), asyncHandler(listMySupplierCampaigns));
supplierRouter.post("/campaigns/:id/supplier-commitment", requireApprovedSupplier(), asyncHandler(confirmSupplierCommitment));
supplierRouter.post("/campaigns/:id/decline", requireApprovedSupplier(), asyncHandler(declineSupplierCommitment));
// Phase 5 (organiser<->supplier negotiation) — separate from the binary
// commitment/decline above: an iterative proposal to change price/slots/
// ready-by date, gated through Eki review before the organiser ever sees it.
supplierRouter.post("/campaigns/:id/proposals", requireApprovedSupplier(), asyncHandler(submitSupplierProposal));
supplierRouter.get("/campaigns/:id/proposals", requireApprovedSupplierForOwnCampaign(), asyncHandler(listMySupplierProposals));
supplierRouter.post("/campaigns/:id/proposals/:proposalId/resubmit", requireApprovedSupplier(), asyncHandler(resubmitSupplierProposal));
supplierRouter.post("/campaigns/:id/proposals/:proposalId/withdraw", requireApprovedSupplierForOwnCampaign(), asyncHandler(withdrawSupplierProposal));
supplierRouter.get("/campaigns/:id/fulfilment", requireApprovedSupplierForOwnCampaign(), asyncHandler(getSupplierFulfilment));
supplierRouter.post("/campaigns/:id/fulfilment/confirm-inventory", requireApprovedSupplierForOwnCampaign(), asyncHandler(confirmFulfilmentInventory));
supplierRouter.post("/campaigns/:id/fulfilment/plan", requireApprovedSupplierForOwnCampaign(), asyncHandler(setFulfilmentPlan));
supplierRouter.post("/campaigns/:id/fulfilment/start-packing", requireApprovedSupplierForOwnCampaign(), asyncHandler(startFulfilmentPacking));
supplierRouter.post("/campaigns/:id/fulfilment/ready", requireApprovedSupplierForOwnCampaign(), asyncHandler(markFulfilmentReady));
supplierRouter.post("/campaigns/:id/fulfilment/dispatch", requireApprovedSupplierForOwnCampaign(), asyncHandler(markFulfilmentDispatched));
supplierRouter.post("/campaigns/:id/fulfilment/collect", requireApprovedSupplierForOwnCampaign(), asyncHandler(markFulfilmentCollected));
// Phase 6 — campaign + code alone, no contributionId needed at the counter.
supplierRouter.post("/campaigns/:id/fulfilment/collection/verify", requireApprovedSupplierForOwnCampaign(), asyncHandler(verifySupplierCollectionCode));
// M5 — same gate as every other supplier fulfilment action above.
supplierRouter.post("/campaigns/:id/fulfilment/evidence", requireApprovedSupplierForOwnCampaign(), asyncHandler(addFulfilmentEvidence));
supplierRouter.post("/campaigns/:id/fulfilment/exception", requireApprovedSupplierForOwnCampaign(), asyncHandler(reportFulfilmentException));
supplierRouter.get("/campaigns/:id/payment", requireApprovedSupplierForOwnCampaign(), asyncHandler(getMySupplierPayment));
// M2 — spec §16 "POST /community-buys/:id/reconfirm" and the
// AUTHORISE_THEN_CAPTURE-mode twin of the payment route above.
supplierRouter.post("/campaigns/:id/reconfirm", requireApprovedSupplierForOwnCampaign(), asyncHandler(reconfirmCampaign));
supplierRouter.get("/campaigns/:id/payout", requireApprovedSupplierForOwnCampaign(), asyncHandler(getMyCampaignPayout));
supplierRouter.get("/campaigns/:id/payment-progress", requireApprovedSupplierForOwnCampaign(), asyncHandler(getMyPaymentProgress));

// M4 (spec §14.3, AT-39/40/41/44) — deliberately NOT gated by
// requireApprovedSupplier() (that gate is a blunt supplierState==="APPROVED"
// boolean, see require-capability.ts). Data access here is scope-aware
// (a RESTRICTED supplier with "fulfilment_access_preserved" must still get
// through) — communityBuyManifestService's own resolveForVendor/
// resolveForAccount does the real ownership + capture + control_scope
// check, campaign by campaign, on every call.
supplierRouter.get("/campaigns/:id/manifest", asyncHandler(getSupplierManifest));
// Figma S25 — same deliberately-not-blunt-gated pattern as manifest above;
// buildFulfilmentDeliveries() additionally 403s unless deliveryResponsibility
// genuinely names this supplier (SUPPLIER or SHARED), never ORGANISER.
supplierRouter.get("/campaigns/:id/fulfilment/deliveries", asyncHandler(getSupplierFulfilmentDeliveries));
supplierRouter.post("/campaigns/:id/contributions/:contributionId/contact", asyncHandler(sendSupplierContactMessage));
supplierRouter.get("/campaigns/:id/contributions/:contributionId/emergency-contact", asyncHandler(getSupplierEmergencyContact));
