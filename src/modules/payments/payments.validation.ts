import { AppError } from "../../shared/errors/app-error";
import { readGift } from "../public-stores/gifts";
import type { CreatePaymentIntentFromCartInput } from "./payments.types";

export function validateCreatePaymentIntentFromCartInput(
  input: unknown,
): CreatePaymentIntentFromCartInput {
  if (!input || typeof input !== "object") {
    throw new AppError("Invalid request body", 400);
  }
  const raw = input as Record<string, unknown>;

  if (typeof raw.cartId !== "string" || raw.cartId.trim().length === 0) {
    throw new AppError("Invalid cartId", 400);
  }

  const result: CreatePaymentIntentFromCartInput = {
    cartId: raw.cartId.trim(),
  };

  // Accept either destinationZoneId (legacy) or deliveryCountry (new)
  if (typeof raw.destinationZoneId === "string" && raw.destinationZoneId.trim().length > 0) {
    result.destinationZoneId = raw.destinationZoneId.trim();
  }
  if (typeof raw.deliveryCountry === "string" && raw.deliveryCountry.trim().length > 0) {
    result.deliveryCountry = raw.deliveryCountry.trim();
  }
  if (typeof raw.deliveryAddress === "string" && raw.deliveryAddress.trim().length > 0) {
    result.deliveryAddress = raw.deliveryAddress.trim();
  }

  // Must have at least one way to resolve delivery zone
  if (!result.destinationZoneId && !result.deliveryCountry) {
    throw new AppError("Either destinationZoneId or deliveryCountry is required", 400);
  }

  // walletAmount (optional, non-negative integer)
  if (raw.walletAmount !== undefined && raw.walletAmount !== null) {
    const walletAmount = Number(raw.walletAmount);
    if (!Number.isInteger(walletAmount) || walletAmount < 0) {
      throw new AppError("walletAmount must be a non-negative integer (cents)", 400);
    }
    result.walletAmount = walletAmount;
  }

  if (Array.isArray(raw.sellerDiscountStores)) {
    result.sellerDiscountStores = raw.sellerDiscountStores.filter((id): id is string => typeof id === "string").slice(0, 50);
  }

  // The trade prices on the buyer's screen, by product. A price that changed stops the payment.
  if (raw.shownTradePrices && typeof raw.shownTradePrices === "object" && !Array.isArray(raw.shownTradePrices)) {
    result.shownTradePrices = Object.fromEntries(Object.entries(raw.shownTradePrices).filter((entry): entry is [string, number] => Number.isInteger(entry[1])).slice(0, 200));
  }

  result.gift = readGift(raw.gift);

  // promoCode (optional)
  if (typeof raw.promoCode === "string" && raw.promoCode.trim().length > 0) {
    result.promoCode = raw.promoCode.trim().toUpperCase();
  }
  if (typeof raw.promoVendorId === "string" && raw.promoVendorId.trim().length > 0) {
    result.promoVendorId = raw.promoVendorId.trim();
  }
  if (typeof raw.checkoutCurrency === "string" && raw.checkoutCurrency.trim().length > 0) {
    result.checkoutCurrency = raw.checkoutCurrency.trim();
  }

  return result;
}
