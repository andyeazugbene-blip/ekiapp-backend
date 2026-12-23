/** A wallet holds one currency. Money of another currency is converted, never added number for number. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ wallet: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() }, user: { findUnique: vi.fn() } }));
vi.mock("../lib/prisma", () => ({ prisma: { buyerWallet: m.wallet, user: m.user } }));
vi.mock("../lib/stripe", () => ({ stripe: {} }));
vi.mock("../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { buyerWalletService } from "../modules/buyer-wallet/buyer-wallet.service";
import { creditWallet } from "../modules/buyer-wallet/wallet-credit";

const tx = (wallet: { currency: string; balance: number }) => ({ buyerWallet: { upsert: vi.fn(async () => ({ id: "w", ...wallet })), update: vi.fn(async () => ({})) }, buyerWalletTransaction: { create: vi.fn(async () => ({})) } });
const bonus = { buyerId: "b", amount: 500, currency: "GBP", type: "REFERRAL_BONUS" as const, description: "Bonus" };

describe("creditWallet", () => {
  it("adds money of the same currency as it is", async () => {
    const t = tx({ currency: "GBP", balance: 100 }); await creditWallet(t as never, bonus);
    expect(t.buyerWallet.update).toHaveBeenCalledWith({ where: { id: "w" }, data: { balance: { increment: 500 } } });
  });
  it("converts into a wallet that already holds another currency", async () => {
    const t = tx({ currency: "usd", balance: 100 }); await creditWallet(t as never, bonus);
    expect(t.buyerWallet.update).toHaveBeenCalledWith({ where: { id: "w" }, data: { balance: { increment: 640 } } });
    expect(t.buyerWalletTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ amount: 640, currency: "usd" }) });
  });
  it("turns an empty wallet to the currency coming in", async () => {
    const t = tx({ currency: "usd", balance: 0 }); await creditWallet(t as never, bonus);
    expect(t.buyerWallet.update).toHaveBeenCalledWith({ where: { id: "w" }, data: { balance: { increment: 500 }, currency: "gbp" } });
  });
});

describe("a buyer's wallet opens in their own money", () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([["United Kingdom", "gbp"], ["Canada", "cad"], ["Ireland", "eur"], ["Nigeria", "ngn"]])("%s opens in %s", async (country, currency) => {
    m.wallet.findUnique.mockResolvedValue(null); m.user.findUnique.mockResolvedValue({ country }); m.wallet.create.mockResolvedValue({});
    await buyerWalletService.getWallet("b"); expect(m.wallet.create).toHaveBeenCalledWith({ data: { buyerId: "b", currency } });
  });
  it("leaves an empty wallet alone when the buyer's country is unknown", async () => {
    m.user.findUnique.mockResolvedValue({ country: null }); m.wallet.findUnique.mockResolvedValue({ id: "w", currency: "cad", balance: 0 });
    expect((await buyerWalletService.getWallet("b")).currency).toBe("cad"); expect(m.wallet.updateMany).not.toHaveBeenCalled();
  });
  it("moves an old empty wallet, and leaves one with money alone", async () => {
    m.user.findUnique.mockResolvedValue({ country: "United Kingdom" }); m.wallet.updateMany.mockResolvedValue({ count: 1 });
    m.wallet.findUnique.mockResolvedValue({ id: "w", currency: "usd", balance: 0 }); expect((await buyerWalletService.getWallet("b")).currency).toBe("gbp");
    m.wallet.updateMany.mockClear(); m.wallet.findUnique.mockResolvedValue({ id: "w", currency: "usd", balance: 5 });
    expect((await buyerWalletService.getWallet("b")).currency).toBe("usd"); expect(m.wallet.updateMany).not.toHaveBeenCalled();
  });
});
