/** What a gift card changes about opening a payment page. */
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { formatAmountDisplay } from "../../lib/email-templates";
import { giftCardIdFor, giftCardShareOf } from "../gift-cards/gift-card-payment";
import { stripeWebhookService } from "../stripe/stripe.service";
import { cancelUnpaidCheckout, releaseUnpaidCheckout } from "./unpaid-checkout";

const PAID = "gift-card-paid";
const PREFIX = "gift_";

/** The confirmation page of an order Stripe never saw. It takes the place of Stripe's session id. */
export const giftCardPaidUrl = (base: string, storeSlug: string, checkoutId: string): string =>
  `${base}/store/${storeSlug}/confirmed?session_id=${encodeURIComponent(PREFIX + signId(PAID, checkoutId))}`;

export const readGiftCardPaid = (sessionId: string): string | null => (sessionId.startsWith(PREFIX) ? readSignedId(PAID, sessionId.slice(PREFIX.length)) : null);

/**
 * How much is left for the bank card. When the gift card covered everything the
 * orders are marked paid here, and the buyer goes straight to the confirmation.
 */
export async function settleWithGiftCard(input: { checkoutId: string; totalInCents: number; base: string; storeSlug: string }): Promise<{ share: number; paidUrl: string | null }> {
  const share = await giftCardShareOf(prisma, input.checkoutId);
  if (share < input.totalInCents) return { share, paidUrl: null };
  try {
    await stripeWebhookService.confirmGiftCardCheckout(input.checkoutId);
  } catch (error) {
    logger.error("A gift card payment did not go through", { checkoutId: input.checkoutId, errorMessage: error instanceof Error ? error.message : String(error) });
  }
  const { status } = await prisma.checkout.findUniqueOrThrow({ where: { id: input.checkoutId }, select: { status: true } });
  if (status === "SUCCEEDED") return { share, paidUrl: giftCardPaidUrl(input.base, input.storeSlug, input.checkoutId) };
  await releaseUnpaidCheckout(input.checkoutId);
  throw new AppError("The gift card payment didn't go through. Nothing was taken from the card. Please try again.", 502, undefined, "GIFT_CARD_PAYMENT_FAILED");
}

/** One line on Stripe's page for what the gift card didn't cover. */
export const remainderLine = (input: { storeName: string; currency: string; amountInCents: number; share: number }) => ({
  quantity: 1,
  price_data: { currency: input.currency, unit_amount: input.amountInCents, product_data: { name: `Your order from ${input.storeName}`.slice(0, 250), description: `After ${formatAmountDisplay(input.share, input.currency)} from your gift card` } },
});

/**
 * A payment link always uses the same key, so adding, changing or removing the
 * gift card has to close the page that is already open before a new one opens.
 */
export async function closeIfGiftCardChanged(attemptKey: string, code: string | undefined): Promise<void> {
  const open = await prisma.checkout.findUnique({ where: { attemptKey }, select: { id: true, status: true, giftCardPayments: { select: { purchasedGiftCardId: true }, take: 1 } } });
  if (!open || open.status !== "PENDING") return;
  const wanted = code ? await giftCardIdFor(code) : null;
  if (code && !wanted) throw new AppError("We don't recognise that gift card code. Check it and try again.", 404, undefined, "GIFT_CARD_NOT_FOUND");
  if ((open.giftCardPayments[0]?.purchasedGiftCardId ?? null) === wanted) return;
  if (await cancelUnpaidCheckout(open.id)) {
    await prisma.checkout.update({ where: { id: open.id }, data: { attemptKey: null } });
    return;
  }
  const now = await prisma.checkout.findUniqueOrThrow({ where: { id: open.id }, select: { status: true, stripeSessionId: true } });
  if (now.status === "PENDING") throw new AppError("A payment for this is already open. Finish it, or try again in 30 minutes.", 409, undefined, "BUYER_PAYING");
}
