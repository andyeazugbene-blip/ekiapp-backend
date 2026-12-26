import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state = {
    offers: [] as any[], sub: null as any, plan: { monthlyPriceCents: 0 } as any, defaultPlan: { monthlyPriceCents: 0 } as any,
    stripeSub: null as any, order: [] as string[], failAudit: false, seq: 0,
  };
  const matches = (row: any, where: any): boolean => Object.entries(where).every(([key, want]: [string, any]) => {
    if (key === "OR") return want.some((entry: any) => matches(row, entry));
    if (want && typeof want === "object" && !(want instanceof Date)) {
      if (want.in) return want.in.includes(row[key]);
      if (want.gt) return row[key] && row[key] > want.gt;
      if (want.lte) return row[key] && row[key] <= want.lte;
    }
    return (row[key] ?? null) === want;
  });
  const copy = (row: any) => (row ? { ...row } : null);
  const taken = (target: string) => Object.assign(new Error("taken"), { code: "P2002", meta: { target: [target] } });
  const prisma = {
    vendor: { findUnique: vi.fn(async () => ({ id: "v1", isTest: false })) },
    user: { findMany: vi.fn(async () => [{ id: "admin", name: "Andy" }]) },
    vendorSubscription: { findUnique: vi.fn(async () => state.sub) },
    membershipOffer: {
      findUnique: vi.fn(async ({ where }: any) => copy(state.offers.find((row) => matches(row, where)))),
      findFirst: vi.fn(async ({ where }: any) => copy(state.offers.find((row) => matches(row, where)))),
      findMany: vi.fn(async ({ where }: any) => state.offers.filter((row) => matches(row, where))),
      create: vi.fn(async ({ data }: any) => {
        if (state.offers.some((row) => row.requestKey === data.requestKey)) throw taken("requestKey");
        if (data.openKey && state.offers.some((row) => row.openKey === data.openKey)) throw taken("openKey");
        const row = { id: `o${++state.seq}`, createdAt: new Date(), startsAt: null, endsAt: null, claimBy: null, stripeCouponId: null, stripeSubscriptionId: null, openKey: null, currency: null, months: null, stoppedById: null, ...data };
        state.offers.push(row); return { ...row };
      }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(state.offers.find((row) => row.id === where.id), data)),
      updateMany: vi.fn(async ({ where, data }: any) => { const rows = state.offers.filter((row) => matches(row, where)); rows.forEach((row) => Object.assign(row, data)); return { count: rows.length }; }),
    },
  };
  const stripe = {
    coupons: { create: vi.fn(async (input: any) => { state.order.push("coupon"); return input; }), del: vi.fn(async () => ({})) },
    subscriptions: { retrieve: vi.fn(async () => state.stripeSub), update: vi.fn(async (..._args: any[]) => { state.order.push("stripe"); return {}; }) },
    checkout: { sessions: { expire: vi.fn(async () => ({})), retrieve: vi.fn(async () => ({ status: "expired" })) } },
  };
  return { state, prisma, stripe };
});
vi.mock("../lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("../lib/stripe", () => ({ stripe: h.stripe }));
vi.mock("../shared/utils/audit", () => ({ recordAudit: vi.fn(async () => { if (h.state.failAudit) throw new Error("audit down"); h.state.order.push("audit"); }) }));
vi.mock("../modules/home-cook/buyer-messages", () => ({ tellCook: vi.fn(async () => undefined) }));
vi.mock("../modules/subscriptions/membership-trial.service", () => ({
  tellSellerByEmail: vi.fn(async () => undefined),
  membershipTrialService: { addFreeMonths: vi.fn(async (_id: string, months: number, now: Date) => ({ from: now, endsAt: new Date(now.getTime() + months * 30 * 864e5) })), takeBackTime: vi.fn(async () => null), adminView: vi.fn(async () => ({})) },
}));
vi.mock("../modules/subscriptions/subscriptions.service", () => ({ subscriptionsService: {
  planForVendor: vi.fn(async () => h.state.plan), defaultPlan: vi.fn(async () => h.state.defaultPlan), paidPlan: vi.fn(async () => ({ name: "Growth", monthlyPriceCents: 2000, currency: "GBP" })),
} }));

import { addMonths, couponMonths, offerText, priceWith, startPaidOffer } from "../modules/subscriptions/membership-offer-rules";
import { membershipOffersService as offers, readTerms } from "../modules/subscriptions/membership-offers.service";
import { membershipTrialService } from "../modules/subscriptions/membership-trial.service";
import { tellCook } from "../modules/home-cook/buyer-messages";

const { state, stripe } = h;
let key = 0;
const terms = (input: object) => ({ requestKey: `request-key-${String(++key).padStart(8, "0")}`, ...input });
const give = (input: object) => offers.give("v1", terms(input), "Partner offer", "admin");
const byCard = () => {
  state.sub = { status: "ACTIVE", stripeSubscriptionId: "sub_1", openCheckoutId: null };
  state.plan = { monthlyPriceCents: 2000 };
  state.stripeSub = { id: "sub_1", status: "active", currency: "gbp", cancel_at: null, cancel_at_period_end: false, discounts: [], items: { data: [{ price: { unit_amount: 2000, currency: "gbp" }, current_period_end: Math.floor(Date.now() / 1000) + 10 * 86400 }] } };
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, { offers: [], sub: null, plan: { monthlyPriceCents: 0 }, defaultPlan: { monthlyPriceCents: 0 }, stripeSub: null, order: [], failAudit: false });
  stripe.subscriptions.update.mockImplementation(async () => { state.order.push("stripe"); return {}; });
});

