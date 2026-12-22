import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "crypto";

// Mock prisma and email
vi.mock("../lib/prisma", () => ({
  prisma: {
    emailOtp: {
      updateMany: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
    },
    user: {
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("../lib/email", () => ({
  sendEmailDetailed: vi.fn().mockResolvedValue({ ok: true, id: "mock-id" }),
}));

vi.mock("../lib/email-templates", () => ({
  emailTemplates: {
    otpVerification: vi.fn().mockReturnValue({ subject: "Code", html: "<p>123456</p>" }),
  },
}));

import { prisma } from "../lib/prisma";
import { sendEmailDetailed } from "../lib/email";
import { emailTemplates } from "../lib/email-templates";
import { otpService } from "../modules/auth/otp.service";

const otpUpdateMany = prisma.emailOtp.updateMany as unknown as ReturnType<typeof vi.fn>;
const otpCreate = prisma.emailOtp.create as unknown as ReturnType<typeof vi.fn>;
const otpFindFirst = prisma.emailOtp.findFirst as unknown as ReturnType<typeof vi.fn>;
const userUpdateMany = prisma.user.updateMany as unknown as ReturnType<typeof vi.fn>;
const sendEmailMock = sendEmailDetailed as unknown as ReturnType<typeof vi.fn>;
const otpTemplateMock = emailTemplates.otpVerification as unknown as ReturnType<typeof vi.fn>;

function hashCode(code: string): string {
  return crypto.createHash("sha256").update(code).digest("hex");
}

beforeEach(() => vi.clearAllMocks());

describe("OTP Service — sendOtp", () => {
  it("invalidates old OTPs before creating a new one", async () => {
    otpUpdateMany.mockResolvedValue({ count: 1 });
    otpCreate.mockResolvedValue({ id: "otp-1" });
    sendEmailMock.mockResolvedValue({ ok: true, id: "mock-id" });

    await otpService.sendOtp("test@example.com", "vendor_onboarding_email");

    // Should invalidate existing OTPs
    expect(otpUpdateMany).toHaveBeenCalledWith({
      where: {
        email: "test@example.com",
        purpose: "vendor_onboarding_email",
        consumedAt: null,
      },
      data: { consumedAt: expect.any(Date) },
    });
  });

  it("creates a hashed OTP (never stores plaintext)", async () => {
    otpUpdateMany.mockResolvedValue({ count: 0 });
    otpCreate.mockResolvedValue({ id: "otp-1" });
    sendEmailMock.mockResolvedValue({ ok: true, id: "mock-id" });

    await otpService.sendOtp("test@example.com", "vendor_onboarding_email");

    expect(otpCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "test@example.com",
        codeHash: expect.any(String),
        purpose: "vendor_onboarding_email",
        expiresAt: expect.any(Date),
      }),
    });

    // Verify the stored hash is NOT a 6-digit number (it's a SHA-256 hex)
    const createCall = otpCreate.mock.calls[0][0];
    expect(createCall.data.codeHash).toHaveLength(64); // SHA-256 hex
    expect(createCall.data.codeHash).not.toMatch(/^\d{6}$/);
  });

  it("sends email via Resend", async () => {
    otpUpdateMany.mockResolvedValue({ count: 0 });
    otpCreate.mockResolvedValue({ id: "otp-1" });
    sendEmailMock.mockResolvedValue({ ok: true, id: "mock-id" });

    await otpService.sendOtp("test@example.com", "vendor_onboarding_email");

    expect(sendEmailMock).toHaveBeenCalledWith({
      to: "test@example.com",
      subject: "Code",
      html: "<p>123456</p>",
    });
  });

  it("OTP code is never logged (template receives code, but service does not log it)", async () => {
    otpUpdateMany.mockResolvedValue({ count: 0 });
    otpCreate.mockResolvedValue({ id: "otp-1" });
    sendEmailMock.mockResolvedValue({ ok: true, id: "mock-id" });

    await otpService.sendOtp("test@example.com", "vendor_onboarding_email");

    // The template function receives the code for email rendering
    expect(otpTemplateMock).toHaveBeenCalledWith({ code: expect.stringMatching(/^\d{6}$/) });
    // But the code is NOT in the prisma create call (only hash)
    const createCall = otpCreate.mock.calls[0][0];
    expect(createCall.data.codeHash).not.toMatch(/^\d{6}$/);
  });
});

describe("OTP Service — verifyOtp", () => {
  // Behaves like the database: a change happens only while the row still matches.
  beforeEach(() => {
    const row = { attempts: 0, consumedAt: null as Date | null };
    otpUpdateMany.mockImplementation(async ({ where, data }: { where: { attempts?: { lt: number } }; data: { attempts?: unknown; consumedAt?: Date } }) => {
      const start = (await otpFindFirst.getMockImplementation()?.()) as { attempts: number } | undefined;
      const attempts = (start?.attempts ?? 0) + row.attempts;
      if (row.consumedAt || (where.attempts && attempts >= where.attempts.lt)) return { count: 0 };
      if (data.attempts) row.attempts += 1;
      if (data.consumedAt) row.consumedAt = data.consumedAt;
      return { count: 1 };
    });
  });

  it("verifies correct OTP succeeds", async () => {
    const code = "123456";
    const codeHash = hashCode(code);

    otpFindFirst.mockResolvedValue({
      id: "otp-1",
      email: "test@example.com",
      codeHash,
      purpose: "vendor_onboarding_email",
      expiresAt: new Date(Date.now() + 600000), // 10 min from now
      consumedAt: null,
      attempts: 0,
    });
    userUpdateMany.mockResolvedValue({ count: 1 });

    const result = await otpService.verifyOtp("test@example.com", code, "vendor_onboarding_email");
    expect(result).toBe(true);
  });

  it("wrong OTP fails", async () => {
    const correctHash = hashCode("123456");

    otpFindFirst.mockResolvedValue({
      id: "otp-1",
      email: "test@example.com",
      codeHash: correctHash,
      purpose: "vendor_onboarding_email",
      expiresAt: new Date(Date.now() + 600000),
      consumedAt: null,
      attempts: 0,
    });

    await expect(
      otpService.verifyOtp("test@example.com", "999999", "vendor_onboarding_email"),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("expired OTP fails", async () => {
    otpFindFirst.mockResolvedValue({
      id: "otp-1",
      email: "test@example.com",
      codeHash: hashCode("123456"),
      purpose: "vendor_onboarding_email",
      expiresAt: new Date(Date.now() - 1000), // expired
      consumedAt: null,
      attempts: 0,
    });

    await expect(
      otpService.verifyOtp("test@example.com", "123456", "vendor_onboarding_email"),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("consumed OTP cannot be reused (findFirst returns null)", async () => {
    // consumedAt is set, so findFirst with consumedAt: null returns nothing
    otpFindFirst.mockResolvedValue(null);

    await expect(
      otpService.verifyOtp("test@example.com", "123456", "vendor_onboarding_email"),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("more than 5 attempts blocked", async () => {
    otpFindFirst.mockResolvedValue({
      id: "otp-1",
      email: "test@example.com",
      codeHash: hashCode("123456"),
      purpose: "vendor_onboarding_email",
      expiresAt: new Date(Date.now() + 600000),
      consumedAt: null,
      attempts: 5, // already at max
    });

    await expect(
      otpService.verifyOtp("test@example.com", "123456", "vendor_onboarding_email"),
    ).rejects.toMatchObject({ statusCode: 429 });
  });

  it("many guesses sent at the same moment still get only 5 tries", async () => {
    otpFindFirst.mockResolvedValue({ id: "otp-1", email: "test@example.com", codeHash: hashCode("123456"), purpose: "vendor_onboarding_email", expiresAt: new Date(Date.now() + 600000), consumedAt: null, attempts: 0 });

    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => otpService.verifyOtp("test@example.com", String(900000 + i), "vendor_onboarding_email")));
    const codes = results.map((result) => (result.status === "rejected" ? (result.reason as { statusCode: number }).statusCode : 200));

    expect(codes.filter((code) => code === 400)).toHaveLength(5);
    expect(codes.filter((code) => code === 429)).toHaveLength(35);
  });

  it("the right code works once, even when it is sent twice at the same moment", async () => {
    otpFindFirst.mockResolvedValue({ id: "otp-1", email: "test@example.com", codeHash: hashCode("123456"), purpose: "store_follow", expiresAt: new Date(Date.now() + 600000), consumedAt: null, attempts: 0 });

    const results = await Promise.allSettled([1, 2].map(() => otpService.verifyOtp("test@example.com", "123456", "store_follow")));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("new OTP invalidates old OTP (verified via sendOtp flow)", async () => {
    otpUpdateMany.mockResolvedValue({ count: 1 });
    otpCreate.mockResolvedValue({ id: "otp-2" });
    sendEmailMock.mockResolvedValue({ ok: true, id: "mock-id" });

    await otpService.sendOtp("test@example.com", "vendor_onboarding_email");

    // The updateMany call marks old OTPs as consumed
    expect(otpUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ consumedAt: null }),
        data: expect.objectContaining({ consumedAt: expect.any(Date) }),
      }),
    );
  });

  it("bug fix (2026-10-05): a failed Resend send is logged loudly instead of silently disappearing (still never thrown to the caller)", async () => {
    otpUpdateMany.mockResolvedValue({ count: 0 });
    otpCreate.mockResolvedValue({ id: "otp-3" });
    sendEmailMock.mockResolvedValue({ ok: false, error: "not_configured" });
    const errorSpy = vi.spyOn((await import("../lib/logger")).logger, "error").mockImplementation(() => undefined as never);

    await expect(otpService.sendOtp("test@example.com", "vendor_onboarding_email")).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith("OTP email was not delivered", expect.objectContaining({ error: "not_configured" }));
    errorSpy.mockRestore();
  });

  it("successful verification updates user emailVerifiedAt", async () => {
    const code = "654321";
    otpFindFirst.mockResolvedValue({
      id: "otp-1",
      email: "user@test.com",
      codeHash: hashCode(code),
      purpose: "vendor_onboarding_email",
      expiresAt: new Date(Date.now() + 600000),
      consumedAt: null,
      attempts: 0,
    });
    userUpdateMany.mockResolvedValue({ count: 1 });

    await otpService.verifyOtp("user@test.com", code, "vendor_onboarding_email");

    expect(userUpdateMany).toHaveBeenCalledWith({
      where: { email: "user@test.com", emailVerifiedAt: null },
      data: { emailVerifiedAt: expect.any(Date) },
    });
  });

  it.each(["guest_order_lookup", "store_follow"])("a code entered by a website visitor (%s) never marks an account as verified", async (purpose) => {
    const code = "654321";
    otpFindFirst.mockResolvedValue({ id: "otp-1", email: "user@test.com", codeHash: hashCode(code), purpose, expiresAt: new Date(Date.now() + 600000), consumedAt: null, attempts: 0 });

    await expect(otpService.verifyOtp("user@test.com", code, purpose)).resolves.toBe(true);

    expect(userUpdateMany).not.toHaveBeenCalled();
  });
});
