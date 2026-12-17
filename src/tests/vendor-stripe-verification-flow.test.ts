/**
 * Vendors reported as never getting verified (Dec 2026). What these guard:
 *  - a finished identity check reaches Eki even if the webhook never arrives
 *  - an opened-but-unsubmitted session is not mistaken for a failed one
 *  - the payout account is created in the vendor's own country
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({
  prisma: { vendor: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() }, $transaction: vi.fn() },
}));
vi.mock("../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/stripe", () => ({
  stripe: {
    identity: { verificationSessions: { create: vi.fn(), retrieve: vi.fn() } },
    accounts: { create: vi.fn(), retrieve: vi.fn() },
    accountLinks: { create: vi.fn() },
  },
}));
vi.mock("../modules/communications/communication.service", () => ({ communicationService: { send: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("../modules/events/dispatch-notifications", () => ({ dispatchNotificationsAfterCommit: vi.fn() }));
vi.mock("../shared/utils/audit", async (original) => ({ ...(await original<object>()), recordAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../modules/vendors/vendor-activation.service", () => ({ vendorActivationService: { publishEligibleProducts: vi.fn().mockResolvedValue({ published: 0 }) } }));
vi.mock("../modules/events/events.service", () => ({
  EVENT_NAMES: { verification_completed: "verification_completed", verification_requires_input: "verification_requires_input" },
  eventsService: { enqueueTransactional: vi.fn().mockResolvedValue({ id: "e" }) },
}));

import { prisma } from "../lib/prisma";
import { stripe } from "../lib/stripe";
import { stripeConnectService } from "../modules/vendors/stripe-connect.service";
import { deriveIdentityStep, stripeIdentityService } from "../modules/verification/stripe-identity.service";

const db = vi.mocked(prisma, true) as any;
const api = vi.mocked(stripe, true) as any;

/** One stored vendor that updates change, so reads after a sync see the result. */
let vendor: Record<string, any>;

beforeEach(() => {
  vi.clearAllMocks();
  vendor = {
    id: "v1", userId: "u1", storeName: "Mama's Kitchen", country: "United Kingdom", contactEmail: null, user: { email: "v@example.com" },
    verificationStatus: "PENDING", stripeVerificationSessionId: "vs_1", stripeIdentityStatus: null,
    verifiedAt: null, verificationFailureReason: null,
    stripeAccountId: null, stripeAccountStatus: null, stripeChargesEnabled: false, stripePayoutsEnabled: false, stripeOnboardedAt: null,
    stripeRequirementsCurrentlyDue: [], stripeRequirementsPastDue: [],
  };
  db.vendor.findUnique.mockImplementation(async () => ({ ...vendor }));
  db.vendor.update.mockImplementation(async ({ data }: any) => ({ ...Object.assign(vendor, data) }));
  db.$transaction.mockImplementation((fn: any) => fn({ vendor: { update: db.vendor.update } }));
});

const session = (over: object) => ({ id: "vs_1", url: "https://verify.stripe.com/open", last_error: null, metadata: { vendorId: "v1" }, ...over });

describe("identity status read", () => {
  it("verifies a vendor whose webhook never arrived", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "verified" }));
    const status = await stripeIdentityService.getVerificationStatus("u1");
    expect(status).toMatchObject({ verificationStatus: "VERIFIED", step: "verified" });
    expect(status.verifiedAt).toBeInstanceOf(Date);
  });

  it("keeps an opened but unsubmitted session as in progress, never failed", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "requires_input" }));
    expect(await stripeIdentityService.getVerificationStatus("u1")).toMatchObject({ verificationStatus: "PENDING", step: "in_progress" });
    expect(db.vendor.update).not.toHaveBeenCalled();
  });

  it("reports a failed check with Stripe's reason, once", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "requires_input", last_error: { code: "document_expired", reason: "The document has expired." } }));
    expect(await stripeIdentityService.getVerificationStatus("u1")).toMatchObject({ step: "needs_input", verificationFailureReason: "The document has expired." });
    await stripeIdentityService.getVerificationStatus("u1");
    expect(db.vendor.update).toHaveBeenCalledTimes(1);
  });

  it("shows the stored state when Stripe can't be reached", async () => {
    api.identity.verificationSessions.retrieve.mockRejectedValue(new Error("timeout"));
    expect(await stripeIdentityService.getVerificationStatus("u1")).toMatchObject({ verificationStatus: "PENDING", step: "in_progress" });
  });

  it("ignores a session that belongs to another vendor", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "verified", metadata: { vendorId: "someone-else" } }));
    expect((await stripeIdentityService.getVerificationStatus("u1")).verificationStatus).toBe("PENDING");
  });

  it("doesn't call Stripe for a vendor who never started or is already verified", async () => {
    vendor.stripeVerificationSessionId = null;
    expect((await stripeIdentityService.getVerificationStatus("u1")).step).toBe("not_started");
    Object.assign(vendor, { stripeVerificationSessionId: "vs_1", verificationStatus: "VERIFIED" });
    expect((await stripeIdentityService.getVerificationStatus("u1")).step).toBe("verified");
    expect(api.identity.verificationSessions.retrieve).not.toHaveBeenCalled();
  });
});

