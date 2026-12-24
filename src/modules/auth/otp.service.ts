import crypto from "crypto";

import { prisma } from "../../lib/prisma";
import { CURSOR_ORDER_BY } from "../../shared/constants";
import { sendEmailDetailed } from "../../lib/email";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { AppError } from "../../shared/errors/app-error";
import { allowCode } from "../../shared/utils/shared-count";

const OTP_EXPIRY_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const VALID_PURPOSES = ["vendor_onboarding_email", "buyer_signup_email", "guest_order_lookup", "guest_order_link", "store_follow", "store_question", "booking_request", "demand_alert", "app_order_claim", "new_buyer_offer"] as const;
type OtpPurpose = (typeof VALID_PURPOSES)[number];
/**
 * Entered on the public website by someone who isn't signed in. They prove who
 * is asking, not that whoever holds the account's password owns the email, so
 * they must not mark the account as verified.
 */
const VISITOR_PURPOSES: readonly OtpPurpose[] = ["guest_order_lookup", "store_follow", "store_question", "booking_request", "demand_alert", "new_buyer_offer"];

/**
 * Generate a cryptographically random 6-digit numeric OTP.
 */
function generateOtpCode(): string {
  // Generate a random number between 100000 and 999999
  const buffer = crypto.randomBytes(4);
  const num = buffer.readUInt32BE(0) % 900000 + 100000;
  return String(num);
}

/**
 * Hash an OTP code using SHA-256. We never store plaintext codes.
 */
function hashCode(code: string): string {
  return crypto.createHash("sha256").update(code).digest("hex");
}

export const otpService = {
  /**
   * Send a new OTP to the given email. Invalidates any existing active OTPs
   * for the same email+purpose combination.
   */
  async sendOtp(email: string, purpose: OtpPurpose): Promise<void> {
    // Validate purpose
    if (!VALID_PURPOSES.includes(purpose)) {
      throw new AppError("Invalid purpose", 400);
    }

    await allowCode(purpose, email);

    // Invalidate all existing unconsumed OTPs for this email+purpose
    await prisma.emailOtp.updateMany({
      where: {
        email: email.toLowerCase(),
        purpose,
        consumedAt: null,
      },
      data: { consumedAt: new Date() },
    });

    // Generate new OTP
    const code = generateOtpCode();
    const codeHash = hashCode(code);
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    // Store hashed OTP
    await prisma.emailOtp.create({
      data: {
        email: email.toLowerCase(),
        codeHash,
        purpose,
        expiresAt,
      },
    });

    // Send email via Resend (never log the code). The caller (otp.controller)
    // deliberately swallows a throw from this function to avoid revealing
    // which emails have an account — but that means a send failure here was
    // previously invisible everywhere, including the server logs, since
    // sendEmail() never throws by design. Bug report 2026-10-05: "the
    // confirmation code won't send" was undiagnosable because nothing ever
    // recorded that it hadn't. sendEmailDetailed() is logged loudly here
    // (ops can act on it); the response to the client is unchanged.
    const template = emailTemplates.otpVerification({ code });
    const result = await sendEmailDetailed({
      to: email,
      subject: template.subject,
      html: template.html,
      text: template.text,
    });
    if (!result.ok) {
      logger.error("OTP email was not delivered", { purpose, error: result.error });
    }
  },

  /**
   * Verify an OTP code. Returns true if valid, throws on failure.
   * Enforces max attempts and expiry.
   */
  async verifyOtp(email: string, code: string, purpose: OtpPurpose): Promise<boolean> {
    if (!VALID_PURPOSES.includes(purpose)) {
      throw new AppError("Invalid purpose", 400);
    }

    // Find the most recent unconsumed OTP for this email+purpose
    const otp = await prisma.emailOtp.findFirst({
      where: {
        email: email.toLowerCase(),
        purpose,
        consumedAt: null,
      },
      orderBy: CURSOR_ORDER_BY,
    });

    if (!otp) {
      throw new AppError("No active verification code found. Please request a new one.", 400);
    }

    // Check expiry
    if (otp.expiresAt < new Date()) {
      throw new AppError("Verification code has expired. Please request a new one.", 400);
    }

    // Take one try before comparing, in one step, so many guesses sent at the
    // same moment can't all be read as the first.
    const tried = await prisma.emailOtp.updateMany({
      where: { id: otp.id, consumedAt: null, attempts: { lt: MAX_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    if (tried.count === 0) {
      throw new AppError("Too many attempts. Please request a new code.", 429);
    }

    // Verify hash
    const inputHash = hashCode(code);
    if (inputHash !== otp.codeHash) {
      throw new AppError("Invalid verification code", 400);
    }

    // Mark as consumed. A code works once, even when it is sent twice at the same moment.
    const used = await prisma.emailOtp.updateMany({
      where: { id: otp.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (used.count === 0) {
      throw new AppError("No active verification code found. Please request a new one.", 400);
    }

    if (VISITOR_PURPOSES.includes(purpose)) return true;

    // Update user's emailVerifiedAt
    await prisma.user.updateMany({
      where: { email: email.toLowerCase(), emailVerifiedAt: null },
      data: { emailVerifiedAt: new Date() },
    });

    return true;
  },
};
