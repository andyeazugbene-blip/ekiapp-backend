import { describe, expect, it } from "vitest";

import { earningOf, readStatementToken } from "../modules/vendors/vendor-earnings.service";

type Entry = { type: "PAYMENT_PENDING_CREDIT" | "PENDING_TO_AVAILABLE" | "ADJUSTMENT_DEBIT" | "ADJUSTMENT_CREDIT" | "PAYOUT_DEBIT"; amount: number; currency: string };
const entry = (type: Entry["type"], amount: number): Entry => ({ type, amount, currency: "GBP" });

describe("what an order earned", () => {
  it("is pending until it is released", () => {
    expect(earningOf({ status: "PAID", walletTransactions: [entry("PAYMENT_PENDING_CREDIT", 4040)] })).toEqual({ earnedInCents: 4040, state: "PENDING" });
    expect(earningOf({ status: "COMPLETED", walletTransactions: [entry("PAYMENT_PENDING_CREDIT", 4040), entry("PENDING_TO_AVAILABLE", 4040)] })).toEqual({ earnedInCents: 4040, state: "RELEASED" });
  });

  it("takes part refunds off, and is nothing after a full refund", () => {
    expect(earningOf({ status: "CANCELLED", walletTransactions: [entry("PAYMENT_PENDING_CREDIT", 9500), entry("ADJUSTMENT_DEBIT", -4750), entry("PENDING_TO_AVAILABLE", 4750)] })).toEqual({ earnedInCents: 4750, state: "RELEASED" });
    expect(earningOf({ status: "REFUNDED", walletTransactions: [entry("PAYMENT_PENDING_CREDIT", 9500), entry("ADJUSTMENT_DEBIT", -9500)] })).toEqual({ earnedInCents: 0, state: "REFUNDED" });
  });

  it("is on hold while a problem is open", () => {
    expect(earningOf({ status: "DISPUTED", walletTransactions: [entry("PAYMENT_PENDING_CREDIT", 9500)] }).state).toBe("ON_HOLD");
  });
});

it("a made-up statement link opens nothing", () => expect(readStatementToken("abc.def")).toBeNull());
