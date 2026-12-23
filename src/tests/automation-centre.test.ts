import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    cart: { findMany: vi.fn() },
    vendor: { findMany: vi.fn(), findUnique: vi.fn() },
    vendorAutomationSetting: { findUnique: vi.fn() },
    automationRun: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
    automationRule: { findUnique: vi.fn(), updateMany: vi.fn() },
    communicationTemplate: { findUnique: vi.fn(), create: vi.fn() },
    communicationLog: { findMany: vi.fn() },
    vendorSubscription: { findUnique: vi.fn(), findMany: vi.fn() },
    event: { create: vi.fn() },
    webhookEvent: { deleteMany: vi.fn(), updateMany: vi.fn() },
  },
}));
vi.mock("../modules/communications/communication.service", () => ({ communicationService: { send: vi.fn() } }));
vi.mock("../modules/communications/comms-pause.service", () => ({ commsPauseService: { isAutomationsPaused: vi.fn().mockResolvedValue(false) } }));

import { prisma } from "../lib/prisma";
import { communicationService } from "../modules/communications/communication.service";
import { automationService, vendorTrialEndingStillEligible } from "../modules/automation/automation.service";
import { automationDetectors, FIRST_SALE_PAID_STATUSES } from "../modules/automation/automation.detectors";
import { eventsService } from "../modules/events/events.service";
import { detectVendorTrialEnding, notifyVendorTrialEnding } from "../modules/automation/vendor-trial-ending";
import { deliveryState } from "../modules/automation/automation-rules.service";

const m = vi.mocked(prisma, true);
const mSend = vi.mocked(communicationService.send);

const input = { type: "CART_RECOVERY" as const, recipientUserId: "buyer-1", subjectKey: "cart-1", requiresMarketingConsent: true };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
  m.automationRule.findUnique.mockResolvedValue(null as never);
  m.communicationTemplate.findUnique.mockResolvedValue(null);
  m.communicationTemplate.create.mockResolvedValue({} as never);
  m.cart.findMany.mockResolvedValue([] as never);
  m.communicationLog.findMany.mockResolvedValue([] as never);
  m.automationRun.findMany.mockResolvedValue([] as never);
  m.event.create.mockResolvedValue({} as never);
});
afterEach(() => {
  delete process.env.R30_TRIAL_ENDING_ENABLED;
  vi.useRealTimers();
});

