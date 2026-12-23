import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../modules/community-buy/campaign-dispute.service", () => ({
  campaignDisputeBlockers: async () => [],
  assertNoCampaignDispute: async () => undefined,
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    communityCampaign: { findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn() },
    event: { upsert: vi.fn() },
    campaignContribution: { findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn(), groupBy: vi.fn(), aggregate: vi.fn(), count: vi.fn() },
    campaignChargeAttempt: { create: vi.fn(), update: vi.fn(), count: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
    campaignRefund: { create: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn(), updateMany: vi.fn(), groupBy: vi.fn() },
    campaignParticipant: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), upsert: vi.fn(), create: vi.fn() },
    buyerPaymentMethod: { findUnique: vi.fn() },
    ledgerAccount: { findUnique: vi.fn(), create: vi.fn() },
    ledgerEntry: { create: vi.fn(), findMany: vi.fn() },
    notification: { findMany: vi.fn() },
    campaignUpdate: { create: vi.fn(), findMany: vi.fn() },
    campaignExtensionRequest: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), findMany: vi.fn() },
    campaignSupplierPayment: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn() },
    campaignFulfilment: { upsert: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    // M3: cancel() now branches into campaignAuthorisationService.releaseAllHoldsForCampaign() for AUTHORISE_THEN_CAPTURE campaigns.
    communityBuyPaymentAuthorisation: { findMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    // M4: reassignSupplier() now calls revokeDeliveryReferencesForCampaign(), which touches these two models regardless of whether there's anything to revoke.
    deliveryReference: { findMany: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    communityBuyDataAccessLog: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    organiserProfile: { findUnique: vi.fn(), update: vi.fn() },
    // Diaspora escrow reconciliation — createSupplierOrder() now always
    // creates/upserts an organiser payout record alongside (or instead of)
    // the supplier payment.
    communityBuyOrganiserPayout: { upsert: vi.fn().mockResolvedValue({}), findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    supplierProfile: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    // Community Buy Workstream 1: verify/restrict/unrestrictSupplier now
    // call syncSupplierAccountForProfile, which reads the linked vendor via
    // supplierProfile.findUnique's own `vendor` select (already mocked
    // below per-test) and writes here.
    supplierAccount: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    // WS4: releaseSupplierPayment()'s legacy-Vendor branch now resolves
    // payout eligibility via vendorStripeConnectService.isPayoutEligible(),
    // which does its own prisma.vendor.findUnique lookup by id rather than
    // reading the vendor object already included via campaignSupplierPayment.
    vendor: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    marketConfiguration: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn(), upsert: vi.fn() },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock("../lib/stripe", () => ({
  stripe: { refunds: { create: vi.fn() }, paymentIntents: { create: vi.fn(), retrieve: vi.fn(), cancel: vi.fn() }, transfers: { create: vi.fn() } },
}));

vi.mock("../modules/notifications/notifications.service", () => ({
  notificationsService: { enqueue: vi.fn() },
}));

vi.mock("../modules/automation/automation.service", () => ({
  automationService: { scheduleAutomation: vi.fn() },
}));

vi.mock("../modules/community-buy/support-case.service", () => ({
  supportCaseService: { create: vi.fn(), adminUpdate: vi.fn(), getForAdmin: vi.fn() },
}));

import { prisma } from "../lib/prisma";
import { supportCaseService } from "../modules/community-buy/support-case.service";
import { notificationsService } from "../modules/notifications/notifications.service";
import { stripe } from "../lib/stripe";
import { communityCampaignsService } from "../modules/community-buy/community-campaigns.service";
import { campaignContributionsService } from "../modules/community-buy/campaign-contributions.service";
import { marketConfigurationService } from "../modules/community-buy/market-configuration.service";
import { organiserSupplierService } from "../modules/community-buy/organiser-supplier.service";
import { campaignFulfilmentService } from "../modules/community-buy/campaign-fulfilment.service";
import { automationService } from "../modules/automation/automation.service";

const m = vi.mocked(prisma, true);
const mSupportCase = vi.mocked(supportCaseService, true);
const mAutomation = vi.mocked(automationService, true);

beforeEach(() => {
  vi.clearAllMocks();
  // Safe defaults for the charge-batch machinery that now runs on every
  // campaign-success path (chargePledgesAfterSuccess) — most tests below
  // don't care about pledge charging and would otherwise crash iterating
  // an unmocked (undefined) findMany result. Tests that DO care override
  // these explicitly.
  m.campaignContribution.findMany.mockResolvedValue([] as never);
  m.campaignContribution.aggregate.mockResolvedValue({ _sum: { amount: 0 } } as never);
  m.campaignChargeAttempt.count.mockResolvedValue(0 as never);
  m.campaignContribution.updateMany.mockResolvedValue({ count: 0 } as never);
  m.ledgerAccount.findUnique.mockResolvedValue(null as never);
  m.ledgerAccount.create.mockImplementation(async ({ data }: any) => ({ id: `acct:${data.type}:${data.ownerId ?? "PLATFORM"}` }) as never);
  m.ledgerEntry.create.mockResolvedValue({ id: "entry-1" } as never);
  // WS5: campaign-fulfilment.service.ts's mutating transitions now claim
  // their write via updateMany before re-reading — default to "claim
  // succeeded" for tests here that exercise it only incidentally.
  m.campaignFulfilment.updateMany.mockResolvedValue({ count: 1 } as never);
  // WS6: releaseSupplierPayment()'s pre-transfer PROCESSING write is now
  // the same kind of guarded claim — same default-success rationale.
  m.campaignSupplierPayment.updateMany.mockResolvedValue({ count: 1 } as never);
  // M7: upsertParticipantWithAttribution() now runs on every join()/pledge()
  // call — default to "no existing participant, not the organiser, no
  // prior acquisition" so it takes the plain DIRECT_JOIN path unless a test
  // explicitly cares about attribution. m.campaignParticipant.findUnique
  // already has other, unrelated per-test uses below — left untouched here.
  m.campaignParticipant.findFirst.mockResolvedValue(null as never);
  m.campaignParticipant.create.mockResolvedValue({ id: "part-1" } as never);
  m.organiserProfile.findUnique.mockResolvedValue({ id: "org-default", userId: "organiser-default" } as never);
  // Buyer-country eligibility gate (join()/pledge()/commit() — buyer-
  // country.service.ts) now reads prisma.user.findUnique on every call.
  // Default to a real, GB-resolvable buyer so the ~150 existing tests below
  // that never cared about this dependency keep passing; tests that DO
  // care about country eligibility override this per-test.
  m.user.findUnique.mockResolvedValue({ country: "United Kingdom" } as never);
});

describe("communityCampaignsService.closeDueCampaigns — doc §7 deadline evaluation", () => {
  it("goal reached: minimum 3, goal 6, maximum 6, six confirmed -> GOAL_REACHED, FULFILLING, supplier order created", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-1", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 6, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Six shares" },
    ] as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", title: "Six shares", organiser: { userId: "organiser-1" }, participants: [] } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null);
    m.supplierProfile.findUnique.mockResolvedValue({ vendor: { userId: "supplier-user-1", stripeAccountId: "acct_1" } } as never);

    const result = await communityCampaignsService.closeDueCampaigns();

    expect(result).toEqual({ closed: 1, succeeded: 1, failed: 0, rescued: 0 });
    expect(m.communityCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "camp-1", status: "LIVE" }, data: expect.objectContaining({ status: "FULFILLING", fundingOutcome: "GOAL_REACHED" }) }),
    );
    expect(m.campaignSupplierPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 6000, currency: "GBP" }) }),
    );
  });

  it("minimum reached: minimum 3, goal 6, maximum 6, three confirmed -> MINIMUM_REACHED, supplier order for three", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-2", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 3, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Three shares" },
    ] as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-2", title: "Three shares", organiser: { userId: "organiser-1" }, participants: [] } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null);
    m.supplierProfile.findUnique.mockResolvedValue({ vendor: { userId: "supplier-user-1", stripeAccountId: "acct_1" } } as never);

    const result = await communityCampaignsService.closeDueCampaigns();

    expect(result.succeeded).toBe(1);
    expect(m.communityCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FULFILLING", fundingOutcome: "MINIMUM_REACHED" }) }),
    );
    expect(m.campaignSupplierPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 3000 }) }),
    );
  });

  it("minimum reached: five of six confirmed -> MINIMUM_REACHED, supplier order for five (not six)", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-2b", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 5, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Five shares" },
    ] as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-2b", title: "Five shares", organiser: { userId: "organiser-1" }, participants: [] } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null);
    m.supplierProfile.findUnique.mockResolvedValue({ vendor: { userId: "supplier-user-1", stripeAccountId: "acct_1" } } as never);

    await communityCampaignsService.closeDueCampaigns();

    expect(m.campaignSupplierPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 5000 }) }),
    );
  });

  it("below minimum: two of three confirmed at deadline -> RESCUE_WINDOW opens, no supplier order", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-3", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 2, rescueDurationMinutes: 2880, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Two shares" },
    ] as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-3", title: "Two shares", minimumShares: 3, confirmedShares: 2, organiser: { userId: "organiser-1" }, participants: [] } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.event.upsert.mockResolvedValue({ id: "event-r34" } as never);
    m.$transaction.mockImplementation(async (callback: any) => callback(m));

    const result = await communityCampaignsService.closeDueCampaigns();

    expect(result).toEqual({ closed: 1, succeeded: 0, failed: 0, rescued: 1 });
    expect(m.communityCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "camp-3", status: "LIVE" }, data: expect.objectContaining({ status: "RESCUE_WINDOW" }) }),
    );
    expect(m.campaignSupplierPayment.create).not.toHaveBeenCalled();
    expect(m.event.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { dedupeKey: "R34_COMMUNITY_BUY_BELOW_MINIMUM:camp-3" },
      create: expect.objectContaining({
        name: "community_buy_below_minimum", schemaVersion: 1, deliveryStatus: "PENDING",
        entityType: "CommunityCampaign", entityId: "camp-3",
        payload: expect.objectContaining({ campaignId: "camp-3", minimumShares: 3, confirmedShares: 2, remainingShares: 1 }),
      }),
    }));
  });

  // Reliability scenario #13 (architecture doc §18): "campaign closes while
  // payment is processing" — modeled here as two overlapping sweep runs
  // (e.g. a manual /jobs/community-buy-sweep trigger racing the daily
  // cron) both trying to close the same due campaign. The atomic claim
  // added this pass (updateMany guarded on status: "LIVE") means only one
  // can win; the loser must not re-run notifyOutcome/createSupplierOrder/
  // chargePledgesAfterSuccess for a campaign someone else is already
  // closing.
  it("scenario #13 — a campaign already claimed by a concurrent close is not processed a second time", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-race", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 6, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Racing campaign" },
    ] as never);
    // Simulates: another process's updateMany already flipped this
    // campaign's status away from LIVE between the findMany read above and
    // this call — the guarded claim sees 0 rows affected.
    m.communityCampaign.updateMany.mockResolvedValue({ count: 0 } as never);

    const result = await communityCampaignsService.closeDueCampaigns();

    expect(result).toEqual({ closed: 1, succeeded: 0, failed: 0, rescued: 0 });
    expect(m.campaignSupplierPayment.create).not.toHaveBeenCalled();
    expect(m.campaignContribution.findMany).not.toHaveBeenCalled(); // chargePledgesAfterSuccess never ran
  });

  it("does not create a duplicate refund record if one already exists (unique constraint)", async () => {
    m.campaignContribution.findMany.mockResolvedValue([{ id: "contrib-2", amount: 500, currency: "GBP" }] as never);
    m.campaignRefund.create.mockRejectedValue({ code: "P2002" });

    const created = await communityCampaignsService.createRefundRecordsForFailedCampaign("camp-3");

    expect(created).toBe(0);
    expect(m.campaignContribution.update).not.toHaveBeenCalled();
  });
});

describe("communityCampaignsService.evaluateRescueExpiry", () => {
  it("a top-up during the window pushed confirmed >= minimum -> succeeds, supplier order created", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-4", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 3, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Rescued" },
    ] as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-4", title: "Rescued", organiser: { userId: "organiser-1" }, participants: [] } as never);
    // WS4: evaluateRescueExpiry() now claims this transition the same way
    // closeDueCampaigns() does — a guarded updateMany, not a plain update.
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null);
    m.supplierProfile.findUnique.mockResolvedValue({ vendor: { userId: "supplier-user-1", stripeAccountId: "acct_1" } } as never);

    const result = await communityCampaignsService.evaluateRescueExpiry();

    expect(result).toEqual({ rescued: 1, failed: 0 });
    expect(m.communityCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "camp-4", status: "RESCUE_WINDOW" }, data: expect.objectContaining({ status: "FULFILLING", fundingOutcome: "MINIMUM_REACHED" }) }),
    );
  });

  it("still below minimum when the rescue window expires -> FAILED, refunds created, no supplier order", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-5", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 2, title: "Failed rescue" },
    ] as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-5", title: "Failed rescue", organiser: { userId: "organiser-1" }, participants: [] } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.campaignContribution.findMany.mockResolvedValue([]);

    const result = await communityCampaignsService.evaluateRescueExpiry();

    expect(result).toEqual({ rescued: 0, failed: 1 });
    expect(m.communityCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "camp-5", status: "RESCUE_WINDOW" }, data: expect.objectContaining({ status: "FAILED", fundingOutcome: "BELOW_MINIMUM" }) }),
    );
    expect(m.campaignSupplierPayment.create).not.toHaveBeenCalled();
  });

  // WS4 fix: evaluateRescueExpiry() previously used a plain update() with no
  // status guard, unlike closeDueCampaigns()'s already-guarded equivalent —
  // an overlapping sweep run (e.g. a manual /jobs/community-buy-sweep
  // trigger racing the daily cron) could double-process the same expired
  // campaign. These two tests prove the same guard now protects this path.
  it("WS4: a rescue-success claimed by a concurrent sweep run is not processed a second time", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-race-rescue", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 6, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Racing rescue" },
    ] as never);
    // Simulates: another process's updateMany already flipped this
    // campaign's status away from RESCUE_WINDOW between the findMany read
    // above and this call — the guarded claim sees 0 rows affected.
    m.communityCampaign.updateMany.mockResolvedValue({ count: 0 } as never);

    const result = await communityCampaignsService.evaluateRescueExpiry();

    expect(result).toEqual({ rescued: 0, failed: 0 });
    expect(m.campaignSupplierPayment.create).not.toHaveBeenCalled();
    expect(m.campaignContribution.findMany).not.toHaveBeenCalled(); // chargePledgesAfterSuccess never ran
  });

  it("WS4: the losing side of that same race does not create a duplicate supplier order or fire a duplicate outcome notification", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-race-rescue-2", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 6, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Racing rescue 2" },
    ] as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 0 } as never);

    await communityCampaignsService.evaluateRescueExpiry();

    expect(m.campaignSupplierPayment.create).not.toHaveBeenCalled();
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });
});

describe("communityCampaignsService rescue-window organiser actions", () => {
  it("endRescueAndRefund moves RESCUE_WINDOW to FAILED and creates refund records", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", userId: "organiser-user-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-6", organiserId: "org-1", status: "RESCUE_WINDOW", title: "Ending" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-6", status: "FAILED" } as never);
    m.campaignContribution.findMany.mockResolvedValue([{ id: "contrib-9", amount: 1200, currency: "GBP" }] as never);
    m.campaignRefund.create.mockResolvedValue({ id: "refund-9" } as never);
    m.campaignParticipant.findMany.mockResolvedValue([{ userId: "participant-1" }] as never);

    const result = await communityCampaignsService.endRescueAndRefund("organiser-user-1", "camp-6");

    expect(result.status).toBe("FAILED");
    expect(m.campaignRefund.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ contributionId: "contrib-9", idempotencyKey: "refund:contrib-9" }) }),
    );
  });

  it("endRescueAndRefund rejects a campaign that isn't in RESCUE_WINDOW", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", userId: "organiser-user-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-7", organiserId: "org-1", status: "LIVE" } as never);

    await expect(communityCampaignsService.endRescueAndRefund("organiser-user-1", "camp-7")).rejects.toMatchObject({ statusCode: 409 });
    expect(m.communityCampaign.updateMany).not.toHaveBeenCalled();
  });

  it("requestExtension rejects a second extension — doc §8, one permitted maximum", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", userId: "organiser-user-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-8", organiserId: "org-1", status: "RESCUE_WINDOW", extensionCount: 1 } as never);

    await expect(
      communityCampaignsService.requestExtension("organiser-user-1", "camp-8", {
        requestedDeadline: new Date(Date.now() + 100000).toISOString(),
        reason: "need more time",
        supplierReconfirmed: true,
        priceUnchangedConfirmed: true,
        participantTermsUnchanged: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("approveExtension rejects when supplier reconfirmation is missing", async () => {
    m.campaignExtensionRequest.findUnique.mockResolvedValue({
      id: "ext-1", status: "PENDING", campaignId: "camp-9", supplierReconfirmed: false, priceUnchangedConfirmed: true,
      campaign: { extensionCount: 0 },
    } as never);

    await expect(communityCampaignsService.approveExtension("admin-1", "ext-1")).rejects.toMatchObject({ statusCode: 409, code: "SUPPLIER_NOT_RECONFIRMED" });
  });

  /** NAV-08 regression guard: extension_approved fires to organiser + every participant under the same event name. */
  it("approveExtension tags the organiser's notification audience:organiser, not the participants'", async () => {
    m.campaignExtensionRequest.findUnique.mockResolvedValue({
      id: "ext-2", status: "PENDING", campaignId: "camp-10x", requestedDeadline: new Date(Date.now() + 100000),
      supplierReconfirmed: true, priceUnchangedConfirmed: true,
      campaign: {
        id: "camp-10x", title: "Rice Bulk Buy", extensionCount: 0,
        organiser: { userId: "organiser-user-1" },
        participants: [{ userId: "participant-1" }],
      },
    } as never);
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({
      campaignExtensionRequest: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      communityCampaign: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    }));

    await communityCampaignsService.approveExtension("admin-1", "ext-2");

    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", data: expect.objectContaining({ event: "extension_approved", audience: "organiser" }) }),
    );
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "participant-1", data: expect.not.objectContaining({ audience: "organiser" }) }),
    );
  });

  it("Phase 8 — approveExtension() loses the race when the rescue window already expired (evaluateRescueExpiry moved the campaign off RESCUE_WINDOW) between request and approval", async () => {
    m.campaignExtensionRequest.findUnique.mockResolvedValue({
      id: "ext-3", status: "PENDING", campaignId: "camp-10y", requestedDeadline: new Date(Date.now() + 100000),
      supplierReconfirmed: true, priceUnchangedConfirmed: true,
      campaign: {
        id: "camp-10y", title: "Rice Bulk Buy", extensionCount: 0,
        organiser: { userId: "organiser-user-1" },
        participants: [],
      },
    } as never);
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({
      campaignExtensionRequest: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      // The request row claim succeeds, but the campaign already moved off
      // RESCUE_WINDOW (the sweep beat this approval to it) — count 0.
      communityCampaign: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    }));

    await expect(communityCampaignsService.approveExtension("admin-1", "ext-3")).rejects.toMatchObject({ statusCode: 409 });
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  /** NAV-08 regression guard: rescue_opened fires to organiser + every participant under the same event name. */
  it("notifyRescueOpened tags the organiser's notification audience:organiser, not the participants'", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-11x", title: "Rice Bulk Buy", minimumShares: 10, confirmedShares: 4,
      organiser: { userId: "organiser-user-1" },
      participants: [{ userId: "participant-1" }, { userId: "participant-2" }],
    } as never);

    await communityCampaignsService.notifyRescueOpened("camp-11x", new Date(Date.now() + 100000));

    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", data: expect.objectContaining({ event: "rescue_opened", audience: "organiser" }) }),
    );
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "participant-1", data: expect.not.objectContaining({ audience: "organiser" }) }),
    );
    expect(notificationsService.enqueue).toHaveBeenCalledTimes(3);
  });

  /**
   * NOTIF-DUP-01 regression guard: endRescueAndRefund() used to ALSO fire a
   * CAMPAIGN_REFUND_UPDATE automation per participant, for the identical
   * event notifyCampaign() (-> notificationsService.enqueue) already
   * delivers — a genuine duplicate push (one working, one dead per NAV-10).
   * The real, working notification must still fire exactly once per
   * participant; the redundant automation call must never fire at all.
   */
  it("notifies each participant exactly once and never schedules a CAMPAIGN_REFUND_UPDATE automation", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", userId: "organiser-user-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-6b", organiserId: "org-1", status: "RESCUE_WINDOW", title: "Ending" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-6b", status: "FAILED" } as never);
    m.campaignContribution.findMany.mockResolvedValue([] as never);
    m.campaignParticipant.findMany.mockResolvedValue([{ userId: "participant-1" }, { userId: "participant-2" }] as never);

    await communityCampaignsService.endRescueAndRefund("organiser-user-1", "camp-6b");

    // Organiser notification + 2 participant notifications = 3 total.
    expect(notificationsService.enqueue).toHaveBeenCalledTimes(3);
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "participant-1", data: expect.objectContaining({ type: "community_campaign_update", event: "cancelled" }) }),
    );
    // NAV-08: participant must NOT be tagged organiser.
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "participant-1", data: expect.not.objectContaining({ audience: "organiser" }) }),
    );
    expect(mAutomation.scheduleAutomation).not.toHaveBeenCalled();
  });

  /** NAV-08 regression guard: the organiser's own "cancelled" notification must be tagged audience:"organiser" — participants sharing this exact event name are not. */
  it("tags the organiser's own 'cancelled' notification with audience:organiser", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", userId: "organiser-user-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-6c", organiserId: "org-1", status: "RESCUE_WINDOW", title: "Ending" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-6c", status: "FAILED" } as never);
    m.campaignContribution.findMany.mockResolvedValue([] as never);
    m.campaignParticipant.findMany.mockResolvedValue([] as never);

    await communityCampaignsService.endRescueAndRefund("organiser-user-1", "camp-6c");

    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", data: expect.objectContaining({ event: "cancelled", audience: "organiser" }) }),
    );
  });
});

/**
 * NAV-08 regression guard: campaign-fulfilment.service.ts's
 * notifyOrganiserAndParticipants() sends "fulfilment_update" to the
 * organiser AND every participant under the IDENTICAL event name — the
 * organiser's own copy must be tagged audience:"organiser", participants'
 * must not, or one of the two roles gets misrouted on tap.
 */
