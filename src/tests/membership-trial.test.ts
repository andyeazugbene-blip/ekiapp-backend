/**
 * Membership trial rules (Home Cook handbook, section 10): which listings stay
 * live when a trial ends, the monthly window for free cooking days, and the
 * trial check in the plan's listing limit.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const trialFindUnique = vi.fn();
const subscriptionFindUnique = vi.fn();
const productCount = vi.fn();
vi.mock("../lib/prisma", () => ({
  prisma: {
    membershipTrial: { findUnique: (...args: unknown[]) => trialFindUnique(...args) },
    vendorSubscription: { findUnique: (...args: unknown[]) => subscriptionFindUnique(...args) },
    product: { count: (...args: unknown[]) => productCount(...args) },
  },
}));

import { chooseKept, monthStart, rankForKeeping, type Listing } from "../modules/subscriptions/membership-trial.service";
import { runningTrial } from "../modules/subscriptions/membership-rules";
import { subscriptionsService } from "../modules/subscriptions/subscriptions.service";

const at = (day: number) => new Date(Date.UTC(2026, 11, day));
const listing = (id: string, sales: number, day: number): Listing => ({ id, title: id, kind: "MEAL", sales, publishedAt: at(day) });

describe("what stays live when a trial ends", () => {
  const all = [listing("a", 0, 1), listing("b", 5, 4), listing("c", 5, 2), listing("d", 1, 3), listing("e", 0, 5)];

  it("ranks by completed sales, then the earliest published", () => {
    expect(rankForKeeping(all).map((entry) => entry.id)).toEqual(["c", "b", "d", "a", "e"]);
  });

  it("keeps the seller's own choice first and fills the rest from the ranking", () => {
    expect([...chooseKept(all, ["e", "a"], 3)]).toEqual(["e", "a", "c"]);
  });

  it("ignores chosen listings that are no longer live, and never keeps more than the limit", () => {
    expect([...chooseKept(all, ["gone", "e", "a", "d", "b"], 3)]).toEqual(["e", "a", "d"]);
  });

  it("keeps everything when there is room", () => {
    expect(chooseKept(all, [], 10).size).toBe(5);
  });
});

describe("free cooking days are counted per calendar month in the seller's time zone", () => {
  it("uses the local month, not the UTC one", () => {
    // 23:30 UTC on 30 November is already 1 December in Lagos (UTC+1).
    const now = new Date(Date.UTC(2026, 10, 30, 23, 30));
    expect(monthStart(now, "Africa/Lagos").toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(monthStart(now, "Europe/London").toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });
});

describe("listing limit and the card-free trial", () => {
  beforeEach(() => {
    trialFindUnique.mockReset();
    subscriptionFindUnique.mockReset();
    productCount.mockReset();
  });

  it("a running trial has no listing limit", async () => {
    trialFindUnique.mockResolvedValue({ endedAt: null, endsAt: new Date(Date.now() + 86_400_000) });
    subscriptionFindUnique.mockResolvedValue({ plan: "FREE", status: "ACTIVE" });
    productCount.mockResolvedValue(999);
    await expect(subscriptionsService.enforceProductLimit("vendor-1")).resolves.toBeUndefined();
    expect(productCount).not.toHaveBeenCalled();
  });

  it("an ended trial falls back to the free limit, with a code the app can show", async () => {
    trialFindUnique.mockResolvedValue({ endedAt: new Date(), endsAt: new Date(Date.now() - 1000) });
    subscriptionFindUnique.mockResolvedValue({ plan: "FREE", status: "ACTIVE" });
    productCount.mockResolvedValue(10);
    await expect(subscriptionsService.enforceProductLimit("vendor-1")).rejects.toMatchObject({ statusCode: 403, code: "FREE_ALLOWANCE_USED" });
  });

  it("a trial past its end date counts as over even before the daily job ends it", async () => {
    trialFindUnique.mockResolvedValue({ endedAt: null, endsAt: new Date(Date.now() - 1000) });
    expect(await runningTrial("vendor-1")).toBeNull();
  });

  it("counts meals, chef packages and events once each, as well as foodstuffs", async () => {
    trialFindUnique.mockResolvedValue(null);
    subscriptionFindUnique.mockResolvedValue({ plan: "FREE", status: "ACTIVE" });
    productCount.mockResolvedValue(1);
    await subscriptionsService.enforceProductLimit("vendor-1");
    const where = productCount.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ offerType: "FOODSTUFF", isActive: true }, { meal: { status: "LIVE" } }, { chefPackage: { status: "LIVE" } }, { experience: { status: "LIVE" } }]);
  });
});
