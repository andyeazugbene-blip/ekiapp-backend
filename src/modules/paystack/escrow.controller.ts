import type { Request, Response } from "express";

import { AppError } from "../../shared/errors/app-error";
import { canCheckAccounts, checkNigerianAccount, listBanks } from "../local-payments/bank-accounts.service";
import { bankProviderFor } from "../local-payments/local-provider";
import { prisma } from "../../lib/prisma";
import { escrowService } from "./escrow.service";

/**
 * POST /api/vendors/me/orders/:id/confirm-escrow
 * Vendor confirms a PAYMENT_SECURED escrow order.
 */
export async function vendorConfirmEscrowOrder(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  const orderId = String(request.params.id ?? "");
  if (!orderId) throw new AppError("Order ID required", 400);

  const result = await escrowService.vendorConfirmOrder(request.user.id, orderId);
  response.status(200).json(result);
}

/**
 * POST /api/vendors/me/orders/:id/dispatch
 * Vendor marks order dispatched. Returns the delivery OTP code (shown once).
 */
export async function vendorDispatchOrder(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  const orderId = String(request.params.id ?? "");
  if (!orderId) throw new AppError("Order ID required", 400);

  const result = await escrowService.vendorDispatchOrder(request.user.id, orderId);
  response.status(200).json(result);
}

/**
 * POST /api/orders/:id/confirm-delivery
 * Buyer enters the 6-digit OTP to confirm they received the goods.
 */
export async function buyerConfirmDelivery(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  const orderId = String(request.params.id ?? "");
  if (!orderId) throw new AppError("Order ID required", 400);

  const { code } = request.body as Record<string, unknown>;
  const otpCode = typeof code === "string" && code.trim().length > 0 ? code.trim() : undefined;

  const result = await escrowService.buyerConfirmDelivery(request.user.id, orderId, otpCode);
  response.status(200).json(result);
}

/**
 * POST /api/orders/:id/resend-delivery-otp
 * Buyer requests a fresh delivery OTP on their phone.
 */
export async function resendBuyerDeliveryOtp(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  const orderId = String(request.params.id ?? "");
  if (!orderId) throw new AppError("Order ID required", 400);

  const result = await escrowService.resendBuyerDeliveryOtp(request.user.id, orderId);
  response.status(200).json(result);
}

/**
 * POST /api/vendors/me/bank-accounts
 * Register a bank account for Paystack payouts.
 */
export async function registerBankAccount(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);

  const { bankCode, accountNumber, currency, accountName } = request.body as Record<string, unknown>;
  if (typeof bankCode !== "string" || !bankCode.trim()) throw new AppError("bankCode is required", 400);
  if (typeof accountNumber !== "string" || !accountNumber.trim()) throw new AppError("accountNumber is required", 400);

  const result = await escrowService.registerBankAccount(request.user.id, {
    bankCode: bankCode.trim(),
    accountNumber: accountNumber.trim(),
    currency: typeof currency === "string" ? currency.trim() : undefined,
    accountName: typeof accountName === "string" ? accountName : undefined,
  });

  response.status(201).json(result);
}

/** GET /api/vendors/me/banks */
export async function listVendorBanks(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  response.status(200).json({ banks: await listBanks(request.user.id) });
}

/** POST /api/vendors/me/bank-accounts/check: whose account is it? Saves nothing. */
export async function checkBankAccount(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  const { bankCode, accountNumber } = request.body as Record<string, unknown>;
  if (typeof bankCode !== "string" || !bankCode.trim()) throw new AppError("bankCode is required", 400);
  if (typeof accountNumber !== "string" || !accountNumber.trim()) throw new AppError("accountNumber is required", 400);
  const vendor = await prisma.vendor.findUnique({ where: { userId: request.user.id }, select: { country: true } });
  if (!vendor) throw new AppError("Vendor profile required", 403);
  if (await bankProviderFor(vendor.country) !== "nomba") throw new AppError("Checking an account first isn't available in your country", 409);
  response.status(200).json(await checkNigerianAccount(request.user.id, { bankCode: bankCode.trim(), accountNumber: accountNumber.replace(/\s+/g, "") }));
}

/**
 * GET /api/vendors/me/bank-accounts
 * List vendor's registered bank accounts.
 */
export async function listBankAccounts(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  const [accounts, vendor] = await Promise.all([
    escrowService.listBankAccounts(request.user.id),
    prisma.vendor.findUnique({ where: { userId: request.user.id }, select: { country: true } }),
  ]);
  response.status(200).json({ accounts, canAdd: await canCheckAccounts(vendor?.country) });
}
