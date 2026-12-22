import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { failPendingOrderAndReleaseStock } from "../orders/pending-order-stock.service";

/** Lets go of the stock and places an unpaid basket was holding. */
export async function releaseUnpaidCheckout(checkoutId: string): Promise<void> {
  const orders = await prisma.order.findMany({
    where: { checkoutId, status: "PENDING" },
    select: { id: true, items: { select: { productId: true, quantity: true, kitParts: true } }, payment: { select: { id: true } } },
  });
  for (const order of orders) {
    if (!order.payment) continue;
    const paymentId = order.payment.id;
    await prisma.$transaction((tx) => failPendingOrderAndReleaseStock(tx, { orderId: order.id, paymentId, items: order.items }));
  }
}

/** Closes the payment page first, so it can't be paid afterwards. False when it was already paid or couldn't be closed. */
export async function cancelUnpaidCheckout(checkoutId: string): Promise<boolean> {
  const checkout = await prisma.checkout.findUnique({ where: { id: checkoutId }, select: { status: true, stripeSessionId: true } });
  if (!checkout?.stripeSessionId || checkout.status !== "PENDING") return false;
  try {
    await stripe.checkout.sessions.expire(checkout.stripeSessionId);
    await releaseUnpaidCheckout(checkoutId);
    return true;
  } catch (error) {
    logger.warn("An unpaid checkout was left as it is", { checkoutId, errorMessage: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
