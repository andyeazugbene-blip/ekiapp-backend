/**
 * The reminder must tell vendors to act unless Stripe itself is reviewing.
 * A vendor who opened a payout account and stopped was told "Your
 * verification is being reviewed", so they had no reason to come back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  vendor: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn() },
  verificationDocument: { count: vi.fn() },
}));
const enqueue = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("../modules/notifications/notifications.service", () => ({ notificationsService: { enqueue } }));
vi.mock("../shared/utils/audit", () => ({ recordAudit: vi.fn() }));

import { sendVendorStripeReminder } from "../modules/admin/admin-vendor-provider.controller";

const base = {
  id: "v1", storeName: "Store", userId: "u1", stripeReminderSentAt: null,
  verificationStatus: "VERIFIED", stripeVerificationSessionId: "vs_1", stripeIdentityStatus: "verified",
  stripeAccountId: "acct_1", stripeAccountStatus: "onboarding", stripeChargesEnabled: false, stripePayoutsEnabled: false,
  stripeRequirementsCurrentlyDue: [], stripeRequirementsPastDue: [], stripeRequirementsEventuallyDue: [],
  stripeDisabledReason: null, stripeOnboardedAt: null,
};

async function remind(vendor: Record<string, unknown>) {
  prismaMock.vendor.findUnique.mockResolvedValue({ ...base, ...vendor });
  prismaMock.vendor.findUniqueOrThrow.mockResolvedValue({ userId: "u1" });
  await sendVendorStripeReminder({ params: { id: "v1" }, user: { id: "a1" } } as any, { json: vi.fn() } as any);
  return enqueue.mock.calls[0][0].title;
}

describe("Stripe setup reminder", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.verificationDocument.count.mockResolvedValue(0);
  });

  it("asks the vendor to finish a payout account they left half done", async () => {
    expect(await remind({
      stripeDisabledReason: "requirements.past_due",
      stripeRequirementsCurrentlyDue: ["external_account"], stripeRequirementsPastDue: ["external_account"],
    })).toBe("Finish your payout and verification setup");
  });

  it("asks a verified vendor with no payout account to finish", async () => {
    expect(await remind({ stripeAccountId: null, stripeAccountStatus: null })).toBe("Finish your payout and verification setup");
  });

  it("says it is being reviewed only while Stripe is reviewing", async () => {
    expect(await remind({ stripeAccountStatus: "pending_verification" })).toBe("Your verification is being reviewed");
  });
});
