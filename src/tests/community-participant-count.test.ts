/**
 * 2026-12-08: a Community Buy showed more participants than people who had
 * pledged, because anyone who opened "Join" got a participant row whether or
 * not they went on to commit. Participants are now the people with a live
 * pledge; the share count (confirmedShares) is unchanged and may pass the
 * goal up to the campaign's maximum, which is intended.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { COUNTED_CONTRIBUTION_STATUSES } from "../modules/community-buy/community-campaigns.service";

describe("Community Buy participant count", () => {
  it("counts people with a live pledge, including one whose card is being retried", () => {
    expect([...COUNTED_CONTRIBUTION_STATUSES].sort()).toEqual(["CHARGE_FAILED", "PAID", "PAYMENT_PROCESSING", "PLEDGED"]);
  });

  it("leaves out people who only opened Join, withdrew, failed to pay or were refunded", () => {
    for (const status of ["PENDING_SETUP", "WITHDRAWN", "PAYMENT_FAILED", "REFUND_PENDING", "REFUNDED", "CANCELLED"]) {
      expect(COUNTED_CONTRIBUTION_STATUSES as readonly string[]).not.toContain(status);
    }
  });
});