describe("campaignFulfilmentService.markDispatched — NAV-08: fulfilment_update audience tagging", () => {
  it("tags only the organiser's notification with audience:organiser", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1", vendor: { userId: "vendor-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
    m.communityCampaign.findUnique
      .mockResolvedValueOnce({ id: "camp-fd-1", supplierId: "sup-1", title: "Rice Bulk Buy" } as never)
      .mockResolvedValueOnce({
        id: "camp-fd-1", title: "Rice Bulk Buy",
        organiser: { userId: "organiser-user-1" },
        participants: [{ userId: "participant-1" }, { userId: "participant-2" }],
      } as never);
    m.campaignFulfilment.findUnique.mockResolvedValue({ status: "READY_FOR_DISPATCH_OR_COLLECTION", method: "DELIVERY" } as never);
    m.campaignFulfilment.update.mockResolvedValue({ status: "DISPATCHED" } as never);

    await campaignFulfilmentService.markDispatched("vendor-1", "camp-fd-1");

    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", data: expect.objectContaining({ event: "fulfilment_update", audience: "organiser" }) }),
    );
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "participant-1", data: expect.not.objectContaining({ audience: "organiser" }) }),
    );
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "participant-2", data: expect.not.objectContaining({ audience: "organiser" }) }),
    );
    // Duplicate-prevention: exactly 3 notifications (organiser + 2 participants), never more.
    expect(notificationsService.enqueue).toHaveBeenCalledTimes(3);
  });
});

/**
 * CBA-09 regression guard: pause()/resume() previously never notified
 * anyone — unlike every other admin state transition on a campaign
 * (approve/reject/changes-requested/cancel). The organiser must now be
 * notified, tagged audience:"organiser" (NAV-08's routing fix) so they
 * land on the management screen, not the read-only participant view.
 */
describe("communityCampaignsService.pause/resume — CBA-09: organiser notification", () => {
  it("pause() notifies the organiser, tagged audience:organiser", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-p1", status: "LIVE", title: "Rice Bulk Buy", organiser: { userId: "organiser-user-1" } } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-p1", status: "PAUSED" } as never);

    const result = await communityCampaignsService.pause("admin-1", "camp-p1");

    expect(result.status).toBe("PAUSED");
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", data: expect.objectContaining({ event: "admin_paused", campaignId: "camp-p1", audience: "organiser" }) }),
    );
  });

  it("pause() rejects a campaign that isn't LIVE, and sends no notification", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-p2", status: "PAUSED", organiser: { userId: "organiser-user-1" } } as never);
    await expect(communityCampaignsService.pause("admin-1", "camp-p2")).rejects.toMatchObject({ statusCode: 409 });
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  it("Phase 8 — pause() loses the race when the success sweep already moved this campaign off LIVE, and sends no notification", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-p3", status: "LIVE", organiser: { userId: "organiser-user-1" } } as never);
    // Read saw LIVE, but closeDueCampaigns() already won the write.
    m.communityCampaign.updateMany.mockResolvedValue({ count: 0 } as never);
    await expect(communityCampaignsService.pause("admin-1", "camp-p3")).rejects.toMatchObject({ statusCode: 409 });
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  it("resume() notifies the organiser, tagged audience:organiser", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-r1", status: "PAUSED", title: "Rice Bulk Buy", organiser: { userId: "organiser-user-1" } } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-r1", status: "LIVE" } as never);

    const result = await communityCampaignsService.resume("admin-1", "camp-r1");

    expect(result.status).toBe("LIVE");
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", data: expect.objectContaining({ event: "admin_resumed", campaignId: "camp-r1", audience: "organiser" }) }),
    );
  });

  it("resume() rejects a campaign that isn't PAUSED, and sends no notification", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-r2", status: "LIVE", organiser: { userId: "organiser-user-1" } } as never);
    await expect(communityCampaignsService.resume("admin-1", "camp-r2")).rejects.toMatchObject({ statusCode: 409 });
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });
});

describe("communityCampaignsService.notifyOutcome — NOTIF-DUP-01: no duplicate CAMPAIGN_MILESTONE push", () => {
  it("succeeded: notifies organiser + every participant exactly once each, schedules no automation", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-succ-1",
      title: "Rice Bulk Buy",
      organiser: { userId: "organiser-user-1" },
      supplier: {},
      participants: [{ userId: "participant-1" }, { userId: "participant-2" }],
    } as never);

    await communityCampaignsService.notifyOutcome("camp-succ-1", "succeeded");

    // Organiser + 2 participants = 3 real notifications, no more.
    expect(notificationsService.enqueue).toHaveBeenCalledTimes(3);
    expect(mAutomation.scheduleAutomation).not.toHaveBeenCalled();
    // NAV-08: organiser's copy tagged; participants' copies are not.
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", data: expect.objectContaining({ event: "succeeded", audience: "organiser" }) }),
    );
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "participant-1", data: expect.not.objectContaining({ audience: "organiser" }) }),
    );
  });

  it("failed: notifies organiser + every participant, schedules no automation either", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-fail-1",
      title: "Rice Bulk Buy",
      organiser: { userId: "organiser-user-1" },
      supplier: {},
      participants: [{ userId: "participant-1" }],
    } as never);

    await communityCampaignsService.notifyOutcome("camp-fail-1", "failed");

    expect(notificationsService.enqueue).toHaveBeenCalledTimes(2);
    expect(mAutomation.scheduleAutomation).not.toHaveBeenCalled();
  });
});

/** NAV-10 regression guard: CAMPAIGN_DEADLINE previously carried no campaignId, so even a matching frontend branch would have nowhere real to link to. */
describe("communityCampaignsService.remindApproachingDeadlines — NAV-10: campaignId present for deep-linking", () => {
  it("includes campaignId in the CAMPAIGN_DEADLINE automation's data payload", async () => {
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-dl-1", title: "Rice Bulk Buy", participants: [{ userId: "participant-1" }] },
    ] as never);

    const notified = await communityCampaignsService.remindApproachingDeadlines();

    expect(notified).toBe(1);
    expect(mAutomation.scheduleAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "CAMPAIGN_DEADLINE",
        recipientUserId: "participant-1",
        data: expect.objectContaining({ campaignId: "camp-dl-1" }),
      }),
    );
  });
});

describe("campaignContributionsService.pledge — PLEDGE_THEN_CHARGE (client mandate 2026-09: no upfront capture)", () => {
  it("client test #1 / #12: saves the payment method reference and records a pledge — no Stripe charge is ever created", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-10", status: "LIVE", country: "GB", currency: "GBP", deadline: new Date(Date.now() + 100000), pricePerShareMinor: 1000, maximumShares: 6, minimumShares: 3, confirmedShares: 2,
      organiser: { userId: "organiser-1" }, participants: [],
    } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PLEDGE_THEN_CHARGE",
      buyerServiceFeeBps: 500, buyerServiceFeeMinAmount: 120, buyerServiceFeeMaxAmount: 500,
    } as never);
    m.buyerPaymentMethod.findUnique.mockResolvedValue({ id: "pm-1", buyerId: "buyer-1", stripeCustomerId: "cus_1", stripePaymentMethodId: "pm_1" } as never);
    m.campaignParticipant.upsert.mockResolvedValue({ id: "part-1" } as never);

    const txCampaign = { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "camp-10", maximumShares: 6, minimumShares: 3, confirmedShares: 2, termsLockedAt: null }), updateMany: vi.fn().mockResolvedValue({ count: 1 }), update: vi.fn() };
    const txContribution = { create: vi.fn().mockResolvedValue({ id: "contrib-10" }) };
    const txEvent = { upsert: vi.fn().mockResolvedValue({ id: "event-r35" }) };
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ communityCampaign: txCampaign, campaignContribution: txContribution, event: txEvent }));
    m.campaignContribution.findUniqueOrThrow.mockResolvedValue({ id: "contrib-10", status: "PLEDGED", participant: { userId: "buyer-1" } } as never);

    const result = await campaignContributionsService.pledge("buyer-1", "camp-10", 1, "pm-1");

    expect(result.status).toBe("PLEDGED");
    expect(txContribution.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PLEDGED", paymentMethodId: "pm-1", amount: 1000 }) }),
    );
    expect(txEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { dedupeKey: "R35_COMMUNITY_BUY_MINIMUM_REACHED:camp-10" },
      create: expect.objectContaining({
        name: "community_buy_minimum_reached",
        payload: { campaignId: "camp-10", confirmedShares: 3, minimumShares: 3 },
      }),
    }));
    // The whole point of this model: nothing is captured at pledge time.
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("refuses to pledge when the market has not enabled Community Buy payments", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-10", status: "LIVE", deadline: new Date(Date.now() + 100000), country: "GB", currency: "GBP", pricePerShareMinor: 1000, maximumShares: 6, confirmedShares: 0,
    } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: false,
    } as never);

    await expect(
      campaignContributionsService.pledge("buyer-1", "camp-10", 1, "pm-1"),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("blocks a market still on the old PAY_NOW_REFUND_ON_FAILURE mode — the client explicitly rejected that model", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-10b", status: "LIVE", deadline: new Date(Date.now() + 100000), country: "GB", currency: "GBP", pricePerShareMinor: 1000, maximumShares: 6, confirmedShares: 0,
    } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PAY_NOW_REFUND_ON_FAILURE",
    } as never);

    await expect(
      campaignContributionsService.pledge("buyer-1", "camp-10b", 1, "pm-1"),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("rejects a pledge in a currency Stripe doesn't support, instead of silently charging EUR for the same numeric amount", async () => {
    // country: "GB" (not the unsupported currency's real market, "GH" —
    // Ghana isn't and never was a launched Community Buy market) so this
    // test's default buyer (see beforeEach) clears the buyer-country
    // eligibility gate and reaches the currency check this test is actually
    // about; market-configuration/currency mocks below are unaffected by
    // this, since they return canned data regardless of the country passed.
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-11", status: "LIVE", deadline: new Date(Date.now() + 100000), country: "GB", currency: "GHS", pricePerShareMinor: 1000, maximumShares: 6, confirmedShares: 0,
    } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GH", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PLEDGE_THEN_CHARGE",
    } as never);

    await expect(
      campaignContributionsService.pledge("buyer-1", "camp-11", 1, "pm-1"),
    ).rejects.toMatchObject({ statusCode: 400, code: "CURRENCY_NOT_SUPPORTED" });
    expect(m.campaignContribution.create).not.toHaveBeenCalled();
  });

  it("rejects a quantity that would exceed the campaign's remaining capacity", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-12", status: "LIVE", deadline: new Date(Date.now() + 100000), country: "GB", currency: "GBP", pricePerShareMinor: 1000, maximumShares: 6, confirmedShares: 5,
    } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PLEDGE_THEN_CHARGE",
    } as never);

    await expect(
      campaignContributionsService.pledge("buyer-1", "camp-12", 2, "pm-1"),
    ).rejects.toMatchObject({ statusCode: 409, code: "CAPACITY_UNAVAILABLE" });
    expect(m.buyerPaymentMethod.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a payment method that doesn't belong to this buyer", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-12b", status: "LIVE", deadline: new Date(Date.now() + 100000), country: "GB", currency: "GBP", pricePerShareMinor: 1000, maximumShares: 6, confirmedShares: 0,
    } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PLEDGE_THEN_CHARGE",
    } as never);
    m.buyerPaymentMethod.findUnique.mockResolvedValue({ id: "pm-2", buyerId: "someone-else" } as never);

    await expect(
      campaignContributionsService.pledge("buyer-1", "camp-12b", 1, "pm-2"),
    ).rejects.toMatchObject({ statusCode: 404, code: "PAYMENT_METHOD_NOT_FOUND" });
  });

  const demoCampaign = {
    id: "camp-demo", organiserId: "org-demo", status: "LIVE", deadline: new Date(Date.now() + 100000), country: "GB", currency: "GBP", pricePerShareMinor: 1000, maximumShares: 6, minimumShares: 3, confirmedShares: 0,
  };
  const demoPaymentRow = { id: "pm-demo", buyerId: "demo-buyer", stripeCustomerId: "demo_cus_demo-buyer", stripePaymentMethodId: "demo_pm_1" };
  const enabledMarket = { countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PLEDGE_THEN_CHARGE", buyerServiceFeeBps: 500, buyerServiceFeeMinAmount: 120, buyerServiceFeeMaxAmount: 500 };

  it("lets a demo buyer pledge to a demo campaign with demo payment, without calling Stripe", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(demoCampaign as never);
    m.marketConfiguration.findUnique.mockResolvedValue(enabledMarket as never);
    m.user.findUnique.mockResolvedValue({ country: "United Kingdom", isTest: true } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-demo", userId: "demo-organiser", user: { isTest: true } } as never);
    m.buyerPaymentMethod.findUnique.mockResolvedValue(demoPaymentRow as never);
    const txContribution = { create: vi.fn().mockResolvedValue({ id: "contrib-demo" }) };
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({
      communityCampaign: { findUniqueOrThrow: vi.fn().mockResolvedValue({ ...demoCampaign, termsLockedAt: new Date() }), updateMany: vi.fn().mockResolvedValue({ count: 1 }), update: vi.fn() },
      campaignContribution: txContribution,
      event: { upsert: vi.fn() },
    }));
    m.campaignContribution.findUniqueOrThrow.mockResolvedValue({ id: "contrib-demo", status: "PLEDGED", participant: { userId: "demo-buyer" } } as never);

    const result = await campaignContributionsService.pledge("demo-buyer", "camp-demo", 1, "pm-demo");

    expect(result.status).toBe("PLEDGED");
    expect(txContribution.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ paymentMethodId: "pm-demo" }) }));
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("still keeps a demo buyer out of a real campaign", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(demoCampaign as never);
    m.marketConfiguration.findUnique.mockResolvedValue(enabledMarket as never);
    m.user.findUnique.mockResolvedValue({ country: "United Kingdom", isTest: true } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-real", userId: "real-organiser", user: { isTest: false } } as never);
    m.buyerPaymentMethod.findUnique.mockResolvedValue(demoPaymentRow as never);

    await expect(campaignContributionsService.pledge("demo-buyer", "camp-demo", 1, "pm-demo")).rejects.toMatchObject({ statusCode: 404 });
    expect(m.$transaction).not.toHaveBeenCalled();
  });
});

describe("campaignContributionsService.pledgeOrganiserTopUp", () => {
  it("rejects a top-up when the campaign isn't in its rescue window", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", userId: "organiser-user-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-13", organiserId: "org-1", status: "LIVE" } as never);

    await expect(campaignContributionsService.pledgeOrganiserTopUp("organiser-user-1", "camp-13", 1, "pm-1")).rejects.toMatchObject({ statusCode: 409 });
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });
});

describe("campaignContributionsService.requeryRefund — spec §130 recheck provider", () => {
  it("returns the refund unchanged when it's already REFUNDED — never re-refunds", async () => {
    m.campaignRefund.findUnique.mockResolvedValue({ id: "refund-1", status: "REFUNDED" } as never);

    const result = await campaignContributionsService.requeryRefund("refund-1");

    expect(result).toEqual({ id: "refund-1", status: "REFUNDED" });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it("retries the Stripe refund with the SAME idempotency key and marks REFUNDED on success", async () => {
    m.campaignRefund.findUnique.mockResolvedValue({
      id: "refund-2",
      status: "REFUND_FAILED",
      amount: 500,
      idempotencyKey: "idem-key-2",
      contributionId: "contrib-2",
      contribution: { stripePaymentIntentId: "pi_2", campaignId: "camp-2", participant: { userId: "buyer-2" } },
    } as never);
    vi.mocked(stripe.refunds.create).mockResolvedValue({ id: "re_2" } as never);
    m.campaignRefund.update.mockResolvedValue({ id: "refund-2", status: "REFUNDED" } as never);
    m.campaignContribution.update.mockResolvedValue({} as never);

    await campaignContributionsService.requeryRefund("refund-2");

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: "pi_2", amount: 500 },
      { idempotencyKey: "idem-key-2" },
    );
    expect(m.campaignRefund.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "refund-2" }, data: expect.objectContaining({ status: "REFUNDED", stripeRefundId: "re_2" }) }),
    );
  });

  it("marks REFUND_FAILED again (not throw) when the retry still fails", async () => {
    m.campaignRefund.findUnique.mockResolvedValue({
      id: "refund-3",
      status: "REFUND_FAILED",
      amount: 500,
      idempotencyKey: "idem-key-3",
      contributionId: "contrib-3",
      contribution: { stripePaymentIntentId: "pi_3", campaignId: "camp-3", participant: { userId: "buyer-3" } },
    } as never);
    vi.mocked(stripe.refunds.create).mockRejectedValue(new Error("card issuer declined"));
    m.campaignRefund.update.mockResolvedValue({ id: "refund-3", status: "REFUND_FAILED" } as never);

    const result = await campaignContributionsService.requeryRefund("refund-3");

    expect(result.status).toBe("REFUND_FAILED");
    expect(m.campaignRefund.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "REFUND_FAILED", failureReason: "card issuer declined" } }),
    );
  });
});