describe("offer rules", () => {
  it("adds calendar months and never skips a short month", () => {
    expect(addMonths(new Date("2027-01-31T10:00:00Z"), 1).toISOString()).toBe("2027-02-28T10:00:00.000Z");
    expect(addMonths(new Date("2026-12-26T10:00:00Z"), 1).toISOString()).toBe("2027-01-26T10:00:00.000Z");
  });
  it("adds the months that pass before the first payment to a coupon", () => {
    const from = new Date("2026-12-26T10:00:00Z");
    expect(couponMonths(3, from, new Date("2027-01-05T10:00:00Z"))).toBe(3);
    expect(couponMonths(3, from, new Date("2027-01-26T10:00:00Z"))).toBe(3);
    expect(couponMonths(3, from, new Date("2027-03-01T10:00:00Z"))).toBe(5);
  });
  it("works out the price and the words", () => {
    expect(priceWith({ kind: "PERCENT", value: 33, months: 1 }, 2000)).toBe(1340);
    expect(priceWith({ kind: "AMOUNT", value: 500, months: 1 }, 2000)).toBe(1500);
    expect(offerText({ kind: "FREE_MONTHS", value: 1, months: null })).toBe("1 free month");
    expect(offerText({ kind: "PERCENT", value: 50, months: 3 })).toBe("50% off for 3 months");
    expect(offerText({ kind: "AMOUNT", value: 500, months: null, currency: "GBP" })).toBe("£5 off every month");
  });
  it.each([
    [{ kind: "FREE_MONTHS", value: 0 }], [{ kind: "FREE_MONTHS", value: 13 }], [{ kind: "FREE_MONTHS", value: 1.5 }], [{ kind: "FREE_MONTHS", value: "1" }],
    [{ kind: "PERCENT", value: 100 }], [{ kind: "PERCENT", value: -5 }], [{ kind: "PERCENT", value: 10, months: 25 }], [{ kind: "AMOUNT", value: 0 }], [{ kind: "OTHER", value: 1 }], [null],
    [{ kind: "PERCENT", value: 10, claimDays: 0 }], [{ kind: "FREE_MONTHS", value: 1, requestKey: "short" }],
  ])("refuses %j", (body) => expect(() => readTerms(body)).toThrow());
});

