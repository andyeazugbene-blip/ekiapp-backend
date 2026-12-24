import { guestOrderLinkService } from "../orders/guest-order-link.service";
import { eventsService, EVENT_NAMES } from "../events/events.service";
import crypto from "crypto";

import bcrypt from "bcryptjs";
import jwt, { type SignOptions } from "jsonwebtoken";
import { Prisma, UserRole } from "@prisma/client";

import { env } from "../../config/env";
import { notifyAutomationAccountCreated } from "../../lib/automation-events";
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { storedToken, tokenLookup } from "../../shared/utils/link-token";
import { allowance } from "../../shared/utils/shared-count";
import { communicationService } from "../communications/communication.service";
import { referralsService } from "../referrals/referrals.service";
import { buildVendorShareUrl } from "../vendors/vendors.service";
import type {
  AuthUser,
  ForgotPasswordInput,
  JwtPayload,
  LoginInput,
  RegisterInput,
  ResetPasswordInput,
  UpdateProfileInput,
} from "./auth.types";
import { requireAdminSignInCode } from "./admin-sign-in";
import { EMAIL_HAS_ACCOUNT, PHONE_HAS_ACCOUNT } from "./account-taken";

const BCRYPT_ROUNDS = 12;
const RESET_TOKEN_EXPIRY_HOURS = 1;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

const JWT_SIGN_OPTIONS: SignOptions = { algorithm: "HS256", expiresIn: env.jwtExpiresIn as string & SignOptions["expiresIn"] };
/** Admins can see and change everything, so a copied admin session has to stop working the same day. */
const ADMIN_SIGN_OPTIONS: SignOptions = { algorithm: "HS256", expiresIn: env.adminJwtExpiresIn as string & SignOptions["expiresIn"] };
/** Compared against when there is no account or no password, so the answer takes as long either way. */
const NO_ACCOUNT_HASH = "$2b$12$C6UzMDM.H6dfI/f/IKcEeO7ZBrF5s1sZ1p0kqk0Y7vWmXo9bq1y6K";
const SUSPENDED = "Your account has been suspended. Contact support.";

type AuthUserRecord = {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  avatar: string | null;
  country: string | null;
  referralCode: string | null;
  isSuspended: boolean;
  suspendedReason: string | null;
  role: UserRole;
  trustScore: number;
  createdAt: Date;
  emailVerifiedAt: Date | null;
  password: string | null;
  vendor?: {
    storeName: string;
    storeSlug: string;
    description: string | null;
    businessType: string | null;
    sellerRegion: string | null;
    city: string | null;
    avatar: string | null;
    coverImage: string | null;
    currency: string;
    verificationStatus: string;
  } | null;
  supplierAccount?: {
    supplierState: string;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
  } | null;
};

interface AuthRequestMeta {
  ip?: string | null;
  userAgent?: string | null;
  /** Authenticator or backup code, from the x-2fa-code header. */
  code?: string | null;
}

function signToken(user: { id: string; role: UserRole; email: string; tokenVersion: number }): string {
  const payload: JwtPayload = { sub: user.id, role: user.role, email: user.email, tv: user.tokenVersion };
  return jwt.sign(payload as object, env.jwtSecret, user.role === UserRole.ADMIN ? ADMIN_SIGN_OPTIONS : JWT_SIGN_OPTIONS);
}

function isUniqueViolation(error: unknown, field: string): boolean {
  const e = error as any;
  return e?.code === "P2002"
    && Array.isArray(e?.meta?.target)
    && e.meta.target.includes(field);
}

async function ensurePhoneIsAvailable(phone: string | null | undefined, excludeUserId?: string): Promise<void> {
  if (!phone) {
    return;
  }

  const existing = await prisma.user.findFirst({
    where: {
      phone,
      ...(excludeUserId ? { NOT: { id: excludeUserId } } : {}),
    },
    select: { id: true },
  });

  if (existing) {
    throw new AppError(PHONE_HAS_ACCOUNT, 409, undefined, "PHONE_HAS_ACCOUNT");
  }
}