describe("campaignContributionsService.escalateRefund — spec §130 escalate (reuses support-case system)", () => {
  const REFUND_4 = {
    id: "refund-4",
    status: "REFUND_FAILED",
    failureReason: "card issuer declined",
    contributionId: "contrib-4",
    escalated: false,
    escalatedSupportCaseId: null as string | null,
    contribution: { campaignId: "camp-4", participant: { userId: "buyer-4" }, campaign: { title: "Rice Bulk Buy" } },
  };

  it("opens a support case on behalf of the affected participant and marks it escalated", async () => {
    m.campaignRefund.findUnique.mockResolvedValue(REFUND_4 as never);
    m.campaignRefund.updateMany.mockResolvedValue({ count: 1 } as never);
    mSupportCase.create.mockResolvedValue({ id: "case-9" } as never);
    mSupportCase.adminUpdate.mockResolvedValue({ id: "case-9", escalated: true } as never);

    await campaignContributionsService.escalateRefund("admin-1", "refund-4");

    expect(m.campaignRefund.updateMany).toHaveBeenCalledWith({
      where: { id: "refund-4", escalated: false },
      data: expect.objectContaining({ escalated: true }),
    });
    expect(mSupportCase.create).toHaveBeenCalledWith(
      "buyer-4",
      "camp-4",
      expect.objectContaining({ caseType: "REFUND_ISSUE" }),
    );
    expect(mSupportCase.adminUpdate).toHaveBeenCalledWith("admin-1", "case-9", { escalated: true });
    expect(m.campaignRefund.update).toHaveBeenCalledWith({ where: { id: "refund-4" }, data: { escalatedSupportCaseId: "case-9" } });
  });

  /**
   * CBA-06 regression guard: this is the exact bug — a reload + re-click
   * (or any repeat call) must return the SAME support case, never create
   * a second CommunityBuySupportCase for the same refund.
   */
  it("is idempotent: a repeat call on an already-escalated refund returns the existing case and creates no new one", async () => {
    m.campaignRefund.findUnique.mockResolvedValue({
      ...REFUND_4, escalated: true, escalatedSupportCaseId: "case-9",
    } as never);
    mSupportCase.getForAdmin.mockResolvedValue({ id: "case-9", escalated: true } as never);

    const result = await campaignContributionsService.escalateRefund("admin-1", "refund-4");

    expect(result).toEqual({ id: "case-9", escalated: true });
    expect(mSupportCase.create).not.toHaveBeenCalled();
    expect(m.campaignRefund.updateMany).not.toHaveBeenCalled();
  });

  it("concurrent race: the losing caller never creates a second support case", async () => {
    m.campaignRefund.findUnique.mockResolvedValue(REFUND_4 as never);
    // Lost the atomic claim — another request already flipped escalated=true.
    m.campaignRefund.updateMany.mockResolvedValue({ count: 0 } as never);
    m.campaignRefund.findUniqueOrThrow.mockResolvedValue({
      ...REFUND_4, escalated: true, escalatedSupportCaseId: "case-winner",
    } as never);
    mSupportCase.getForAdmin.mockResolvedValue({ id: "case-winner", escalated: true } as never);

    const result = await campaignContributionsService.escalateRefund("admin-1", "refund-4");

    expect(result).toEqual({ id: "case-winner", escalated: true });
    expect(mSupportCase.create).not.toHaveBeenCalled();
  });

  it("404s for a refund that does not exist", async () => {
    m.campaignRefund.findUnique.mockResolvedValue(null as never);
    await expect(campaignContributionsService.escalateRefund("admin-1", "refund-missing")).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("campaignContributionsService.attemptCharge — the only place a pledge is ever charged (client mandate 2026-09)", () => {
  it("client test #3/#4: charges the saved card off-session and posts the escrow ledger entry when Stripe confirms success", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-30", campaignId: "camp-20", quantity: 2, status: "PLEDGED", currency: "GBP", amount: 2000, buyerServiceFeeAmount: 0, deliveryFeeAmountMinor: 0,
      participant: { userId: "buyer-1" },
      paymentMethod: { stripeCustomerId: "cus_1", stripePaymentMethodId: "pm_1" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-1" } as never);
    vi.mocked(stripe.paymentIntents.create).mockResolvedValueOnce({ id: "pi_success_1", status: "succeeded" } as never);

    const ledgerAccount = { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "acct-1" }) };
    const ledgerEntry = { create: vi.fn().mockResolvedValue({ id: "entry-1" }) };
    const txContribution = { update: vi.fn() };
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ campaignContribution: txContribution, ledgerAccount, ledgerEntry }));
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-30", status: "PAID" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-30");

    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 2000, currency: "gbp", customer: "cus_1", payment_method: "pm_1", off_session: true, confirm: true }),
      { idempotencyKey: "contrib-30:1" },
    );
    expect(result.status).toBe("PAID");
    expect(ledgerEntry.create).toHaveBeenCalledTimes(2);
    const legs = ledgerEntry.create.mock.calls.map((c: any) => c[0].data);
    expect(legs.find((l: any) => l.direction === "DEBIT")?.amount).toBe(2000);
    expect(legs.find((l: any) => l.direction === "CREDIT")?.amount).toBe(2000);
  });

  it("client test #6: charging an already-PAID contribution again is a no-op — never double-charges", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-31", status: "PAID", participant: { userId: "buyer-1" } } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-31");

    expect(result.status).toBe("PAID");
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("client test #5: a declined charge with attempts remaining moves to CHARGE_FAILED (retryable), not a terminal state", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-32", campaignId: "camp-21", quantity: 1, status: "PLEDGED", currency: "GBP", amount: 1000,
      participant: { userId: "buyer-2" },
      paymentMethod: { stripeCustomerId: "cus_2", stripePaymentMethodId: "pm_2" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-2" } as never);
    vi.mocked(stripe.paymentIntents.create).mockRejectedValueOnce(Object.assign(new Error("Your card was declined."), { code: "card_declined" }));
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-32", status: "CHARGE_FAILED" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-32");

    expect(result.status).toBe("CHARGE_FAILED");
    expect(m.campaignContribution.update).toHaveBeenCalledWith({ where: { id: "contrib-32" }, data: { status: "CHARGE_FAILED" } });
  });

  it("client test #5: after MAX_CHARGE_ATTEMPTS (3) prior attempts, refuses to try again and marks the pledge terminally failed", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-33", campaignId: "camp-22", status: "CHARGE_FAILED",
      participant: { userId: "buyer-3" },
      paymentMethod: { stripeCustomerId: "cus_3", stripePaymentMethodId: "pm_3" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(3 as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-33", status: "CHARGE_FAILED" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-33");

    expect(result.status).toBe("CHARGE_FAILED");
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(m.campaignChargeAttempt.create).not.toHaveBeenCalled();
  });

  it("client test #9: no saved payment method at campaign end -> terminal failure without ever calling Stripe", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-34", campaignId: "camp-23", status: "PLEDGED",
      participant: { userId: "buyer-4" },
      paymentMethod: null,
    } as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-34", status: "CHARGE_FAILED" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-34");

    expect(result.status).toBe("CHARGE_FAILED");
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("never sends a demo payment method to Stripe, even if a demo campaign is closed", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-demo", campaignId: "camp-demo", quantity: 1, status: "PLEDGED", currency: "GBP", amount: 1000, buyerServiceFeeAmount: 120, deliveryFeeAmountMinor: 0,
      participant: { userId: "demo-buyer" },
      paymentMethod: { stripeCustomerId: "demo_cus_demo-buyer", stripePaymentMethodId: "demo_pm_1" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-demo" } as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-demo", status: "CHARGE_FAILED" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-demo");

    expect(result.status).toBe("CHARGE_FAILED");
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("client test #8: a contribution mid-charge (PAYMENT_PROCESSING) is not PLEDGED or CHARGE_FAILED, so a second concurrent attempt is rejected rather than double-firing", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-35", status: "PAYMENT_PROCESSING", participant: { userId: "buyer-5" } } as never);

    await expect(campaignContributionsService.attemptCharge("contrib-35")).rejects.toMatchObject({ statusCode: 409 });
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  // ─── Reliability scenario #4 (architecture doc §18): "payment remains processing" ──

  it("scenario #4 — a Stripe \"processing\" outcome leaves the attempt PENDING, never FAILED, for a delayed-notification payment method still in flight", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-36", campaignId: "camp-24", quantity: 1, status: "PLEDGED", currency: "GBP", amount: 1500,
      participant: { userId: "buyer-6" },
      paymentMethod: { stripeCustomerId: "cus_6", stripePaymentMethodId: "pm_6" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-36" } as never);
    vi.mocked(stripe.paymentIntents.create).mockResolvedValueOnce({ id: "pi_processing_36", status: "processing" } as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-36", status: "PAYMENT_PROCESSING" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-36");

    expect(result.status).toBe("PAYMENT_PROCESSING");
    expect(m.campaignChargeAttempt.update).toHaveBeenCalledWith({
      where: { id: "attempt-36" },
      data: { stripePaymentIntentId: "pi_processing_36" },
    });
    expect(m.campaignContribution.update).not.toHaveBeenCalled();
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  it("scenario #4 — blocks a second attempt while still processing, so a retry can never reach Stripe with a new idempotency key", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-36b", status: "PAYMENT_PROCESSING", participant: { userId: "buyer-6" } } as never);

    await expect(campaignContributionsService.attemptCharge("contrib-36b")).rejects.toMatchObject({ statusCode: 409 });
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });
});

// ─── Reliability scenario #6 (architecture doc §18): "provider timeout" ───

describe("campaignContributionsService.attemptCharge / requeryAmbiguousCharge — reliability scenario #6", () => {
  it("a connection error is not treated as a confirmed decline — attempt stays PENDING, no retry-recovery side effects fire", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-timeout", campaignId: "camp-timeout", quantity: 1, status: "PLEDGED", currency: "GBP", amount: 1000,
      participant: { userId: "buyer-timeout" },
      paymentMethod: { stripeCustomerId: "cus_timeout", stripePaymentMethodId: "pm_timeout" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-timeout" } as never);
    vi.mocked(stripe.paymentIntents.create).mockRejectedValueOnce(Object.assign(new Error("Request timed out"), { type: "StripeConnectionError", code: "ETIMEDOUT" }));
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-timeout", status: "PAYMENT_PROCESSING" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-timeout");

    expect(result.status).toBe("PAYMENT_PROCESSING");
    expect(m.campaignChargeAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "attempt-timeout" }, data: expect.objectContaining({ failureCode: "ETIMEDOUT" }) }),
    );
    expect(m.campaignChargeAttempt.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
    expect(m.campaignContribution.update).not.toHaveBeenCalled();
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  it("requeryAmbiguousCharge() safely replays the SAME idempotency key and posts the ledger exactly once when Stripe confirms success", async () => {
    m.campaignChargeAttempt.findFirst.mockResolvedValueOnce({ id: "attempt-timeout", idempotencyKey: "contrib-timeout:1", status: "PENDING", stripePaymentIntentId: null } as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-timeout", status: "PAYMENT_PROCESSING", campaignId: "camp-timeout", currency: "GBP", amount: 1000, buyerServiceFeeAmount: 0, deliveryFeeAmountMinor: 0,
      participant: { userId: "buyer-timeout" },
      paymentMethod: { stripeCustomerId: "cus_timeout", stripePaymentMethodId: "pm_timeout" },
    } as never);
    vi.mocked(stripe.paymentIntents.create).mockResolvedValueOnce({ id: "pi_recovered", status: "succeeded" } as never);
    m.campaignChargeAttempt.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    const ledgerAccount = { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "acct-recovered" }) };
    const ledgerEntry = { create: vi.fn().mockResolvedValue({ id: "entry-recovered" }) };
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ campaignContribution: { update: vi.fn() }, ledgerAccount, ledgerEntry }));

    const result = await campaignContributionsService.requeryAmbiguousCharge("contrib-timeout");

    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: "contrib-timeout:1" });
    expect(result.handled).toBe(true);
    expect(ledgerEntry.create).toHaveBeenCalledTimes(2); // escrow debit + credit, posted exactly once
  });

  it("requeryAmbiguousCharge() does nothing when there is no ambiguous attempt to resolve", async () => {
    m.campaignChargeAttempt.findFirst.mockResolvedValueOnce(null);
    const result = await campaignContributionsService.requeryAmbiguousCharge("contrib-clean");
    expect(result.handled).toBe(false);
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });
});

// ─── Reliability scenario #7 (architecture doc §18): "provider returns an invalid response" ──

describe("campaignContributionsService.attemptCharge — malformed/unexpected provider response (reliability scenario #7)", () => {
  it("fails safely — no ledger entry, no PAID status — when Stripe returns a status this code doesn't recognize", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-weird", campaignId: "camp-weird", quantity: 1, status: "PLEDGED", currency: "GBP", amount: 700,
      participant: { userId: "buyer-weird" },
      paymentMethod: { stripeCustomerId: "cus_weird", stripePaymentMethodId: "pm_weird" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-weird" } as never);
    vi.mocked(stripe.paymentIntents.create).mockResolvedValueOnce({ id: "pi_weird", status: "some_unexpected_future_status" } as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-weird", status: "CHARGE_FAILED" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-weird");

    expect(result.status).toBe("CHARGE_FAILED");
    expect(m.campaignChargeAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "attempt-weird" }, data: expect.objectContaining({ status: "FAILED" }) }),
    );
    expect(m.campaignContribution.update).toHaveBeenCalledWith({ where: { id: "contrib-weird" }, data: { status: "CHARGE_FAILED" } });
  });
});

// ─── Reliability scenario #9 (architecture doc §18): "saved payment method expires" ──

describe("campaignContributionsService.attemptCharge — expired saved card (reliability scenario #9)", () => {
  it("a real expired_card decline fails the pledge charge definitively, leaving it retryable — no ledger entry posted", async () => {
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({
      id: "contrib-expired", campaignId: "camp-expired", quantity: 1, status: "PLEDGED", currency: "GBP", amount: 900,
      participant: { userId: "buyer-expired" },
      paymentMethod: { stripeCustomerId: "cus_expired", stripePaymentMethodId: "pm_expired" },
    } as never);
    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-expired" } as never);
    vi.mocked(stripe.paymentIntents.create).mockRejectedValueOnce(Object.assign(new Error("Your card has expired."), { type: "StripeCardError", code: "expired_card" }));
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-expired", status: "CHARGE_FAILED" } as never);

    const result = await campaignContributionsService.attemptCharge("contrib-expired");

    expect(result.status).toBe("CHARGE_FAILED");
    expect(m.campaignChargeAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "attempt-expired" }, data: expect.objectContaining({ status: "FAILED", failureCode: "expired_card" }) }),
    );
    // CHARGE_FAILED (not PAYMENT_PROCESSING) is exactly the status
    // attemptCharge()'s own guard accepts for a future retryCharge().
    expect(m.campaignContribution.update).toHaveBeenCalledWith({ where: { id: "contrib-expired" }, data: { status: "CHARGE_FAILED" } });
  });
});

// ─── Reliability scenario #5 (architecture doc §18): "payment succeeds after the app shows pending" ──

describe("campaignContributionsService.resolveProcessingCharge — reliability scenario #5", () => {
  it("posts the escrow ledger entry and marks the pledge PAID exactly once when the webhook later confirms success", async () => {
    m.campaignChargeAttempt.findFirst.mockResolvedValueOnce({ id: "attempt-5", status: "PENDING" } as never);
    m.campaignContribution.findUnique.mockResolvedValueOnce({
      id: "contrib-5", status: "PAYMENT_PROCESSING", campaignId: "camp-25", currency: "GBP", amount: 1000, buyerServiceFeeAmount: 0, deliveryFeeAmountMinor: 0,
      participant: { userId: "buyer-5" },
    } as never);
    m.campaignChargeAttempt.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    const ledgerAccount = { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "acct-5" }) };
    const ledgerEntry = { create: vi.fn().mockResolvedValue({ id: "entry-5" }) };
    const txContribution = { update: vi.fn() };
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ campaignContribution: txContribution, ledgerAccount, ledgerEntry }));
    m.campaignContribution.findUniqueOrThrow.mockResolvedValueOnce({ id: "contrib-5", status: "PAID" } as never);

    const result = await campaignContributionsService.resolveProcessingCharge("contrib-5", "pi_proc_5", true);

    expect(result.handled).toBe(true);
    expect(m.campaignChargeAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "attempt-5", status: "PENDING" }, data: { status: "SUCCEEDED" } }),
    );
    expect(txContribution.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "contrib-5" }, data: expect.objectContaining({ status: "PAID", stripePaymentIntentId: "pi_proc_5" }) }),
    );
    expect(ledgerEntry.create).toHaveBeenCalledTimes(2); // escrow debit + credit, posted exactly once
  });

  it("is idempotent — a concurrent duplicate resolution that loses the atomic claim never posts the ledger entry a second time", async () => {
    m.campaignChargeAttempt.findFirst.mockResolvedValueOnce({ id: "attempt-5b", status: "PENDING" } as never);
    m.campaignContribution.findUnique.mockResolvedValueOnce({
      id: "contrib-5b", status: "PAYMENT_PROCESSING", campaignId: "camp-25", currency: "GBP", amount: 1000,
      participant: { userId: "buyer-5b" },
    } as never);
    m.campaignChargeAttempt.updateMany.mockResolvedValueOnce({ count: 0 } as never); // someone else already won

    const result = await campaignContributionsService.resolveProcessingCharge("contrib-5b", "pi_proc_5b", true);

    expect(result.handled).toBe(false);
    expect(m.$transaction).not.toHaveBeenCalled();
  });

  it("is a no-op once the attempt is already resolved — a genuinely duplicate webhook cannot re-run the outcome", async () => {
    m.campaignChargeAttempt.findFirst.mockResolvedValueOnce({ id: "attempt-5c", status: "SUCCEEDED" } as never);

    const result = await campaignContributionsService.resolveProcessingCharge("contrib-5c", "pi_proc_5c", true);

    expect(result.handled).toBe(false);
    expect(m.campaignChargeAttempt.updateMany).not.toHaveBeenCalled();
    expect(m.$transaction).not.toHaveBeenCalled();
  });

  it("moves the pledge to CHARGE_FAILED (retryable) when the delayed payment ultimately fails", async () => {
    m.campaignChargeAttempt.findFirst.mockResolvedValueOnce({ id: "attempt-5d", status: "PENDING" } as never);
    m.campaignContribution.findUnique.mockResolvedValueOnce({
      id: "contrib-5d", status: "PAYMENT_PROCESSING", campaignId: "camp-25",
      participant: { userId: "buyer-5d" },
    } as never);
    m.campaignChargeAttempt.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(1 as never);

    const result = await campaignContributionsService.resolveProcessingCharge("contrib-5d", "pi_proc_5d", false, "Bank debit failed");

    expect(result.handled).toBe(true);
    expect(m.campaignContribution.update).toHaveBeenCalledWith({ where: { id: "contrib-5d" }, data: { status: "CHARGE_FAILED" } });
  });
});

describe("campaignContributionsService.chargeAllPledgesForCampaign — client test #10: each contribution handled independently", () => {
  it("charges every pledge independently — one succeeding and one failing don't affect each other — then syncs the supplier payment total", async () => {
    m.campaignContribution.findMany.mockResolvedValueOnce([
      { id: "contrib-40" }, { id: "contrib-41" },
    ] as never);

    // contrib-40 succeeds
    m.campaignContribution.findUniqueOrThrow
      .mockResolvedValueOnce({
        id: "contrib-40", campaignId: "camp-30", quantity: 1, status: "PLEDGED", currency: "GBP", amount: 1000,
        participant: { userId: "buyer-a" }, paymentMethod: { stripeCustomerId: "cus_a", stripePaymentMethodId: "pm_a" },
      } as never)
      .mockResolvedValueOnce({ id: "contrib-40", status: "PAID" } as never)
      // contrib-41 fails (no payment method)
      .mockResolvedValueOnce({
        id: "contrib-41", campaignId: "camp-30", status: "PLEDGED",
        participant: { userId: "buyer-b" }, paymentMethod: null,
      } as never)
      .mockResolvedValueOnce({ id: "contrib-41", status: "CHARGE_FAILED" } as never);

    m.campaignContribution.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignChargeAttempt.count.mockResolvedValueOnce(0 as never);
    m.campaignChargeAttempt.create.mockResolvedValueOnce({ id: "attempt-40" } as never);
    vi.mocked(stripe.paymentIntents.create).mockResolvedValueOnce({ id: "pi_40", status: "succeeded" } as never);
    const ledgerAccount = { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "acct-1" }) };
    const ledgerEntry = { create: vi.fn().mockResolvedValue({ id: "entry-1" }) };
    m.$transaction.mockImplementationOnce(async (cb: any) => cb({ campaignContribution: { update: vi.fn() }, ledgerAccount, ledgerEntry }));

    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({ campaignId: "camp-30" } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 1000 } } as never);

    const result = await campaignContributionsService.chargeAllPledgesForCampaign("camp-30");

    expect(result).toEqual({ total: 2, charged: 1, failed: 1 });
    expect(m.campaignSupplierPayment.update).toHaveBeenCalledWith({ where: { campaignId: "camp-30" }, data: { amount: 1000 } });
  });

  it("client test #2/#11: a campaign that never reaches this point (never charged) has no PAID contributions — never invents a refund", async () => {
    // createRefundRecordsForFailedCampaign only ever looks at status: PAID.
    m.campaignContribution.findMany.mockResolvedValueOnce([]); // no PAID contributions exist for a pledge-only failed campaign
    const created = await communityCampaignsService.createRefundRecordsForFailedCampaign("camp-31");
    expect(created).toBe(0);
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });
});

describe("campaignContributionsService.retryCharge", () => {
  it("rejects a retry on a pledge that isn't CHARGE_FAILED", async () => {
    m.campaignContribution.findUnique.mockResolvedValueOnce({ id: "contrib-50", status: "PLEDGED", participant: { userId: "buyer-6" } } as never);
    await expect(campaignContributionsService.retryCharge("buyer-6", "contrib-50")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rejects a retry from someone who isn't the pledge's own participant", async () => {
    m.campaignContribution.findUnique.mockResolvedValueOnce({ id: "contrib-51", status: "CHARGE_FAILED", participant: { userId: "buyer-7" } } as never);
    await expect(campaignContributionsService.retryCharge("someone-else", "contrib-51")).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("campaignContributionsService.releaseSupplierPayment — owner settlement + Eki processing fee (client mandate 2026-09)", () => {
  it("client test #4: transfers the collected total minus the configured fee to the supplier's Stripe account, and posts a balanced 3-leg ledger entry", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({
      id: "payment-1", campaignId: "camp-40", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
      campaign: { country: "GB", supplier: { vendor: { id: "vendor-1", stripeAccountId: "acct_1", stripePayoutsEnabled: true } } },
    } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 10000 } } as never); // 100.00 collected
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyFeeBps: 500 } as never); // 5%
    // WS4: eligibility is now resolved via vendorStripeConnectService.isPayoutEligible().
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: true, isSuspended: false } as never);
    vi.mocked(stripe.transfers.create).mockResolvedValueOnce({ id: "tr_1" } as never);
    m.campaignSupplierPayment.update.mockResolvedValue({ id: "payment-1", status: "PAID" } as never);

    await campaignContributionsService.releaseSupplierPayment("admin-1", "camp-40");

    expect(stripe.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 9500, currency: "gbp", destination: "acct_1" }),
      { idempotencyKey: "community-buy-transfer:camp-40" },
    );
    expect(m.campaignSupplierPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PAID", stripeTransferId: "tr_1" }) }),
    );
    // Real ledger posting: which account TYPE each leg touched, and the
    // amount/direction on each entry — a balanced 3-leg entry for the
    // Eki processing fee split (escrow debit = vendor credit + fee credit).
    const accountTypesTouched = m.ledgerAccount.create.mock.calls.map((c: any) => c[0].data.type);
    expect(accountTypesTouched).toEqual(expect.arrayContaining(["COMMUNITY_BUY_ESCROW", "VENDOR_PAYABLE", "PLATFORM_FEE_REVENUE"]));
    const entries = m.ledgerEntry.create.mock.calls.map((c: any) => c[0].data);
    expect(entries).toHaveLength(3);
    expect(entries.filter((e: any) => e.direction === "DEBIT").reduce((s: number, e: any) => s + e.amount, 0)).toBe(10000);
    expect(entries.filter((e: any) => e.direction === "CREDIT").reduce((s: number, e: any) => s + e.amount, 0)).toBe(10000);
    expect(entries.some((e: any) => e.amount === 9500)).toBe(true); // vendor net
    expect(entries.some((e: any) => e.amount === 500)).toBe(true); // Eki fee
  });

  it("refuses to release when the market has no configuration at all — never invents a default percentage", async () => {
    // Diaspora escrow reconciliation: communityBuyFeeBps is now a NOT NULL
    // column with a client-confirmed V1 default (8%), so a configured
    // market can no longer have a null fee — the only way this guard can
    // still fire is a market with no MarketConfiguration row whatsoever.
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({
      id: "payment-2", campaignId: "camp-41", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
      campaign: { country: "GB", supplier: { vendor: { id: "vendor-2", stripeAccountId: "acct_2", stripePayoutsEnabled: true } } },
    } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 5000 } } as never);
    m.marketConfiguration.count.mockResolvedValueOnce(1 as never); // skip ensureDefaults()'s seed loop
    m.marketConfiguration.findUnique.mockResolvedValueOnce(null as never);
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: true, isSuspended: false } as never);

    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-41")).rejects.toMatchObject({ statusCode: 409, code: "FEE_NOT_CONFIGURED" });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it("refuses to release when nothing has actually been charged yet — never transfers money Eki never collected", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({
      id: "payment-3", campaignId: "camp-42", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
      campaign: { country: "GB", supplier: { vendor: { id: "vendor-3", stripeAccountId: "acct_3", stripePayoutsEnabled: true } } },
    } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 0 } } as never);
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: true, isSuspended: false } as never);

    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-42")).rejects.toMatchObject({ statusCode: 409, code: "NOTHING_COLLECTED_YET" });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it("refuses to release when the supplier's payout account isn't ready", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({
      id: "payment-4", campaignId: "camp-43", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
      campaign: { country: "GB", supplier: { vendor: { id: "vendor-4", stripeAccountId: null, stripePayoutsEnabled: false } } },
    } as never);

    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-43")).rejects.toMatchObject({ statusCode: 409, code: "PAYOUTS_NOT_ENABLED" });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it("is idempotent — releasing an already-PAID payment returns it unchanged without transferring again", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({ id: "payment-5", campaignId: "camp-44", status: "PAID" } as never);
    const result = await campaignContributionsService.releaseSupplierPayment("admin-1", "camp-44");
    expect(result.status).toBe("PAID");
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  // Reliability scenario #20 (architecture doc §18): "supplier payment fails".
  it("scenario #20 — a failed Stripe transfer puts the payment ON_HOLD with the real failure reason, never silently PAID", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({
      id: "payment-6", campaignId: "camp-45", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
      campaign: { country: "GB", supplier: { vendor: { id: "vendor-6", stripeAccountId: "acct_6", stripePayoutsEnabled: true } } },
    } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 10000 } } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyFeeBps: 500 } as never);
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: true, isSuspended: false } as never);
    vi.mocked(stripe.transfers.create).mockRejectedValueOnce(new Error("Your Stripe account's balance is insufficient for this transfer."));

    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-45")).rejects.toMatchObject({ statusCode: 502 });

    expect(m.campaignSupplierPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { campaignId: "camp-45" },
        data: expect.objectContaining({ status: "ON_HOLD", holdReason: expect.stringContaining("insufficient") }),
      }),
    );
    // Never marked PAID, never posted a ledger entry for money that never actually moved.
    expect(m.campaignSupplierPayment.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PAID" }) }),
    );
    expect(m.ledgerEntry.create).not.toHaveBeenCalled();
  });
});

