/** What a stranger can read about a seller. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../modules/admin/launch-settings.service", async () => {
  const actual = await vi.importActual<typeof import("../modules/admin/launch-settings.service")>("../modules/admin/launch-settings.service");
  return { ...actual, launchSettingsService: { ...actual.launchSettingsService, isOn: vi.fn(async () => true), get: vi.fn(async () => 0) } };
});

import { prisma } from "../lib/prisma";
import { vendorsService } from "../modules/vendors/vendors.service";

const row = {
  id: "v1", userId: "u1", storeName: "Ada", storeSlug: "ada", description: null, country: "GB", city: "Leeds", currency: "GBP", verificationStatus: "PENDING", createdAt: new Date(), updatedAt: new Date(),
  contactEmail: "private@example.com", contactPhone: "07000", stripeAccountId: "acct_1", stripeVerificationSessionId: "vs_1", stripeIdentityStatus: "requires_input", stripeRequirementsCurrentlyDue: ["x"],
  verificationFailureReason: "blurry", suspendedReason: "note", suspensionEvidence: "file",
  user: { id: "u1", name: "Ada", avatar: null }, _count: { products: 1 },
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(prisma.vendor, "findMany").mockResolvedValue([row] as never);
  vi.spyOn(prisma.vendor, "findFirst").mockResolvedValue(row as never);
  vi.spyOn(prisma.order, "groupBy").mockResolvedValue([] as never);
  vi.spyOn(prisma.order, "count").mockResolvedValue(0 as never);
  vi.spyOn(prisma.review, "groupBy").mockResolvedValue([] as never);
  vi.spyOn(prisma.review, "aggregate").mockResolvedValue({ _avg: { rating: null }, _count: { _all: 0 } } as never);
});

describe("public seller details", () => {
  it.each([["the list", () => vendorsService.listPublicVendors()], ["one seller", () => vendorsService.getPublicVendorById("v1")]])("%s keeps contact, payment, check and suspension details private", async (_name, read) => {
    const sent = JSON.stringify(await read());
    expect(sent).toContain('"storeSlug":"ada"');
    expect(sent).not.toMatch(/contact|stripe|private@|FailureReason|suspendedReason|suspensionEvidence/i);
  });

  it("an approved kitchen with a live meal is listed even without foodstuffs", async () => {
    await vendorsService.listPublicVendors();
    const where = JSON.stringify(vi.mocked(prisma.vendor.findMany).mock.calls[0][0]);
    expect(where).toContain('"meals":{"some":{"status":"LIVE"}}');
    expect(where).toContain('"category":"HOME_COOK","status":"APPROVED"');
  });
});
