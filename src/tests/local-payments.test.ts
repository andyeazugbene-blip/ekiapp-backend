import { beforeEach, describe, expect, it, vi } from "vitest";

const find = vi.hoisted(() => vi.fn());
const secure = vi.hoisted(() => vi.fn());
const flag = vi.hoisted(() => vi.fn());
vi.mock("../lib/nomba", () => ({ nomba: { findPayment: find, isConfigured: () => false } }));
vi.mock("../lib/prisma", () => ({
  prisma: {
    paystackTransaction: { findUnique: vi.fn(), findFirst: vi.fn() }, refund: { count: vi.fn() },
    escrowProviderConfig: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(async (args) => args) },
  },
}));
vi.mock("../modules/paystack/paystack.service", () => ({ paystackService: { handleChargeSuccess: secure } }));
vi.mock("../modules/local-payments/local-anomaly", () => ({ flagPaymentProblem: flag }));

import { prisma } from "../lib/prisma";
import { handleNombaNotice, settleNombaPayment } from "../modules/local-payments/local-payment.service";
import { localMarket } from "../modules/local-payments/local-provider";
import { escrowHealthService } from "../modules/paystack/escrow-health.service";

const db = vi.mocked(prisma, true);
const ours = { id: "1", orderId: "order-1", reference: "ref-1", provider: "nomba", status: "PENDING", amount: 20_000, currency: "NGN", providerOrderId: "nid-1" };
const answer = (over = {}) => ({ state: "paid", transactionId: "t-1", orderReference: "ref-1", orderId: "nid-1", paidKobo: 20_000, feeKobo: 0, currency: "NGN", status: "SUCCESS", ...over });

beforeEach(() => { vi.clearAllMocks(); db.paystackTransaction.findUnique.mockResolvedValue(ours as never); });

describe("settleNombaPayment", () => {
  it.each([["the exact price", {}], ["the price with Nomba's fee on top", { paidKobo: 20_280, feeKobo: 280 }]])("secures the order for %s", async (_, over) => {
    find.mockResolvedValue(answer(over));
    expect(await settleNombaPayment("ref-1")).toBe("paid");
    expect(secure).toHaveBeenCalledWith("ref-1", expect.objectContaining({ amount: 20_000 }), { provider: "nomba", transactionId: "t-1" });
  });
  it.each([["too little", { paidKobo: 19_999 }], ["too much", { paidKobo: 30_000 }], ["another currency", { currency: "USD" }], ["an amount that can't be read", { paidKobo: null }], ["a price reached only by the fee", { paidKobo: 19_800, feeKobo: 200 }]])("holds %s for a person", async (_, over) => {
    find.mockResolvedValue(answer(over));
    expect(await settleNombaPayment("ref-1")).toBe("held");
    expect(secure).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledWith(expect.objectContaining({ kind: "PAYMENT_AMOUNT_MISMATCH", orderId: "order-1" }));
  });
  it("ignores a real payment that was for another order", async () => {
    find.mockResolvedValue(answer({ orderReference: "ref-9", orderId: "nid-9" }));
    expect(await settleNombaPayment("ref-1", "t-1")).toBe("none");
    expect(secure).not.toHaveBeenCalled();
  });
  it("looks at the try that worked when the first card failed", async () => {
    find.mockResolvedValueOnce(answer({ state: "failed" })).mockResolvedValueOnce(answer());
    expect(await settleNombaPayment("ref-1", "t-1")).toBe("paid");
    expect(find).toHaveBeenLastCalledWith({ transactionId: "t-1" });
  });
  it("leaves another company's payment alone", async () => {
    db.paystackTransaction.findUnique.mockResolvedValue({ ...ours, provider: "paystack" } as never);
    expect(await settleNombaPayment("ref-1")).toBe("none");
    expect(find).not.toHaveBeenCalled();
  });
});

describe("handleNombaNotice", () => {
  const notice = (event_type: string) => ({ event_type, data: { transaction: { transactionId: "t-1" }, order: { orderReference: "ref-1" } } });
  it("asks for the notice again when Nomba doesn't confirm it yet", async () => {
    db.paystackTransaction.findFirst.mockResolvedValue(ours as never); find.mockResolvedValue(answer({ state: "open" }));
    await expect(handleNombaNotice(notice("payment_success"))).rejects.toMatchObject({ statusCode: 503 });
  });
  it("never searches with an empty id", async () => {
    await handleNombaNotice({ event_type: "payment_success", data: { order: { orderReference: { not: "x" } } } });
    expect(db.paystackTransaction.findFirst).not.toHaveBeenCalled();
  });
  it("warns about money taken back only when nobody here asked", async () => {
    db.paystackTransaction.findFirst.mockResolvedValue(ours as never);
    db.refund.count.mockResolvedValueOnce(1 as never); await handleNombaNotice(notice("payment_reversal")); expect(flag).not.toHaveBeenCalled();
    db.refund.count.mockResolvedValueOnce(0 as never); await handleNombaNotice(notice("payment_reversal")); expect(flag).toHaveBeenCalledWith(expect.objectContaining({ kind: "PAYMENT_REVERSED" }));
  });
});

describe("switching a company on", () => {
  const row = (provider: string) => db.escrowProviderConfig.findUnique.mockResolvedValue({ id: "c", provider, countryCode: "NG", country: "Nigeria", enabled: false } as never);
  it("refuses Nomba without keys, and payouts until they exist", async () => {
    row("nomba");
    await expect(escrowHealthService.updateProviderConfig("c", { enabled: true })).rejects.toMatchObject({ code: "PROVIDER_NOT_READY" });
    await expect(escrowHealthService.updateProviderConfig("c", { payoutSupported: true })).rejects.toMatchObject({ code: "PAYOUTS_NOT_BUILT" });
    expect(db.escrowProviderConfig.update).not.toHaveBeenCalled();
  });
  it("refuses a second company for the same country", async () => {
    row("paystack"); db.escrowProviderConfig.findFirst.mockResolvedValue({ provider: "nomba" } as never);
    await expect(escrowHealthService.updateProviderConfig("c", { enabled: true })).rejects.toMatchObject({ code: "OTHER_PROVIDER_ON", message: "Turn off Nomba for Nigeria first." });
  });
});

it("knows the two African markets by name or code", () => {
  expect(["Nigeria", " ng ", "GHANA", "gh", "Kenya", "", null].map((c) => localMarket(c)?.currency ?? null)).toEqual(["NGN", "NGN", "GHS", "GHS", null, null, null]);
});