describe("suppression recording", () => {
  it("records a PAUSED rule as a rule_paused suppression and does not send", async () => {
    m.automationRule.findUnique.mockResolvedValue({ state: "PAUSED", timing: null } as never);
    await automationService.scheduleAutomation(input);
    const data = (m.automationRun.create.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ status: "SUPPRESSED", suppressedReason: "rule_paused" });
    expect(mSend).not.toHaveBeenCalled();
  });

  it("records ARCHIVED distinctly", async () => {
    m.automationRule.findUnique.mockResolvedValue({ state: "ARCHIVED", timing: null } as never);
    await automationService.scheduleAutomation(input);
    expect((m.automationRun.create.mock.calls[0][0] as { data: { suppressedReason: string } }).data.suppressedReason).toBe("rule_archived");
  });

  it("records recipient_suspended and recipient_not_found", async () => {
    m.user.findUnique.mockResolvedValueOnce({ isSuspended: true, marketingConsentAt: new Date() } as never);
    await automationService.scheduleAutomation(input);
    expect((m.automationRun.create.mock.calls[0][0] as { data: { suppressedReason: string } }).data.suppressedReason).toBe("recipient_suspended");
    m.automationRun.create.mockClear();
    m.user.findUnique.mockResolvedValueOnce(null as never);
    await automationService.scheduleAutomation(input);
    expect((m.automationRun.create.mock.calls[0][0] as { data: { suppressedReason: string } }).data.suppressedReason).toBe("recipient_not_found");
  });

  it("records a duplicate-key collision as a suppression under a different key", async () => {
    m.user.findUnique.mockResolvedValue({ isSuspended: false, marketingConsentAt: new Date() } as never);
    m.automationRun.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    m.automationRun.create.mockResolvedValueOnce({ id: "sup" } as never);
    await automationService.scheduleAutomation(input);
    expect(mSend).not.toHaveBeenCalled();
    const second = (m.automationRun.create.mock.calls[1][0] as { data: { suppressedReason: string; dedupeKey: string } }).data;
    expect(second.suppressedReason).toBe("duplicate_key");
    expect(second.dedupeKey).toContain(":suppressed:duplicate_key:");
  });

  it("quiet hours do not consume the real dedupeKey, so the same subject can run later", async () => {
    vi.setSystemTime(new Date("2026-06-15T23:00:00.000Z"));
    await automationService.scheduleAutomation(input);
    const quiet = (m.automationRun.create.mock.calls[0][0] as { data: { dedupeKey: string } }).data.dedupeKey;
    expect(quiet).not.toBe("CART_RECOVERY:cart-1");

    vi.setSystemTime(new Date("2026-06-16T12:00:00.000Z"));
    m.user.findUnique.mockResolvedValue({ isSuspended: false, marketingConsentAt: new Date(), name: "B", email: "b@x.io" } as never);
    m.automationRun.create.mockResolvedValue({ id: "r1", dedupeKey: "CART_RECOVERY:cart-1" } as never);
    mSend.mockResolvedValue({ outcome: "SENT" } as never);
    await automationService.scheduleAutomation(input);
    const real = (m.automationRun.create.mock.calls[1][0] as { data: { dedupeKey: string } }).data.dedupeKey;
    expect(real).toBe("CART_RECOVERY:cart-1");
    expect(mSend).toHaveBeenCalledTimes(1);
  });

  it("writes channel results and the CommunicationLog id into the run on send", async () => {
    m.user.findUnique.mockResolvedValue({ isSuspended: false, marketingConsentAt: new Date(), name: "B", email: "b@x.io" } as never);
    m.automationRun.create.mockResolvedValue({ id: "r1", dedupeKey: "k" } as never);
    mSend.mockResolvedValue({ outcome: "SENT" } as never);
    m.communicationLog.findMany.mockResolvedValue([{ id: "log1", channel: "push", status: "SENT", providerRef: "tkt", statusDetail: null, deliveredAt: null }] as never);
    await automationService.scheduleAutomation(input);
    expect(m.automationRun.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "SENT", communicationLogId: "log1", channelResults: [expect.objectContaining({ channel: "push", providerRef: "tkt" })] }),
    }));
  });

  it("rechecks consent at dispatch time and suppresses a candidate if consent was withdrawn", async () => {
    m.user.findUnique
      .mockResolvedValueOnce({ isSuspended: false, marketingConsentAt: new Date(), country: "NG" } as never)
      .mockResolvedValueOnce(null as never);
    m.automationRun.create.mockResolvedValue({ id: "r-consent", dedupeKey: "CART_RECOVERY:cart-1" } as never);

    await automationService.scheduleAutomation(input);

    expect(mSend).not.toHaveBeenCalled();
    expect(m.automationRun.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "r-consent" },
      data: { status: "SUPPRESSED", suppressedReason: "send_time_recipient_not_found" },
    }));
  });
});

describe("honest delivery state", () => {
  it("SENT is only 'Handed to provider' until a receipt confirms delivery", () => {
    expect(deliveryState({ status: "SENT", channels: [{ status: "SENT", deliveredAt: null }] })).toBe("Handed to provider");
    expect(deliveryState({ status: "SENT", channels: [{ status: "DELIVERED", deliveredAt: "2026-06-15T12:01:00Z" }] })).toBe("Delivered");
    expect(deliveryState({ status: "SENT", channels: [] })).toBe("Handed to provider");
  });
});

