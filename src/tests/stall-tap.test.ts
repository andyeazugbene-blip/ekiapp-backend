/** Tapping a card on the cook's phone: who may, and one payment per sale. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  isOn: vi.fn(), account: vi.fn(), intentCreate: vi.fn(), intentGet: vi.fn(), intentCancel: vi.fn(), expire: vi.fn(),
  orderFind: vi.fn(), orderMany: vi.fn(), checkoutFind: vi.fn(), checkoutUpdate: vi.fn(), transaction: vi.fn(), release: vi.fn(), currency: vi.fn(),
}));
vi.mock("../lib/prisma", () => ({ prisma: { order: { findUnique: m.orderFind, findMany: m.orderMany }, checkout: { findUnique: m.checkoutFind, update: m.checkoutUpdate, updateMany: vi.fn() }, $transaction: m.transaction } }));
vi.mock("../lib/stripe", () => ({
  stripe: { accounts: { retrieve: m.account }, paymentIntents: { create: m.intentCreate, retrieve: m.intentGet, cancel: m.intentCancel }, checkout: { sessions: { expire: m.expire } } },
}));
vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn: m.isOn, get: vi.fn(async () => 0) } }));
vi.mock("../modules/vendors/vendor-markets.service", () => ({ resolveCurrencyForMarket: m.currency }));
vi.mock("../modules/orders/pending-order-stock.service", () => ({ failPendingOrderAndReleaseStock: m.release }));

import type { Kitchen } from "../modules/home-cook/home-cook-setup.service";
import { handedOverAtStall } from "../modules/home-cook/meal-handover";
import { tapCountryFits, tapSecret, whyNoTap } from "../modules/home-cook/stall-tap";
import { cancelUnpaidCheckout } from "../modules/public-stores/unpaid-checkout";

const kitchen = (countryCode: string, currency: string, isTest = false) => ({ profile: { countryCode }, vendor: { id: "v1", currency, isTest } }) as unknown as Kitchen;

beforeEach(() => {
  vi.resetAllMocks();
  m.isOn.mockResolvedValue(true);
  m.account.mockResolvedValue({ country: "GB" });
  m.currency.mockResolvedValue("GBP");
  m.orderMany.mockResolvedValue([{ id: "o1", items: [], payment: { id: "p1" } }]);
  m.transaction.mockImplementation((work: (tx: unknown) => unknown) => work({}));
});

describe("where a card can be tapped", () => {
  const place = { countryCode: "GB", currency: "gbp", localCurrency: "GBP", accountCountry: "GB" };
  it("needs a covered country, Eki's own country and the local currency", () => {
    expect(tapCountryFits(place)).toBe(true);
    expect(tapCountryFits({ ...place, accountCountry: "FR" })).toBe(false);
    expect(tapCountryFits({ ...place, currency: "EUR" })).toBe(false);
    expect(tapCountryFits({ countryCode: "NG", currency: "NGN", localCurrency: "NGN", accountCountry: "NG" })).toBe(false);
  });
  it("says why not, and never asks Stripe while it is switched off or for a demo store", async () => {
    m.isOn.mockResolvedValueOnce(false);
    expect(await whyNoTap(kitchen("GB", "GBP"))).toContain("isn't open yet");
    expect(await whyNoTap(kitchen("GB", "GBP", true))).toContain("demo store");
    expect(m.account).not.toHaveBeenCalled();
    expect(await whyNoTap(kitchen("GB", "GBP"))).toBeNull();
    expect(await whyNoTap(kitchen("FR", "EUR"))).toContain("isn't available in your country");
  });
});

describe("one payment per sale", () => {
  const checkout = { id: "c1", buyerId: "b1", totalAmount: 1200, currency: "GBP", status: "PENDING", stripePaymentIntentId: null as string | null };
  const order = (extra: object = {}) => ({ orderNumber: "EKI-1", vendorId: "v1", checkout: { ...checkout, ...extra } });
  it("starts a card-present payment with a key of its own", async () => {
    m.orderFind.mockResolvedValue(order());
    m.intentCreate.mockResolvedValue({ id: "pi_1", client_secret: "secret" });
    expect(await tapSecret("o1")).toBe("secret");
    expect(m.intentCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 1200, currency: "gbp", payment_method_types: ["card_present"], metadata: expect.objectContaining({ kind: "stall_tap", checkoutId: "c1" }) }), { idempotencyKey: "stall-tap-c1" });
    expect(m.checkoutUpdate).toHaveBeenCalledWith({ where: { id: "c1" }, data: { stripePaymentIntentId: "pi_1" } });
  });
  it("gives the same payment back when asked again, and nothing once it is paid", async () => {
    m.orderFind.mockResolvedValueOnce(order({ stripePaymentIntentId: "pi_1" })).mockResolvedValueOnce(order({ status: "PAID" }));
    m.intentGet.mockResolvedValue({ client_secret: "secret" });
    expect(await tapSecret("o1")).toBe("secret");
    expect(await tapSecret("o1")).toBeNull();
    expect(m.intentCreate).not.toHaveBeenCalled();
  });
});

describe("closing a tap nobody paid", () => {
  const row = { status: "PENDING", stripeSessionId: null, stripePaymentIntentId: "pi_1", metadata: { kind: "stall_tap" } };
  it("closes it at Stripe before the food goes back on sale", async () => {
    m.checkoutFind.mockResolvedValue(row);
    m.intentCancel.mockResolvedValue({});
    expect(await cancelUnpaidCheckout("c1")).toBe(true);
    expect(m.intentCancel.mock.invocationCallOrder[0]).toBeLessThan(m.release.mock.invocationCallOrder[0]);
  });
  it("keeps the order when the card was charged after all", async () => {
    m.checkoutFind.mockResolvedValue(row);
    m.intentCancel.mockRejectedValue(new Error("already succeeded"));
    m.intentGet.mockResolvedValue({ status: "succeeded" });
    expect(await cancelUnpaidCheckout("c1")).toBe(false);
    expect(m.release).not.toHaveBeenCalled();
  });
});

it("a paid tap is handed over at once, with a day to report a problem", () => {
  const now = new Date("2026-12-23T10:00:00Z");
  expect(handedOverAtStall(now)).toEqual({ status: "DELIVERED", deliveredAt: now, earningsDueAt: new Date("2026-12-24T10:00:00Z") });
});
