import { Router } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { asyncHandler } from "../../shared/utils/async-handler";
import { getLocalPaymentOption, initializePaystackPayment, verifyPaystackPayment } from "../paystack/paystack.controller";
import { handleNombaWebhook, localPaymentReturn } from "./local-payments.controller";

/** Paying inside one African country, whichever company is switched on there. */
export const localPaymentsRouter = Router();
localPaymentsRouter.get("/return", asyncHandler(localPaymentReturn));
localPaymentsRouter.get("/option", authenticate, asyncHandler(getLocalPaymentOption));
localPaymentsRouter.post("/initialize", authenticate, asyncHandler(initializePaystackPayment));
localPaymentsRouter.get("/verify/:reference", authenticate, asyncHandler(verifyPaystackPayment));

export const nombaRouter = Router();
nombaRouter.post("/webhook", asyncHandler(handleNombaWebhook));
