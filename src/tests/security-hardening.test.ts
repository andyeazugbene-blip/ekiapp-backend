import bcrypt from "bcryptjs";
import type { Request, Response } from "express";
import { authenticator } from "otplib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ info: vi.fn(), remove: vi.fn(async () => undefined) }));

vi.mock("../lib/prisma", () => {
  const model = () => ({
    findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(async () => ({ id: "x" })), update: vi.fn(async () => ({ id: "x", failedLoginAttempts: 1 })),
    updateMany: vi.fn(async () => ({ count: 1 })), deleteMany: vi.fn(async () => ({ count: 0 })), findMany: vi.fn(async () => []), count: vi.fn(async () => 0),
  });
  const prisma: Record<string, unknown> = {
    user: model(), passwordResetToken: model(), emailVerificationToken: model(), adminTwoFactor: model(), auditLog: model(), uploadAsset: model(),
    vendor: model(), vendorBankAccount: model(), order: model(), requestCount: model(), $queryRaw: vi.fn(),
  };
  prisma.$transaction = vi.fn(async (work: unknown) => (typeof work === "function" ? (work as (tx: unknown) => unknown)(prisma) : Promise.all(work as Promise<unknown>[])));
  return { prisma };
});
vi.mock("../lib/email-queue", () => ({ enqueueEmail: vi.fn(async () => ({ ok: true })) }));
vi.mock("../modules/orders/guest-order-link.service", () => ({ guestOrderLinkService: { markEmailProven: vi.fn(async () => 0) } }));
vi.mock("../lib/paystack", () => ({ paystack: { isConfigured: () => true, initiateTransfer: vi.fn(async () => ({})) } }));
vi.mock("../lib/storage", async (original) => ({
  ...(await original<typeof import("../lib/storage")>()), storedObjectInfo: store.info, deleteStoredObject: store.remove,
}));

import { enqueueEmail } from "../lib/email-queue";
import { paystack } from "../lib/paystack";
import { prisma } from "../lib/prisma";
import { createRateLimiter } from "../middlewares/rate-limit";
import { authService } from "../modules/auth/auth.service";
import { escrowService } from "../modules/paystack/escrow.service";
import { uploadsService } from "../modules/uploads/uploads.service";
import { checkAdminCode } from "../shared/utils/admin-code";
import { fileLinks, isWebLink } from "../shared/utils/file-links";
import { storedToken, tokenLookup } from "../shared/utils/link-token";
import { seal, unseal } from "../shared/utils/sealed-secret";
import { allowCode } from "../shared/utils/shared-count";

const m = vi.mocked(prisma, true) as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>> & { $queryRaw: ReturnType<typeof vi.fn> };
const KEY = "k".repeat(40);

beforeEach(() => { vi.clearAllMocks(); m.user.update.mockResolvedValue({ id: "u1", failedLoginAttempts: 1 }); });
afterEach(() => { delete process.env.SHARED_COUNTS; delete process.env.ADMIN_CODE_KEY; });

describe("signing in", () => {
  const person = async (over: object = {}) => ({
    id: "u1", email: "a@b.co", name: "A", role: "BUYER", tokenVersion: 0, isSuspended: false, suspendedReason: null, lockedUntil: null, createdAt: new Date(),
    password: await bcrypt.hash("Right-pass1", 12), vendor: null, supplierAccount: null, ...over,
  });

  it("does the same work when the email is unknown", async () => {
    const compare = vi.spyOn(bcrypt, "compare");
    m.user.findUnique.mockResolvedValue(null);
    await expect(authService.login({ email: "no@one.co", password: "x" })).rejects.toMatchObject({ statusCode: 401, message: "Invalid credentials" });
    expect(compare).toHaveBeenCalledTimes(1);
    expect(bcrypt.getRounds(compare.mock.calls[0][1] as string)).toBe(12);
  });

  it("says an account is suspended only to someone who knows its password", async () => {
    m.user.findUnique.mockResolvedValue(await person({ isSuspended: true }));
    await expect(authService.login({ email: "a@b.co", password: "wrong" })).rejects.toMatchObject({ statusCode: 401 });
    await expect(authService.login({ email: "a@b.co", password: "Right-pass1" })).rejects.toMatchObject({ statusCode: 423 });
  });

  it("keeps an admin signed in for hours, not days", () => {
    const life = (role: string) => { const t = authService.verifyToken(authService.signTokenPublic({ id: "u", role: role as never, email: "e", tokenVersion: 0 })) as unknown as { exp: number; iat: number }; return t.exp - t.iat; };
    expect(life("ADMIN")).toBe(12 * 3600);
  });
});

