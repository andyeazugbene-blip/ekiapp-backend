import { UserRole } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { checkAdminCode } from "../../shared/utils/admin-code";

/**
 * An admin with two-factor on needs the code to sign in, not only to change
 * things: a stolen password alone must not open buyers' and sellers' details.
 * The answers match require-2fa, so clients handle both the same way.
 */
export async function requireAdminSignInCode(user: { id: string; role: UserRole }, code: string | null | undefined): Promise<void> {
  if (user.role !== UserRole.ADMIN) return;
  const record = await prisma.adminTwoFactor.findUnique({ where: { userId: user.id } });
  if (!record?.enabled) return;
  if (!code) throw new AppError("Enter the 6-digit code from your authenticator app.", 403, null, "2FA_REQUIRED");
  if (!(await checkAdminCode(record, code, { backup: true }))) {
    throw new AppError("That code isn't right. Try the newest one in your authenticator app.", 403, null, "2FA_INVALID");
  }
}

/** Google and Apple sign-in carry no code, so an admin with two-factor on can't use them. */
export async function refuseAdminWithoutCode(user: { id: string; role: UserRole }): Promise<void> {
  if (user.role !== UserRole.ADMIN) return;
  const record = await prisma.adminTwoFactor.findUnique({ where: { userId: user.id }, select: { enabled: true } });
  if (record?.enabled) throw new AppError("This account signs in with its password and an authenticator code.", 403, null, "ADMIN_CODE_SIGN_IN_ONLY");
}