describe("campaignContributionsService.holdSupplierPayment — Phase 8: race-safe against a concurrent release", () => {
  it("holds a NOT_RELEASED payment", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({ campaignId: "camp-hold-1", status: "NOT_RELEASED" } as never);
    m.campaignSupplierPayment.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    m.campaignSupplierPayment.findUniqueOrThrow.mockResolvedValueOnce({ campaignId: "camp-hold-1", status: "ON_HOLD" } as never);

    const result = await campaignContributionsService.holdSupplierPayment("admin-1", "camp-hold-1", "dispute");

    expect(result.status).toBe("ON_HOLD");
    expect(m.campaignSupplierPayment.updateMany).toHaveBeenCalledWith({
      where: { campaignId: "camp-hold-1", status: { in: ["NOT_RELEASED", "ON_HOLD"] } },
      data: { status: "ON_HOLD", holdReason: "dispute" },
    });
  });

  it("rejects an already-PAID payment", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({ campaignId: "camp-hold-2", status: "PAID" } as never);
    await expect(campaignContributionsService.holdSupplierPayment("admin-1", "camp-hold-2", "dispute")).rejects.toMatchObject({ statusCode: 409 });
    expect(m.campaignSupplierPayment.updateMany).not.toHaveBeenCalled();
  });

  it("Phase 8 — loses the race when releaseSupplierPayment() already claimed PROCESSING between the read and this write, never clobbering an in-flight transfer back to ON_HOLD", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({ campaignId: "camp-hold-3", status: "NOT_RELEASED" } as never);
    // The read saw NOT_RELEASED, but releaseSupplierPayment()'s own guarded
    // claim already won and moved it to PROCESSING — this hold's WHERE
    // (status IN NOT_RELEASED/ON_HOLD) no longer matches.
    m.campaignSupplierPayment.updateMany.mockResolvedValueOnce({ count: 0 } as never);

    await expect(campaignContributionsService.holdSupplierPayment("admin-1", "camp-hold-3", "dispute")).rejects.toMatchObject({ statusCode: 409 });
  });
});

// WS4 fix: the legacy-Vendor branch used to check only stripePayoutsEnabled,
// weaker than the SupplierAccount branch (payoutsEnabled && chargesEnabled)
// and weaker than the existing, already-tested vendor withdrawal check
// (isPayoutEligible: stripePayoutsEnabled && stripeChargesEnabled &&
// !isSuspended). It now reuses that same primitive instead of duplicating a
// weaker inline check.
describe("campaignContributionsService.releaseSupplierPayment — legacy Vendor payout eligibility (WS4)", () => {
  const basePayment = {
    id: "payment-eligibility", campaignId: "camp-eligibility", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
    campaign: { country: "GB", supplier: { vendor: { id: "vendor-eligibility", stripeAccountId: "acct_eligibility", stripePayoutsEnabled: true } } },
  };

  it("rejects release when the vendor's Stripe charges are not enabled, even though payouts are", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce(basePayment as never);
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: false, isSuspended: false } as never);

    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-eligibility")).rejects.toMatchObject({ statusCode: 409, code: "PAYOUTS_NOT_ENABLED" });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it("rejects release when the vendor is suspended, even though payouts and charges are both enabled", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce(basePayment as never);
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: true, isSuspended: true } as never);

    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-eligibility")).rejects.toMatchObject({ statusCode: 409, code: "PAYOUTS_NOT_ENABLED" });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it("still releases normally for a valid legacy Vendor — payouts enabled, charges enabled, not suspended", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce(basePayment as never);
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: true, isSuspended: false } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 2000 } } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyFeeBps: 500 } as never);
    vi.mocked(stripe.transfers.create).mockResolvedValueOnce({ id: "tr_eligibility" } as never);
    m.campaignSupplierPayment.update.mockResolvedValue({ id: "payment-eligibility", status: "PAID" } as never);

    const result = await campaignContributionsService.releaseSupplierPayment("admin-1", "camp-eligibility");

    expect(stripe.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ destination: "acct_eligibility" }),
      { idempotencyKey: "community-buy-transfer:camp-eligibility" },
    );
    expect(result.status).toBe("PAID");
  });

  // WS6: a concurrent second release call (admin double-click, or a
  // four-eyes approval execution racing a direct call) must not reach
  // Stripe at all if another caller already claimed the PROCESSING
  // transition first.
  it("WS6: a losing concurrent release call gets 409 and never calls Stripe", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce(basePayment as never);
    m.vendor.findUnique.mockResolvedValue({ stripePayoutsEnabled: true, stripeChargesEnabled: true, isSuspended: false } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 2000 } } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyFeeBps: 500 } as never);
    m.campaignSupplierPayment.updateMany.mockResolvedValueOnce({ count: 0 } as never); // another call already won the claim

    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-eligibility")).rejects.toMatchObject({ statusCode: 409 });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });
});

describe("marketConfigurationService.isCommunityBuyPaymentsEnabled", () => {
  it("defaults to false — a brand new market never accepts contributions until an admin explicitly enables it", async () => {
    m.marketConfiguration.count.mockResolvedValue(1); // defaults already seeded elsewhere
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: false, communityBuyPaymentsEnabled: false,
    } as never);

    const enabled = await marketConfigurationService.isCommunityBuyPaymentsEnabled("GB");
    expect(enabled).toBe(false);
  });

  it("requires BOTH communityBuyEnabled and communityBuyPaymentsEnabled — one flag alone is not enough", async () => {
    m.marketConfiguration.count.mockResolvedValue(1);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: false,
    } as never);

    expect(await marketConfigurationService.isCommunityBuyPaymentsEnabled("GB")).toBe(false);
  });

  // Client mandate: "if a market has no explicit approved payment mode,
  // disable Community Buy payment there." Only PAY_NOW_REFUND_ON_FAILURE
  // is actually implemented — everything else must stay blocked too.
  it("blocks payments when both flags are on but no payment mode is set (null) — the flags alone are not an approval", async () => {
    m.marketConfiguration.count.mockResolvedValue(1);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: null,
    } as never);

    expect(await marketConfigurationService.isCommunityBuyPaymentsEnabled("GB")).toBe(false);
  });

  // M2 — AUTHORISE_THEN_CAPTURE is now a real, implemented mode
  // (campaign-authorisation.service.ts, spec §11), alongside
  // PLEDGE_THEN_CHARGE. This test's title/expectation previously asserted
  // the opposite; superseded now that the mode actually exists — see
  // community-buy-authorisation.test.ts / community-buy-decision.test.ts
  // for that mode's own full coverage.
  it("allows payments when the mode is set to AUTHORISE_THEN_CAPTURE — a real, implemented mode as of M2", async () => {
    m.marketConfiguration.count.mockResolvedValue(1);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "AUTHORISE_THEN_CAPTURE",
    } as never);

    expect(await marketConfigurationService.isCommunityBuyPaymentsEnabled("GB")).toBe(true);
  });

  it("blocks payments when the mode is still the old PAY_NOW_REFUND_ON_FAILURE — client mandate 2026-09 explicitly rejected that model", async () => {
    m.marketConfiguration.count.mockResolvedValue(1);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PAY_NOW_REFUND_ON_FAILURE",
    } as never);

    expect(await marketConfigurationService.isCommunityBuyPaymentsEnabled("GB")).toBe(false);
  });

  it("allows payments only when the mode is explicitly PLEDGE_THEN_CHARGE — the one mode that's actually implemented", async () => {
    m.marketConfiguration.count.mockResolvedValue(1);
    m.marketConfiguration.findUnique.mockResolvedValue({
      countryCode: "GB", communityBuyEnabled: true, communityBuyPaymentsEnabled: true, communityBuyPaymentMode: "PLEDGE_THEN_CHARGE",
    } as never);

    expect(await marketConfigurationService.isCommunityBuyPaymentsEnabled("GB")).toBe(true);
  });
});

describe("campaignContributionsService.getSupplierPaymentAggregate — real cross-campaign/cross-supplier totals", () => {
  const rows = [
    { id: "sp-1", campaignId: "camp-1", currency: "GBP", amount: 10000, netAmount: 9500, status: "PAID", releasedAt: new Date("2026-01-05"), campaign: { id: "camp-1", title: "Campaign One", supplierId: "sup-1", supplier: { vendor: { storeName: "Store A" } } } },
    { id: "sp-2", campaignId: "camp-2", currency: "GBP", amount: 5000, netAmount: null, status: "NOT_RELEASED", releasedAt: null, campaign: { id: "camp-2", title: "Campaign Two", supplierId: "sup-1", supplier: { vendor: { storeName: "Store A" } } } },
    { id: "sp-3", campaignId: "camp-3", currency: "USD", amount: 20000, netAmount: null, status: "ON_HOLD", releasedAt: null, campaign: { id: "camp-3", title: "Campaign Three", supplierId: "sup-2", supplier: { vendor: { storeName: "Store B" } } } },
    { id: "sp-4", campaignId: "camp-4", currency: "GBP", amount: 3000, netAmount: null, status: "FAILED", releasedAt: null, campaign: { id: "camp-4", title: "Campaign Four", supplierId: "sup-2", supplier: { vendor: { storeName: "Store B" } } } },
  ];

  it("never mixes currencies into one total — GBP and USD stay in separate buckets", async () => {
    m.campaignSupplierPayment.findMany.mockResolvedValue(rows as never);

    const result = await campaignContributionsService.getSupplierPaymentAggregate();

    const gbp = result.totalsByCurrency.find((c) => c.currency === "GBP")!;
    const usd = result.totalsByCurrency.find((c) => c.currency === "USD")!;
    expect(gbp.totalAmount).toBe(10000 + 5000 + 3000);
    expect(usd.totalAmount).toBe(20000);
    // USD's held total never leaks into GBP's.
    expect(gbp.totalHeld).toBe(0);
    expect(usd.totalHeld).toBe(20000);
  });

  it("still counts a payment whose campaign lost its supplier, without a supplier line", async () => {
    const orphan = { id: "sp-5", campaignId: "camp-5", currency: "GBP", amount: 700, netAmount: null, status: "NOT_RELEASED", releasedAt: null, campaign: { id: "camp-5", title: "Campaign Five", supplierId: null, supplier: null } };
    m.campaignSupplierPayment.findMany.mockResolvedValue([orphan] as never);

    const result = await campaignContributionsService.getSupplierPaymentAggregate();

    expect(result.totalsByCurrency[0].totalAmount).toBe(700);
    expect(result.byCampaign).toHaveLength(1);
    expect(result.bySupplier).toEqual([]);
  });

  it("buckets by real status — released uses the actual netAmount, not the gross amount", async () => {
    m.campaignSupplierPayment.findMany.mockResolvedValue(rows as never);

    const result = await campaignContributionsService.getSupplierPaymentAggregate();
    const gbp = result.totalsByCurrency.find((c) => c.currency === "GBP")!;

    expect(gbp.totalReleased).toBe(9500); // net, not the 10000 gross
    expect(gbp.totalPending).toBe(5000);
    expect(gbp.totalFailed).toBe(3000);
  });

  it("aggregates real totals per supplier, keyed by currency so a supplier's GBP and USD totals never merge", async () => {
    m.campaignSupplierPayment.findMany.mockResolvedValue(rows as never);

    const result = await campaignContributionsService.getSupplierPaymentAggregate();

    const supplier1 = result.bySupplier.find((s) => s.supplierId === "sup-1" && s.currency === "GBP")!;
    expect(supplier1.totalAmount).toBe(15000);
    expect(supplier1.totalReleased).toBe(9500);
    expect(supplier1.count).toBe(2);
  });

  it("passes date/status/supplier/campaign filters through to the real query — never filters in-memory only", async () => {
    m.campaignSupplierPayment.findMany.mockResolvedValue([] as never);
    const from = new Date("2026-01-01");
    const to = new Date("2026-02-01");

    await campaignContributionsService.getSupplierPaymentAggregate({ from, to, status: "PAID", supplierId: "sup-1" });

    expect(m.campaignSupplierPayment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: { gte: from, lte: to }, status: "PAID", campaign: { supplierId: "sup-1" } }),
      }),
    );
  });

  it("returns real zeroed totals, not an error, when nothing has moved money yet", async () => {
    m.campaignSupplierPayment.findMany.mockResolvedValue([] as never);
    const result = await campaignContributionsService.getSupplierPaymentAggregate();
    expect(result.totalsByCurrency).toEqual([]);
    expect(result.byCampaign).toEqual([]);
    expect(result.bySupplier).toEqual([]);
  });
});

describe("campaignContributionsService — financial ledger (read-only aggregation, doc §12)", () => {
  it("getLedgerSummaryForAdmin returns an empty list when nothing has ever moved money", async () => {
    m.campaignContribution.groupBy.mockResolvedValue([] as never);
    m.campaignRefund.groupBy.mockResolvedValue([] as never);
    m.campaignSupplierPayment.findMany.mockResolvedValue([] as never);
    m.communityBuyOrganiserPayout.findMany.mockResolvedValue([] as never);

    const summary = await campaignContributionsService.getLedgerSummaryForAdmin();
    expect(summary).toEqual([]);
  });

  it("getLedgerSummaryForAdmin computes netPosition as contributed minus refunded minus paid to supplier", async () => {
    m.campaignContribution.groupBy.mockResolvedValue([
      { campaignId: "camp-1", _sum: { amount: 10000, buyerServiceFeeAmount: 600 }, _count: { id: 4 } },
    ] as never);
    m.campaignRefund.groupBy.mockResolvedValue([
      { contributionId: "contrib-1", _sum: { amount: 2500 } },
    ] as never);
    m.campaignContribution.findMany.mockResolvedValue([{ id: "contrib-1", campaignId: "camp-1" }] as never);
    m.campaignSupplierPayment.findMany.mockResolvedValue([{ campaignId: "camp-1", amount: 5000, feeAmount: 400 }] as never);
    m.communityBuyOrganiserPayout.findMany.mockResolvedValue([{ campaignId: "camp-1", commissionAmount: 500 }] as never);
    m.communityCampaign.findMany.mockResolvedValue([
      { id: "camp-1", title: "Rice bulk buy", currency: "GBP", status: "COMPLETED", fundingOutcome: "GOAL_REACHED" },
    ] as never);

    const summary = await campaignContributionsService.getLedgerSummaryForAdmin();
    expect(summary).toEqual([
      expect.objectContaining({
        campaignId: "camp-1",
        totalContributed: 10000,
        totalRefunded: 2500,
        totalPaidToSupplier: 5000,
        netPosition: 2500,
        contributionCount: 4,
        // Spec N.7: the three Eki revenue lines reconcile separately.
        buyerServiceFeeRevenue: 600,
        organiserCommissionRevenue: 500,
        supplierCommissionRevenue: 400,
      }),
    ]);
  });

  it("getCampaignLedger throws 404 for a campaign that doesn't exist", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(null);
    await expect(campaignContributionsService.getCampaignLedger("nope")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("getCampaignLedger returns itemized entries sorted chronologically with matching totals", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-2", title: "Spice bulk buy", currency: "GBP", status: "REFUNDING", fundingOutcome: "BELOW_MINIMUM",
    } as never);
    m.campaignContribution.findMany.mockResolvedValue([
      {
        id: "contrib-a", amount: 3000, quantity: 2, isOrganiserTopUp: false,
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        participant: { user: { name: "Amina" } },
      },
    ] as never);
    m.campaignRefund.findMany.mockResolvedValue([
      {
        id: "refund-a", amount: 3000,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        contribution: { participant: { user: { name: "Amina" } } },
      },
    ] as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null);

    const ledger = await campaignContributionsService.getCampaignLedger("camp-2");

    expect(ledger.entries.map((e: any) => e.type)).toEqual(["CONTRIBUTION", "REFUND"]);
    expect(ledger.entries[0].direction).toBe("CREDIT");
    expect(ledger.entries[1].direction).toBe("DEBIT");
    expect(ledger.totals).toEqual({
      totalContributed: 3000,
      totalRefunded: 3000,
      totalPaidToSupplier: 0,
      netPosition: 0,
    });
  });

  // Reliability scenario #25 (architecture doc §18): "campaign state and
  // financial total disagree". The campaign's operational status is never
  // trusted as financial truth by itself — netPosition is independently
  // recomputed from the real contribution/refund/payout rows every time,
  // so a genuine mismatch (e.g. a campaign marked COMPLETED with money
  // still unaccounted for) is visible here rather than hidden behind a
  // status label that says everything is fine.
  it("scenario #25 — netPosition surfaces a real financial shortfall even when the campaign's own status claims it's COMPLETED", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-mismatch", title: "Mismatch campaign", currency: "GBP", status: "COMPLETED", fundingOutcome: "GOAL_REACHED",
    } as never);
    m.campaignContribution.findMany.mockResolvedValue([
      { id: "contrib-x", amount: 10000, quantity: 5, isOrganiserTopUp: false, updatedAt: new Date("2026-01-01T00:00:00Z"), participant: { user: { name: "Buyer X" } } },
    ] as never);
    m.campaignRefund.findMany.mockResolvedValue([]);
    // Supplier payment record exists but was never actually released (still
    // NOT_RELEASED) — a real scenario where "COMPLETED" doesn't match the
    // real money movement.
    m.campaignSupplierPayment.findUnique.mockResolvedValue({ id: "sp-1", status: "NOT_RELEASED", amount: 10000, updatedAt: new Date() } as never);

    const ledger = await campaignContributionsService.getCampaignLedger("camp-mismatch");

    // The supplier leg is correctly excluded (never PAID), so netPosition
    // shows the full 10000 still sitting uncollected-by-supplier — a real,
    // computed discrepancy signal an admin can act on, not a status label.
    expect(ledger.totals.totalPaidToSupplier).toBe(0);
    expect(ledger.totals.netPosition).toBe(10000);
    expect(ledger.campaign.status).toBe("COMPLETED");
  });
});

describe("communityCampaignsService.update — 'Edit Live Campaign'", () => {
  it("allows full edits including financial terms while DRAFT and unlocked", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: null, goalShares: 10 } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1" } as never);

    await communityCampaignsService.update("organiser-user-1", "camp-1", { title: "New title", minimumShares: 5, goalShares: 10, pricePerShareMinor: 500 });

    expect(m.communityCampaign.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ title: "New title", minimumShares: 5, pricePerShareMinor: 500 }) }),
    );
  });

  it("rejects any edit once terms are locked, even while still DRAFT", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: new Date() } as never);

    await expect(
      communityCampaignsService.update("organiser-user-1", "camp-1", { pricePerShareMinor: 999 }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("allows a title/description-only edit while LIVE", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "LIVE", termsLockedAt: new Date() } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1" } as never);

    await communityCampaignsService.update("organiser-user-1", "camp-1", { title: "Corrected title", description: "Fixed a typo" });

    expect(m.communityCampaign.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { title: "Corrected title", description: "Fixed a typo" } }),
    );
  });

  it("rejects a financial-terms edit while LIVE, even though title/description edits are allowed", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "LIVE", termsLockedAt: new Date() } as never);

    await expect(
      communityCampaignsService.update("organiser-user-1", "camp-1", { title: "ok", pricePerShareMinor: 999 }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("allows a content-only edit during RESCUE_WINDOW too", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "RESCUE_WINDOW", termsLockedAt: new Date() } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1" } as never);

    await communityCampaignsService.update("organiser-user-1", "camp-1", { description: "Almost there — thank you!" });

    expect(m.communityCampaign.update).toHaveBeenCalled();
  });

  it("rejects any edit once the campaign has reached a terminal state", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "COMPLETED", termsLockedAt: new Date() } as never);

    await expect(
      communityCampaignsService.update("organiser-user-1", "camp-1", { title: "too late" }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("communityCampaignsService.requestChanges — Final Client Decision 1", () => {
  const baseCampaign = {
    id: "camp-1",
    title: "Test Campaign",
    termsLockedAt: new Date("2026-01-01T00:00:00.000Z"),
    organiser: { userId: "organiser-user-1" },
  };

  it("allows changes-requested on UNDER_REVIEW (pre-existing path, unchanged)", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "UNDER_REVIEW", termsLockedAt: null } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CHANGES_REQUIRED" } as never);

    await communityCampaignsService.requestChanges("admin-1", "camp-1", "Fix the description");

    expect(m.communityCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "CHANGES_REQUIRED" }) }),
    );
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-user-1", body: "Fix the description" }),
    );
  });

  it("allows changes-requested on APPROVED (new — Decision 1 extension)", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "APPROVED", termsLockedAt: null } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CHANGES_REQUIRED" } as never);

    await communityCampaignsService.requestChanges("admin-1", "camp-1", "Supplier changed, needs reassignment");

    expect(m.communityCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "CHANGES_REQUIRED" }) }),
    );
  });

  it("allows changes-requested on LIVE, pauses pledging via status, and does NOT reset termsLockedAt — confirmed contributions stay immutable", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "LIVE" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CHANGES_REQUIRED" } as never);

    await communityCampaignsService.requestChanges("admin-1", "camp-1", "Price discrepancy found");

    const call = m.communityCampaign.updateMany.mock.calls[0]![0] as any;
    expect(call.data.status).toBe("CHANGES_REQUIRED");
    expect(call.data.termsLockedAt).toBeUndefined();
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "organiser-user-1",
        body: expect.stringContaining("temporarily paused"),
      }),
    );
  });

  it("rejects requestChanges on a campaign that hasn't been submitted yet (DRAFT)", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "DRAFT" } as never);

    await expect(communityCampaignsService.requestChanges("admin-1", "camp-1", "notes")).rejects.toMatchObject({ statusCode: 409 });
    expect(m.communityCampaign.updateMany).not.toHaveBeenCalled();
  });

  it("rejects requestChanges on a campaign already in a terminal state (COMPLETED)", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "COMPLETED" } as never);

    await expect(communityCampaignsService.requestChanges("admin-1", "camp-1", "notes")).rejects.toMatchObject({ statusCode: 409 });
    expect(m.communityCampaign.updateMany).not.toHaveBeenCalled();
  });

  it("Phase 8 — loses the race when the success sweep already moved a LIVE campaign past the state this read expected", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "LIVE" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 0 } as never);

    await expect(communityCampaignsService.requestChanges("admin-1", "camp-1", "notes")).rejects.toMatchObject({ statusCode: 409 });
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  it("rejects requestChanges on a non-existent campaign (unauthorized/invalid target, not a 500)", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(null as never);

    await expect(communityCampaignsService.requestChanges("admin-1", "missing-campaign", "notes")).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe("communityCampaignsService.listParticipantsForOrganiser — 'Participants'", () => {
  it("shows participants with their status, and totals count only what is paid", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1" } as never);
    m.campaignParticipant.findMany.mockResolvedValue([
      {
        userId: "buyer-1",
        user: { name: "Amina", email: "amina@example.com" },
        joinedAt: new Date("2026-01-01"),
        contributions: [
          { status: "PAID", quantity: 2, amount: 2000, isOrganiserTopUp: false, createdAt: new Date() },
          { status: "PAID", quantity: 1, amount: 1000, isOrganiserTopUp: true, createdAt: new Date() },
        ],
      },
    ] as never);

    const result = await communityCampaignsService.listParticipantsForOrganiser("organiser-user-1", "camp-1");

    expect(result).toEqual([
      expect.objectContaining({ userId: "buyer-1", contributionStatus: "Confirmed", totalQuantity: 3, totalPaid: 3000, isOrganiser: true }),
    ]);
    expect(m.campaignParticipant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { campaignId: "camp-1", contributions: { some: { status: { in: expect.arrayContaining(["PAID", "PLEDGED", "PAYMENT_PROCESSING", "REFUNDED"]) } } } } }),
    );
  });

  it.each([
    [["PAYMENT_PROCESSING"], "Processing", 2, 0],
    [["PAYMENT_FAILED"], "Failed", 0, 0],
    [["REFUND_PENDING"], "Refunding", 0, 0],
    [["REFUNDED"], "Refunded", 0, 0],
    [["PLEDGED"], "Confirmed", 2, 0],
  ])("reads %j as %s, counting only live shares and paid money", async (statuses, label, quantity, paid) => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", deliveryPreference: "DELIVERY" } as never);
    m.campaignParticipant.findMany.mockResolvedValue([{
      userId: "buyer-1", user: { name: "Amina", email: "amina@example.com" }, joinedAt: new Date(),
      contributions: statuses.map((status) => ({ status, quantity: 2, amount: 2000, isOrganiserTopUp: false, createdAt: new Date(), deliveryAddressLine1: "1 Road" })),
    }] as never);

    const [row] = await communityCampaignsService.listParticipantsForOrganiser("organiser-user-1", "camp-1");

    expect(row).toMatchObject({ contributionStatus: label, totalQuantity: quantity, totalPaid: paid });
    // Only someone who has paid has an address the organiser needs.
    expect(row).not.toHaveProperty("deliveryAddress");
  });

  // M4 gap 12/AT-44: a self-supply organiser IS the fulfiller — same
  // "fulfilment-necessary data only, no contact export" rule a third-party
  // supplier gets, even though there's no separate SupplierAccount here to
  // gate. A genuinely third-party-supplied campaign (tested above, no
  // fulfilmentOwner set) keeps the full name/email view unchanged.
  it("AT-44: omits name/email for a SELF-fulfilled campaign, keeping only fulfilment-necessary fields", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", fulfilmentOwner: "SELF" } as never);
    m.campaignParticipant.findMany.mockResolvedValue([
      {
        userId: "buyer-1",
        user: { name: "Amina", email: "amina@example.com" },
        joinedAt: new Date("2026-01-01"),
        contributions: [{ status: "PAID", quantity: 2, amount: 2000, isOrganiserTopUp: false, createdAt: new Date() }],
      },
    ] as never);

    const result = await communityCampaignsService.listParticipantsForOrganiser("organiser-user-1", "camp-1");

    expect(result).toEqual([{ userId: "buyer-1", contributionStatus: "Confirmed", joinedAt: new Date("2026-01-01"), totalQuantity: 2, totalPaid: 2000, isOrganiser: false }]);
    expect(result[0]).not.toHaveProperty("name");
    expect(result[0]).not.toHaveProperty("email");
  });

  it("rejects a caller who doesn't own the campaign", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "someone-else" } as never);
    await expect(communityCampaignsService.listParticipantsForOrganiser("organiser-user-1", "camp-1")).rejects.toMatchObject({ statusCode: 404 });
    expect(m.campaignParticipant.findMany).not.toHaveBeenCalled();
  });
});

