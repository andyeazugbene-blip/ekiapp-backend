import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { otpService } from "../auth/otp.service";

/**
 * A web order can be placed with any email. When that email belongs to an
 * account that never proved it owns the address, the order waits
 * (Order.guestLinkPending) and the account can't see it. It joins the account
 * once the signed-in owner enters a code sent to that email, or resets the
 * password through it.
 */
const UNPAID = ["PENDING", "FAILED"] as const;

export const guestOrderLinkService = {
  async countWaiting(userId: string): Promise<number> {
    return prisma.order.count({ where: { buyerId: userId, guestLinkPending: true, status: { notIn: [...UNPAID] } } });
  },

  async sendCode(userId: string): Promise<{ waiting: number }> {
    const waiting = await this.countWaiting(userId);
    if (waiting === 0) return { waiting };
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user) throw new AppError("User not found", 404);
    await otpService.sendOtp(user.email, "guest_order_link");
    return { waiting };
  },

  async confirm(userId: string, code: string): Promise<{ linked: number }> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user) throw new AppError("User not found", 404);
    await otpService.verifyOtp(user.email, code, "guest_order_link");
    return { linked: await this.markEmailProven(userId) };
  },

  /** Call only when the account's own holder has just proved the email is theirs. */
  async markEmailProven(userId: string): Promise<number> {
    await prisma.user.updateMany({ where: { id: userId, emailVerifiedAt: null }, data: { emailVerifiedAt: new Date() } });
    const linked = await prisma.order.updateMany({ where: { buyerId: userId, guestLinkPending: true }, data: { guestLinkPending: false } });
    return linked.count;
  },

  /** Stops the account opening or changing an order that isn't confirmed as theirs. */
  async assertLinked(orderId: string, userId: string): Promise<void> {
    const waiting = await prisma.order.findFirst({ where: { id: orderId, buyerId: userId, guestLinkPending: true }, select: { id: true } });
    if (waiting) {
      throw new AppError("This order was placed on the website with your email. Open My Orders and enter the code we email you to add it to your account.", 403, undefined, "GUEST_ORDER_NOT_CONFIRMED");
    }
  },
};
