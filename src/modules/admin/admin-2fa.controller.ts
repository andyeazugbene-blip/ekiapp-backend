import crypto from "crypto";

import type { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { authenticator } from "otplib";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { checkAdminCode } from "../../shared/utils/admin-code";
import { recordAudit } from "../../shared/utils/audit";
import { seal } from "../../shared/utils/sealed-secret";

const BACKUP_CODE_COUNT = 10;
const BCRYPT_ROUNDS = Math.max(
  4,
  Number(process.env.ADMIN_2FA_BCRYPT_ROUNDS ?? (process.env.NODE_ENV === "test" ? "4" : "10")),
);

/**
 * POST /api/admin/2fa/setup
 * Generate a TOTP secret and return the otpauth URL for QR code scanning.
 * Does NOT enable 2FA until verified.
 */
export async function setup2fa(request: Request, response: Response): Promise<void> {
  const userId = request.user!.id;

  // Check if already enabled
  const existing = await prisma.adminTwoFactor.findUnique({ where: { userId } });
  if (existing?.enabled) {
    throw new AppError("2FA is already enabled. Disable it first to reconfigure.", 409);
  }

  const secret = authenticator.generateSecret();
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  const otpauthUrl = authenticator.keyuri(user!.email, "EkiMarketplace", secret);

  // Upsert the record (not yet enabled)
  await prisma.adminTwoFactor.upsert({
    where: { userId },
    create: { userId, secret: seal(secret), enabled: false },
    update: { secret: seal(secret), enabled: false, backupCodes: [] },
  });

  response.status(200).json({ secret, otpauthUrl });
}

/**
 * POST /api/admin/2fa/verify
 * Verify a TOTP code to enable 2FA. Also generates backup codes.
 */
export async function verify2fa(request: Request, response: Response): Promise<void> {
  const userId = request.user!.id;
  const { code } = request.body as { code?: string };

  if (!code || typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new AppError("A valid 6-digit code is required", 400);
  }

  const record = await prisma.adminTwoFactor.findUnique({ where: { userId } });
  if (!record) {
    throw new AppError("Call /2fa/setup first", 400);
  }
  if (record.enabled) {
    throw new AppError("2FA is already enabled", 409);
  }

  if (!(await checkAdminCode(record, code, { backup: false }))) {
    throw new AppError("Invalid TOTP code", 401);
  }

  // Generate backup codes
  const rawBackupCodes = Array.from({ length: BACKUP_CODE_COUNT }, () =>
    crypto.randomBytes(4).toString("hex"), // 8-char hex codes
  );

  const hashedCodes = await Promise.all(
    rawBackupCodes.map((c) => bcrypt.hash(c, BCRYPT_ROUNDS)),
  );

  await prisma.adminTwoFactor.update({
    where: { userId },
    data: { enabled: true, backupCodes: hashedCodes },
  });

  // Acceptance audit fix: an admin's own 2FA state changes had zero audit
  // trail — never log the secret or the codes themselves, only the fact
  // that this security state changed.
  await recordAudit({
    actorId: userId,
    action: "admin.2fa.enabled",
    entityType: "AdminTwoFactor",
    entityId: userId,
    beforeState: { enabled: false },
    afterState: { enabled: true },
    request,
  });

  response.status(200).json({
    message: "2FA enabled successfully",
    backupCodes: rawBackupCodes,
    warning: "Store these backup codes securely. They will not be shown again.",
  });
}

/**
 * POST /api/admin/2fa/disable
 * Disable 2FA. Requires a valid TOTP code or backup code.
 */
export async function disable2fa(request: Request, response: Response): Promise<void> {
  const userId = request.user!.id;
  const { code } = request.body as { code?: string };

  if (!code || typeof code !== "string") {
    throw new AppError("A TOTP code or backup code is required", 400);
  }

  const record = await prisma.adminTwoFactor.findUnique({ where: { userId } });
  if (!record || !record.enabled) {
    throw new AppError("2FA is not enabled", 400);
  }

  const kind = await checkAdminCode(record, code, { backup: true });
  if (!kind) throw new AppError("Invalid code", 401);

  await prisma.adminTwoFactor.update({
    where: { userId },
    data: { enabled: false, secret: "", backupCodes: [] },
  });

  // Acceptance audit fix: disabling 2FA weakens this admin's own future
  // actions and had zero audit trail — the highest-risk of the three 2FA
  // state changes here.
  await recordAudit({
    actorId: userId,
    action: "admin.2fa.disabled",
    entityType: "AdminTwoFactor",
    entityId: userId,
    beforeState: { enabled: true },
    afterState: { enabled: false },
    reason: kind === "app" ? "verified_via_totp" : "verified_via_backup_code",
    request,
  });

  response.status(200).json({ message: "2FA disabled successfully" });
}

/**
 * POST /api/admin/2fa/backup-codes/regenerate
 * Regenerate backup codes. Requires a valid TOTP code.
 */
export async function regenerateBackupCodes(request: Request, response: Response): Promise<void> {
  const userId = request.user!.id;
  const { code } = request.body as { code?: string };

  if (!code || typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new AppError("A valid 6-digit TOTP code is required", 400);
  }

  const record = await prisma.adminTwoFactor.findUnique({ where: { userId } });
  if (!record || !record.enabled) {
    throw new AppError("2FA is not enabled", 400);
  }

  if (!(await checkAdminCode(record, code, { backup: false }))) {
    throw new AppError("Invalid TOTP code", 401);
  }

  const rawBackupCodes = Array.from({ length: BACKUP_CODE_COUNT }, () =>
    crypto.randomBytes(4).toString("hex"),
  );

  const hashedCodes = await Promise.all(
    rawBackupCodes.map((c) => bcrypt.hash(c, BCRYPT_ROUNDS)),
  );

  await prisma.adminTwoFactor.update({
    where: { userId },
    data: { backupCodes: hashedCodes },
  });

  await recordAudit({
    actorId: userId,
    action: "admin.2fa.backup_codes_regenerated",
    entityType: "AdminTwoFactor",
    entityId: userId,
    request,
  });

  response.status(200).json({
    backupCodes: rawBackupCodes,
    warning: "Previous backup codes are now invalid. Store these securely.",
  });
}
