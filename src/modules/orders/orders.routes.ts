import { Router } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { asyncHandler } from "../../shared/utils/async-handler";
import {
  cancelBuyerOrder,
  completeBuyerOrder,
  getBuyerOrder,
  getVendorOrder,
  listBuyerOrders,
  listVendorOrders,
  postBuyerOrderAction,
  updateDeliveryAddress,
  updateVendorOrderStatus,
} from "./orders.controller";
import { buyerConfirmDelivery, resendBuyerDeliveryOtp } from "../paystack/escrow.controller";
import { openDispute } from "../paystack/dispute.controller";
import { buyerListDeliveryProof } from "./delivery-proof.controller";
import { confirmGuestOrders, getGuestOrders, requireLinkedOrder, sendGuestOrderCode } from "./guest-order-link.controller";
import { emailCodeRateLimiter } from "../../middlewares/rate-limit";

export const ordersRouter = Router();

ordersRouter.use(authenticate);

// Buyer: list own orders, get order detail
ordersRouter.get("/me", asyncHandler(listBuyerOrders));

// Buyer: web orders placed with this account's email that still need a code
ordersRouter.get("/guest", asyncHandler(getGuestOrders));
ordersRouter.post("/guest/send-code", emailCodeRateLimiter, asyncHandler(sendGuestOrderCode));
ordersRouter.post("/guest/confirm", emailCodeRateLimiter, asyncHandler(confirmGuestOrders));

ordersRouter.get("/:id", requireLinkedOrder, asyncHandler(getBuyerOrder));

// Buyer: mark delivered order as completed (received)
ordersRouter.post("/:id/complete", requireLinkedOrder, asyncHandler(completeBuyerOrder));

// Buyer: "I'm outside", "I've got my food", answer a new date, report a problem (food orders)
ordersRouter.post("/:id/buyer-actions", requireLinkedOrder, asyncHandler(postBuyerOrderAction));

// Buyer: cancel own order before the vendor has confirmed it (Defect F)
ordersRouter.post("/:id/cancel", requireLinkedOrder, asyncHandler(cancelBuyerOrder));

// Buyer: update delivery address on an existing order (before dispatch)
ordersRouter.patch("/:id/delivery-address", requireLinkedOrder, asyncHandler(updateDeliveryAddress));

// Buyer: confirm delivery with OTP (escrow orders)
ordersRouter.post("/:id/confirm-delivery", requireLinkedOrder, asyncHandler(buyerConfirmDelivery));
ordersRouter.post("/:id/resend-delivery-otp", requireLinkedOrder, asyncHandler(resendBuyerDeliveryOtp));

// Buyer: open dispute on escrow order
ordersRouter.post("/:id/dispute", requireLinkedOrder, asyncHandler(openDispute));

// Buyer: read delivery/pickup proof for own order (signed URLs)
ordersRouter.get("/:id/delivery-proof", requireLinkedOrder, asyncHandler(buyerListDeliveryProof));

// Vendor: list own orders, get order detail, update status
ordersRouter.get("/vendor/list", asyncHandler(listVendorOrders));
ordersRouter.get("/vendor/:id", asyncHandler(getVendorOrder));
ordersRouter.patch("/vendor/:id/status", asyncHandler(updateVendorOrderStatus));