describe("starting the identity check again", () => {
  it("carries on with the open session", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "requires_input" }));
    expect(await stripeIdentityService.createVerificationSession("u1")).toEqual({ url: "https://verify.stripe.com/open", sessionId: "vs_1" });
    expect(api.identity.verificationSessions.create).not.toHaveBeenCalled();
  });

  it("doesn't throw away a check Stripe is still processing", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "processing" }));
    await expect(stripeIdentityService.createVerificationSession("u1")).rejects.toMatchObject({ statusCode: 409, code: "VERIFICATION_PROCESSING" });
    expect(vendor.stripeIdentityStatus).toBe("processing");
  });

  it("recognises a check that already passed", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "verified" }));
    await expect(stripeIdentityService.createVerificationSession("u1")).rejects.toMatchObject({ code: "ALREADY_VERIFIED" });
    expect(vendor.verificationStatus).toBe("VERIFIED");
  });

  it("opens a new session after a failed one", async () => {
    api.identity.verificationSessions.retrieve.mockResolvedValue(session({ status: "requires_input", last_error: { reason: "blurred" } }));
    api.identity.verificationSessions.create.mockResolvedValue({ id: "vs_2", url: "https://verify.stripe.com/new" });
    expect((await stripeIdentityService.createVerificationSession("u1")).sessionId).toBe("vs_2");
    expect(vendor).toMatchObject({ verificationStatus: "PENDING", stripeVerificationSessionId: "vs_2", stripeIdentityStatus: null, verificationFailureReason: null });
  });

  it("gives the vendor a clear message when Stripe refuses", async () => {
    vendor.stripeVerificationSessionId = null;
    api.identity.verificationSessions.create.mockRejectedValue(new Error("account not activated for Identity"));
    const error = await stripeIdentityService.createVerificationSession("u1").catch((e) => e);
    expect(error).toMatchObject({ statusCode: 424, code: "STRIPE_IDENTITY_UNAVAILABLE" });
    expect(error.message).not.toContain("activated");
  });
});

describe("events from an older session", () => {
  it("a cancelled older session doesn't replace the current one", async () => {
    vendor.stripeVerificationSessionId = "vs_2";
    await stripeIdentityService.handleVerificationCompleted(session({ status: "canceled" }) as never);
    expect(vendor.stripeVerificationSessionId).toBe("vs_2");
  });
});

describe("daily identity sync", () => {
  it("settles waiting vendors and carries on past one that fails", async () => {
    db.vendor.findMany.mockResolvedValue([{ ...vendor, id: "bad", stripeVerificationSessionId: "vs_bad" }, { ...vendor }]);
    api.identity.verificationSessions.retrieve.mockRejectedValueOnce(new Error("gone")).mockResolvedValueOnce(session({ status: "verified" }));
    expect(await stripeIdentityService.syncPendingVendors()).toEqual({ checked: 2, failed: 1 });
    expect(vendor.verificationStatus).toBe("VERIFIED");
  });
});

describe("deriveIdentityStep", () => {
  it.each([
    [{ verificationStatus: "PENDING", stripeVerificationSessionId: "x", stripeIdentityStatus: "canceled" }, "not_started"],
    [{ verificationStatus: "VERIFIED", stripeVerificationSessionId: null, stripeIdentityStatus: null }, "verified"],
    [{ verificationStatus: "REJECTED", stripeVerificationSessionId: null, stripeIdentityStatus: null }, "needs_input"],
  ])("%o is %s", (row, step) => expect(deriveIdentityStep(row as never)).toBe(step));
});

describe("vendor payout account", () => {
  it("is created in the vendor's own country", async () => {
    api.accounts.create.mockResolvedValue({ id: "acct_1" });
    api.accountLinks.create.mockResolvedValue({ url: "https://connect.stripe.com/x" });
    expect(await stripeConnectService.onboard("u1")).toEqual({ onboardingUrl: "https://connect.stripe.com/x" });
    expect(api.accounts.create).toHaveBeenCalledWith(expect.objectContaining({ type: "express", country: "GB" }));
    expect(vendor).toMatchObject({ stripeAccountId: "acct_1", stripeAccountStatus: "onboarding" });
  });

  it("asks for the country instead of letting Stripe pick one", async () => {
    vendor.country = null;
    await expect(stripeConnectService.onboard("u1")).rejects.toMatchObject({ statusCode: 400, code: "VENDOR_COUNTRY_REQUIRED" });
    expect(api.accounts.create).not.toHaveBeenCalled();
  });

  it("continues with the same account, and replaces a disconnected one", async () => {
    Object.assign(vendor, { stripeAccountId: "acct_1", stripeAccountStatus: "onboarding" });
    api.accountLinks.create.mockResolvedValue({ url: "https://connect.stripe.com/x" });
    await stripeConnectService.onboard("u1");
    expect(api.accounts.create).not.toHaveBeenCalled();
    vendor.stripeAccountStatus = "deauthorized";
    api.accounts.create.mockResolvedValue({ id: "acct_2" });
    await stripeConnectService.onboard("u1");
    expect(vendor.stripeAccountId).toBe("acct_2");
  });

  it("says what Stripe still needs in plain groups", async () => {
    vendor.stripeAccountId = "acct_1";
    api.accounts.retrieve.mockResolvedValue({ charges_enabled: false, payouts_enabled: false, details_submitted: false, requirements: { currently_due: ["external_account", "individual.dob.day", "individual.first_name"], past_due: [] } });
    expect(await stripeConnectService.getStatus("u1")).toMatchObject({ status: "onboarding", requirements: ["Bank account", "Personal details"] });
  });

  it("hides Stripe's internal message when setup can't open", async () => {
    api.accounts.create.mockRejectedValue(new Error("sign up for Connect"));
    const error = await stripeConnectService.onboard("u1").catch((e) => e);
    expect(error).toMatchObject({ statusCode: 424, code: "STRIPE_ONBOARDING_UNAVAILABLE" });
    expect(error.message).not.toContain("sign up");
  });
});