describe("communityCampaignsService.getRefundProgressForOrganiser — 'Refund Progress'", () => {
  it("counts real refund records by status, never a fabricated percentage", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1" } as never);
    m.campaignRefund.findMany.mockResolvedValue([
      { status: "REFUNDED" }, { status: "REFUNDED" }, { status: "REFUND_PENDING" }, { status: "REFUND_FAILED" },
    ] as never);

    const result = await communityCampaignsService.getRefundProgressForOrganiser("organiser-user-1", "camp-1");

    expect(result).toEqual({ total: 4, completed: 2, pending: 1, failed: 1 });
  });

  it("returns all zeros when there are no refunds at all for this campaign", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1" } as never);
    m.campaignRefund.findMany.mockResolvedValue([] as never);

    const result = await communityCampaignsService.getRefundProgressForOrganiser("organiser-user-1", "camp-1");

    expect(result).toEqual({ total: 0, completed: 0, pending: 0, failed: 0 });
  });
});

describe("campaignContributionsService.getMyPaymentForCampaign — supplier's own payment view", () => {
  it("throws 404 when the vendor doesn't own the campaign's supplier profile", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "someone-else" } as never);
    await expect(campaignContributionsService.getMyPaymentForCampaign("vendor-1", "camp-1")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("throws 404 when no payment record exists yet", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "sup-1" } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null);
    await expect(campaignContributionsService.getMyPaymentForCampaign("vendor-1", "camp-1")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("returns the real payment record for the owning supplier", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "sup-1" } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue({ campaignId: "camp-1", status: "NOT_RELEASED", amount: 5000 } as never);
    const result = await campaignContributionsService.getMyPaymentForCampaign("vendor-1", "camp-1");
    expect(result).toEqual({ campaignId: "camp-1", status: "NOT_RELEASED", amount: 5000 });
  });
});

describe("Community Buy risk controls — restrict/unrestrict organiser and supplier", () => {
  const validInput = {
    fulfilmentOwner: "SUPPLIER" as const,
    supplierId: "sup-1",
    title: "Bulk rice buy",
    country: "GB",
    currency: "GBP",
    minimumShares: 5,
    goalShares: 10,
    maximumShares: 15,
    pricePerShareMinor: 1000,
    deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  };

  it("organiserSupplierService.restrictOrganiser sets isRestricted and the reason", async () => {
    m.organiserProfile.update.mockResolvedValue({ id: "org-1", isRestricted: true, restrictedReason: "fraud report" } as never);
    const result = await organiserSupplierService.restrictOrganiser("org-1", "fraud report");
    expect(m.organiserProfile.update).toHaveBeenCalledWith({ where: { id: "org-1" }, data: { isRestricted: true, restrictedReason: "fraud report" } });
    expect(result.isRestricted).toBe(true);
  });

  it("organiserSupplierService.unrestrictOrganiser clears isRestricted and the reason", async () => {
    m.organiserProfile.update.mockResolvedValue({ id: "org-1", isRestricted: false, restrictedReason: null } as never);
    await organiserSupplierService.unrestrictOrganiser("org-1");
    expect(m.organiserProfile.update).toHaveBeenCalledWith({ where: { id: "org-1" }, data: { isRestricted: false, restrictedReason: null } });
  });

  it("organiserSupplierService.restrictSupplier / unrestrictSupplier mirror the organiser behavior", async () => {
    // Community Buy Workstream 1: restrict/unrestrictSupplier now also
    // call syncSupplierAccountForProfile(id), which re-fetches the profile
    // (with its linked vendor) to keep SupplierAccount in sync — set up
    // that read explicitly rather than relying on another test's leftover
    // mock state.
    m.supplierProfile.findUnique.mockResolvedValue({
      id: "sup-1",
      isVerified: true,
      isRestricted: true,
      restrictedReason: "quality complaints",
      verifiedAt: new Date(),
      country: "GB",
      vendor: { userId: "supplier-user-1", stripeAccountId: "acct_1", stripeChargesEnabled: true, stripePayoutsEnabled: true },
    } as never);
    m.supplierProfile.update.mockResolvedValueOnce({ id: "sup-1", isRestricted: true } as never);
    await organiserSupplierService.restrictSupplier("sup-1", "quality complaints");
    expect(m.supplierProfile.update).toHaveBeenCalledWith({ where: { id: "sup-1" }, data: { isRestricted: true, restrictedReason: "quality complaints" } });
    expect(m.supplierAccount.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "supplier-user-1" },
      update: expect.objectContaining({ supplierState: "RESTRICTED" }),
    }));

    m.supplierProfile.findUnique.mockResolvedValue({
      id: "sup-1",
      isVerified: true,
      isRestricted: false,
      restrictedReason: null,
      verifiedAt: new Date(),
      country: "GB",
      vendor: { userId: "supplier-user-1", stripeAccountId: "acct_1", stripeChargesEnabled: true, stripePayoutsEnabled: true },
    } as never);
    m.supplierProfile.update.mockResolvedValueOnce({ id: "sup-1", isRestricted: false } as never);
    await organiserSupplierService.unrestrictSupplier("sup-1");
    expect(m.supplierProfile.update).toHaveBeenCalledWith({ where: { id: "sup-1" }, data: { isRestricted: false, restrictedReason: null } });
    expect(m.supplierAccount.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "supplier-user-1" },
      update: expect.objectContaining({ supplierState: "APPROVED" }),
    }));
  });

  it("create() rejects a restricted organiser even though they're verified", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: true } as never);
    await expect(communityCampaignsService.create("organiser-user-1", validInput)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("create() rejects a restricted supplier even though they're verified", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: true, country: "GB" } as never);
    await expect(communityCampaignsService.create("organiser-user-1", validInput)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("confirmSupplierCommitment rejects a restricted supplier", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isRestricted: true } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "sup-1", status: "DRAFT" } as never);
    await expect(communityCampaignsService.confirmSupplierCommitment("vendor-1", "camp-1")).rejects.toMatchObject({ statusCode: 403 });
  });

  it("listVerifiedSuppliers (organiser-facing picker) is SupplierAccount-driven — Workstream 3 — and excludes anything not APPROVED", async () => {
    m.supplierAccount.findMany.mockResolvedValue([] as never);
    await organiserSupplierService.listVerifiedSuppliers("GB");
    expect(m.supplierAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { supplierState: "APPROVED", coverageRegions: { has: "GB" } } }),
    );
  });
});

describe("campaignContributionsService — financial ledger continued", () => {
  it("getCampaignLedger includes the supplier payment only when it has actually been PAID, not merely created", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-3", title: "Oil bulk buy", currency: "GBP", status: "FULFILLING", fundingOutcome: "GOAL_REACHED",
    } as never);
    m.campaignContribution.findMany.mockResolvedValue([] as never);
    m.campaignRefund.findMany.mockResolvedValue([] as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue({
      id: "sp-1", amount: 8000, status: "PROCESSING", updatedAt: new Date("2026-01-03T00:00:00Z"),
    } as never);

    const ledger = await campaignContributionsService.getCampaignLedger("camp-3");
    expect(ledger.entries).toHaveLength(0);
    expect(ledger.totals.totalPaidToSupplier).toBe(0);
  });
});

describe("campaignContributionsService.listMyContributions — 'My Community Buys'", () => {
  it("excludes a joined campaign the user never actually contributed to (no PAID/attempted contribution)", async () => {
    m.campaignParticipant.findMany.mockResolvedValue([
      { campaign: { id: "camp-1" }, contributions: [] },
    ] as never);
    const result = await campaignContributionsService.listMyContributions("user-1");
    expect(result).toEqual([]);
  });

  it("sums quantity/amount across only PAID contributions and surfaces the highest-priority refund status", async () => {
    m.campaignParticipant.findMany.mockResolvedValue([
      {
        campaign: { id: "camp-1", title: "Rice bulk buy" },
        contributions: [
          { status: "PAID", quantity: 2, amount: 2000, createdAt: new Date("2026-01-02"), refund: null },
          { status: "PAID", quantity: 1, amount: 1000, createdAt: new Date("2026-01-01"), refund: { status: "REFUNDED" } },
          { status: "PAYMENT_FAILED", quantity: 1, amount: 1000, createdAt: new Date("2026-01-03"), refund: null },
        ],
      },
    ] as never);

    const result = await campaignContributionsService.listMyContributions("user-1");

    expect(result).toEqual([
      expect.objectContaining({
        totalQuantity: 3,
        totalPaid: 3000,
        refundStatus: "REFUNDED",
      }),
    ]);
  });

  it("prioritizes REFUND_FAILED over REFUNDED so a needs-attention case is never hidden behind an unrelated completed refund", async () => {
    m.campaignParticipant.findMany.mockResolvedValue([
      {
        campaign: { id: "camp-1" },
        contributions: [
          { status: "PAID", quantity: 1, amount: 1000, createdAt: new Date(), refund: { status: "REFUNDED" } },
          { status: "PAID", quantity: 1, amount: 1000, createdAt: new Date(), refund: { status: "REFUND_FAILED" } },
        ],
      },
    ] as never);

    const result = await campaignContributionsService.listMyContributions("user-1");
    expect(result[0].refundStatus).toBe("REFUND_FAILED");
  });

  // Figma B15/B17 — "Refund ref: RF-xxx" needs a real, stable id to quote to support, not just a bare status string.
  it("surfaces the id of whichever refund's status is shown, so the app can render a real reference", async () => {
    m.campaignParticipant.findMany.mockResolvedValue([
      {
        campaign: { id: "camp-1" },
        contributions: [
          { status: "PAID", quantity: 1, amount: 1000, createdAt: new Date(), refund: { id: "refund-abc", status: "REFUNDED" } },
        ],
      },
    ] as never);

    const result = await campaignContributionsService.listMyContributions("user-1");
    expect(result[0].refundId).toBe("refund-abc");
  });

  it("refundId is null when there is no refund at all", async () => {
    m.campaignParticipant.findMany.mockResolvedValue([
      { campaign: { id: "camp-1" }, contributions: [{ status: "PAID", quantity: 1, amount: 1000, createdAt: new Date(), refund: null }] },
    ] as never);

    const result = await campaignContributionsService.listMyContributions("user-1");
    expect(result[0].refundId).toBeNull();
  });
});

describe("communityCampaignsService.listMyCampaignUpdates — 'Campaign Updates'", () => {
  it("throws 404 for a campaign that doesn't exist", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(null);
    await expect(communityCampaignsService.listMyCampaignUpdates("user-1", "camp-x")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("throws 403 for a user who is neither the organiser nor a participant", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ organiser: { userId: "someone-else" } } as never);
    m.campaignParticipant.findUnique.mockResolvedValue(null);
    await expect(communityCampaignsService.listMyCampaignUpdates("user-1", "camp-x")).rejects.toMatchObject({ statusCode: 403 });
    expect(m.notification.findMany).not.toHaveBeenCalled();
  });

  it("returns updates for a participant, scoped to their own notifications for this campaign", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ organiser: { userId: "organiser-user" } } as never);
    m.campaignParticipant.findUnique.mockResolvedValue({ id: "participant-1" } as never);
    m.campaignUpdate.findMany.mockResolvedValue([] as never);
    m.notification.findMany.mockResolvedValue([{ id: "notif-1", title: "Campaign succeeded!", body: "Great news", createdAt: new Date("2026-01-01") }] as never);

    const result = await communityCampaignsService.listMyCampaignUpdates("user-1", "camp-x");

    expect(m.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", type: "COMMUNITY_CAMPAIGN_UPDATE", data: { path: ["campaignId"], equals: "camp-x" } },
      }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(expect.objectContaining({ source: "system", authorRole: "SYSTEM", title: "Campaign succeeded!" }));
  });

  it("allows the organiser without requiring a separate participant row", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ organiser: { userId: "user-1" } } as never);
    m.campaignUpdate.findMany.mockResolvedValue([] as never);
    m.notification.findMany.mockResolvedValue([] as never);

    await communityCampaignsService.listMyCampaignUpdates("user-1", "camp-x");

    expect(m.campaignParticipant.findUnique).not.toHaveBeenCalled();
  });

  it("merges real organiser/supplier broadcasts with system notifications, newest first", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ organiser: { userId: "user-1" } } as never);
    m.campaignUpdate.findMany.mockResolvedValue([
      { id: "upd-1", authorRole: "ORGANISER", title: "We hit our goal!", message: "Thanks everyone", createdAt: new Date("2026-02-01") },
    ] as never);
    m.notification.findMany.mockResolvedValue([
      { id: "notif-1", title: "Campaign succeeded!", body: "Great news", createdAt: new Date("2026-01-01") },
    ] as never);

    const result = await communityCampaignsService.listMyCampaignUpdates("user-1", "camp-x");

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual(expect.objectContaining({ source: "broadcast", authorRole: "ORGANISER", title: "We hit our goal!" }));
    expect(result[1]).toEqual(expect.objectContaining({ source: "system", title: "Campaign succeeded!" }));
  });
});

describe("communityCampaignsService.postCampaignUpdate — real organiser/supplier broadcast", () => {
  const baseCampaign = {
    status: "LIVE",
    organiser: { userId: "organiser-1" },
    supplier: { vendor: { userId: "supplier-user-1" } },
    participants: [{ userId: "buyer-1" }, { userId: "buyer-2" }],
  };

  it("rejects an empty title or message", async () => {
    await expect(communityCampaignsService.postCampaignUpdate("organiser-1", "camp-1", { title: "", message: "hi" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(communityCampaignsService.postCampaignUpdate("organiser-1", "camp-1", { title: "Hi", message: "" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("rejects a poster who is neither this campaign's organiser nor its supplier", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(baseCampaign as never);
    await expect(
      communityCampaignsService.postCampaignUpdate("random-user", "camp-1", { title: "Hi", message: "hello" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(m.campaignUpdate.create).not.toHaveBeenCalled();
  });

  it("rejects posting while the campaign hasn't gone live yet (still DRAFT)", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "DRAFT" } as never);
    await expect(
      communityCampaignsService.postCampaignUpdate("organiser-1", "camp-1", { title: "Hi", message: "hello" }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("lets the organiser post a real update, persists it, and notifies every participant — no financial field accepted", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(baseCampaign as never);
    m.campaignUpdate.create.mockResolvedValue({ id: "upd-1", campaignId: "camp-1", authorRole: "ORGANISER", title: "Update", message: "Body" } as never);

    const result = await communityCampaignsService.postCampaignUpdate("organiser-1", "camp-1", { title: "Update", message: "Body" });

    expect(m.campaignUpdate.create).toHaveBeenCalledWith({
      data: { campaignId: "camp-1", authorUserId: "organiser-1", authorRole: "ORGANISER", title: "Update", message: "Body" },
    });
    // The create() call above only ever accepts title/message — there is no
    // code path here that can write price/minimum/goal/maximum.
    expect(result.authorRole).toBe("ORGANISER");
    expect(notificationsService.enqueue).toHaveBeenCalledTimes(2);
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ userId: "buyer-1", title: "Update" }));
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ userId: "buyer-2", title: "Update" }));
  });

  it("lets the supplier post a real update too", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(baseCampaign as never);
    m.campaignUpdate.create.mockResolvedValue({ id: "upd-2", authorRole: "SUPPLIER" } as never);

    const result = await communityCampaignsService.postCampaignUpdate("supplier-user-1", "camp-1", { title: "Shipping soon", message: "On its way" });

    expect(m.campaignUpdate.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ authorRole: "SUPPLIER" }) }),
    );
    expect(result.authorRole).toBe("SUPPLIER");
  });
});

describe("communityCampaignsService.declineSupplierCommitment — real decline capability (client spec, Screen CB67)", () => {
  it("lets an assigned, un-committed supplier decline with a reason, records the decline, notifies the organiser, and writes an audit log", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-1", supplierId: "sup-1", status: "DRAFT", supplierCommitted: false, supplierDeclinedAt: null,
      organiser: { userId: "organiser-1" },
    } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierDeclinedAt: new Date(), supplierDeclineReason: "Out of stock this month" } as never);

    const result = await communityCampaignsService.declineSupplierCommitment("supplier-user-1", "vendor-1", "camp-1", "Out of stock this month");

    expect(m.communityCampaign.update).toHaveBeenCalledWith({
      where: { id: "camp-1" },
      data: { supplierDeclinedAt: expect.any(Date), supplierDeclineReason: "Out of stock this month" },
    });
    expect(result.supplierDeclineReason).toBe("Out of stock this month");
    // Organiser sees the updated state — the returned campaign already
    // carries it, and is notified separately.
    expect(notificationsService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "organiser-1", type: "COMMUNITY_CAMPAIGN_UPDATE" }),
    );
    expect(m.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actorId: "supplier-user-1", action: "community_campaign.supplier_declined", entityType: "CommunityCampaign", entityId: "camp-1" }),
    }));
  });

  it("rejects a vendor who isn't a supplier at all (unauthorized)", async () => {
    m.supplierProfile.findUnique.mockResolvedValue(null);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "sup-1", status: "DRAFT" } as never);
    await expect(
      communityCampaignsService.declineSupplierCommitment("some-user", "vendor-x", "camp-1"),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("rejects a real supplier declining a campaign that isn't assigned to them (unrelated campaign)", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-2", vendorId: "vendor-2" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "sup-1", status: "DRAFT" } as never);
    await expect(
      communityCampaignsService.declineSupplierCommitment("supplier-user-2", "vendor-2", "camp-1"),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  // Client-corrected flow (test D): a supplier can still decline after the
  // campaign has gone LIVE — decline is fulfilment workflow state, not a
  // publication gate. Superseded the old "LIVE is never valid" rule.
  it("lets a supplier decline a campaign that is already LIVE, awaiting their response", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-1", supplierId: "sup-1", status: "LIVE", supplierCommitted: false, supplierDeclinedAt: null,
      organiser: { userId: "organiser-1" },
    } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", status: "LIVE", supplierDeclinedAt: new Date(), supplierDeclineReason: "Out of stock" } as never);

    const result = await communityCampaignsService.declineSupplierCommitment("supplier-user-1", "vendor-1", "camp-1", "Out of stock");

    expect(result.status).toBe("LIVE");
    expect(result.supplierDeclineReason).toBe("Out of stock");
  });

  it("rejects declining a campaign that has already closed out (FULFILLING)", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "sup-1", status: "FULFILLING", supplierCommitted: true } as never);
    await expect(
      communityCampaignsService.declineSupplierCommitment("supplier-user-1", "vendor-1", "camp-1"),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("rejects declining a campaign the supplier already accepted", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierId: "sup-1", status: "DRAFT", supplierCommitted: true } as never);
    await expect(
      communityCampaignsService.declineSupplierCommitment("supplier-user-1", "vendor-1", "camp-1"),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rejects a duplicate decline of an already-declined campaign", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-1", supplierId: "sup-1", status: "DRAFT", supplierCommitted: false, supplierDeclinedAt: new Date(),
    } as never);
    await expect(
      communityCampaignsService.declineSupplierCommitment("supplier-user-1", "vendor-1", "camp-1", "still declining"),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("does not require a reason — decline with no reason still succeeds", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-1", supplierId: "sup-1", status: "CHANGES_REQUIRED", supplierCommitted: false, supplierDeclinedAt: null,
      organiser: { userId: "organiser-1" },
    } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierDeclinedAt: new Date(), supplierDeclineReason: null } as never);
    const result = await communityCampaignsService.declineSupplierCommitment("supplier-user-1", "vendor-1", "camp-1");
    expect(result.supplierDeclineReason).toBeNull();
  });
});

