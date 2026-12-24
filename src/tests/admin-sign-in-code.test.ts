import bcrypt from "bcryptjs";
import { authenticator } from "otplib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  adminTwoFactor: { findUnique: vi.fn(), updateMany: vi.fn() },
  auditLog: { create: vi.fn() },
}));
vi.mock("../lib/prisma", () => ({ prisma: db }));

import { refuseAdminWithoutCode } from "../modules/auth/admin-sign-in";
import { authService } from "../modules/auth/auth.service";

const secret = authenticator.generateSecret();
const password = "Local-only-1";
const account = (role: string) => ({ id: "u1", email: "a@example.test", password: bcrypt.hashSync(password, 4), role, isSuspended: false, lockedUntil: null, failedLoginAttempts: 0, tokenVersion: 0, vendor: null, supplierAccount: null });
const signIn = (code?: string) => authService.login({ email: "a@example.test", password }, { code });
const wrongCode = () => (authenticator.generate(secret) === "000000" ? "111111" : "000000");

describe("an admin with two-factor on", () => {
  // Codes change every 30 seconds, so the clock stands still: a code can't run out between two lines.
  beforeAll(() => void vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:05Z") }));
  afterAll(() => void vi.useRealTimers());

  beforeEach(() => {
    vi.clearAllMocks();
    db.auditLog.create.mockResolvedValue({});
    db.user.findUnique.mockResolvedValue(account("ADMIN"));
    db.user.update.mockResolvedValue({ failedLoginAttempts: 1 });
    db.adminTwoFactor.findUnique.mockResolvedValue({ id: "t1", enabled: true, secret, backupCodes: [bcrypt.hashSync("backup-one", 4)] });
    db.adminTwoFactor.updateMany.mockResolvedValue({ count: 1 });
  });

  it("gets no session from the password alone", async () => {
    await expect(signIn()).rejects.toMatchObject({ statusCode: 403, code: "2FA_REQUIRED" });
  });

  it("gets no session from a wrong code", async () => {
    await expect(signIn(wrongCode())).rejects.toMatchObject({ statusCode: 403, code: "2FA_INVALID" });
  });

  it("signs in with the password and the code, or a backup code", async () => {
    expect((await signIn(authenticator.generate(secret))).token).toBeTruthy();
    expect((await signIn("backup-one")).token).toBeTruthy();
  });

  it("can't skip the code with Google or Apple", async () => {
    await expect(refuseAdminWithoutCode(account("ADMIN") as never)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("is told nothing about codes when the password is wrong", async () => {
    await expect(authService.login({ email: "a@example.test", password: "Wrong-one-1" })).rejects.toMatchObject({ statusCode: 401 });
    expect(db.adminTwoFactor.findUnique).not.toHaveBeenCalled();
  });

  it("stays out when the two-factor record can't be read", async () => {
    db.adminTwoFactor.findUnique.mockRejectedValue(new Error("database away"));
    await expect(signIn()).rejects.toThrow("database away");
  });
});

describe("everyone else", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.auditLog.create.mockResolvedValue({});
    db.user.update.mockResolvedValue({ failedLoginAttempts: 1 });
  });

  it("signs in as before: buyers, sellers, and an admin who hasn't set two-factor up", async () => {
    for (const role of ["BUYER", "VENDOR"]) {
      db.user.findUnique.mockResolvedValue(account(role));
      expect((await signIn()).token).toBeTruthy();
    }
    expect(db.adminTwoFactor.findUnique).not.toHaveBeenCalled();
    db.user.findUnique.mockResolvedValue(account("ADMIN"));
    db.adminTwoFactor.findUnique.mockResolvedValue(null);
    expect((await signIn()).token).toBeTruthy();
  });
});
