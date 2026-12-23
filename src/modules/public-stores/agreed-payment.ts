import crypto from "crypto";
import { Prisma } from "@prisma/client";

import { logger } from "../../lib/logger";
import { waitAfterLostRace } from "../../lib/lost-race";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { holdGiftCard } from "../gift-cards/gift-card-payment";
import { closeIfGiftCardChanged, remainderLine, settleWithGiftCard } from "./gift-card-settle";
import { shareForStore, shareOf } from "./share-results";
import { ensureGuestBuyer, resumeCheckoutAttempt, type CheckoutSessionResult, type PublicStoreCheckoutInput } from "./public-stores.service";
import { releaseUnpaidCheckout } from "./unpaid-checkout";

export type AgreedBuyer = Pick<PublicStoreCheckoutInput, "signedInUserId" | "email" | "phone" | "firstName" | "lastName" | "country"> & { giftCardCode?: string; share?: ReturnType<typeof shareOf> };

export interface AgreedPayment {
  /** Where the buyer lands after paying. */
  vendor: { id: string; storeSlug: string; storeName: string };
  /** Every seller in this payment, when there is more than one. */
  vendorIds?: string[];
  buyer: AgreedBuyer;
  currency: string;
  /** Unique per payment, so a second tap or a second tab gets the same payment page. */
  attemptKey: string;
  source: string;
  deliveryAddress?: string;
  /** Where the buyer goes back to if they close the payment page. */
  returnPath: string;
  lines: { name: string; description?: string; amountInCents: number }[];
  /** Creates the orders inside the saving transaction and returns them. */
  place: (tx: Prisma.TransactionClient, context: { checkoutId: string; buyer: { id: string; guestLinkPending: boolean } }) => Promise<{ id: string; orderNumber: string }[]>;
}

/** The key a payment link uses. Someone holding only the link can't work out another one. */
export const agreedAttemptKey = (kind: string, id: string, part: string | number): string => crypto.createHash("sha256").update(`${kind}:${id}:${part}`).digest("hex").slice(0, 40);

/**
 * Opens a payment page for something already agreed with the seller: an order
 * the cook added, a quote, a booking or a ticket. The money then follows the
 * same confirmed-by-Stripe path as every web order.
 */
export async function startAgreedPayment(input: AgreedPayment): Promise<CheckoutSessionResult> {
  const { vendor, currency, lines } = input;
  const base = process.env.FRONTEND_URL ?? "https://www.culinarytales.app";
  const totalInCents = lines.reduce((sum, line) => sum + line.amountInCents, 0);
  if (totalInCents <= 0) throw new AppError("The total must be more than zero", 400);
  const { giftCardCode } = input.buyer;
  await closeIfGiftCardChanged(input.attemptKey, giftCardCode);
  const earlier = await resumeCheckoutAttempt(input.attemptKey, input.vendorIds ?? [vendor.id], base, vendor.storeSlug);
  if (earlier) return earlier;
  const buyer = await ensureGuestBuyer(input.buyer);
  const slugs = input.vendorIds ? (await prisma.vendor.findMany({ where: { id: { in: input.vendorIds } }, select: { storeSlug: true } })).map((row) => row.storeSlug) : [vendor.storeSlug];
  const shareSource = shareForStore(input.buyer.share, slugs);

  const place = () => prisma.$transaction(async (tx) => {
    const checkout = await tx.checkout.create({
      data: {
        buyerId: buyer.id, totalAmount: totalInCents, currency, status: "PENDING", attemptKey: input.attemptKey, shareSource,
        metadata: { source: "public_store", kind: input.source, storeSlug: vendor.storeSlug, buyerEmail: buyer.email, buyerPhone: input.buyer.phone, deliveryAddress: input.deliveryAddress ?? "", returnPath: input.returnPath },
      },
      select: { id: true },
    });
    const orders = await input.place(tx, { checkoutId: checkout.id, buyer });
    if (giftCardCode) await holdGiftCard(tx, { code: giftCardCode, checkoutId: checkout.id });
    return { checkoutId: checkout.id, orders };
  }, { isolationLevel: "Serializable" });

  let placed: Awaited<ReturnType<typeof place>> | null = null;
  for (let tries = 0; placed === null; tries += 1) {
    try {
      placed = await place();
    } catch (error) {
      const lostRace = error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2002" || error.code === "P2034");
      if (!lostRace) throw error;
      const other = await resumeCheckoutAttempt(input.attemptKey, input.vendorIds ?? [vendor.id], base, vendor.storeSlug);
      if (other) return other;
      if (tries >= 6) throw new AppError("Lots of people are ordering right now. Please try again.", 409, undefined, "TRY_AGAIN");
      await waitAfterLostRace(tries);
    }
  }

  const { checkoutId, orders } = placed;
  const { share, paidUrl } = giftCardCode ? await settleWithGiftCard({ checkoutId, totalInCents, base, storeSlug: vendor.storeSlug }) : { share: 0, paidUrl: null };
  if (paidUrl) return { checkoutUrl: paidUrl, orderNumber: orders[0].orderNumber, checkoutId };
  const metadata = { kind: "public_store_checkout", checkoutId, buyerId: buyer.id, orderIds: orders.map((order) => order.id).join(","), vendorIds: (input.vendorIds ?? [vendor.id]).join(","), orderNumber: orders[0].orderNumber, storeSlug: vendor.storeSlug, walletDeduction: "0", promoCode: "", discountAmount: "0" };
  let sessionId: string | null = null;
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      customer_email: buyer.email,
      success_url: `${base}/store/${vendor.storeSlug}/confirmed?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}${input.returnPath}`,
      metadata,
      payment_intent_data: { metadata },
      line_items: share > 0 ? [remainderLine({ storeName: vendor.storeName, currency, amountInCents: totalInCents - share, share })] : lines.filter((line) => line.amountInCents > 0).map((line) => ({ quantity: 1, price_data: { currency, unit_amount: line.amountInCents, product_data: { name: line.name.slice(0, 250), ...(line.description ? { description: line.description.slice(0, 250) } : {}) } } })),
    }, { idempotencyKey: `web-checkout-${checkoutId}` });
    sessionId = session.id;
    if (!session.url) throw new AppError("Could not open the payment page", 502);
    await prisma.checkout.update({ where: { id: checkoutId }, data: { stripeSessionId: session.id } });
    return { checkoutUrl: session.url, orderNumber: orders[0].orderNumber, checkoutId };
  } catch (error) {
    logger.error("Could not open an agreed payment page", { checkoutId, errorMessage: error instanceof Error ? error.message : String(error) });
    if (sessionId) await stripe.checkout.sessions.expire(sessionId).catch(() => undefined);
    await releaseUnpaidCheckout(checkoutId).catch(() => undefined);
    throw new AppError("The payment page didn't open. Please try again.", 502, undefined, "PAYMENT_PAGE_FAILED");
  }
}