describe("communityCampaignsService.reassignSupplier — necessary companion to decline", () => {
  it("reassigns to a new verified supplier, clears prior commitment/decline state, and notifies the new supplier of a fresh invitation", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: null, supplierId: "sup-1", country: "GB",
      title: "Bulk rice buy", minimumShares: 5, maximumShares: 15, fulfilmentOwner: "SUPPLIER",
    } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-2", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-2", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierId: "sup-2" } as never);

    await communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2");

    expect(m.communityCampaign.update).toHaveBeenCalledWith({
      where: { id: "camp-1" },
      data: { supplierId: "sup-2", supplierAccountId: null, supplierCommitted: false, supplierCommittedAt: null, supplierDeclinedAt: null, supplierDeclineReason: null },
    });
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      userId: "supplier-user-2",
      data: { type: "community_campaign_update", event: "supplier_invited", campaignId: "camp-1" },
      dedupeKey: "supplier_invited:camp-1:sup-2",
    }));
  });

  it("rejects a non-owning organiser", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "someone-else" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("rejects reassignment once terms are locked", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: new Date(), supplierId: "sup-1", fulfilmentOwner: "SUPPLIER" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2")).rejects.toMatchObject({ statusCode: 409 });
  });

  // Client-corrected flow: supplier acceptance/decline/reassignment is
  // fulfilment workflow state, not a publication gate, so reassignment must
  // keep working after the campaign is already LIVE (a decline no longer
  // has to happen before publish) — superseded the old DRAFT-only rule.
  it("rejects reassignment once the campaign has closed out (FULFILLING)", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "FULFILLING", termsLockedAt: null, supplierId: "sup-1", fulfilmentOwner: "SUPPLIER" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rejects an unverified new supplier", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: null, supplierId: "sup-1", country: "GB", fulfilmentOwner: "SUPPLIER" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-2", isVerified: false, isRestricted: false, country: "GB" } as never);
    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("rejects a restricted new supplier", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: null, supplierId: "sup-1", country: "GB", fulfilmentOwner: "SUPPLIER" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-2", isVerified: true, isRestricted: true, country: "GB" } as never);
    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2")).rejects.toMatchObject({ statusCode: 403 });
  });

  it("rejects a supplier from a different market", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: null, supplierId: "sup-1", country: "GB", fulfilmentOwner: "SUPPLIER" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-2", isVerified: true, isRestricted: false, country: "FR", vendor: { userId: "v-user", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("rejects reassigning to the same supplier already assigned", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: null, supplierId: "sup-1", country: "GB", fulfilmentOwner: "SUPPLIER" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-1")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("reassigns to a no-Vendor SupplierAccount (Workstream 3) — writes supplierAccountId, leaves supplierId null, notifies the account's own userId, never touches SupplierProfile", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-1", organiserId: "org-1", status: "DRAFT", termsLockedAt: null, supplierId: "sup-1", supplierAccountId: null, country: "GB",
      title: "Bulk rice buy", minimumShares: 5, maximumShares: 15, fulfilmentOwner: "SUPPLIER",
    } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-new-1", userId: "account-supplier-1", supplierState: "APPROVED", coverageRegions: ["GB"], payoutsEnabled: true, chargesEnabled: true, legacySupplierProfileId: null } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierAccountId: "acct-new-1" } as never);

    await communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", undefined, "acct-new-1");

    expect(m.communityCampaign.update).toHaveBeenCalledWith({
      where: { id: "camp-1" },
      data: { supplierId: null, supplierAccountId: "acct-new-1", supplierCommitted: false, supplierCommittedAt: null, supplierDeclinedAt: null, supplierDeclineReason: null },
    });
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ userId: "account-supplier-1" }));
    expect(m.supplierProfile.findUnique).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Workstream 3 — Supplier Centre + SupplierAccount cutover. The no-Vendor
// SupplierAccount path is exercised end to end here: assignment, ownership,
// payout, and picker — every test asserts (implicitly, since this file's
// prisma mock never defines a `vendor` model at all — see the mock block
// at the top of this file) that no Vendor lookup ever happens on this path,
// satisfying mandate item K ("no Vendor is auto-created as a side effect").
// ═══════════════════════════════════════════════════════════════════════
describe("Workstream 3 — SupplierAccount campaign assignment (create/update)", () => {
  const wsBaseInput = {
    title: "Bulk rice buy",
    country: "GB",
    currency: "GBP",
    minimumShares: 5,
    goalShares: 10,
    maximumShares: 15,
    pricePerShareMinor: 1000,
    deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  };

  it("create() with supplierAccountId assigns a genuinely new no-Vendor supplier — supplierId stays null, notifies the account's userId (test A/D/K)", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-new-1", userId: "account-supplier-1", supplierState: "APPROVED", coverageRegions: ["GB"], payoutsEnabled: true, chargesEnabled: true, legacySupplierProfileId: null } as never);
    m.communityCampaign.create.mockResolvedValue({ id: "camp-new", title: "Bulk rice buy" } as never);

    await communityCampaignsService.create("organiser-user-1", { ...wsBaseInput, fulfilmentOwner: "SUPPLIER", supplierAccountId: "acct-new-1" });

    expect(m.communityCampaign.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ supplierId: null, supplierAccountId: "acct-new-1" }),
    }));
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ userId: "account-supplier-1" }));
    expect(m.supplierProfile.findUnique).not.toHaveBeenCalled();
  });

  it("create() with supplierAccountId dual-writes supplierId when the account is linked to a legacy profile — existing campaign.supplier.vendor reads keep working (test G)", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-linked-1", userId: "supplier-user-1", supplierState: "APPROVED", coverageRegions: ["GB"], payoutsEnabled: true, chargesEnabled: true, legacySupplierProfileId: "sup-1" } as never);
    m.communityCampaign.create.mockResolvedValue({ id: "camp-new" } as never);

    await communityCampaignsService.create("organiser-user-1", { ...wsBaseInput, fulfilmentOwner: "SUPPLIER", supplierAccountId: "acct-linked-1" });

    expect(m.communityCampaign.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ supplierId: "sup-1", supplierAccountId: "acct-linked-1" }),
    }));
  });

  it("create() with supplierAccountId rejects an unapproved account (test J)", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-pending-1", userId: "pending-user-1", supplierState: "UNDER_REVIEW", coverageRegions: ["GB"], legacySupplierProfileId: null } as never);
    await expect(
      communityCampaignsService.create("organiser-user-1", { ...wsBaseInput, fulfilmentOwner: "SUPPLIER", supplierAccountId: "acct-pending-1" }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(m.communityCampaign.create).not.toHaveBeenCalled();
  });

  it("create() with supplierAccountId rejects a restricted/suspended account (test J)", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-suspended-1", userId: "suspended-user-1", supplierState: "SUSPENDED", coverageRegions: ["GB"], legacySupplierProfileId: null } as never);
    await expect(
      communityCampaignsService.create("organiser-user-1", { ...wsBaseInput, fulfilmentOwner: "SUPPLIER", supplierAccountId: "acct-suspended-1" }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("create() with supplierAccountId rejects a supplier whose coverage doesn't include the campaign's market", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-fr-1", userId: "fr-user-1", supplierState: "APPROVED", coverageRegions: ["FR"], payoutsEnabled: true, chargesEnabled: true, legacySupplierProfileId: null } as never);
    await expect(
      communityCampaignsService.create("organiser-user-1", { ...wsBaseInput, fulfilmentOwner: "SUPPLIER", supplierAccountId: "acct-fr-1" }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("Workstream 3 — SupplierAccount campaign access (commit/decline)", () => {
  it("confirmSupplierCommitmentForAccount succeeds for an approved no-Vendor account (test B)", async () => {
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1", supplierState: "APPROVED" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierAccountId: "acct-1", status: "DRAFT", organiser: { userId: "organiser-1" } } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierCommitted: true } as never);

    const result = await communityCampaignsService.confirmSupplierCommitmentForAccount("account-supplier-1", "camp-1");

    expect(result.supplierCommitted).toBe(true);
    expect(m.communityCampaign.update).toHaveBeenCalledWith({ where: { id: "camp-1" }, data: { supplierCommitted: true, supplierCommittedAt: expect.any(Date) } });
    // WS4 added a vendor.findUnique mock to this file for the legacy-Vendor
    // payout-eligibility fix, so the model now exists here — the invariant
    // this test actually protects (SupplierAccount path never touches
    // Vendor) is now proven by asserting the call itself never happened.
    expect(m.vendor.findUnique).not.toHaveBeenCalled();
  });

  it("confirmSupplierCommitmentForAccount rejects a restricted account (test I)", async () => {
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1", supplierState: "RESTRICTED" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierAccountId: "acct-1", status: "DRAFT", organiser: { userId: "organiser-1" } } as never);
    await expect(communityCampaignsService.confirmSupplierCommitmentForAccount("account-supplier-1", "camp-1")).rejects.toMatchObject({ statusCode: 403 });
  });

  it("confirmSupplierCommitmentForAccount 404s when the campaign belongs to a different SupplierAccount (test I/J — organiser cannot let an unassigned supplier act)", async () => {
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1", supplierState: "APPROVED" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierAccountId: "someone-elses-account", status: "DRAFT" } as never);
    await expect(communityCampaignsService.confirmSupplierCommitmentForAccount("account-supplier-1", "camp-1")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("declineSupplierCommitmentForAccount records the decline, notifies the organiser, and writes an audit log", async () => {
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-1", supplierAccountId: "acct-1", status: "DRAFT", supplierCommitted: false, supplierDeclinedAt: null, organiser: { userId: "organiser-1" },
    } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierDeclinedAt: new Date(), supplierDeclineReason: "Out of stock" } as never);

    await communityCampaignsService.declineSupplierCommitmentForAccount("account-supplier-1", "camp-1", "Out of stock");

    expect(m.communityCampaign.update).toHaveBeenCalledWith({
      where: { id: "camp-1" },
      data: { supplierDeclinedAt: expect.any(Date), supplierDeclineReason: "Out of stock" },
    });
    expect(m.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actorId: "account-supplier-1", action: "community_campaign.supplier_declined" }),
    }));
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ userId: "organiser-1" }));
  });

  it("listForSupplierAccount lists only this account's campaigns", async () => {
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1" } as never);
    m.communityCampaign.findMany.mockResolvedValue([{ id: "camp-1", supplierAccountId: "acct-1" }] as never);
    const result = await communityCampaignsService.listForSupplierAccount("account-supplier-1");
    expect(m.communityCampaign.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { supplierAccountId: "acct-1" } }));
    expect(result).toHaveLength(1);
  });

  it("listForSupplierAccount returns an empty list for a user with no SupplierAccount at all", async () => {
    m.supplierAccount.findUnique.mockResolvedValue(null as never);
    const result = await communityCampaignsService.listForSupplierAccount("random-user");
    expect(result).toEqual([]);
    expect(m.communityCampaign.findMany).not.toHaveBeenCalled();
  });
});

