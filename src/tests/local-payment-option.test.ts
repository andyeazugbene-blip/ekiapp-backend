import { beforeEach, describe, expect, it, vi } from "vitest";

const ready = vi.hoisted(() => ({ nomba: true, paystack: false }));
const settle = vi.hoisted(() => vi.fn());
const email = vi.hoisted(() => vi.fn());
const delivery = vi.hoisted(() => vi.fn());
const page = vi.hoisted(() => vi.fn());
vi.mock("../lib/nomba", () => ({ nomba: { isConfigured: () => ready.nomba, createCheckout: page, banks: async () => [{ code: "058", name: "GTBank" }], accountName: async () => "CHIDI ADEYEMI" } }));
vi.mock("../lib/paystack", () => ({ paystack: { isConfigured: () => ready.paystack, initializeTransaction: page } }));
vi.mock("../lib/email", () => ({ sendEmail: email }));
vi.mock("../lib/prisma", () => {
  const prisma = {
    cart: { findUnique: vi.fn() }, orderItem: { aggregate: vi.fn() }, order: { findUnique: vi.fn(), create: vi.fn() },
    escrowProviderConfig: { findFirst: vi.fn(), findMany: vi.fn() }, paystackTransaction: { findUnique: vi.fn() }, user: { findUnique: vi.fn() },
    vendorBankAccount: { findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn(), create: vi.fn() },
    $queryRaw: vi.fn(), $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (work: (tx: typeof prisma) => unknown) => work(prisma));
  return { prisma };
});
vi.mock("../modules/delivery/delivery-charge", () => ({ deliveryCharge: delivery }));
vi.mock("../modules/supply/trade-prices", () => ({ businessBuyer: async () => null, linkShoppingLists: vi.fn(), priceBasket: async (_: string, items: { productId: string; product: { priceInCents: number } }[]) => new Map(items.map((item) => [item.productId, { unitMinor: item.product.priceInCents, atTrade: false }])) }));
vi.mock("../modules/subscriptions/subscription-plan-utils", () => ({ resolveVendorCommission: async () => ({ canReceiveOrders: true, platformFeeBps: 1000 }) }));
vi.mock("../modules/local-payments/local-payment.service", () => ({ settleNombaPayment: settle, closeUnpaidLocalOrder: vi.fn() }));
vi.mock("../shared/utils/shared-count", () => ({ allowance: async () => true }));

import { prisma } from "../lib/prisma";
import { canCheckAccounts, saveNigerianAccount } from "../modules/local-payments/bank-accounts.service";
import { openLocalCountries } from "../modules/local-payments/local-provider";
import { paystackService } from "../modules/paystack/paystack.service";
import { countrySpellings } from "../shared/delivery-eligibility";

const db = vi.mocked(prisma, true);
const item = (over = {}, quantity = 2) => ({ productId: "p1", quantity, product: { id: "p1", title: "Rice", isActive: true, stock: 5, vendorId: "v1", priceInCents: 500_050, currency: "NGN", weightGrams: 1000, costAmount: null, vendor: { country: "Nigeria" }, ...over } });
const basket = (...items: unknown[]) => db.cart.findUnique.mockResolvedValue({ id: "c1", items } as never);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(ready, { nomba: true, paystack: false });
  basket(item());
  db.escrowProviderConfig.findFirst.mockResolvedValue({ provider: "nomba" } as never);
  db.orderItem.aggregate.mockResolvedValue({ _sum: { quantity: null } } as never);
  delivery.mockResolvedValue({ ok: true, zone: { id: "z1" }, feeMinor: 150_000 });
});

describe("what the checkout screen is told", () => {
  it("gives the exact total that will be charged", async () => {
    expect(await paystackService.localOption("b1", "Nigeria")).toEqual({ provider: "nomba", countryCode: "NG", currency: "NGN", subtotal: 1_000_100, delivery: 150_000, total: 1_150_100 });
  });
  it.each([
    ["the country has no local company", () => undefined, "France"],
    ["the store is in the other country", () => undefined, "Ghana"],
    ["it is switched off", () => db.escrowProviderConfig.findFirst.mockResolvedValue(null as never), "Nigeria"],
    ["the keys are missing", () => { ready.nomba = false; }, "Nigeria"],
    ["prices are in another currency", () => basket(item({ currency: "GBP" })), "Nigeria"],
    ["there are two stores", () => basket(item(), { ...item({ vendorId: "v2" }), productId: "p2" }), "Nigeria"],
    ["the store doesn't deliver there", () => delivery.mockResolvedValue({ ok: false, reason: "NO_COVERAGE" }), "Nigeria"],
    ["there isn't enough stock", () => basket(item({ stock: 1 })), "Nigeria"],
  ])("offers nothing when %s", async (_, set, country) => {
    set();
    expect(await paystackService.localOption("b1", country)).toBeNull();
  });
  it("still offers the last ones to the buyer whose own unpaid order holds them", async () => {
    basket(item({ stock: 0 }));
    db.orderItem.aggregate.mockResolvedValue({ _sum: { quantity: 2 } } as never);
    expect(await paystackService.localOption("b1", "Nigeria")).toMatchObject({ total: 1_150_100 });
  });
  it("doesn't hide a real fault as \"not offered\"", async () => {
    db.cart.findUnique.mockRejectedValue(new Error("database down"));
    await expect(paystackService.localOption("b1", "Nigeria")).rejects.toThrow("database down");
  });
});

