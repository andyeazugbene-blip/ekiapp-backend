/** Taking a card by tapping it on the cook's own phone, with Stripe Tap to Pay (handbook U07). */
import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { createGuestAccount } from "../public-stores/guest-account";
import { TAP_KIND, WALK_IN_DOMAIN } from "../public-stores/tap-kind";
import { releaseUnpaidCheckout } from "../public-stores/unpaid-checkout";
import { resolveCurrencyForMarket } from "../vendors/vendor-markets.service";
import type { Kitchen } from "./home-cook-setup.service";

/** Where Stripe offers Tap to Pay on an iPhone, an Android phone or both. The phone itself says whether it can. */
const TAP_COUNTRIES = new Set(["AT", "AU", "BE", "CA", "CH", "CY", "CZ", "DE", "DK", "ES", "FI", "FR", "GB", "HU", "IE", "IT", "JP", "LT", "LU", "MY", "NL", "NO", "NZ", "PL", "PT", "SE", "SG", "US"]);
const NEEDS_STATE = new Set(["AU", "CA", "US"]);
const ACCOUNT_KEPT_MS = 60 * 60_000;

let account: { country: string; readAt: number } | null = null;

/** The country of Eki's own Stripe account. Stripe takes tapped cards only there, because Eki receives the money. */
async function stripeCountry(): Promise<string | null> {
  if (account && Date.now() - account.readAt < ACCOUNT_KEPT_MS) return account.country;
  try {
    const { country } = await stripe.accounts.retrieve();
    if (!country) return null;
    account = { country: country.toUpperCase(), readAt: Date.now() };
    return account.country;
  } catch (error) {
    logger.warn("Could not read the Stripe account's country", { errorMessage: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

export function tapCountryFits(place: { countryCode: string; currency: string; localCurrency: string; accountCountry: string }): boolean {
  const country = place.countryCode.toUpperCase();
  return TAP_COUNTRIES.has(country) && country === place.accountCountry && place.currency.toUpperCase() === place.localCurrency.toUpperCase();
}

/** Why this kitchen can't take tapped cards, in words for the cook. Null when it can. */
export async function whyNoTap(kitchen: Kitchen): Promise<string | null> {
  if (!(await launchSettingsService.isOn("STALL_TAP_TO_PAY"))) return "Tapping cards on your phone isn't open yet.";
  if (kitchen.vendor.isTest) return "This is a demo store and can't take real cards.";
  const { countryCode } = kitchen.profile;
  const accountCountry = await stripeCountry();
  if (!accountCountry) return "We couldn't reach the card service. Try again, or use a payment link.";
  const localCurrency = await resolveCurrencyForMarket(countryCode);
  if (!tapCountryFits({ countryCode, currency: kitchen.vendor.currency, localCurrency, accountCountry })) return "Tapping cards isn't available in your country yet. Use a payment link instead.";
  return null;
}

/** The kitchen's location at Stripe. Buyers see its name on their receipt. */
export async function tapLocation(kitchen: Kitchen, address: string): Promise<string> {
  const { profile, vendor } = kitchen;
  if (profile.tapLocationId) return profile.tapLocationId;
  try {
    const location = await stripe.terminal.locations.create({
      display_name: vendor.storeName.slice(0, 1000),
      address: {
        line1: address.slice(0, 200), city: profile.city, country: profile.countryCode,
        ...(profile.postalCode ? { postal_code: profile.postalCode } : {}),
        ...(NEEDS_STATE.has(profile.countryCode) && profile.regionCode ? { state: profile.regionCode } : {}),
      } as Stripe.Terminal.LocationCreateParams.Address,
      metadata: { vendorId: vendor.id },
    }, { idempotencyKey: `tap-location-${vendor.id}-${profile.updatedAt.getTime()}` });
    await prisma.homeCookProfile.updateMany({ where: { id: profile.id, tapLocationId: null }, data: { tapLocationId: location.id } });
    return location.id;
  } catch (error) {
    logger.error("Could not set up card tapping for a kitchen", { vendorId: vendor.id, errorMessage: error instanceof Error ? error.message : String(error) });
    throw new AppError("The card service didn't accept your kitchen's address. Check your town and postcode in your kitchen details.", 409, undefined, "TAP_ADDRESS");
  }
}

/** A short-lived key that lets this phone, and only for this kitchen, talk to the card service. */
export async function tapToken(locationId: string): Promise<string> {
  return (await stripe.terminal.connectionTokens.create({ location: locationId })).secret;
}

/** One stand-in buyer per kitchen for people who tap and walk away. Eki never learns who they are. */
export async function walkInBuyer(vendorId: string, country: string): Promise<{ id: string }> {
  const email = `walk-in.${vendorId.toLowerCase()}${WALK_IN_DOMAIN}`;
  const find = () => prisma.user.findUnique({ where: { email }, select: { id: true } });
  return (await find()) ?? (await createGuestAccount({ email, name: "Walk-in", country })) ?? (await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } }));
}

export const tapCheckout = (input: { buyerId: string; totalAmount: number; currency: string; attemptKey: string; storeSlug: string }): Prisma.CheckoutUncheckedCreateInput => ({
  buyerId: input.buyerId, totalAmount: input.totalAmount, currency: input.currency, status: "PENDING", attemptKey: input.attemptKey,
  metadata: { source: "stall", kind: TAP_KIND, storeSlug: input.storeSlug },
});

/**
 * What the phone needs to charge the card. Asking again gives the same payment,
 * so a lost connection or a declined card never leads to a second charge.
 */
export async function tapSecret(orderId: string): Promise<string | null> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { orderNumber: true, vendorId: true, checkout: true } });
  const checkout = order?.checkout;
  if (!order || !checkout || checkout.status !== "PENDING") return null;
  if (checkout.stripePaymentIntentId) return (await stripe.paymentIntents.retrieve(checkout.stripePaymentIntentId)).client_secret;
  try {
    const intent = await stripe.paymentIntents.create({
      amount: checkout.totalAmount, currency: checkout.currency.toLowerCase(), payment_method_types: ["card_present"], capture_method: "automatic",
      description: `Eki order ${order.orderNumber}`,
      metadata: { kind: TAP_KIND, checkoutId: checkout.id, buyerId: checkout.buyerId, orderIds: orderId, vendorIds: order.vendorId ?? "", orderNumber: order.orderNumber },
    }, { idempotencyKey: `stall-tap-${checkout.id}` });
    await prisma.checkout.update({ where: { id: checkout.id }, data: { stripePaymentIntentId: intent.id } });
    return intent.client_secret;
  } catch (error) {
    logger.error("Could not start a tapped card payment", { checkoutId: checkout.id, errorMessage: error instanceof Error ? error.message : String(error) });
    // The phone never got a key for it, so nobody can pay it later.
    await releaseUnpaidCheckout(checkout.id).catch(() => undefined);
    throw new AppError("The card payment didn't start. Nothing was charged. Please try again.", 502, undefined, "TAP_FAILED");
  }
}
