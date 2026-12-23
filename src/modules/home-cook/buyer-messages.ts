import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { notificationsService } from "../notifications/notifications.service";
import { orderTrackUrl } from "../public-stores/order-track-link";

/** Tells a buyer about their own order: a notification for app users, and an email with the private order link for everyone. */
export async function tellBuyer(orderId: string, message: { title: string; body: string; button?: string; status?: string; dedupeKey?: string; emailToo?: boolean }): Promise<void> {
  try {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, orderNumber: true, status: true, buyerId: true, vendorId: true, buyer: { select: { email: true, name: true } }, checkout: { select: { gift: { select: { recipientName: true } } } } } });
    if (!order) return;
    // The payer hears about a gift, because Eki has no permission to message the person who gets it.
    const gift = order.checkout?.gift;
    const body = gift ? `${message.body}\n\nThis is your gift for ${gift.recipientName}. Please let them know.` : message.body;
    await notificationsService.enqueue({
      userId: order.buyerId,
      type: "ORDER_PAID",
      title: message.title,
      body,
      dedupeKey: message.dedupeKey,
      data: { type: "order_status", orderId: order.id, orderNumber: order.orderNumber, status: message.status ?? order.status },
    });
    if (message.emailToo === false) return;
    const vendor = order.vendorId ? await prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeName: true } }) : null;
    const mail = emailTemplates.orderUpdate({ title: message.title, body, orderNumber: order.orderNumber, storeName: vendor?.storeName ?? "The kitchen", url: orderTrackUrl(order.id), button: message.button ?? "See my order" });
    await enqueueEmail({ to: order.buyer.email, subject: mail.subject, html: mail.html });
  } catch (error) {
    logger.error("Could not tell the buyer about their order", { orderId, errorMessage: error instanceof Error ? error.message : String(error) });
  }
}

export async function tellCook(vendorId: string, message: { title: string; body: string; orderId?: string; data?: Record<string, unknown>; dedupeKey?: string }): Promise<void> {
  try {
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { userId: true } });
    if (!vendor) return;
    await notificationsService.enqueue({
      userId: vendor.userId,
      type: "ORDER_PAID",
      title: message.title,
      body: message.body,
      dedupeKey: message.dedupeKey,
      data: { ...(message.orderId ? { type: "new_order", orderId: message.orderId } : { type: "home_cook" }), ...message.data },
    });
  } catch (error) {
    logger.error("Could not tell the cook", { vendorId, errorMessage: error instanceof Error ? error.message : String(error) });
  }
}

export async function tellAdmins(title: string, body: string, data: Record<string, unknown>): Promise<void> {
  const admins = await prisma.user.findMany({ where: { role: "ADMIN" }, select: { id: true } });
  await Promise.all(admins.map((admin) => notificationsService.enqueue({ userId: admin.id, type: "ADMIN_BROADCAST", title, body, data: { type: "admin_alert", ...data } }).catch(() => undefined)));
}