describe("giving an offer", () => {
  it("starts free months at once for a seller who doesn't pay, with no Stripe call", async () => {
    const view = await give({ kind: "FREE_MONTHS", value: 1 });
    expect(membershipTrialService.addFreeMonths).toHaveBeenCalledWith("v1", 1, expect.any(Date));
    expect(view.offers[0]).toMatchObject({ text: "1 free month", status: "ACTIVE", channel: "FREE_TIME", createdBy: "Andy", canStop: true });
    expect(state.order).toEqual(["audit"]);
  });
  it("gives nothing twice when the same tap arrives again", async () => {
    const body = terms({ kind: "FREE_MONTHS", value: 1 });
    await offers.give("v1", body, "Partner offer", "admin");
    await offers.give("v1", body, "Partner offer", "admin");
    expect(membershipTrialService.addFreeMonths).toHaveBeenCalledTimes(1);
  });
  it("still gives free months when the paid plan is everyone's default", async () => {
    state.plan = state.defaultPlan = { monthlyPriceCents: 2000 };
    expect((await give({ kind: "FREE_MONTHS", value: 1 })).everyoneOnPaid).toBe(true);
    expect(membershipTrialService.addFreeMonths).toHaveBeenCalled();
  });
  it("refuses free months for a seller Eki already gave the plan to", async () => {
    state.plan = { monthlyPriceCents: 2000 };
    await expect(give({ kind: "FREE_MONTHS", value: 1 })).rejects.toMatchObject({ code: "ALREADY_FREE" });
  });
  it("keeps a discount waiting until the seller chooses membership, and allows one at a time", async () => {
    const view = await give({ kind: "PERCENT", value: 50, months: 3 });
    expect(view.offers[0]).toMatchObject({ status: "PENDING", monthlyPrice: "£10" });
    expect(stripe.coupons.create).not.toHaveBeenCalled();
    await expect(give({ kind: "PERCENT", value: 20, months: 1 })).rejects.toMatchObject({ code: "OFFER_OPEN" });
  });
  it("refuses taking off the whole price", async () => {
    await expect(give({ kind: "AMOUNT", value: 2000, months: 1 })).rejects.toThrow(/Take off less/);
  });
  it("puts free months on a card membership and keeps a discount already there", async () => {
    byCard(); state.stripeSub.discounts = [{ id: "di_old", coupon: { id: "reward" } }];
    const view = await give({ kind: "FREE_MONTHS", value: 2 });
    expect(stripe.coupons.create).toHaveBeenCalledWith(expect.objectContaining({ percent_off: 100, duration: "repeating", duration_in_months: 2 }));
    expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", { discounts: [{ discount: "di_old" }, { coupon: expect.stringMatching(/^eki_o\d+_2$/) }], proration_behavior: "none" });
    expect(state.order).toEqual(["audit", "coupon", "stripe"]);
    expect(view.offers[0].status).toBe("ACTIVE");
  });
  it("changes nothing when the record of who did it can't be written", async () => {
    byCard(); state.failAudit = true;
    await expect(give({ kind: "PERCENT", value: 10, months: 1 })).rejects.toMatchObject({ code: "OFFER_NOT_APPLIED" });
    expect(stripe.coupons.create).not.toHaveBeenCalled();
    expect(state.offers[0]).toMatchObject({ status: "FAILED", openKey: null });
  });
  it("leaves an offer to be checked when Stripe fails and can't be asked again", async () => {
    byCard(); const live = state.stripeSub;
    stripe.subscriptions.retrieve.mockResolvedValueOnce(live).mockRejectedValueOnce(new Error("down"));
    stripe.subscriptions.update.mockRejectedValueOnce(new Error("timeout"));
    await expect(give({ kind: "PERCENT", value: 10, months: 1 })).rejects.toMatchObject({ code: "OFFER_NOT_APPLIED" });
    expect(state.offers[0]).toMatchObject({ status: "UNSURE", openKey: "v1" });
  });
  it.each([["past_due", "PAYMENT_FAILED"], ["active", "MEMBERSHIP_ENDING"]])("refuses a card membership that is %s (%s)", async (status, code) => {
    byCard(); state.stripeSub.status = status; state.stripeSub.cancel_at_period_end = status === "active";
    await expect(give({ kind: "PERCENT", value: 10, months: 1 })).rejects.toMatchObject({ code });
  });
  it("counts as given even when the seller can't be told", async () => {
    vi.mocked(tellCook).mockRejectedValueOnce(new Error("push down"));
    expect((await give({ kind: "FREE_MONTHS", value: 1 })).offers[0].status).toBe("ACTIVE");
  });
});

describe("stopping an offer", () => {
  const stop = (id: string) => offers.stop("v1", id, "Mistake", "admin");
  it("closes the open payment page with a waiting discount", async () => {
    await give({ kind: "PERCENT", value: 50, months: 3 });
    state.sub = { status: "ACTIVE", stripeSubscriptionId: null, openCheckoutId: "cs_1" };
    expect((await stop(state.offers[0].id)).offers[0]).toMatchObject({ status: "STOPPED", stopReason: "Mistake", canStop: false });
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_1");
  });
  it("takes it off the card when the seller paid at the same moment", async () => {
    await give({ kind: "PERCENT", value: 50, months: 3 });
    const row = state.offers[0];
    h.prisma.membershipOffer.updateMany.mockImplementationOnce(async () => { Object.assign(row, { status: "ACTIVE", stripeSubscriptionId: "sub_1" }); return { count: 0 }; });
    byCard(); state.stripeSub.discounts = [{ id: "di_1", coupon: { id: `eki_${row.id}_3` } }];
    await stop(row.id);
    expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", { discounts: "", proration_behavior: "none" });
    expect(row.status).toBe("STOPPED");
  });
  it("stays on when Stripe doesn't answer", async () => {
    byCard(); await give({ kind: "PERCENT", value: 10, months: null });
    stripe.subscriptions.retrieve.mockRejectedValueOnce(new Error("down"));
    await expect(stop(state.offers[0].id)).rejects.toMatchObject({ code: "OFFER_NOT_STOPPED" });
    expect(state.offers[0].status).toBe("ACTIVE");
  });
  it("takes free months back once, however often it is tapped", async () => {
    await give({ kind: "FREE_MONTHS", value: 1 });
    await Promise.all([stop(state.offers[0].id), stop(state.offers[0].id)]);
    expect(membershipTrialService.takeBackTime).toHaveBeenCalledTimes(1);
  });
  it("doesn't start a discount that was stopped while the seller was paying", async () => {
    await give({ kind: "PERCENT", value: 50, months: 3 }); const id = state.offers[0].id;
    await stop(id);
    expect(await startPaidOffer(h.prisma as never, { membershipOfferId: id, membershipOfferMonths: "3" }, "v1", "sub_1", new Date())).toBe(false);
  });
});
