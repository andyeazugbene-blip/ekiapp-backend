import { describe, expect, it } from "vitest";

import { inChargedCurrency, paidFor } from "../modules/orders/order-paid";

describe("what a buyer really paid for an order", () => {
  it("is the whole price when nothing else helped", () => {
    expect(paidFor(null, { vendorId: "a", totalAmount: 1500 })).toEqual({ paidMinor: 1500, walletMinor: 0, ekiDiscountMinor: 0, charged: { card: 1500, wallet: 0 } });
    expect(paidFor({ vendorGroups: [{ vendorId: "b", normalizedTotalAmount: 900 }] }, { vendorId: "a", totalAmount: 1500, normalizedTotalAmount: 1280 }).charged.card).toBe(1280);
  });

  it("leaves out Eki's own discount and splits the rest between card and wallet", () => {
    // £168.47 order, 10% offer, £78.98 from the wallet: the card was charged £72.64.
    const paid = paidFor({ campaignDiscount: 1685, walletDeduction: 7898, vendorGroups: [{ vendorId: "a", normalizedTotalAmount: 16847 }] }, { vendorId: "a", totalAmount: 16847 });
    expect(paid).toEqual({ paidMinor: 15162, walletMinor: 7898, ekiDiscountMinor: 1685, charged: { card: 7264, wallet: 7898 } });
  });

  it("shares a payment between sellers without losing or making a penny", () => {
    const sizes = [333, 1001, 7777, 1], metadata = { campaignDiscount: 911, walletDeduction: 2503, vendorGroups: sizes.map((normalizedTotalAmount, i) => ({ vendorId: String(i), normalizedTotalAmount })) };
    const parts = sizes.map((totalAmount, i) => paidFor(metadata, { vendorId: String(i), totalAmount }));
    const all = 333 + 1001 + 7777 + 1;
    expect(parts.reduce((sum, part) => sum + part.ekiDiscountMinor, 0)).toBe(911);
    expect(parts.reduce((sum, part) => sum + part.charged.wallet, 0)).toBe(2503);
    expect(parts.reduce((sum, part) => sum + part.charged.card, 0)).toBe(all - 911 - 2503);
    expect(parts.every((part) => part.charged.card >= 0 && part.charged.wallet >= 0)).toBe(true);
  });

  it("part refunds in another currency add up to exactly what was charged", () => {
    const part = { minor: 12562, charged: 10737 };
    let before = 0, sent = 0;
    for (const amount of [4187, 6281, 1, 12562 - 4187 - 6281 - 1]) { sent += inChargedCurrency(amount, before, part); before += amount; }
    expect(sent).toBe(10737);
    expect(inChargedCurrency(500, 0, { minor: 0, charged: 0 })).toBe(0);
  });
});