describe("one-time links", () => {
  const raw = "a".repeat(64);
  it("never keeps the link itself, and what is kept is not a working link", async () => {
    m.user.findUnique.mockResolvedValue({ id: "u1", email: "a@b.co", name: "A" });
    await authService.forgotPassword({ email: "a@b.co" });
    const kept = m.passwordResetToken.create.mock.calls[0][0].data.token as string;
    const sent = /token=([a-f0-9]{64})/.exec(vi.mocked(enqueueEmail).mock.calls[0][0].html ?? "")?.[1] ?? "";
    expect(sent).toHaveLength(64);
    expect(kept).toBe(storedToken(sent));
    expect(kept).not.toContain(sent);
    expect(tokenLookup(kept)).toBeNull();
    expect(tokenLookup(kept.slice(3))?.in).not.toContain(kept);
  });

  it("still accepts a link sent before this change", () => expect(tokenLookup(raw)?.in).toContain(raw));

  it("works once when it is sent twice at the same moment", async () => {
    m.passwordResetToken.findFirst.mockResolvedValue({ id: "t", userId: "u1", usedAt: null, expiresAt: new Date(Date.now() + 60_000) });
    m.passwordResetToken.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(authService.resetPassword({ token: raw, password: "New-pass1" })).rejects.toThrow("already used");
    expect(m.user.update).not.toHaveBeenCalled();
  });
});

describe("shared limits", () => {
  const answer = () => {
    const response = { statusCode: 200, headers: {} as Record<string, unknown>, body: null as unknown, setHeader(k: string, v: unknown) { this.headers[k] = v; }, status(code: number) { this.statusCode = code; return this; }, json(b: unknown) { this.body = b; return this; }, on: vi.fn() };
    return response as unknown as Response & { body: unknown };
  };
  const ask = { ip: "9.9.9.9", headers: {} } as unknown as Request;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("blocks when other copies of the server have already used up the tries", async () => {
    process.env.SHARED_COUNTS = "on";
    m.$queryRaw.mockResolvedValue([{ count: 4, resetAt: new Date(Date.now() + 1000) }]);
    const limit = createRateLimiter({ windowMs: 1000, max: 3, message: { error: "stop" }, shared: "t1" });
    const response = answer(); const next = vi.fn();
    limit(ask, response, next); await settle();
    expect(response.statusCode).toBe(429); expect(next).not.toHaveBeenCalled();
  });

  it("falls back to its own count when the database can't answer", async () => {
    process.env.SHARED_COUNTS = "on";
    m.$queryRaw.mockRejectedValue(new Error("down"));
    const limit = createRateLimiter({ windowMs: 1000, max: 1, message: { error: "stop" }, shared: "t2" });
    const next = vi.fn(); const second = answer();
    limit(ask, answer(), next); limit(ask, second, next); await settle();
    expect(next).toHaveBeenCalledTimes(1); expect(second.statusCode).toBe(429);
  });

  it("gives the try back only when the sign-in worked", async () => {
    process.env.SHARED_COUNTS = "on";
    m.$queryRaw.mockResolvedValue([{ count: 1, resetAt: new Date() }]);
    const limit = createRateLimiter({ windowMs: 1000, max: 3, message: { error: "stop" }, shared: "t3", onlyFailures: true });
    const good = answer(); limit(ask, good, vi.fn()); await settle(); good.json({ ok: 1 }); await settle();
    expect(m.requestCount.updateMany).toHaveBeenCalledTimes(1); expect(good.body).toEqual({ ok: 1 });
    const bad = answer(); limit(ask, bad, vi.fn()); await settle(); bad.status(401).json({}); await settle();
    expect(m.requestCount.updateMany).toHaveBeenCalledTimes(1);
  });

  it("stops sending codes to one address, and keeps no address in the count", async () => {
    process.env.SHARED_COUNTS = "on";
    m.$queryRaw.mockResolvedValue([{ count: 7, resetAt: new Date() }]);
    await expect(allowCode("store_follow", "Someone@Mail.co")).rejects.toMatchObject({ statusCode: 429, code: "TOO_MANY_CODES" });
    expect(JSON.stringify(m.$queryRaw.mock.calls).toLowerCase()).not.toContain("someone@mail.co");
  });
});