async function writeAuditLogSafe(data: {
  actorId: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const auditModel = (prisma as unknown as { auditLog?: { create: (args: any) => Promise<unknown> } }).auditLog;
  if (!auditModel?.create) return;
  await auditModel.create({ data }).catch(() => undefined);
}

// Community Buy Workstream 1 — see AuthCapabilities' own doc comment for
// why canSelfSupply is independent of canSupply.
function deriveCapabilities(user: AuthUserRecord): AuthUser["capabilities"] {
  const canSupply = user.supplierAccount?.supplierState === "APPROVED";
  return {
    canBuy: true,
    canOrganise: true,
    canSell: user.vendor?.verificationStatus === "VERIFIED",
    canSupply,
    canSelfSupply: true,
    canReceiveSupplierPayouts: canSupply
      && Boolean(user.supplierAccount?.chargesEnabled)
      && Boolean(user.supplierAccount?.payoutsEnabled),
  };
}

function deriveLastDestination(user: AuthUserRecord): AuthUser["lastDestination"] {
  if (user.supplierAccount?.supplierState === "APPROVED") return "SUPPLY";
  if (user.vendor) return "SELL";
  return "BUY";
}

export function toAuthUser(user: AuthUserRecord): AuthUser {
  const authUser: AuthUser = {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    avatar: user.avatar,
    country: user.country,
    referralCode: user.referralCode,
    role: user.role,
    hasVendor: user.vendor !== null && user.vendor !== undefined,
    trustScore: user.trustScore,
    createdAt: user.createdAt,
    // Only meaningful for an email/password account — an OAuth account's
    // email is pre-verified by the provider and never goes through OTP
    // at all (see oauth.service.ts), so it's reported as already verified
    // rather than permanently false for an account type that can never
    // set this.
    emailVerified: user.emailVerifiedAt !== null || !user.password,
    capabilities: deriveCapabilities(user),
    lastDestination: deriveLastDestination(user),
  };

  if (user.vendor) {
    authUser.storeName = user.vendor.storeName;
    authUser.storeSlug = user.vendor.storeSlug;
    authUser.storeDescription = user.vendor.description;
    authUser.businessType = user.vendor.businessType;
    authUser.sellerRegion = user.vendor.sellerRegion;
    authUser.city = user.vendor.city;
    authUser.avatar = user.vendor.avatar ?? user.avatar;
    authUser.coverImage = user.vendor.coverImage;
    authUser.currency = user.vendor.currency;
    const rawVS = (user.vendor.verificationStatus ?? "PENDING").toLowerCase();
    authUser.verificationStatus = rawVS === "pending" ? "pending_docs" : rawVS;
    authUser.shareUrl = buildVendorShareUrl(user.vendor.storeSlug);
  }

  return authUser;
}

export const authService = {
  async register(input: RegisterInput): Promise<{ user: AuthUser; token: string }> {
    const existing = await prisma.user.findUnique({ where: { email: input.email } });
    if (existing) {
      throw new AppError(EMAIL_HAS_ACCOUNT, 409, undefined, "EMAIL_HAS_ACCOUNT");
    }

    await ensurePhoneIsAvailable(input.phone);
    if (input.referralCode) {
      await referralsService.validateReferralCode(input.referralCode);
    }

    // Buyer signup verifies the OTP BEFORE the account exists (the buyer
    // flow: send OTP -> verify OTP -> collect details -> register). At
    // verify time, otp.service.ts's `updateMany({where:{email}})` can't
    // mark a row that doesn't exist yet, so without this check a buyer
    // who correctly completed OTP would still be created with
    // emailVerifiedAt null — indistinguishable from never having
    // verified at all. Only trusts a CONSUMED code for this exact email,
    // scoped to the signup purpose, within the last 30 minutes (matching
    // the registration form's own session length) — never a guess.
    const recentlyVerifiedOtp = await prisma.emailOtp.findFirst({
      where: {
        email: input.email,
        purpose: "buyer_signup_email",
        consumedAt: { gte: new Date(Date.now() - 30 * 60 * 1000) },
      },
      orderBy: { consumedAt: "desc" },
    });

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    let user;
    try {
      user = await prisma.user.create({
        data: {
          email: input.email,
          name: input.name,
          password: passwordHash,
          phone: input.phone,
          country: input.country,
          partnerCode: input.partnerCode,
          role: input.role ?? UserRole.BUYER,
          ...(recentlyVerifiedOtp ? { emailVerifiedAt: new Date() } : {}),
        },
      });
    } catch (error) {
      if (isUniqueViolation(error, "email")) {
        throw new AppError(EMAIL_HAS_ACCOUNT, 409, undefined, "EMAIL_HAS_ACCOUNT");
      }
      if (isUniqueViolation(error, "phone")) {
        throw new AppError(PHONE_HAS_ACCOUNT, 409, undefined, "PHONE_HAS_ACCOUNT");
      }
      throw error;
    }

    if (user.role === UserRole.VENDOR) {
      eventsService.emit({
        name: EVENT_NAMES.merchant_registered, actorType: "user", actorId: user.id, entityType: "User", entityId: user.id,
        source: "api", payload: { country: user.country ?? null },
      });
    }

    if (input.referralCode) {
      await referralsService.applyReferral(user.id, input.referralCode);
    }
    await referralsService.getOrCreateReferralCode(user.id).catch((err: unknown) => {
      logger.warn("Could not create referral code during registration", { userId: user.id, error: String(err) });
    });
    const registeredUser = await prisma.user.findUnique({
      where: { id: user.id },
      include: { vendor: true, supplierAccount: { select: { supplierState: true, chargesEnabled: true, payoutsEnabled: true } } },
    });

    // Send welcome email (non-blocking)
    const welcome = user.role === UserRole.VENDOR
      ? emailTemplates.welcomeVendor({ name: user.name })
      : emailTemplates.welcomeBuyer({ name: user.name });
    enqueueEmail({ to: user.email, subject: welcome.subject, html: welcome.html });

    // Log welcome communication
    const welcomeEventKey = user.role === UserRole.VENDOR ? "welcome_vendor" : "welcome_buyer";
    communicationService.logOnly({
      recipientId: user.id,
      recipientType: user.role === UserRole.VENDOR ? "VENDOR" : "BUYER",
      eventKey: welcomeEventKey,
      channel: "email",
      title: welcome.subject,
      body: `Welcome email sent to ${user.email}`,
    }).catch(() => {});

    await notifyAutomationAccountCreated({
      kind: "user_registered",
      userId: user.id,
      role: user.role,
      country: user.country,
      signupMethod: "password",
      referred: Boolean(input.referralCode),
      emailVerified: Boolean(user.emailVerifiedAt),
      isTest: user.isTest,
      attribution: input.attribution,
      occurredAt: user.createdAt,
    });

    // Send email verification token (non-blocking)
    const verificationToken = crypto.randomBytes(32).toString("hex");
    const verificationExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    await prisma.emailVerificationToken.create({
      data: {
        userId: user.id,
        token: storedToken(verificationToken),
        expiresAt: verificationExpiry,
      },
    }).catch((err: unknown) => {
      logger.error("Failed to create email verification token", { userId: user.id, error: String(err) });
    });

    return { user: toAuthUser(registeredUser ?? user), token: signToken(user) };
  },

  async login(input: LoginInput, meta?: AuthRequestMeta): Promise<{ user: AuthUser; token: string }> {
    const user = await prisma.user.findUnique({
      where: { email: input.email },
      include: { vendor: true, supplierAccount: { select: { supplierState: true, chargesEnabled: true, payoutsEnabled: true } } },
    });

    // Do not reveal whether email exists
    if (!user) {
      await bcrypt.compare(input.password, NO_ACCOUNT_HASH);
      throw new AppError("Invalid credentials", 401);
    }

    const refuseSuspended = async (): Promise<never> => {
      await writeAuditLogSafe({
        actorId: user.id,
        action: "LOGIN_BLOCKED_SUSPENDED",
        entityType: "User",
        entityId: user.id,
        metadata: {
          ip: meta?.ip ?? null,
          userAgent: meta?.userAgent ?? null,
          reason: user.suspendedReason ?? null,
        },
      });
      throw new AppError(SUSPENDED, 423);
    };

    // Check account lockout
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      logger.warn("Login attempt on locked account", { userId: user.id });
      await writeAuditLogSafe({
        actorId: user.id,
        action: "LOGIN_BLOCKED_LOCKOUT",
        entityType: "User",
        entityId: user.id,
        metadata: { ip: meta?.ip ?? null, userAgent: meta?.userAgent ?? null },
      });
      throw new AppError("Account temporarily locked. Try again later.", 423);
    }

    // Take one try before comparing, in one step. Counting afterwards let many
    // guesses sent at the same moment all be checked before the first one counted.
    if (user.lockedUntil) {
      await prisma.user.updateMany({ where: { id: user.id, lockedUntil: { lte: new Date() } }, data: { failedLoginAttempts: 0, lockedUntil: null } });
    }
    const { failedLoginAttempts: tries } = await prisma.user.update({
      where: { id: user.id },
      data: { failedLoginAttempts: { increment: 1 } },
      select: { failedLoginAttempts: true },
    });
    const lock = () => prisma.user.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() + LOCKOUT_DURATION_MS) }, select: { id: true } });
    if (tries > MAX_FAILED_ATTEMPTS) {
      await lock();
      throw new AppError("Account temporarily locked. Try again later.", 423);
    }

    // An OAuth-only account (Google/Apple, no Eki password set) must fail
    // the same generic "Invalid credentials" as a wrong password — never a
    // distinct error, which would let an attacker enumerate which accounts
    // are OAuth-only. bcrypt.compare would otherwise throw on a null hash.
    const matches = await bcrypt.compare(input.password, user.password ?? NO_ACCOUNT_HASH);
    const valid = Boolean(user.password) && matches;

    if (!valid) {
      const shouldLock = tries >= MAX_FAILED_ATTEMPTS;
      if (shouldLock) await lock();

      await writeAuditLogSafe({
        actorId: user.id,
        action: shouldLock ? "LOGIN_FAILED_LOCKED" : "LOGIN_FAILED",
        entityType: "User",
        entityId: user.id,
        metadata: {
          attempts: tries,
          ip: meta?.ip ?? null,
          userAgent: meta?.userAgent ?? null,
        },
      });

      if (shouldLock) {
        logger.warn("Account locked after failed attempts", { userId: user.id });
      }

      throw new AppError("Invalid credentials", 401);
    }

    // Said only to someone who knows the password: otherwise anyone could ask which accounts are suspended.
    if (user.isSuspended) await refuseSuspended();

    // Successful login: reset failed attempts, clear lockout, and opportunistic rehash.
    // user.password can't be null here — `valid` was only true above if it was checked against a real hash.
    const needsRehash = bcrypt.getRounds(user.password as string) < BCRYPT_ROUNDS;
    const data: Record<string, unknown> = { failedLoginAttempts: 0, lockedUntil: null };
    if (needsRehash) {
      data.password = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    }
    await prisma.user.update({ where: { id: user.id }, data });

    try {
      await requireAdminSignInCode(user, meta?.code);
    } catch (error) {
      // The password was right, so a wrong code here can mean the password is known to someone else.
      if (meta?.code) {
        await writeAuditLogSafe({
          actorId: user.id,
          action: "LOGIN_CODE_FAILED",
          entityType: "User",
          entityId: user.id,
          metadata: { ip: meta.ip ?? null, userAgent: meta.userAgent ?? null },
        });
      }
      throw error;
    }

    await writeAuditLogSafe({
      actorId: user.id,
      action: "LOGIN_SUCCESS",
      entityType: "User",
      entityId: user.id,
      metadata: { ip: meta?.ip ?? null, userAgent: meta?.userAgent ?? null, role: user.role },
    });

    return { user: toAuthUser(user), token: signToken(user) };
  },

  /** Signs in a buyer who has just proved their email with a code. The caller checks the code and the role. */
  async sessionAfterEmailCode(userId: string, meta?: AuthRequestMeta): Promise<{ user: AuthUser; token: string }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendor: true, supplierAccount: { select: { supplierState: true, chargesEnabled: true, payoutsEnabled: true } } },
    });
    if (!user) throw new AppError("User not found", 404);
    if (user.isSuspended) throw new AppError("Your account has been suspended. Contact support.", 423);
    await writeAuditLogSafe({
      actorId: user.id,
      action: "LOGIN_SUCCESS",
      entityType: "User",
      entityId: user.id,
      metadata: { ip: meta?.ip ?? null, userAgent: meta?.userAgent ?? null, role: user.role, method: "email_code_web_order" },
    });
    return { user: toAuthUser(user), token: signToken(user) };
  },

  async getCurrentUser(userId: string): Promise<AuthUser> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendor: true, supplierAccount: { select: { supplierState: true, chargesEnabled: true, payoutsEnabled: true } } },
    });
    if (!user) {
      throw new AppError("User not found", 404);
    }
    return toAuthUser(user);
  },

  async updateProfile(userId: string, input: UpdateProfileInput): Promise<AuthUser> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new AppError("User not found", 404);
    }

    if (input.phone && input.phone !== user.phone) {
      await ensurePhoneIsAvailable(input.phone, userId);
    }

    let updated;
    try {
      updated = await prisma.user.update({
        where: { id: userId },
        data: input,
        include: { vendor: true, supplierAccount: { select: { supplierState: true, chargesEnabled: true, payoutsEnabled: true } } },
      });
    } catch (error) {
      if (isUniqueViolation(error, "phone")) {
        throw new AppError(PHONE_HAS_ACCOUNT, 409, undefined, "PHONE_HAS_ACCOUNT");
      }
      throw error;
    }

    return toAuthUser(updated);
  },

  async forgotPassword(input: ForgotPasswordInput): Promise<{ message: string }> {
    const user = await prisma.user.findUnique({ where: { email: input.email } });

    // Always return success to prevent email enumeration
    if (!user) {
      return { message: "If that email exists, a reset link has been sent." };
    }

    // Counted for the account, so nobody can flood someone's inbox. The answer stays the same.
    if (!(await allowance(`reset:${user.id}`, 5, 60 * 60_000))) {
      logger.warn("Password reset email held back: too many asked for", { userId: user.id });
      return { message: "If that email exists, a reset link has been sent." };
    }

    // Invalidate any existing tokens for this user
    await prisma.passwordResetToken.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: new Date() },
    });

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + RESET_TOKEN_EXPIRY_HOURS * 60 * 60 * 1000);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        token: storedToken(token),
        expiresAt,
      },
    });

    // Send password reset email
    const resetBaseUrl = env.frontendUrl;
    const roleQuery = input.role ? `&role=${input.role}` : "";
    const resetUrl = `${resetBaseUrl}/reset-password?token=${token}${roleQuery}`;
    const template = emailTemplates.passwordReset({ name: user.name, resetUrl });
    await enqueueEmail({ to: user.email, subject: template.subject, html: template.html });

    if (env.nodeEnv !== "production") {
      logger.info("Password reset token generated", { userId: user.id });
    }

    return { message: "If that email exists, a reset link has been sent." };
  },

  async resetPassword(input: ResetPasswordInput): Promise<{ message: string }> {
    const lookup = tokenLookup(input.token);
    const resetToken = lookup ? await prisma.passwordResetToken.findFirst({ where: { token: lookup } }) : null;

    if (!resetToken) {
      throw new AppError("Invalid or expired reset token", 400);
    }

    if (resetToken.usedAt) {
      throw new AppError("Reset token already used", 400);
    }

    if (resetToken.expiresAt < new Date()) {
      throw new AppError("Reset token expired", 400);
    }

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

    // Increment tokenVersion to invalidate all existing JWTs
    await prisma.$transaction(async (tx) => {
      // The link works once, even when it is sent twice at the same moment.
      const used = await tx.passwordResetToken.updateMany({ where: { id: resetToken.id, usedAt: null }, data: { usedAt: new Date() } });
      if (used.count !== 1) throw new AppError("Reset token already used", 400);
      await tx.user.update({
        where: { id: resetToken.userId },
        data: {
          password: passwordHash,
          tokenVersion: { increment: 1 },
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      });
    });

    // The link went to the account's email and every old session is now signed
    // out, so whoever is left owns the address.
    await guestOrderLinkService.markEmailProven(resetToken.userId).catch((error: unknown) => {
      logger.warn("Could not link web orders after a password reset", { userId: resetToken.userId, error: String(error) });
    });

    return { message: "Password reset successfully." };
  },

  async verifyEmail(token: string): Promise<{ message: string }> {
    const lookup = tokenLookup(token);
    const record = lookup ? await prisma.emailVerificationToken.findFirst({ where: { token: lookup } }) : null;
    if (!record) throw new AppError("Invalid verification token", 400);
    if (record.usedAt) throw new AppError("Token already used", 400);
    if (record.expiresAt < new Date()) throw new AppError("Verification token expired", 400);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: record.userId },
        data: { emailVerifiedAt: new Date() },
      }),
      prisma.emailVerificationToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
    ]);

    return { message: "Email verified successfully." };
  },

  /**
   * Verify JWT signature and structure. Does NOT check tokenVersion
   * (that requires a DB call and is done in the authenticate middleware).
   */
  verifyToken(token: string): JwtPayload {
    try {
      return jwt.verify(token, env.jwtSecret, { algorithms: ["HS256"] }) as JwtPayload;
    } catch {
      throw new AppError("Invalid or expired token", 401);
    }
  },

  /**
   * Verify that the token's tokenVersion matches the user's current version.
   * Called by authenticate middleware on every request.
   */
  async verifyTokenVersion(
    userId: string,
    tokenVersion: number,
  ): Promise<{ valid: boolean; role?: UserRole; suspended?: boolean }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { tokenVersion: true, role: true, isSuspended: true },
    });
    if (!user) return { valid: false };
    return { valid: user.tokenVersion === tokenVersion, role: user.role, suspended: user.isSuspended };
  },

  /**
   * Issue a new JWT. Used when the user's role changes (e.g. after vendor creation)
   * so the frontend can continue without re-login.
   */
  signTokenPublic(user: { id: string; role: UserRole; email: string; tokenVersion: number }): string {
    return signToken(user);
  },

  async ownsStore(userId: string): Promise<boolean> {
    return (await prisma.vendor.findUnique({ where: { userId }, select: { id: true } })) !== null;
  },

  /**
   * Switch the user's active role between BUYER and VENDOR.
   * Only allowed if the user has a vendor profile.
   * Returns a new token with the updated role.
   */
  async switchRole(userId: string): Promise<{ user: AuthUser; token: string }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendor: true, supplierAccount: { select: { supplierState: true, chargesEnabled: true, payoutsEnabled: true } } },
    });

    if (!user) {
      throw new AppError("User not found", 404);
    }

    if (!user.vendor) {
      throw new AppError("No vendor profile. Create a store first.", 400);
    }

    const newRole = user.role === UserRole.VENDOR ? UserRole.BUYER : UserRole.VENDOR;

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        role: newRole,
        tokenVersion: { increment: 1 },
      },
      include: { vendor: true, supplierAccount: { select: { supplierState: true, chargesEnabled: true, payoutsEnabled: true } } },
    });

    return {
      user: toAuthUser(updated),
      token: signToken(updated),
    };
  },

  /**
   * Server-side session revocation for logout — there was no logout route
   * at all before this; the client just discarded its token locally, which
   * left it valid until natural JWT expiry. This is the same tokenVersion-
   * increment mechanism already used for password reset / role changes
   * (see above) — the only revocation primitive this JWT architecture has,
   * since no per-device/per-token session table exists. That means logout
   * invalidates every outstanding token for this user, not just the
   * calling device — a deliberate, documented trade-off, not an oversight.
   */
  async logout(userId: string): Promise<void> {
    await prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    });
  },
};
