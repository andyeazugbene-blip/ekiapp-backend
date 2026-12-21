/**
 * 2026-12-08: Buyer Insights showed 12 inactive customers while an offer to
 * "inactive buyers" reached 3. The app picked the audience itself from the
 * first page (20 buyers, sorted by spend) of GET /vendors/me/buyers, so low
 * spenders — most inactive buyers — were never considered. The audience is
 * now resolved on the server from every buyer, with the same 30-day rule as
 * Insights, and anyone left out is counted by reason.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  vendorFindUnique: vi.fn(),
  orderFindMany: vi.fn(),
  orderItemFindMany: vi.fn(),
  userFindMany: vi.fn(),
  permissionFindMany: vi.fn(),
  settingFindUnique: vi.fn(),
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    vendor: { findUnique: m.vendorFindUnique },
    order: { findMany: m.orderFindMany },
    orderItem: { findMany: m.orderItemFindMany },
    user: { findMany: m.userFindMany },
    sellerPermission: { findMany: m.permissionFindMany },
  },
}));

vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn: (key: string) => m.settingFindUnique(key) } }));

import { isInactiveBuyer, resolveOfferAudience } from "../modules/vendors/vendor-offer-audience.service";

const NOW = new Date("2026-12-08T12:00:00Z");
const DAY = 86_400_000;

function order(id: string, buyerId: string, daysAgo: number, totalAmount: number) {
  return { id, buyerId, totalAmount, createdAt: new Date(NOW.getTime() - daysAgo * DAY) };
}

function consenting(id: string, extra: Record<string, unknown> = {}) {
  return { id, email: `${id}@example.com`, isTest: false, isSuspended: false, anonymisedAt: null, marketingConsentAt: new Date("2026-01-01"), ...extra };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.vendorFindUnique.mockResolvedValue({ isTest: false });
  m.permissionFindMany.mockResolvedValue([]);
  m.settingFindUnique.mockResolvedValue(true);
});

describe("resolveOfferAudience", () => {
  it("considers every buyer, not just the 20 biggest spenders", async () => {
    // 20 big recent spenders, then 12 small spenders who stopped ordering.
    const recent = Array.from({ length: 20 }, (_, i) => order(`r${i}`, `active-${i}`, 3, 10_000));
    const lapsed = Array.from({ length: 12 }, (_, i) => order(`l${i}`, `lapsed-${i}`, 45 + i, 1_000));
    m.orderFindMany.mockResolvedValue([...recent, ...lapsed]);
    m.userFindMany.mockImplementation(({ where }: { where: { id: { in: string[] } } }) => Promise.resolve(where.id.in.map((id) => consenting(id))));

    const result = await resolveOfferAudience("vendor-1", "inactive_buyers", {}, NOW);

    expect(result.segmentTotal).toBe(12);
    expect(result.eligible).toBe(12);
    expect(result.recipients.map((r) => r.buyerId)).toEqual(lapsed.map((o) => o.buyerId));
  });

  it("leaves out buyers without marketing consent, suspended, closed or on the other side of the demo boundary, and says why", async () => {
    m.orderFindMany.mockResolvedValue([
      order("o1", "ok", 40, 500),
      order("o2", "no-consent", 40, 500),
      order("o3", "suspended", 40, 500),
      order("o4", "closed", 40, 500),
      order("o5", "demo", 40, 500),
    ]);
    m.userFindMany.mockResolvedValue([
      consenting("ok"),
      consenting("no-consent", { marketingConsentAt: null }),
      consenting("suspended", { isSuspended: true }),
      consenting("closed", { anonymisedAt: new Date() }),
      consenting("demo", { isTest: true }),
    ]);

    const result = await resolveOfferAudience("vendor-1", "inactive_buyers", {}, NOW);

    expect(result.segmentTotal).toBe(5);
    expect(result.eligible).toBe(1);
    expect(result.excluded).toEqual({ no_marketing_consent: 1, account_suspended: 1, account_closed: 1, test_account_boundary: 1 });
    expect(result.recipients).toEqual([{ buyerId: "ok", orderId: "o1" }]);
  });

  it("uses the latest order for each buyer, and the same 30-day rule as Buyer Insights", async () => {
    m.orderFindMany.mockResolvedValue([order("new", "b1", 10, 500), order("old", "b1", 60, 500), order("x", "b2", 31, 500)]);
    m.userFindMany.mockImplementation(({ where }: { where: { id: { in: string[] } } }) => Promise.resolve(where.id.in.map((id) => consenting(id))));

    const inactive = await resolveOfferAudience("vendor-1", "inactive_buyers", {}, NOW);
    const recent = await resolveOfferAudience("vendor-1", "last_30_days", {}, NOW);

    expect(inactive.recipients).toEqual([{ buyerId: "b2", orderId: "x" }]);
    expect(recent.recipients).toEqual([{ buyerId: "b1", orderId: "new" }]);
    expect(isInactiveBuyer(new Date(NOW.getTime() - 29 * DAY), NOW)).toBe(false);
    expect(isInactiveBuyer(new Date(NOW.getTime() - 31 * DAY), NOW)).toBe(true);
  });

  it("checks buyerIds sent by older app builds the same way, and drops ids that never bought here", async () => {
    m.orderFindMany.mockResolvedValue([order("o1", "b1", 5, 500), order("o2", "b2", 5, 500)]);
    m.userFindMany.mockResolvedValue([consenting("b1", { marketingConsentAt: null })]);

    const result = await resolveOfferAudience("vendor-1", "all_buyers", { buyerIds: ["b1", "stranger"] }, NOW);

    expect(result.segmentTotal).toBe(1);
    expect(result.eligible).toBe(0);
    expect(result.excluded).toEqual({ no_marketing_consent: 1 });
  });

  describe("a buyer's answer for this one store", () => {
    const permission = (userId: string, status: string, orderId: string | null = "paid-order") => ({ id: `perm-${userId}`, userId, status, orderId });
    function buyers(rows: ReturnType<typeof consenting>[], paidOrderIds: string[] = ["paid-order"]) {
      const orders = rows.map((row) => order(`o-${row.id}`, row.id, 5, 500));
      // The permission check asks for its own orders by id; everything else is the store's order history.
      m.orderFindMany.mockImplementation(({ where }: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(where.id ? paidOrderIds.map((id) => ({ id })) : orders));
      m.userFindMany.mockResolvedValue(rows);
    }

    it("a ticked box reaches the buyer by email only, never by in-app message", async () => {
      buyers([consenting("b1", { marketingConsentAt: null })]);
      m.permissionFindMany.mockResolvedValue([permission("b1", "GRANTED")]);
      const result = await resolveOfferAudience("vendor-1", "all_buyers", {}, NOW);
      expect(result).toMatchObject({ eligible: 1, recipients: [], excluded: {} });
      expect(result.emailRecipients).toEqual([{ buyerId: "b1", email: "b1@example.com", permissionId: "perm-b1" }]);
    });

    it("a buyer reachable both ways counts once", async () => {
      buyers([consenting("b1")]);
      m.permissionFindMany.mockResolvedValue([permission("b1", "GRANTED")]);
      const result = await resolveOfferAudience("vendor-1", "all_buyers", {}, NOW);
      expect(result.eligible).toBe(1);
      expect(result.recipients).toHaveLength(1);
      expect(result.emailRecipients).toHaveLength(1);
    });

    it("unsubscribing from the store stops its offers even with Eki marketing on", async () => {
      buyers([consenting("b1")]);
      m.permissionFindMany.mockResolvedValue([permission("b1", "WITHDRAWN")]);
      const result = await resolveOfferAudience("vendor-1", "all_buyers", {}, NOW);
      expect(result).toMatchObject({ eligible: 0, recipients: [], emailRecipients: [], excluded: { no_marketing_consent: 1 } });
    });

    it("a box ticked on an order that was never paid counts for nothing", async () => {
      buyers([consenting("b1", { marketingConsentAt: null })], []);
      m.permissionFindMany.mockResolvedValue([permission("b1", "GRANTED", "unpaid-order")]);
      const result = await resolveOfferAudience("vendor-1", "all_buyers", {}, NOW);
      expect(result).toMatchObject({ eligible: 0, emailRecipients: [] });
    });

    it("the Admin switch stops the emails", async () => {
      buyers([consenting("b1", { marketingConsentAt: null })]);
      m.permissionFindMany.mockResolvedValue([permission("b1", "GRANTED")]);
      m.settingFindUnique.mockResolvedValue(false);
      const result = await resolveOfferAudience("vendor-1", "all_buyers", {}, NOW);
      expect(result).toMatchObject({ eligible: 0, emailRecipients: [] });
    });
  });

  it("only counts paid orders, the same statuses Buyer Insights counts", async () => {
    m.orderFindMany.mockResolvedValue([]);
    m.userFindMany.mockResolvedValue([]);
    await resolveOfferAudience("vendor-1", "all_buyers", {}, NOW);
    const where = (m.orderFindMany.mock.calls[0][0] as { where: { status: { in: string[] } } }).where;
    expect(where.status.in).toEqual(expect.arrayContaining(["PAID", "DELIVERED", "COMPLETED"]));
    expect(where.status.in).not.toContain("PENDING");
    expect(where.status.in).not.toContain("CANCELLED");
  });
});