describe("retryRun", () => {
  const failed = { id: "run-f", type: "CART_RECOVERY", vendorId: null, recipientUserId: "buyer-1", status: "FAILED", dedupeKey: "CART_RECOVERY:cart-1", attempt: 1, data: {}, ruleKey: "CART_RECOVERY" };

  it("creates one new run with a fresh attempt key and sends once", async () => {
    m.automationRun.findUnique.mockResolvedValue(failed as never);
    m.automationRun.findMany.mockResolvedValue([] as never);
    m.automationRun.create.mockResolvedValue({ id: "run-2", dedupeKey: "CART_RECOVERY:cart-1:retry:2" } as never);
    m.user.findUnique.mockResolvedValue({ isSuspended: false, marketingConsentAt: new Date(), name: "B", email: "b@x.io" } as never);
    mSend.mockResolvedValue({ outcome: "SENT" } as never);
    const result = await automationService.retryRun("run-f");
    expect(result.status).toBe("SENT");
    expect((m.automationRun.create.mock.calls[0][0] as { data: { dedupeKey: string; retryOfId: string } }).data).toMatchObject({ dedupeKey: "CART_RECOVERY:cart-1:retry:2", retryOfId: "run-f" });
    expect(mSend).toHaveBeenCalledTimes(1);
  });

  it("refuses to retry twice (successful child) and on concurrent retry (unique key)", async () => {
    m.automationRun.findUnique.mockResolvedValue(failed as never);
    m.automationRun.findMany.mockResolvedValue([{ id: "c", status: "SENT" }] as never);
    await expect(automationService.retryRun("run-f")).rejects.toMatchObject({ statusCode: 409 });

    m.automationRun.findMany.mockResolvedValue([] as never);
    m.automationRun.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    await expect(automationService.retryRun("run-f")).rejects.toMatchObject({ statusCode: 409 });
    expect(mSend).not.toHaveBeenCalled();
  });

  it("only FAILED runs are retryable", async () => {
    m.automationRun.findUnique.mockResolvedValue({ ...failed, status: "SENT" } as never);
    await expect(automationService.retryRun("run-f")).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("detectors", () => {
  it("FIRST_SALE is only stopped by a PAID-or-later order, never pending/failed/cancelled", async () => {
    m.vendor.findMany.mockResolvedValue([] as never);
    await automationDetectors.runSweep();
    const firstCall = m.vendor.findMany.mock.calls[0][0] as { where: { orderItems: { none: { order: { status: { in: string[] } } } } } };
    const statuses = firstCall.where.orderItems.none.order.status.in;
    expect(statuses).toContain("PAID");
    for (const bad of ["PENDING", "FAILED", "CANCELLED", "REFUNDED"]) expect(statuses).not.toContain(bad);
    expect([...FIRST_SALE_PAID_STATUSES]).toEqual(statuses);
  });

  it("a PAUSED rule makes the sweep skip its detector and record the skip", async () => {
    m.automationRule.findUnique.mockImplementation((async (args: { where: { key: string } }) =>
      args.where.key === "FIRST_SALE" ? { state: "PAUSED", timing: null } : null) as never);
    m.vendor.findMany.mockResolvedValue([] as never);
    const results = await automationDetectors.runSweep();
    expect(results.FIRST_SALE).toBe(0);
    expect(m.automationRule.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "FIRST_SALE" }, data: expect.objectContaining({ lastSkipReason: "rule_paused" }) }));
  });
});

describe("eventsService.emit", () => {
  it("never throws, even when the DB write rejects or prisma is broken", async () => {
    m.event.create.mockRejectedValue(new Error("db down"));
    expect(() => eventsService.emit({ name: "payment_succeeded" })).not.toThrow();
    expect(await eventsService.emitAndWait({ name: "payment_succeeded" })).toBe(false);
    m.event.create.mockImplementation(() => { throw new Error("sync boom"); });
    expect(() => eventsService.emit({ name: "payment_failed" })).not.toThrow();
  });
});

describe("trial_will_end", () => {
  const sub = { id: "stripe-sub-1", trial_end: 1_800_000_000 } as never;

  it("does not send early from Stripe's three-day webhook", async () => {
    expect(await notifyVendorTrialEnding(sub)).toBe("ignored");
    expect(m.vendorSubscription.findUnique).not.toHaveBeenCalled();
    expect(m.automationRun.create).not.toHaveBeenCalled();
  });

  it("schedules subscriptions from their persisted current end without sending early", async () => {
    process.env.R30_TRIAL_ENDING_ENABLED = "true";
    const now = new Date("2026-06-15T12:00:00.000Z");
    const trialEnd = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    m.vendorSubscription.findMany.mockResolvedValue([{
      id: "vs1", vendorId: "v1", plan: "GROWTH", trialEndsAt: trialEnd,
      sellerPlan: null,
    }] as never);
    m.vendor.findMany.mockResolvedValue([{ id: "v1", userId: "u1", storeName: "Shop" }] as never);
    const schedule = vi.spyOn(automationService, "scheduleAutomation").mockResolvedValue();

    expect(await detectVendorTrialEnding(now)).toBe(1);
    expect(m.vendorSubscription.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "ACTIVE", cancelledAt: null, trialEndsAt: { gt: now } }),
    }));
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({
      subjectKey: `vs1:${trialEnd.getTime()}`,
      scheduledFor: new Date(trialEnd.getTime() - 7 * 24 * 60 * 60 * 1000),
      title: "Your Eki Membership trial is ending",
      body: "Review your actual billing date and terms.",
      data: expect.objectContaining({ trial_end: trialEnd.toISOString(), destination: "membership" }),
    }));
    schedule.mockRestore();
  });

  it("keeps the due-time detector disabled until supported cadence is approved", async () => {
    delete process.env.R30_TRIAL_ENDING_ENABLED;
    expect(await detectVendorTrialEnding(new Date("2026-06-15T12:00:00.000Z"))).toBe(0);
    expect(m.vendorSubscription.findMany).not.toHaveBeenCalled();
  });

  it("does not dispatch a scheduled trial reminder before its exact seven-day due time", async () => {
    const now = new Date("2026-06-15T12:00:00.000Z");
    m.automationRun.findMany.mockResolvedValue([] as never);

    expect(await automationService.dispatchDueVendorTrialEnding(now)).toBe(0);
    expect(m.automationRun.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { type: "VENDOR_TRIAL_ENDING", status: "SCHEDULED", scheduledFor: { lte: now } },
    }));
    expect(m.automationRun.updateMany).not.toHaveBeenCalled();
    expect(mSend).not.toHaveBeenCalled();
  });

  it("dispatches the queued trial reminder only after its exact due time and rechecks live state", async () => {
    process.env.R30_TRIAL_ENDING_ENABLED = "true";
    const scheduledFor = new Date("2026-06-15T12:00:00.000Z");
    const trialEnd = new Date(scheduledFor.getTime() + 7 * 24 * 60 * 60 * 1000);
    const data = {
      vendor_subscription_id: "vs1", trial_end: trialEnd.toISOString(), scheduled_for: scheduledFor.toISOString(),
      destination: "membership",
    };
    m.automationRun.findMany.mockResolvedValue([{
      id: "run-1", type: "VENDOR_TRIAL_ENDING", recipientUserId: "u1", vendorId: "v1",
      dedupeKey: `VENDOR_TRIAL_ENDING:vs1:${trialEnd.getTime()}`, data, scheduledFor,
    }] as never);
    m.automationRun.updateMany.mockResolvedValue({ count: 1 } as never);
    m.vendorSubscription.findUnique.mockResolvedValue({
      vendorId: "v1", plan: "GROWTH", status: "ACTIVE", cancelledAt: null, trialEndsAt: trialEnd,
    } as never);
    m.vendor.findUnique.mockResolvedValue({ userId: "u1", isSuspended: false } as never);
    m.user.findUnique.mockResolvedValue({ role: "VENDOR", isSuspended: false, marketingConsentAt: null, name: "Vendor", email: "vendor@example.com", country: "GB" } as never);
    mSend.mockResolvedValue({ outcome: "SENT" } as never);

    expect(await automationService.dispatchDueVendorTrialEnding(scheduledFor)).toBe(1);
    expect(m.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", type: "VENDOR_TRIAL_ENDING", status: "SCHEDULED", scheduledFor: { lte: scheduledFor } },
      data: { status: "ELIGIBILITY_CHECK" },
    }));
    expect(mSend).toHaveBeenCalledWith(expect.objectContaining({
      eventKey: "automation_vendor_trial_ending", recipientId: "u1",
      data: expect.objectContaining({ trial_end: trialEnd.toISOString(), destination: "membership" }),
    }));
  });

  it("rechecks current trial state, vendor ownership, and suspension immediately before sending", async () => {
    process.env.R30_TRIAL_ENDING_ENABLED = "true";
    const trialEnd = new Date("2026-06-22T12:00:00.000Z");
    const input = {
      type: "VENDOR_TRIAL_ENDING", recipientUserId: "u1", vendorId: "v1", subjectKey: "vs1:1782043200000",
      requiresMarketingConsent: false, title: "Your Eki Membership trial is ending", body: "Review your actual billing date and terms.",
      data: { vendor_subscription_id: "vs1", trial_end: trialEnd.toISOString(), scheduled_for: new Date(trialEnd.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString() },
    } as const;
    m.vendorSubscription.findUnique.mockResolvedValue({ vendorId: "v1", plan: "GROWTH", status: "ACTIVE", cancelledAt: null, trialEndsAt: trialEnd } as never);
    m.vendor.findUnique.mockResolvedValue({ userId: "u1", isSuspended: false } as never);
    m.user.findUnique.mockResolvedValue({ role: "VENDOR", isSuspended: false } as never);
    expect(await vendorTrialEndingStillEligible(input)).toBe(true);

    vi.setSystemTime(new Date("2026-06-15T12:06:00.000Z"));
    expect(await vendorTrialEndingStillEligible(input)).toBe(false);
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    m.vendorSubscription.findUnique.mockResolvedValue({ vendorId: "v1", plan: "GROWTH", status: "CANCELLED", cancelledAt: new Date(), trialEndsAt: trialEnd } as never);
    expect(await vendorTrialEndingStillEligible(input)).toBe(false);

    m.vendorSubscription.findUnique.mockResolvedValue({ vendorId: "v1", plan: "GROWTH", status: "ACTIVE", cancelledAt: null, trialEndsAt: new Date(trialEnd.getTime() + 60_000) } as never);
    expect(await vendorTrialEndingStillEligible(input)).toBe(false);

    m.vendorSubscription.findUnique.mockResolvedValue({ vendorId: "v1", plan: "GROWTH", status: "ACTIVE", cancelledAt: null, trialEndsAt: trialEnd } as never);
    // The owner may be in buying mode in the app; the trial is still theirs.
    m.user.findUnique.mockResolvedValue({ role: "BUYER", isSuspended: false } as never);
    expect(await vendorTrialEndingStillEligible(input)).toBe(true);
    m.user.findUnique.mockResolvedValue({ role: "VENDOR", isSuspended: true } as never);
    expect(await vendorTrialEndingStillEligible(input)).toBe(false);
    m.user.findUnique.mockResolvedValue({ role: "VENDOR", isSuspended: false } as never);
    m.vendor.findUnique.mockResolvedValue({ userId: "someone-else", isSuspended: false } as never);
    expect(await vendorTrialEndingStillEligible(input)).toBe(false);
  });
});