describe("Workstream 3 — SupplierAccount payout path (createSupplierOrder / releaseSupplierPayment)", () => {
  it("createSupplierOrder snapshots the SupplierAccount's Stripe account and notifies its own userId, never touching SupplierProfile", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null as never);
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1", providerConnectedAccountId: "acct_new_1" } as never);
    m.campaignSupplierPayment.create.mockResolvedValue({ id: "pay-1" } as never);
    m.campaignFulfilment.upsert.mockResolvedValue({ campaignId: "camp-1" } as never);

    await communityCampaignsService.createSupplierOrder({
      id: "camp-1", supplierId: null, supplierAccountId: "acct-1", title: "Bulk rice buy", currency: "GBP", confirmedShares: 6, pricePerShareMinor: 1000,
    });

    expect(m.campaignSupplierPayment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: 6000, payoutStripeAccountIdAtApproval: "acct_new_1" }),
    }));
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ userId: "account-supplier-1" }));
    expect(m.supplierProfile.findUnique).not.toHaveBeenCalled();
  });

  it("releaseSupplierPayment uses the SupplierAccount's Stripe account and posts a SUPPLIER_PAYABLE ledger leg when supplierAccountId is set", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({
      id: "payment-acct-1", campaignId: "camp-90", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
      campaign: { country: "GB", supplierAccountId: "acct-1", supplierAccount: { id: "acct-1", providerConnectedAccountId: "acct_new_1", chargesEnabled: true, payoutsEnabled: true } },
    } as never);
    m.campaignContribution.aggregate.mockResolvedValueOnce({ _sum: { amount: 10000 } } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyFeeBps: 500 } as never);
    vi.mocked(stripe.transfers.create).mockResolvedValueOnce({ id: "tr_acct_1" } as never);
    m.campaignSupplierPayment.update.mockResolvedValue({ id: "payment-acct-1", status: "PAID" } as never);

    await campaignContributionsService.releaseSupplierPayment("admin-1", "camp-90");

    expect(stripe.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 9500, destination: "acct_new_1" }),
      { idempotencyKey: "community-buy-transfer:camp-90" },
    );
    const accountTypesTouched = m.ledgerAccount.create.mock.calls.map((c: any) => c[0].data.type);
    expect(accountTypesTouched).toEqual(expect.arrayContaining(["SUPPLIER_PAYABLE"]));
    expect(accountTypesTouched).not.toContain("VENDOR_PAYABLE");
  });

  it("releaseSupplierPayment rejects when the SupplierAccount's payout account isn't ready", async () => {
    m.campaignSupplierPayment.findUnique.mockResolvedValueOnce({
      id: "payment-acct-2", campaignId: "camp-91", currency: "GBP", status: "NOT_RELEASED", payoutStripeAccountIdAtApproval: null,
      campaign: { country: "GB", supplierAccountId: "acct-2", supplierAccount: { id: "acct-2", providerConnectedAccountId: null, chargesEnabled: false, payoutsEnabled: false } },
    } as never);
    await expect(campaignContributionsService.releaseSupplierPayment("admin-1", "camp-91")).rejects.toMatchObject({ statusCode: 409, code: "PAYOUTS_NOT_ENABLED" });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it("getMyPaymentForCampaignAsAccount returns the payment for the owning SupplierAccount", async () => {
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierAccountId: "acct-1" } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue({ id: "pay-1", status: "PAID" } as never);
    const result = await campaignContributionsService.getMyPaymentForCampaignAsAccount("account-supplier-1", "camp-1");
    expect(result.status).toBe("PAID");
  });

  it("getMyPaymentForCampaignAsAccount 404s for a campaign not assigned to this account", async () => {
    m.supplierAccount.findUnique.mockResolvedValue({ id: "acct-1", userId: "account-supplier-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", supplierAccountId: "someone-elses" } as never);
    await expect(campaignContributionsService.getMyPaymentForCampaignAsAccount("account-supplier-1", "camp-1")).rejects.toMatchObject({ statusCode: 404 });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Client correction: Community Buy supplier is an optional fulfilment
// choice, never a prerequisite for campaign publication/LIVE. The 13
// scenarios below are the client's own required regression list.
// ═══════════════════════════════════════════════════════════════════════

describe("Client correction — supplier is optional, never a publication gate", () => {
  const baseInput = {
    title: "Bulk rice buy",
    country: "GB",
    currency: "GBP",
    minimumShares: 5,
    goalShares: 10,
    maximumShares: 15,
    pricePerShareMinor: 1000,
    deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  };

  // 1. campaign can publish without supplier
  it("1. publish() succeeds for an APPROVED self-fulfilled campaign with no supplier at all", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1", organiserId: "org-1", status: "APPROVED", fulfilmentOwner: "SELF", supplierId: null, country: "GB" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", status: "LIVE" } as never);

    const result = await communityCampaignsService.publish("organiser-user-1", "camp-1");

    expect(result.status).toBe("LIVE");
    expect(m.communityCampaign.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "LIVE" }) }));
  });

  // 2. campaign can become LIVE without supplier acceptance
  it("2. publish() succeeds for a SUPPLIER-mode campaign whose supplier has not yet accepted", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-2", organiserId: "org-1", status: "APPROVED", fulfilmentOwner: "SUPPLIER", supplierId: "sup-1", supplierCommitted: false, country: "GB" } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-2", status: "LIVE" } as never);

    const result = await communityCampaignsService.publish("organiser-user-1", "camp-2");

    expect(result.status).toBe("LIVE");
  });

  // 3. self-fulfilment campaign publishes (create + submit, no supplier anywhere)
  it("3. create() accepts fulfilmentOwner SELF with no supplierId, and submit() moves it to UNDER_REVIEW with no supplier check", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.communityCampaign.create.mockResolvedValue({ id: "camp-3", fulfilmentOwner: "SELF", supplierId: null } as never);

    const created = await communityCampaignsService.create("organiser-user-1", { ...baseInput, fulfilmentOwner: "SELF" });

    expect(created.id).toBe("camp-3");
    expect(m.supplierProfile.findUnique).not.toHaveBeenCalled();
    expect(notificationsService.enqueue).not.toHaveBeenCalled(); // no supplier to invite

    // Community Buy Workstream 2: submit() is now the authoritative gate
    // that requires the full campaign shape (Product/Pricing/Dates fields)
    // — this mock represents a draft that has completed every wizard step.
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-3", organiserId: "org-1", status: "DRAFT", fulfilmentOwner: "SELF", supplierId: null,
      country: "GB", currency: "GBP", deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      minimumShares: 5, goalShares: 10, maximumShares: 15, pricePerShareMinor: 1000,
      unit: "kg", quantityPerOrder: 1,
    } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-3", status: "UNDER_REVIEW" } as never);

    const submitted = await communityCampaignsService.submit("organiser-user-1", "camp-3");
    expect(submitted.status).toBe("UNDER_REVIEW");
  });

  // Figma S35 — deliveryResponsibility can only name a supplier when one actually exists on the campaign.
  it("3b. create() rejects deliveryResponsibility SUPPLIER on a SELF-fulfilled campaign", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);

    await expect(
      communityCampaignsService.create("organiser-user-1", { ...baseInput, fulfilmentOwner: "SELF", deliveryResponsibility: "SUPPLIER" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(m.communityCampaign.create).not.toHaveBeenCalled();
  });

  it("3c. create() accepts deliveryResponsibility SUPPLIER on a SUPPLIER-fulfilled campaign and persists it", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
    m.communityCampaign.create.mockResolvedValue({ id: "camp-3c", fulfilmentOwner: "SUPPLIER", deliveryResponsibility: "SUPPLIER" } as never);

    await communityCampaignsService.create("organiser-user-1", { ...baseInput, fulfilmentOwner: "SUPPLIER", supplierId: "sup-1", deliveryResponsibility: "SUPPLIER" });

    expect(m.communityCampaign.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ deliveryResponsibility: "SUPPLIER" }),
    }));
  });

  // 4. supplier-selected campaign publishes before acceptance
  it("4. submit() moves a SUPPLIER-mode campaign to UNDER_REVIEW even though supplierCommitted is still false", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-4", organiserId: "org-1", status: "DRAFT", fulfilmentOwner: "SUPPLIER", supplierId: "sup-1", supplierCommitted: false,
      country: "GB", currency: "GBP", deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      minimumShares: 5, goalShares: 10, maximumShares: 15, pricePerShareMinor: 1000,
      unit: "kg", quantityPerOrder: 1,
    } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-4", status: "UNDER_REVIEW" } as never);

    const result = await communityCampaignsService.submit("organiser-user-1", "camp-4");

    expect(result.status).toBe("UNDER_REVIEW");
    expect(m.communityCampaign.update).toHaveBeenCalledWith({ where: { id: "camp-4" }, data: { status: "UNDER_REVIEW" } });
  });

  // 5. supplier accepts after campaign is LIVE
  it("5. confirmSupplierCommitment() succeeds while the campaign is already LIVE", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isRestricted: false } as never);
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-5", supplierId: "sup-1", status: "LIVE", organiser: { userId: "organiser-1" } } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-5", status: "LIVE", supplierCommitted: true } as never);

    const result = await communityCampaignsService.confirmSupplierCommitment("vendor-1", "camp-5");

    expect(result.supplierCommitted).toBe(true);
    expect(result.status).toBe("LIVE");
  });

  // 6. supplier declines after campaign is LIVE
  it("6. declineSupplierCommitment() succeeds while the campaign is already LIVE, and the campaign stays LIVE", async () => {
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", vendorId: "vendor-1" } as never);
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-6", supplierId: "sup-1", status: "LIVE", supplierCommitted: false, supplierDeclinedAt: null,
      organiser: { userId: "organiser-1" },
    } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-6", status: "LIVE", supplierDeclinedAt: new Date(), supplierDeclineReason: "Can't fulfil this quantity" } as never);

    const result = await communityCampaignsService.declineSupplierCommitment("supplier-user-1", "vendor-1", "camp-6", "Can't fulfil this quantity");

    expect(result.status).toBe("LIVE");
    expect(m.communityCampaign.update).toHaveBeenCalledWith({ where: { id: "camp-6" }, data: expect.objectContaining({ supplierDeclinedAt: expect.any(Date) }) });
  });

  // 7. organiser reassigns supplier after decline (campaign stays LIVE throughout)
  it("7. reassignSupplier() succeeds on a LIVE campaign after a decline, clearing decline state and inviting the new supplier", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-7", organiserId: "org-1", status: "LIVE", termsLockedAt: null, fulfilmentOwner: "SUPPLIER",
      supplierId: "sup-1", supplierDeclinedAt: new Date(), supplierDeclineReason: "Out of stock", country: "GB",
      title: "Bulk rice buy", minimumShares: 5, maximumShares: 15,
    } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-2", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-2", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-7", status: "LIVE", supplierId: "sup-2" } as never);

    const result = await communityCampaignsService.reassignSupplier("organiser-user-1", "camp-7", "sup-2");

    expect(result.status).toBe("LIVE");
    expect(m.communityCampaign.update).toHaveBeenCalledWith({
      where: { id: "camp-7" },
      data: { supplierId: "sup-2", supplierAccountId: null, supplierCommitted: false, supplierCommittedAt: null, supplierDeclinedAt: null, supplierDeclineReason: null },
    });
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ userId: "supplier-user-2" }));
  });

  // 8. participant can discover/join a LIVE campaign while supplier pending
  it("8. join() and listLive() never look at supplierCommitted — a participant can join while the supplier hasn't responded", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-8", status: "LIVE", country: "GB", supplierId: "sup-1", supplierCommitted: false } as never);
    // A different, earlier test in this file sets a standing (non-once)
    // mockResolvedValue on campaignParticipant.findUnique for its own
    // purpose — vi.clearAllMocks() doesn't reset mock implementations, only
    // call history, so it would otherwise leak in here and make
    // upsertParticipantWithAttribution() think this participant already exists.
    m.campaignParticipant.findUnique.mockResolvedValueOnce(null as never);
    m.campaignParticipant.create.mockResolvedValueOnce({ campaignId: "camp-8", userId: "buyer-1" } as never);

    const joined = await campaignContributionsService.join("buyer-1", "camp-8");
    expect(joined).toEqual({ campaignId: "camp-8", userId: "buyer-1" });

    m.communityCampaign.findMany.mockResolvedValue([{ id: "camp-8", status: "LIVE", supplierId: "sup-1", supplierCommitted: false, organiser: { firstNameOnlyDisplay: true, user: { name: "Organiser Eight" } } }] as never);
    const live = await communityCampaignsService.listLive("GB");
    expect(live).toHaveLength(1);
    expect(m.communityCampaign.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "LIVE", organiser: { user: { isTest: false } }, country: "GB" } }));
  });

  // 8b. Figma "Search yam, garri, location" — a single search box must also match a real location (collection city), not just title/description.
  it("8b. listLive() search matches collectionCity in addition to title/description — client correction: no separate country-click browsing", async () => {
    m.communityCampaign.findMany.mockResolvedValue([{ id: "camp-8b", status: "LIVE", collectionCity: "Coventry", organiser: { firstNameOnlyDisplay: true, user: { name: "Organiser Eight" } } }] as never);

    const live = await communityCampaignsService.listLive(undefined, "coventry");

    expect(live).toHaveLength(1);
    expect(m.communityCampaign.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: "LIVE",
        organiser: { user: { isTest: false } },
        OR: [
          { title: { contains: "coventry", mode: "insensitive" } },
          { description: { contains: "coventry", mode: "insensitive" } },
          { collectionCity: { contains: "coventry", mode: "insensitive" } },
        ],
      },
    }));
  });

  // 8c. Figma B02 "Organised by [Name] · Verified" — a real OrganiserProfile.isVerified flag, both for the list and for a single campaign's detail.
  it("8c. listLive() and get() both surface organiserVerified from the real OrganiserProfile.isVerified flag", async () => {
    m.communityCampaign.findMany.mockResolvedValue([{ id: "camp-8c", status: "LIVE", organiser: { firstNameOnlyDisplay: true, isVerified: true, user: { name: "Organiser Eight" } } }] as never);
    const live = await communityCampaignsService.listLive();
    expect(live[0].organiserVerified).toBe(true);

    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-8c", country: "GB", pricePerShareMinor: null, contributions: [], _count: { participants: 0 },
      organiser: { firstNameOnlyDisplay: true, isVerified: false, user: { name: "Organiser Eight" } },
    } as never);
    const detail = await communityCampaignsService.get("camp-8c");
    expect(detail.organiserVerified).toBe(false);
  });

  // 9. unauthorized supplier assignment still rejected (unverified supplier at create time)
  it("9. create() with fulfilmentOwner SUPPLIER still rejects an unverified supplier", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: false, isRestricted: false, country: "GB" } as never);

    await expect(
      communityCampaignsService.create("organiser-user-1", { ...baseInput, fulfilmentOwner: "SUPPLIER", supplierId: "sup-1" }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(m.communityCampaign.create).not.toHaveBeenCalled();
  });

  // 10. wrong-market supplier still rejected at create time
  it("10. create() with fulfilmentOwner SUPPLIER still rejects a supplier from a different market", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false, country: "FR", vendor: { userId: "v-user", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);

    await expect(
      communityCampaignsService.create("organiser-user-1", { ...baseInput, fulfilmentOwner: "SUPPLIER", supplierId: "sup-1" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(m.communityCampaign.create).not.toHaveBeenCalled();
  });

  // 11. financial locks remain intact regardless of fulfilment mode
  it("11. update() still refuses to touch financial fields once terms are locked, for a self-fulfilled campaign too", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({
      id: "camp-11", organiserId: "org-1", status: "LIVE", fulfilmentOwner: "SELF", supplierId: null, termsLockedAt: new Date(),
    } as never);
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1" } as never);

    await expect(
      communityCampaignsService.update("organiser-user-1", "camp-11", { goalShares: 999 }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  // 12. contribution/payment state unchanged — a participant can still pledge against a self-fulfilled LIVE campaign exactly as before
  it("12. pledge() still requires LIVE status only — self-fulfilment doesn't change contribution/payment eligibility", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-12", status: "DRAFT", fulfilmentOwner: "SELF", supplierId: null, deadline: new Date(Date.now() + 86400000) } as never);
    await expect(
      campaignContributionsService.pledge("buyer-1", "camp-12", 1, "pm_1"),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  // 13. notification dedupe remains intact under the new required fulfilmentOwner field
  it("13. create() with fulfilmentOwner SUPPLIER still produces the same deterministic supplier_invited dedupe key", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
    m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
    m.marketConfiguration.count.mockResolvedValue(1);
    m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
    m.communityCampaign.create.mockResolvedValue({ id: "camp-13", title: "Bulk rice buy" } as never);

    await communityCampaignsService.create("organiser-user-1", { ...baseInput, fulfilmentOwner: "SUPPLIER", supplierId: "sup-1" });

    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: "supplier_invited:camp-13:sup-1",
    }));
  });
});

describe("Phase 8.1 — supplier notifications (invitation, accept, inventory confirmed)", () => {
  const validInput = {
    fulfilmentOwner: "SUPPLIER" as const,
    supplierId: "sup-1",
    title: "Bulk rice buy",
    country: "GB",
    currency: "GBP",
    minimumShares: 5,
    goalShares: 10,
    maximumShares: 15,
    pricePerShareMinor: 1000,
    deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  };

  describe("Event 1 — supplier invitation (create + reassign)", () => {
    it("create() notifies the assigned supplier of a real invitation with the correct recipient, event, and deep-link data", async () => {
      m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
      m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
      m.marketConfiguration.count.mockResolvedValue(1);
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
      m.communityCampaign.create.mockResolvedValue({ id: "camp-new", title: "Bulk rice buy" } as never);

      const result = await communityCampaignsService.create("organiser-user-1", validInput);

      expect(result.id).toBe("camp-new");
      expect(notificationsService.enqueue).toHaveBeenCalledTimes(1);
      expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
        userId: "supplier-user-1",
        type: "COMMUNITY_CAMPAIGN_UPDATE",
        data: { type: "community_campaign_update", event: "supplier_invited", campaignId: "camp-new" },
        dedupeKey: "supplier_invited:camp-new:sup-1",
      }));
    });

    it("gives two different invitations (different campaign/supplier pairs) different, deterministic dedupe keys", async () => {
      m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
      m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
      m.marketConfiguration.count.mockResolvedValue(1);
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
      m.communityCampaign.create.mockResolvedValueOnce({ id: "camp-a" } as never).mockResolvedValueOnce({ id: "camp-b" } as never);

      await communityCampaignsService.create("organiser-user-1", validInput);
      await communityCampaignsService.create("organiser-user-1", validInput);

      const keys = vi.mocked(notificationsService.enqueue).mock.calls.map((c) => c[0].dedupeKey);
      expect(keys).toEqual(["supplier_invited:camp-a:sup-1", "supplier_invited:camp-b:sup-1"]);
      expect(new Set(keys).size).toBe(2);
      // Real duplicate suppression for a repeated identical key is enforced
      // by notificationsService's own DB-unique-constraint on dedupeKey
      // (notificationsService is mocked here, not re-tested) — this test
      // only verifies THIS call site produces the correct, stable key.
    });

    it("does not notify anyone when campaign creation itself fails validation", async () => {
      m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
      m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
      m.marketConfiguration.count.mockResolvedValue(1);
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
      await expect(
        communityCampaignsService.create("organiser-user-1", { ...validInput, minimumShares: 0 }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(notificationsService.enqueue).not.toHaveBeenCalled();
      expect(m.communityCampaign.create).not.toHaveBeenCalled();
    });

    it("a notification failure during create() does not roll back the already-created campaign", async () => {
      m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", isVerified: true, isRestricted: false } as never);
      m.marketConfiguration.findUnique.mockResolvedValue({ countryCode: "GB", communityBuyEnabled: true } as never);
      m.marketConfiguration.count.mockResolvedValue(1);
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1", isVerified: true, isRestricted: false, country: "GB", vendor: { userId: "supplier-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
      m.communityCampaign.create.mockResolvedValue({ id: "camp-new" } as never);
      vi.mocked(notificationsService.enqueue).mockRejectedValueOnce(new Error("push provider down"));

      const result = await communityCampaignsService.create("organiser-user-1", validInput);

      expect(result.id).toBe("camp-new");
    });
  });

  describe("Event 2 — supplier accepts commitment", () => {
    const acceptCampaign = { id: "camp-1", supplierId: "sup-1", status: "DRAFT", title: "Bulk rice buy", organiser: { userId: "organiser-1" } };

    it("notifies the organiser with the correct event and deep-link data only after the state transition succeeds", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1" } as never);
      m.communityCampaign.findUnique.mockResolvedValue(acceptCampaign as never);
      m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierCommitted: true } as never);

      const result = await communityCampaignsService.confirmSupplierCommitment("vendor-1", "camp-1");

      expect(result.supplierCommitted).toBe(true);
      // Notification fires strictly after the update call above, not before.
      const updateOrder = vi.mocked(m.communityCampaign.update).mock.invocationCallOrder[0];
      const notifyOrder = vi.mocked(notificationsService.enqueue).mock.invocationCallOrder[0];
      expect(updateOrder).toBeLessThan(notifyOrder);
      expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
        userId: "organiser-1",
        data: { type: "community_campaign_update", event: "supplier_accepted", campaignId: "camp-1" },
        dedupeKey: "supplier_accepted:camp-1:sup-1",
      }));
    });

    it("uses the same dedupe key on a repeated/retried accept call, so the real notification layer collapses it", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1" } as never);
      m.communityCampaign.findUnique.mockResolvedValue(acceptCampaign as never);
      m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierCommitted: true } as never);

      await communityCampaignsService.confirmSupplierCommitment("vendor-1", "camp-1");
      await communityCampaignsService.confirmSupplierCommitment("vendor-1", "camp-1");

      const keys = vi.mocked(notificationsService.enqueue).mock.calls.map((c) => c[0].dedupeKey);
      expect(keys).toEqual(["supplier_accepted:camp-1:sup-1", "supplier_accepted:camp-1:sup-1"]);
    });

    it("creates no notification when an unrelated supplier attempts to accept (unauthorized)", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-2" } as never);
      m.communityCampaign.findUnique.mockResolvedValue({ ...acceptCampaign, supplierId: "sup-1" } as never);
      await expect(communityCampaignsService.confirmSupplierCommitment("vendor-2", "camp-1")).rejects.toMatchObject({ statusCode: 404 });
      expect(notificationsService.enqueue).not.toHaveBeenCalled();
      expect(m.communityCampaign.update).not.toHaveBeenCalled();
    });

    it("a notification failure does not roll back the accepted state", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ id: "sup-1" } as never);
      m.communityCampaign.findUnique.mockResolvedValue(acceptCampaign as never);
      m.communityCampaign.update.mockResolvedValue({ id: "camp-1", supplierCommitted: true } as never);
      vi.mocked(notificationsService.enqueue).mockRejectedValueOnce(new Error("push provider down"));

      const result = await communityCampaignsService.confirmSupplierCommitment("vendor-1", "camp-1");

      expect(result.supplierCommitted).toBe(true);
    });
  });

  describe("Event 3 — supplier confirms fulfilment inventory", () => {
    const inventoryCampaign = { id: "camp-1", supplierId: "sup-1", confirmedShares: 8, title: "Bulk rice buy", organiser: { userId: "organiser-1" } };

    it("notifies the organiser with the confirmed quantity, correct event, and deep-link data", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ vendorId: "vendor-1", id: "sup-1", vendor: { userId: "vendor-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
      m.communityCampaign.findUnique
        .mockResolvedValueOnce(inventoryCampaign as never) // requireSupplierOwned's own lookup
        .mockResolvedValueOnce(inventoryCampaign as never); // notifyOrganiser's separate lookup
      m.campaignFulfilment.findUnique.mockResolvedValue({ campaignId: "camp-1", status: "AWAITING_INVENTORY_CONFIRMATION" } as never);
      m.campaignFulfilment.findUniqueOrThrow.mockResolvedValue({ campaignId: "camp-1", status: "INVENTORY_CONFIRMED" } as never);

      const result = await campaignFulfilmentService.confirmInventory("vendor-1", "camp-1");

      expect(result.status).toBe("INVENTORY_CONFIRMED");
      expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
        userId: "organiser-1",
        body: expect.stringContaining("8 confirmed shares"),
        data: { type: "community_campaign_update", event: "inventory_confirmed", campaignId: "camp-1" },
        dedupeKey: "inventory_confirmed:camp-1",
      }));
    });

    it("rejects a duplicate inventory confirmation and does not send a second notification", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ vendorId: "vendor-1", id: "sup-1", vendor: { userId: "vendor-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
      m.communityCampaign.findUnique.mockResolvedValue(inventoryCampaign as never);
      m.campaignFulfilment.findUnique.mockResolvedValue({ campaignId: "camp-1", status: "INVENTORY_CONFIRMED" } as never);

      await expect(campaignFulfilmentService.confirmInventory("vendor-1", "camp-1")).rejects.toMatchObject({ statusCode: 409 });
      expect(notificationsService.enqueue).not.toHaveBeenCalled();
      expect(m.campaignFulfilment.update).not.toHaveBeenCalled();
    });

    it("creates no notification when an unrelated supplier attempts to confirm inventory (unauthorized)", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ vendorId: "vendor-2", id: "sup-2" } as never);
      m.communityCampaign.findUnique.mockResolvedValue({ ...inventoryCampaign, supplierId: "sup-1" } as never);
      await expect(campaignFulfilmentService.confirmInventory("vendor-2", "camp-1")).rejects.toMatchObject({ statusCode: 404 });
      expect(notificationsService.enqueue).not.toHaveBeenCalled();
    });

    it("a notification failure does not roll back the inventory-confirmed state", async () => {
      m.supplierProfile.findUnique.mockResolvedValue({ vendorId: "vendor-1", id: "sup-1", vendor: { userId: "vendor-user-1", stripeChargesEnabled: true, stripePayoutsEnabled: true } } as never);
      m.communityCampaign.findUnique.mockResolvedValue(inventoryCampaign as never);
      m.campaignFulfilment.findUnique.mockResolvedValue({ campaignId: "camp-1", status: "AWAITING_INVENTORY_CONFIRMATION" } as never);
      m.campaignFulfilment.findUniqueOrThrow.mockResolvedValue({ campaignId: "camp-1", status: "INVENTORY_CONFIRMED" } as never);
      vi.mocked(notificationsService.enqueue).mockRejectedValueOnce(new Error("push provider down"));

      const result = await campaignFulfilmentService.confirmInventory("vendor-1", "camp-1");

      expect(result.status).toBe("INVENTORY_CONFIRMED");
    });
  });
});

describe("Phase 9 — admin cancel/end campaign", () => {
  const baseCampaign = {
    id: "camp-1", title: "Bulk rice buy",
    organiser: { userId: "organiser-user-1" },
    participants: [{ userId: "participant-1" }, { userId: "participant-2" }],
  };

  it.each(["DRAFT", "UNDER_REVIEW", "CHANGES_REQUIRED", "APPROVED", "LIVE", "PAUSED", "RESCUE_WINDOW"])(
    "cancels a %s campaign, voids pledges, and notifies the organiser and every participant",
    async (status) => {
      m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status } as never);
      m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
      m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CANCELLED" } as never);

      const result = await communityCampaignsService.cancel("admin-1", "camp-1", "Duplicate of another campaign");

      expect(result.status).toBe("CANCELLED");
      // Phase 8 — guarded updateMany (not a plain update), same
      // atomic-claim pattern every sibling status transition in this file
      // uses, so a concurrent success-sweep transition can never be
      // unconditionally overwritten back to CANCELLED after losing the race.
      expect(m.communityCampaign.updateMany).toHaveBeenCalledWith({
        where: { id: "camp-1", status: { in: expect.arrayContaining([status]) } },
        data: { status: "CANCELLED", closedAt: expect.any(Date), reviewNotes: "Duplicate of another campaign" },
      });
      // Nothing was ever charged pre-success (PLEDGE_THEN_CHARGE) — cancel
      // voids pledges directly rather than creating refunds.
      expect(m.campaignContribution.updateMany).toHaveBeenCalledWith({
        where: { campaignId: "camp-1", status: "PLEDGED" },
        data: { status: "CANCELLED" },
      });
      expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
        userId: "organiser-user-1",
        // NAV-08: the organiser's own copy of this event must carry
        // audience:"organiser" — this is what lets the frontend route them
        // to the management screen instead of the participant screen both
        // recipients would otherwise share the exact same event name for.
        data: expect.objectContaining({ event: "admin_cancelled", campaignId: "camp-1", audience: "organiser" }),
        dedupeKey: "admin_cancelled:camp-1:organiser-user-1",
      }));
      // NAV-08: participants get the SAME event name with no audience field
      // at all — they must never be tagged "organiser".
      expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
        userId: "participant-1",
        data: expect.not.objectContaining({ audience: "organiser" }),
        dedupeKey: "admin_cancelled:camp-1:participant-1",
      }));
      expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
        userId: "participant-2",
        data: expect.not.objectContaining({ audience: "organiser" }),
        dedupeKey: "admin_cancelled:camp-1:participant-2",
      }));
      // Duplicate-prevention: exactly 3 notifications for this event (organiser + 2 participants), never more.
      expect(notificationsService.enqueue).toHaveBeenCalledTimes(3);
    },
  );

  it("revokes any DeliveryReference rows for the cancelled campaign — Individual Delivery correctness", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "LIVE" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CANCELLED" } as never);

    await communityCampaignsService.cancel("admin-1", "camp-1", "test");

    expect(m.deliveryReference.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ campaignId: "camp-1" }),
      data: expect.objectContaining({ status: "REVOKED", revocationReason: "campaign_cancelled" }),
    }));
  });

  it("Phase 8 — loses the race when a concurrent transition (e.g. the success sweep) claims the campaign first, and never overwrites it back to CANCELLED", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "LIVE" } as never);
    // The read above still sees LIVE, but by write time another process
    // (closeDueCampaigns()) already won and moved it to FULFILLING — the
    // guarded updateMany's WHERE no longer matches, so count is 0.
    m.communityCampaign.updateMany.mockResolvedValue({ count: 0 } as never);

    await expect(communityCampaignsService.cancel("admin-1", "camp-1", "test")).rejects.toMatchObject({ statusCode: 409 });

    // Must not fall through to void pledges, revoke delivery references, or
    // notify anyone — the campaign was never actually claimed by this call.
    expect(m.campaignContribution.updateMany).not.toHaveBeenCalled();
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  it.each(["SUCCEEDED", "FULFILLING", "COMPLETED", "FINANCIALLY_CLOSED", "FAILED", "REJECTED", "CANCELLED", "REFUNDING"])(
    "refuses to cancel a %s campaign (already past the point money could have moved) and sends no notification",
    async (status) => {
      m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status } as never);

      await expect(communityCampaignsService.cancel("admin-1", "camp-1", "test")).rejects.toMatchObject({ statusCode: 409 });

      expect(m.communityCampaign.updateMany).not.toHaveBeenCalled();
      expect(notificationsService.enqueue).not.toHaveBeenCalled();
    },
  );

  it("404s for a campaign that does not exist", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(null as never);
    await expect(communityCampaignsService.cancel("admin-1", "camp-missing", "test")).rejects.toMatchObject({ statusCode: 404 });
    expect(notificationsService.enqueue).not.toHaveBeenCalled();
  });

  it("a notification failure during cancel does not roll back the cancelled state", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "LIVE" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
      m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CANCELLED" } as never);
    vi.mocked(notificationsService.enqueue).mockRejectedValueOnce(new Error("push provider down"));

    const result = await communityCampaignsService.cancel("admin-1", "camp-1", "test");

    expect(result.status).toBe("CANCELLED");
  });

  // M9/AT-25 — "Cancellation after capture creates per-payment refunds and
  // tracks failures." Before this fix, cancel() on an AUTHORISE_THEN_CAPTURE
  // campaign mid-PAYMENT_CAPTURE never created a refund for anyone already
  // charged, and told every participant "you were not charged" regardless.
  it("AT-25: cancelling an AUTHORISE_THEN_CAPTURE campaign with an already-captured contribution creates a refund record and tells that participant the truth", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "PAYMENT_CAPTURE", paymentMode: "AUTHORISE_THEN_CAPTURE" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
      m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CANCELLED" } as never);
    m.communityBuyPaymentAuthorisation.findMany.mockResolvedValue([] as never); // no open holds left to release in this scenario
    // createRefundRecordsForFailedCampaign() queries PAID contributions first...
    m.campaignContribution.findMany.mockImplementationOnce(async () => [
      { id: "contrib-captured", campaignId: "camp-1", amount: 5000, buyerServiceFeeAmount: 0, deliveryFeeAmountMinor: 0, currency: "GBP" },
    ] as never);
    m.campaignRefund.create.mockResolvedValue({} as never);
    m.campaignContribution.update.mockResolvedValue({} as never);
    // ...then this handler re-queries REFUND_PENDING contributions (with participant) to build the correct notification.
    m.campaignContribution.findMany.mockImplementationOnce(async () => [
      { id: "contrib-captured", participant: { userId: "participant-1" } },
    ] as never);

    await communityCampaignsService.cancel("admin-1", "camp-1", "supplier withdrew");

    expect(m.campaignRefund.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ contributionId: "contrib-captured", amount: 5000, status: "REFUND_PENDING" }),
    }));
    expect(notificationsService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      userId: "participant-1",
      data: expect.objectContaining({ event: "admin_cancelled" }),
      title: "Campaign ended",
    }));
    const chargedCall = vi.mocked(notificationsService.enqueue).mock.calls.find((c) => c[0].userId === "participant-1");
    expect(chargedCall?.[0].body).toMatch(/already been charged.*being refunded/i);
    // The other participant (never charged) still gets the accurate opposite message.
    const untouchedCall = vi.mocked(notificationsService.enqueue).mock.calls.find((c) => c[0].userId === "participant-2");
    expect(untouchedCall?.[0].body).toMatch(/never charged/i);
  });

  it("AT-25: an AUTHORISE_THEN_CAPTURE cancel with nothing captured yet still releases open holds and sends the plain 'never charged' message to everyone", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status: "HOLD_WINDOW", paymentMode: "AUTHORISE_THEN_CAPTURE" } as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
      m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CANCELLED" } as never);
    m.campaignContribution.findMany.mockResolvedValue([] as never); // nothing PAID
    m.communityBuyPaymentAuthorisation.findMany.mockResolvedValue([] as never);

    await communityCampaignsService.cancel("admin-1", "camp-1", "below minimum");

    expect(m.campaignRefund.create).not.toHaveBeenCalled();
    for (const call of vi.mocked(notificationsService.enqueue).mock.calls) {
      if (call[0].userId === "participant-1" || call[0].userId === "participant-2") {
        expect(call[0].body).toMatch(/never charged/i);
      }
    }
  });

  // M3 gap 3 — admin dashboard visibility must cover AUTHORISE_THEN_CAPTURE's
  // own in-flight statuses the same way it already covers RESCUE_WINDOW,
  // otherwise a campaign stuck mid-decision/reconfirmation is invisible to
  // the exact admin monitoring/recovery workflow that needs to see it.
  it.each(["HOLD_WINDOW", "DECISION_REQUIRED", "AWAITING_SUPPLIER_RECONFIRMATION", "PAYMENT_CAPTURE"])(
    "listRecentlyClosed includes %s campaigns for admin visibility",
    async (status) => {
      m.communityCampaign.findMany.mockResolvedValue([] as never);
      await communityCampaignsService.listRecentlyClosed();
      const call = m.communityCampaign.findMany.mock.calls[0][0] as any;
      expect(call.where.status.in).toContain(status);
    },
  );

  // M3 gap 2 — admin recovery for AUTHORISE_THEN_CAPTURE's own in-flight
  // statuses must release Stripe holds via releaseAllHoldsForCampaign()
  // (Direct Charge authorisations), never the old mode's PLEDGE_THEN_CHARGE
  // refund-record path, which doesn't apply here (nothing was ever charged
  // the old-mode way — there is no PaymentIntent to refund, only a hold to
  // release).
  it.each(["HOLD_WINDOW", "DECISION_REQUIRED", "AWAITING_SUPPLIER_RECONFIRMATION", "PAYMENT_CAPTURE"])(
    "cancels an AUTHORISE_THEN_CAPTURE campaign in %s by releasing holds, not the old-mode refund path",
    async (status) => {
      m.communityCampaign.findUnique.mockResolvedValue({ ...baseCampaign, status, paymentMode: "AUTHORISE_THEN_CAPTURE" } as never);
      m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
      m.communityCampaign.findUniqueOrThrow.mockResolvedValue({ id: "camp-1", status: "CANCELLED" } as never);
      m.communityBuyPaymentAuthorisation.findMany.mockResolvedValue([] as never);

      const result = await communityCampaignsService.cancel("admin-1", "camp-1", "Organiser requested cancellation");

      expect(result.status).toBe("CANCELLED");
      expect(m.communityBuyPaymentAuthorisation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ campaignId: "camp-1" }) }),
      );
      // The old-mode refund path must never fire for AUTHORISE_THEN_CAPTURE — nothing was ever charged that way.
      expect(m.campaignRefund.create).not.toHaveBeenCalled();
    },
  );
});

