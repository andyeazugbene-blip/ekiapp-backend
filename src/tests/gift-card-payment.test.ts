import { describe, expect, it } from "vitest";

import { splitRefund, splitWithGiftCard } from "../modules/gift-cards/gift-card-payment";

describe("splitting a payment between a gift card and a bank card", () => {
  it("covers everything it can", () => {
    expect(splitWithGiftCard({ total: 3000, eligible: 3000, balance: 5000 })).toEqual({ gift: 3000, card: 0 });
    expect(splitWithGiftCard({ total: 3000, eligible: 3000, balance: 2000 })).toEqual({ gift: 2000, card: 1000 });
  });
  it("only pays for the meals in a mixed basket", () => {
    expect(splitWithGiftCard({ total: 5000, eligible: 3000, balance: 9000 })).toEqual({ gift: 3000, card: 2000 });
  });
  it("never leaves less than a bank card can be charged", () => {
    expect(splitWithGiftCard({ total: 3000, eligible: 3000, balance: 2980 })).toEqual({ gift: 2950, card: 50 });
    expect(splitWithGiftCard({ total: 40, eligible: 40, balance: 10 })).toEqual({ gift: 0, card: 40 });
    expect(splitWithGiftCard({ total: 40, eligible: 40, balance: 40 })).toEqual({ gift: 40, card: 0 });
  });
});

describe("splitting a refund", () => {
  const order = { orderTotal: 3000, giftPaid: 2000 };
  it("gives the bank card back what it paid, then the gift card", () => {
    expect(splitRefund({ ...order, amount: 3000, giftRefunded: 0, cardRefunded: 0 })).toEqual({ card: 1000, gift: 2000 });
    expect(splitRefund({ ...order, amount: 400, giftRefunded: 0, cardRefunded: 0 })).toEqual({ card: 400, gift: 0 });
    expect(splitRefund({ ...order, amount: 1500, giftRefunded: 0, cardRefunded: 400 })).toEqual({ card: 600, gift: 900 });
  });
  it("never gives back more than was paid", () => {
    expect(splitRefund({ ...order, amount: 9000, giftRefunded: 500, cardRefunded: 1000 })).toEqual({ card: 0, gift: 1500 });
    expect(splitRefund({ orderTotal: 3000, giftPaid: 3000, amount: 3000, giftRefunded: 0, cardRefunded: 0 })).toEqual({ card: 0, gift: 3000 });
  });
});