describe("admin authenticator secrets", () => {
  it("are unreadable in the database once a key is set, and can't be altered", () => {
    process.env.ADMIN_CODE_KEY = KEY;
    const sealed = seal("SECRET123");
    expect(sealed).not.toContain("SECRET123");
    expect(unseal(sealed)).toBe("SECRET123");
    expect(unseal(sealed.slice(0, -2) + (sealed.endsWith("AA") ? "BB" : "AA"))).toBeNull();
    delete process.env.ADMIN_CODE_KEY;
    expect(unseal(sealed)).toBeNull();
  });

  it("keep working from before, and are encrypted the next time they are used", async () => {
    const secret = authenticator.generateSecret();
    const record = { id: "r", secret, backupCodes: [] };
    expect(await checkAdminCode(record, authenticator.generate(secret), { backup: false })).toBe("app");
    expect(m.adminTwoFactor.updateMany.mock.calls.at(-1)?.[0].data.secret).toBeUndefined();
    process.env.ADMIN_CODE_KEY = KEY;
    expect(await checkAdminCode(record, authenticator.generate(secret), { backup: false })).toBe("app");
    const upgraded = m.adminTwoFactor.updateMany.mock.calls.at(-1)?.[0].data.secret as string;
    expect(await checkAdminCode({ ...record, secret: upgraded }, authenticator.generate(secret), { backup: false })).toBe("app");
  });
});

describe("links shown to admins", () => {
  it.each(["javascript:alert(1)", " javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>1</script>", "vbscript:x", "file:///etc/passwd", "//evil.co", "", 5, null])("refuses %s", (link) => expect(isWebLink(link)).toBe(false));
  it("takes real links and refuses a list with one bad one", () => {
    expect(fileLinks(["https://cdn.eki.co/a.jpg"])).toEqual(["https://cdn.eki.co/a.jpg"]);
    expect(fileLinks(undefined)).toEqual([]);
    expect(() => fileLinks(["https://cdn.eki.co/a.jpg", "javascript:1"])).toThrow();
    expect(() => fileLinks("https://cdn.eki.co/a.jpg")).toThrow();
  });
});

describe("uploads", () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const finish = (info: object | null) => {
    m.uploadAsset.findUnique.mockResolvedValue({ id: "a", ownerId: "u1", key: "k", category: "avatar", contentType: "image/jpeg", status: "REQUESTED" });
    m.uploadAsset.update.mockResolvedValue({ id: "a", key: "k", category: "avatar", publicUrl: "https://x/k" });
    store.info.mockResolvedValue(info);
    return uploadsService.completeUpload("u1", { assetId: "a", key: "k", sizeBytes: 10 });
  };
  it("accepts a real photo", async () => expect((await finish({ sizeBytes: 9000, contentType: "image/jpeg", firstBytes: JPEG })).publicUrl).toBe("https://x/k"));
  it.each([
    ["a file bigger than it was said to be", { sizeBytes: 50 * 1024 * 1024, contentType: "image/jpeg", firstBytes: JPEG }, 413],
    ["a web page", { sizeBytes: 100, contentType: "text/html", firstBytes: JPEG }, 415],
    ["a web page named as a photo", { sizeBytes: 100, contentType: "image/jpeg", firstBytes: Buffer.from("  <!doctype html><script>") }, 415],
    ["a program named as a photo", { sizeBytes: 100, contentType: "image/jpeg", firstBytes: Buffer.from("MZ\u0090\u0000") }, 415],
  ])("deletes and refuses %s", async (_name, info, statusCode) => {
    await expect(finish(info)).rejects.toMatchObject({ statusCode });
    expect(store.remove).toHaveBeenCalledWith("k");
  });
  it("takes the ending from the file kind, never the name", async () => {
    m.uploadAsset.create.mockResolvedValue({ id: "a" });
    expect((await uploadsService.requestUploadUrl("u1", { filename: "x.html", contentType: "image/png", category: "product" })).key).toMatch(/\.png$/);
  });
});

describe("paying a seller out", () => {
  const order = { id: "o1", vendorId: "v1", vendorEarnings: 500, currency: "NGN", orderNumber: "E1" };
  it.each([{ isSuspended: true }, { verificationStatus: "PENDING" }, { isTest: true }])("holds the money when %o", async (over) => {
    m.order.findUnique.mockResolvedValue(order);
    m.vendor.findUnique.mockResolvedValue({ isSuspended: false, verificationStatus: "VERIFIED", isTest: false, ...over });
    await escrowService.initiateVendorPayout("o1");
    expect(paystack.initiateTransfer).not.toHaveBeenCalled();
  });
  it("uses one reference per order, so a retry can't pay twice", async () => {
    m.order.findUnique.mockResolvedValue(order);
    m.vendor.findUnique.mockResolvedValue({ isSuspended: false, verificationStatus: "VERIFIED", isTest: false });
    m.vendorBankAccount.findFirst.mockResolvedValue({ paystackRecipientCode: "R" });
    await escrowService.initiateVendorPayout("o1"); await escrowService.initiateVendorPayout("o1");
    const refs = vi.mocked(paystack.initiateTransfer).mock.calls.map(([input]) => input.reference);
    expect(refs).toEqual(["eki-payout-o1", "eki-payout-o1"]);
  });
});