describe("Phase 9 — admin contribution/payment records (listContributionsForAdmin)", () => {
  it("returns every contribution for a campaign with participant identity, regardless of status", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1" } as never);
    m.campaignContribution.findMany.mockResolvedValue([
      {
        id: "contrib-1", quantity: 2, amount: 2000, currency: "GBP", status: "PLEDGED", isOrganiserTopUp: false,
        stripePaymentIntentId: null, refund: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
        participant: { userId: "buyer-1", user: { name: "Amaka", email: "amaka@x.com" } },
      },
      {
        id: "contrib-2", quantity: 1, amount: 1000, currency: "GBP", status: "REFUNDED", isOrganiserTopUp: false,
        stripePaymentIntentId: "pi_123", refund: { status: "REFUNDED", amount: 1000, failureReason: null },
        createdAt: new Date("2026-01-02"), updatedAt: new Date("2026-01-03"),
        participant: { userId: "buyer-2", user: { name: "Bode", email: "bode@x.com" } },
      },
    ] as never);

    const result = await campaignContributionsService.listContributionsForAdmin("camp-1");

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ id: "contrib-1", status: "PLEDGED", participant: { userId: "buyer-1", name: "Amaka", email: "amaka@x.com" }, refund: null });
    expect(result[1]).toMatchObject({ id: "contrib-2", status: "REFUNDED", refund: { status: "REFUNDED", amount: 1000, failureReason: null } });
  });

  it("404s for a campaign that does not exist", async () => {
    m.communityCampaign.findUnique.mockResolvedValue(null as never);
    await expect(campaignContributionsService.listContributionsForAdmin("camp-missing")).rejects.toMatchObject({ statusCode: 404 });
    expect(m.campaignContribution.findMany).not.toHaveBeenCalled();
  });

  it("returns an empty array for a campaign with no contributions yet", async () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-1" } as never);
    m.campaignContribution.findMany.mockResolvedValue([] as never);
    expect(await campaignContributionsService.listContributionsForAdmin("camp-1")).toEqual([]);
  });
});

/**
 * SEC-01 regression guard: GET /api/community-buy/markets and /markets/:country
 * are genuinely unauthenticated — they must never return anything beyond the
 * feature-gating flags the mobile app needs. Before this fix, listPublicMarketConfigs
 * /getPublicMarketConfig called list()/get() directly, which return every column
 * (fee bps, live/test payment mode, provider names, legal-terms versions, ids,
 * timestamps) to any unauthenticated caller. listPublic()/getPublic() are the
 * public-safe equivalents added to close that gap — get()/list() themselves are
 * intentionally unchanged since every internal/authenticated caller needs the
 * full row.
 */
describe("marketConfigurationService.listPublic/getPublic — SEC-01: public endpoints must not over-expose fields", () => {
  const FULL_ROW = {
    id: "mc-1",
    countryCode: "GB",
    currency: "GBP",
    communityBuyEnabled: true,
    communityBuyPaymentsEnabled: true,
    organiserApplicationsEnabled: true,
    supplierApplicationsEnabled: true,
    regularDeliveriesEnabled: true,
    // Sensitive/internal-only fields that must never reach the public shape:
    organiserFeeBps: 500,
    communityBuyFeeBps: 300,
    paymentMode: "LIVE",
    paymentProvider: "stripe",
    identityProvider: "stripe_identity",
    supplierReleasePolicy: "MANUAL",
    refundTermsVersion: "v3",
    legalTermsVersion: "v3",
    campaignMinDurationHours: 24,
    campaignMaxDurationHours: 720,
    campaignMinValueAmount: 1000,
    campaignMaxValueAmount: 1000000,
    deliveryMethods: ["DELIVERY", "COLLECTION"],
    acceptedIdentityDocuments: ["PASSPORT"],
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-02"),
  };

  const PUBLIC_KEYS = ["countryCode", "currency", "communityBuyEnabled", "communityBuyPaymentsEnabled", "organiserApplicationsEnabled", "supplierApplicationsEnabled", "regularDeliveriesEnabled", "communityBuyOffersRequired", "individualDeliveryEnabled", "organiserTopUpEnabled", "deadlineExtensionEnabled", "marketRefundTimeframe"].sort();

  beforeEach(() => {
    m.marketConfiguration.count.mockResolvedValue(1 as never); // skip ensureDefaults() seeding
  });

  it("tells the app when a market requires supplier offers, or organisers would never reach that flow", async () => {
    m.marketConfiguration.findMany.mockResolvedValue([{ ...FULL_ROW, communityBuyOffersRequired: true }] as never);

    const [item] = await marketConfigurationService.listPublic();

    expect(item.communityBuyOffersRequired).toBe(true);
  });

  it("listPublic() strips every field outside the documented public shape", async () => {
    m.marketConfiguration.findMany.mockResolvedValue([FULL_ROW] as never);

    const items = await marketConfigurationService.listPublic();

    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual(PUBLIC_KEYS);
    expect(items[0]).toEqual({
      organiserTopUpEnabled: true,
      deadlineExtensionEnabled: true,
      marketRefundTimeframe: "5 to 10 business days",
      countryCode: "GB",
      currency: "GBP",
      communityBuyEnabled: true,
      communityBuyPaymentsEnabled: true,
      organiserApplicationsEnabled: true,
      supplierApplicationsEnabled: true,
      regularDeliveriesEnabled: true,
      communityBuyOffersRequired: false,
      individualDeliveryEnabled: false,
    });
    // Explicitly assert the sensitive fields this bug leaked are gone.
    expect(items[0]).not.toHaveProperty("organiserFeeBps");
    expect(items[0]).not.toHaveProperty("communityBuyFeeBps");
    expect(items[0]).not.toHaveProperty("paymentMode");
    expect(items[0]).not.toHaveProperty("paymentProvider");
    expect(items[0]).not.toHaveProperty("id");
  });

  it("getPublic() strips every field outside the documented public shape", async () => {
    m.marketConfiguration.findUnique.mockResolvedValue(FULL_ROW as never);

    const config = await marketConfigurationService.getPublic("GB");

    expect(config && Object.keys(config).sort()).toEqual(PUBLIC_KEYS);
    expect(config).not.toHaveProperty("communityBuyFeeBps");
    expect(config).not.toHaveProperty("paymentMode");
  });

  it("getPublic() returns null (not a leaked full row) for an unconfigured market", async () => {
    m.marketConfiguration.findUnique.mockResolvedValue(null as never);
    expect(await marketConfigurationService.getPublic("XX")).toBeNull();
  });

  it("list()/get() (the internal/authenticated path) are unaffected — still return the full row", async () => {
    m.marketConfiguration.findMany.mockResolvedValue([FULL_ROW] as never);
    m.marketConfiguration.findUnique.mockResolvedValue(FULL_ROW as never);

    const listed = await marketConfigurationService.list();
    const got = await marketConfigurationService.get("GB");

    expect(listed[0]).toHaveProperty("communityBuyFeeBps", 300);
    expect(got).toHaveProperty("paymentMode", "LIVE");
  });
});

// M9/AT-25 — processPendingRefunds() previously had zero test coverage at
// all and, before this fix, would have silently failed every M2
// (AUTHORISE_THEN_CAPTURE) refund: no stripeAccount context (Direct Charge
// PaymentIntents live in the connected account's own object space) and the
// wrong ledger businessRefType/Id to reverse (M2 posts its capture legs
// keyed on CommunityBuyPaymentAuthorisation, not CommunityContribution).
describe("campaignContributionsService.processPendingRefunds() — AT-25", () => {
  beforeEach(() => {
    m.ledgerEntry.findMany.mockResolvedValue([] as never);
    m.campaignRefund.update.mockResolvedValue({} as never);
    m.campaignContribution.update.mockResolvedValue({} as never);
    m.communityBuyPaymentAuthorisation.update.mockResolvedValue({} as never);
    vi.mocked(notificationsService.enqueue).mockResolvedValue(undefined as never);
  });

  it("a legacy PLEDGE_THEN_CHARGE refund calls Stripe with no stripeAccount and reverses the ledger keyed on CommunityContribution", async () => {
    m.campaignRefund.findMany.mockResolvedValue([
      { id: "refund-legacy", contributionId: "contrib-legacy", amount: 5000, idempotencyKey: "refund:contrib-legacy" },
    ] as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValue({
      id: "contrib-legacy", campaignId: "camp-1", stripePaymentIntentId: "pi_legacy",
      participant: { userId: "participant-1" }, paymentAuthorisation: null,
    } as never);
    (stripe.refunds.create as any).mockResolvedValue({ id: "re_legacy" });

    const result = await campaignContributionsService.processPendingRefunds();

    expect(result).toEqual({ processed: 1, failed: 0 });
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: "pi_legacy", amount: 5000 },
      { idempotencyKey: "refund:contrib-legacy" },
    );
    expect(m.campaignRefund.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "refund-legacy" }, data: { status: "REFUNDED", stripeRefundId: "re_legacy" },
    }));
    expect(m.communityBuyPaymentAuthorisation.update).not.toHaveBeenCalled();
    expect(m.ledgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ businessRefType: "CommunityContribution", businessRefId: "contrib-legacy" }),
    }));
  });

  it("an AUTHORISE_THEN_CAPTURE refund passes stripeAccount from the sibling authorisation and reverses the ledger keyed on CommunityBuyPaymentAuthorisation", async () => {
    m.campaignRefund.findMany.mockResolvedValue([
      { id: "refund-m2", contributionId: "contrib-m2", amount: 5000, idempotencyKey: "refund:contrib-m2" },
    ] as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValue({
      id: "contrib-m2", campaignId: "camp-2", stripePaymentIntentId: "pi_m2",
      participant: { userId: "participant-2" },
      paymentAuthorisation: { id: "auth-m2", supplierConnectedAccountId: "acct_supplier_1" },
    } as never);
    (stripe.refunds.create as any).mockResolvedValue({ id: "re_m2" });

    const result = await campaignContributionsService.processPendingRefunds();

    expect(result).toEqual({ processed: 1, failed: 0 });
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: "pi_m2", amount: 5000 },
      { idempotencyKey: "refund:contrib-m2", stripeAccount: "acct_supplier_1" },
    );
    expect(m.communityBuyPaymentAuthorisation.update).toHaveBeenCalledWith({
      where: { id: "auth-m2" }, data: { captureStatus: "REFUNDED" },
    });
    expect(m.ledgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ businessRefType: "CommunityBuyPaymentAuthorisation", businessRefId: "auth-m2" }),
    }));
  });

  it("a Stripe failure marks the refund REFUND_FAILED with the failure reason and never claims REFUNDED", async () => {
    m.campaignRefund.findMany.mockResolvedValue([
      { id: "refund-fail", contributionId: "contrib-fail", amount: 5000, idempotencyKey: "refund:contrib-fail" },
    ] as never);
    m.campaignContribution.findUniqueOrThrow.mockResolvedValue({
      id: "contrib-fail", campaignId: "camp-3", stripePaymentIntentId: "pi_fail",
      participant: { userId: "participant-3" }, paymentAuthorisation: null,
    } as never);
    (stripe.refunds.create as any).mockRejectedValue(new Error("card issuer declined the refund"));

    const result = await campaignContributionsService.processPendingRefunds();

    expect(result).toEqual({ processed: 0, failed: 1 });
    expect(m.campaignRefund.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "refund-fail" }, data: { status: "REFUND_FAILED", failureReason: "card issuer declined the refund" },
    }));
    expect(m.campaignContribution.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: "REFUNDED" } }));
  });
});

// Acceptance audit fix — a restricted organiser could still edit, publish,
// pause/resume, reassign a supplier on, and cancel (refund-triggering) a
// campaign they already own, because requireOwnedByOrganiser() never
// checked isRestricted. Existing obligations must remain visible — reads
// (listParticipantsForOrganiser/getRefundProgressForOrganiser) stay
// permissive; only mutations are blocked.
describe("Acceptance audit — restricted organiser cannot mutate an owned campaign", () => {
  const restrictedOrganiser = { id: "org-1", userId: "organiser-user-1", isRestricted: true };
  const ownedCampaign = { id: "camp-1", organiserId: "org-1", status: "LIVE" };

  it("update() 403s for a restricted organiser, never reaches communityCampaign.update", async () => {
    m.organiserProfile.findUnique.mockResolvedValue(restrictedOrganiser as never);
    m.communityCampaign.findUnique.mockResolvedValue(ownedCampaign as never);

    await expect(communityCampaignsService.update("organiser-user-1", "camp-1", { title: "New title" })).rejects.toMatchObject({ statusCode: 403, code: "ORGANISER_RESTRICTED" });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("publish() 403s for a restricted organiser", async () => {
    m.organiserProfile.findUnique.mockResolvedValue(restrictedOrganiser as never);
    m.communityCampaign.findUnique.mockResolvedValue({ ...ownedCampaign, status: "APPROVED" } as never);

    await expect(communityCampaignsService.publish("organiser-user-1", "camp-1")).rejects.toMatchObject({ statusCode: 403, code: "ORGANISER_RESTRICTED" });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("pauseByOrganiser() 403s for a restricted organiser", async () => {
    m.organiserProfile.findUnique.mockResolvedValue(restrictedOrganiser as never);
    m.communityCampaign.findUnique.mockResolvedValue(ownedCampaign as never);

    await expect(communityCampaignsService.pauseByOrganiser("organiser-user-1", "camp-1")).rejects.toMatchObject({ statusCode: 403, code: "ORGANISER_RESTRICTED" });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("requestCancellation() 403s for a restricted organiser — the refund-triggering path", async () => {
    m.organiserProfile.findUnique.mockResolvedValue(restrictedOrganiser as never);
    m.communityCampaign.findUnique.mockResolvedValue(ownedCampaign as never);

    await expect(communityCampaignsService.requestCancellation("organiser-user-1", "camp-1", "test reason")).rejects.toMatchObject({ statusCode: 403, code: "ORGANISER_RESTRICTED" });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("reassignSupplier() 403s for a restricted organiser", async () => {
    m.organiserProfile.findUnique.mockResolvedValue(restrictedOrganiser as never);
    m.communityCampaign.findUnique.mockResolvedValue({ ...ownedCampaign, supplierDeclinedAt: new Date() } as never);

    await expect(communityCampaignsService.reassignSupplier("organiser-user-1", "camp-1", "sup-2")).rejects.toMatchObject({ statusCode: 403, code: "ORGANISER_RESTRICTED" });
    expect(m.communityCampaign.update).not.toHaveBeenCalled();
  });

  it("a non-restricted organiser is unaffected — update() still works", async () => {
    m.organiserProfile.findUnique.mockResolvedValue({ id: "org-1", userId: "organiser-user-1", isRestricted: false } as never);
    m.communityCampaign.findUnique.mockResolvedValue(ownedCampaign as never);
    m.communityCampaign.update.mockResolvedValue({ id: "camp-1", title: "New title" } as never);

    const result = await communityCampaignsService.update("organiser-user-1", "camp-1", { title: "New title" });
    expect(result.title).toBe("New title");
  });

  it("listParticipantsForOrganiser() stays permissive for a restricted organiser — existing obligations remain visible", async () => {
    m.organiserProfile.findUnique.mockResolvedValue(restrictedOrganiser as never);
    m.communityCampaign.findUnique.mockResolvedValue({ ...ownedCampaign, deliveryPreference: "COLLECTION", fulfilmentOwner: "SUPPLIER" } as never);
    m.campaignParticipant.findMany.mockResolvedValue([] as never);

    await expect(communityCampaignsService.listParticipantsForOrganiser("organiser-user-1", "camp-1")).resolves.toEqual([]);
  });

  it("getRefundProgressForOrganiser() stays permissive for a restricted organiser", async () => {
    m.organiserProfile.findUnique.mockResolvedValue(restrictedOrganiser as never);
    m.communityCampaign.findUnique.mockResolvedValue(ownedCampaign as never);
    m.campaignRefund.findMany.mockResolvedValue([] as never);

    await expect(communityCampaignsService.getRefundProgressForOrganiser("organiser-user-1", "camp-1")).resolves.toEqual({ total: 0, completed: 0, pending: 0, failed: 0 });
  });
});

// ─── Canonical lifecycle events (handbook 12) ───────────────────────────────
import { eventsService as lifecycleEvents } from "../modules/events/events.service";

describe("Community Buy canonical lifecycle events", () => {
  const emit = vi.spyOn(lifecycleEvents, "emit").mockImplementation(() => undefined);
  const names = () => emit.mock.calls.map((c) => c[0].name);
  beforeEach(() => emit.mockClear());

  const dueCampaign = (over: Record<string, unknown> = {}) => ({
    id: "camp-ev", minimumShares: 3, goalShares: 6, maximumShares: 6, confirmedShares: 6, pricePerShareMinor: 1000, currency: "GBP", supplierId: "sup-1", title: "Ev", ...over,
  });
  const wire = () => {
    m.communityCampaign.findUnique.mockResolvedValue({ id: "camp-ev", title: "Ev", organiser: { userId: "o1" }, participants: [] } as never);
    m.campaignSupplierPayment.findUnique.mockResolvedValue(null);
    m.supplierProfile.findUnique.mockResolvedValue({ vendor: { userId: "s1", stripeAccountId: "acct_1" } } as never);
  };

  it("closeDueCampaigns: target met emits community_buy_target_reached once, with fundingOutcome and a stable eventKey", async () => {
    m.communityCampaign.findMany.mockResolvedValue([dueCampaign()] as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    wire();
    await communityCampaignsService.closeDueCampaigns();
    expect(names()).toEqual(["community_buy_target_reached"]);
    expect(emit.mock.calls[0][0]).toMatchObject({
      entityType: "CommunityCampaign", entityId: "camp-ev", actorType: "system",
      payload: { eventKey: "community_buy_target_reached:camp-ev", fundingOutcome: "GOAL_REACHED" },
    });
  });

  it("closeDueCampaigns: a lost atomic claim (count 0) and a rescue-window opening emit nothing", async () => {
    m.communityCampaign.findMany.mockResolvedValue([dueCampaign()] as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 0 } as never);
    await communityCampaignsService.closeDueCampaigns();
    m.communityCampaign.findMany.mockResolvedValue([dueCampaign({ confirmedShares: 1 })] as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    wire();
    await communityCampaignsService.closeDueCampaigns();
    expect(emit).not.toHaveBeenCalled();
  });

  it("closeDueCampaigns does not fail when the event layer throws", async () => {
    emit.mockImplementationOnce(() => { throw new Error("db down"); });
    m.communityCampaign.findMany.mockResolvedValue([dueCampaign()] as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    wire();
    await expect(communityCampaignsService.closeDueCampaigns()).resolves.toMatchObject({ succeeded: 1 });
  });

  it("evaluateRescueExpiry: rescued -> target_reached; expired below minimum -> target_failed", async () => {
    m.communityCampaign.findMany.mockResolvedValue([dueCampaign({ confirmedShares: 3 })] as never);
    m.communityCampaign.updateMany.mockResolvedValue({ count: 1 } as never);
    wire();
    await communityCampaignsService.evaluateRescueExpiry();
    expect(names()).toEqual(["community_buy_target_reached"]);
    emit.mockClear();
    m.communityCampaign.findMany.mockResolvedValue([dueCampaign({ confirmedShares: 1 })] as never);
    m.campaignContribution.findMany.mockResolvedValue([] as never);
    await communityCampaignsService.evaluateRescueExpiry();
    expect(names()).toEqual(["community_buy_target_failed"]);
    expect(emit.mock.calls[0][0].payload).toMatchObject({ eventKey: "community_buy_target_failed:camp-ev", fundingOutcome: "BELOW_MINIMUM" });
  });

  it("createRefundRecordsForFailedCampaign: emits community_buy_refund_started only when records were created, not for duplicates", async () => {
    m.campaignContribution.findMany.mockResolvedValue([{ id: "c1", amount: 500, buyerServiceFeeAmount: 0, deliveryFeeAmountMinor: 0, currency: "GBP" }] as never);
    m.campaignRefund.create.mockResolvedValue({ id: "r1" } as never);
    m.campaignContribution.update.mockResolvedValue({} as never);
    await communityCampaignsService.createRefundRecordsForFailedCampaign("camp-ev");
    expect(names()).toEqual(["community_buy_refund_started"]);
    expect(emit.mock.calls[0][0].payload).toMatchObject({ refundCount: 1, eventKey: "community_buy_refund_started:camp-ev" });
    emit.mockClear();
    m.campaignRefund.create.mockRejectedValue({ code: "P2002" });
    await communityCampaignsService.createRefundRecordsForFailedCampaign("camp-ev");
    expect(emit).not.toHaveBeenCalled();
  });
});
