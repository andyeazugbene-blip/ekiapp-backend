import bcrypt from "bcryptjs";
import { authenticator } from "otplib";

import { prisma } from "../../lib/prisma";
import { AppError } from "../errors/app-error";

/** Wrong codes allowed before the admin has to wait. Higher than for passwords, because one screen can send a few requests at once. */
const MAX_TRIES = 10;
const WAIT_MS = 15 * 60_000;

interface CodeRecord { id: string; secret: string; backupCodes: string[] }

/**
 * Checks an admin's 6-digit code, or a backup code when `backup` is on.
 * Each try is counted in one step before comparing, so someone who has stolen
 * a password can't guess codes, not even by sending many at the same moment.
 */
export async function checkAdminCode(record: CodeRecord, code: string, options: { backup: boolean }): Promise<"app" | "backup" | null> {
  const now = new Date();
  const clear = { codeTries: 0, codeTriesUntil: null };
  await prisma.adminTwoFactor.updateMany({ where: { id: record.id, codeTriesUntil: { lte: now } }, data: clear });
  const tried = await prisma.adminTwoFactor.updateMany({
    where: { id: record.id, codeTries: { lt: MAX_TRIES } },
    data: { codeTries: { increment: 1 }, codeTriesUntil: new Date(now.getTime() + WAIT_MS) },
  });
  if (tried.count === 0) throw new AppError("Too many wrong codes. Wait 15 minutes, then try again.", 429, null, "2FA_LOCKED");

  if (authenticator.check(code, record.secret)) {
    await prisma.adminTwoFactor.updateMany({ where: { id: record.id }, data: clear });
    return "app";
  }
  if (!options.backup) return null;
  for (const [index, hash] of record.backupCodes.entries()) {
    if (!(await bcrypt.compare(code, hash))) continue;
    // A backup code works once, even when it is sent twice at the same moment.
    const used = await prisma.adminTwoFactor.updateMany({
      where: { id: record.id, backupCodes: { has: hash } },
      data: { ...clear, backupCodes: record.backupCodes.filter((_, at) => at !== index) },
    });
    return used.count === 1 ? "backup" : null;
  }
  return null;
}
