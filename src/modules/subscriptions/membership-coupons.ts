/** The Stripe side of a membership offer. Every call is safe to repeat. */
import type { MembershipOffer } from "@prisma/client";
import type Stripe from "stripe";
import { logger } from "../../lib/logger";
import { stripe } from "../../lib/stripe";
import { offerText } from "./membership-offer-rules";

const errorOf = (error: unknown) => error as { code?: string; statusCode?: number; message?: string };
const isGone = (error: unknown) => errorOf(error).code === "resource_missing" || errorOf(error).statusCode === 404;

/** Makes the coupon for this offer, or returns the one already made. `months` null runs until it is removed. */
export async function couponFor(offer: MembershipOffer, months: number | null): Promise<string> {
  const id = `eki_${offer.id}_${months ?? "always"}`;
  try {
    await stripe.coupons.create({
      id,
      name: `Eki: ${offerText(offer)}`.slice(0, 40),
      ...(offer.kind === "AMOUNT" ? { amount_off: offer.value, currency: offer.currency!.toLowerCase() } : { percent_off: offer.kind === "FREE_MONTHS" ? 100 : offer.value }),
      ...(months ? { duration: "repeating" as const, duration_in_months: months } : { duration: "forever" as const }),
      metadata: { membershipOfferId: offer.id, vendorId: offer.vendorId },
    });
  } catch (error) {
    if (errorOf(error).code !== "resource_already_exists") throw error;
  }
  return id;
}

export async function deleteCoupon(id: string | null): Promise<void> {
  if (!id) return;
  await stripe.coupons.del(id).catch((error: unknown) => {
    if (!isGone(error)) logger.warn("Could not delete a membership coupon", { couponId: id, errorMessage: errorOf(error).message });
  });
}

const discountsOf = (subscription: Stripe.Subscription): Stripe.Discount[] => subscription.discounts.filter((entry): entry is Stripe.Discount => typeof entry !== "string");
const couponIdOf = (discount: Stripe.Discount): string | undefined => (typeof discount.coupon === "string" ? discount.coupon : discount.coupon?.id);

/** Adds the coupon next to any discount already on the subscription. Repeating it changes nothing. */
export async function putOnSubscription(subscription: Stripe.Subscription, couponId: string): Promise<void> {
  const already = discountsOf(subscription);
  if (already.some((entry) => couponIdOf(entry) === couponId)) return;
  await stripe.subscriptions.update(subscription.id, { discounts: [...already.map((entry) => ({ discount: entry.id })), { coupon: couponId }], proration_behavior: "none" });
}

/** Takes this offer's discount off and leaves any other. Fine when it, or the subscription, is already gone. */
export async function takeOffSubscription(subscriptionId: string, offerId: string): Promise<void> {
  let subscription: Stripe.Subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(subscriptionId, { expand: ["discounts"] });
  } catch (error) {
    if (isGone(error)) return;
    throw error;
  }
  if (subscription.status === "canceled" || subscription.status === "incomplete_expired") return;
  const all = discountsOf(subscription);
  const others = all.filter((entry) => !couponIdOf(entry)?.startsWith(`eki_${offerId}_`));
  if (others.length === all.length) return;
  // An empty list would leave the discounts as they are; an empty text clears them.
  await stripe.subscriptions.update(subscriptionId, { discounts: others.length ? others.map((entry) => ({ discount: entry.id })) : "", proration_behavior: "none" });
}

/** Closes a payment page that is still open. PAID means the seller finished it, so it can't be closed any more. */
export async function closeCheckout(sessionId: string | null | undefined): Promise<"CLOSED" | "PAID"> {
  if (!sessionId) return "CLOSED";
  try {
    await stripe.checkout.sessions.expire(sessionId);
    return "CLOSED";
  } catch (error) {
    logger.info("Membership payment page was already closed", { sessionId, errorMessage: errorOf(error).message });
    const session = await stripe.checkout.sessions.retrieve(sessionId).catch(() => null);
    return session?.status === "complete" ? "PAID" : "CLOSED";
  }
}