describe("paying", () => {
  const pay = (expectedTotal?: number) => paystackService.initializeEscrowCheckout("b1", { cartId: "", deliveryAddress: "1 Broad Street", deliveryCountry: "Nigeria", expectedTotal });
  it("never charges a price in pounds as naira", async () => {
    basket(item({ currency: "GBP" }));
    await expect(pay()).rejects.toMatchObject({ code: "PRICE_CURRENCY", statusCode: 409 });
    expect(page).not.toHaveBeenCalled();
  });
  it("makes nothing when the total on screen is no longer right", async () => {
    await expect(pay(1_150_099)).rejects.toMatchObject({ code: "TOTAL_CHANGED", statusCode: 409 });
    expect(page).not.toHaveBeenCalled();
    expect(db.order.create).not.toHaveBeenCalled();
  });
});

describe("asking about a payment", () => {
  const tx = (over = {}) => db.paystackTransaction.findUnique.mockResolvedValue({ orderId: "o1", reference: "r1", provider: "nomba", status: "PENDING", checkoutUrl: "https://pay.test/1", ...over } as never);
  const order = (status: string) => db.order.findUnique.mockResolvedValue({ buyerId: "b1", status } as never);
  it("gives the page back only while it can be paid", async () => {
    tx(); order("PENDING"); settle.mockResolvedValue("open");
    expect(await paystackService.verifyTransaction("r1", "b1")).toEqual({ status: "pending", orderId: "o1", payUrl: "https://pay.test/1" });
    settle.mockResolvedValue("held");
    expect(await paystackService.verifyTransaction("r1", "b1")).toEqual({ status: "pending", orderId: "o1" });
  });
  it("is still waiting, never failed or paid, when Nomba doesn't answer", async () => {
    tx(); order("PENDING"); settle.mockRejectedValue(new Error("Nomba 503"));
    expect(await paystackService.verifyTransaction("r1", "b1")).toEqual({ status: "pending", orderId: "o1", payUrl: "https://pay.test/1" });
  });
  it("says the money is going back when the order had closed", async () => {
    tx({ status: "SUCCESS" }); order("CANCELLED");
    expect((await paystackService.verifyTransaction("r1", "b1")).status).toBe("returned");
    order("PAYMENT_SECURED");
    expect((await paystackService.verifyTransaction("r1", "b1")).status).toBe("success");
  });
  it("answers only the buyer", async () => {
    tx(); order("PENDING");
    await expect(paystackService.verifyTransaction("r1", "b2")).rejects.toMatchObject({ statusCode: 403 });
    expect(settle).not.toHaveBeenCalled();
  });
});

describe("a seller's bank account", () => {
  const save = () => saveNigerianAccount("u1", "v1", { bankCode: "058", accountNumber: "0123456789", accountName: "CHIDI ADEYEMI" });
  it("emails the owner when it changes, with only the last four digits", async () => {
    db.vendorBankAccount.findFirst.mockResolvedValue(null as never);
    db.vendorBankAccount.create.mockResolvedValue({ id: "a1", bankName: "GTBank", accountNumber: "0123456789" } as never);
    db.user.findUnique.mockResolvedValue({ email: "seller@example.test", name: "<b>Chidi" } as never);
    await save();
    const sent = email.mock.calls[0]![0] as { to: string; html: string };
    expect(sent.to).toBe("seller@example.test");
    expect(sent.html).toContain("6789");
    expect(sent.html).not.toMatch(/0123456789|<b>Chidi/);
  });
  it("sends nothing when the same account is saved again, and a failed email doesn't undo the save", async () => {
    const row = { id: "a1", bankName: "GTBank", accountNumber: "0123456789" };
    db.vendorBankAccount.findFirst.mockResolvedValue(row as never);
    db.vendorBankAccount.update.mockResolvedValue(row as never);
    await save();
    expect(email).not.toHaveBeenCalled();
    db.vendorBankAccount.findFirst.mockResolvedValue(null as never);
    db.vendorBankAccount.create.mockResolvedValue(row as never);
    db.user.findUnique.mockRejectedValue(new Error("down"));
    expect(await save()).toEqual(row);
  });
  it("is offered only where the bank can confirm it", async () => {
    expect(await canCheckAccounts("Nigeria")).toBe(true);
    db.escrowProviderConfig.findFirst.mockResolvedValue(null as never);
    expect(await canCheckAccounts("United Kingdom")).toBe(false);
  });
});

describe("Nigeria and Ghana as places to live", () => {
  it("are open only when switched on and the keys are there", async () => {
    db.escrowProviderConfig.findMany.mockResolvedValue([{ countryCode: "NG", provider: "nomba" }, { countryCode: "GH", provider: "paystack" }] as never);
    expect(await openLocalCountries()).toEqual(["NG"]);
    expect(db.escrowProviderConfig.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ enabled: true, payoutSupported: true }) }));
  });
  it("match a delivery area by name or code", () => {
    expect(countrySpellings("ng")).toEqual(["ng", "Nigeria", "NG"]);
    expect(countrySpellings("Ghana")).toEqual(["Ghana", "GH"]);
    expect(countrySpellings("Australia")).toEqual(["Australia", "AU"]);
  });
});
