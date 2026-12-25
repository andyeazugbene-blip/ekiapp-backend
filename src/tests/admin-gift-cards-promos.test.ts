/** Admin gift card totals, where a card's money went, and the store name on promo codes. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({
  prisma: {
    purchasedGiftCard: { groupBy: vi.fn(), findUnique: vi.fn() },
    order: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
    promoCode: { findMany: vi.fn() },
  },
}));

import { prisma } from "../lib/prisma";
import { giftCardsService } from "../modules/gift-cards/gift-cards.service";
import { promosService } from "../modules/promos/promos.service";

const m = vi.mocked(prisma, true) as any;
const at = new Date("2026-12-24T10:00:00Z");

beforeEach(() => vi.resetAllMocks());

describe("adminSummary", () => {
  it("keeps currencies apart, most cards first, and shows 0 where nothing is left to spend", async () => {
    m.purchasedGiftCard.groupBy
      .mockResolvedValueOnce([
        { currency: "EUR", _count: { _all: 1 }, _sum: { amount: 2500 } },
        { currency: "GBP", _count: { _all: 3 }, _sum: { amount: 15000 } },
      ])
      .mockResolvedValueOnce([{ currency: "GBP", _sum: { remainingBalance: 8800 } }]);

    expect(await giftCardsService.adminSummary()).toEqual([
      { currency: "GBP", soldCount: 3, soldMinor: 15000, unspentMinor: 8800 },
      { currency: "EUR", soldCount: 1, soldMinor: 2500, unspentMinor: 0 },
    ]);
  });

  it("counts only paid cards, and only cards that can still be spent as unspent", async () => {
    m.purchasedGiftCard.groupBy.mockResolvedValue([]);
    await giftCardsService.adminSummary();
    const [sold, unspent] = m.purchasedGiftCard.groupBy.mock.calls.map((call: any[]) => call[0].where);
    expect(sold).toEqual({ paidAt: { not: null }, status: { not: "CANCELLED" } });
    expect(unspent).toMatchObject({ paidAt: { not: null }, status: { in: ["ACTIVE", "PAUSED"] } });
    expect(unspent.OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }]);
  });
});

describe("adminGetPurchased", () => {
  const card = {
    id: "card-1", giftCardId: "gift-1", buyerId: "buyer-1", amount: 5000, currency: "GBP", status: "ACTIVE", remainingBalance: 3800, code: "ABCDEFGHJKMNPQRS",
    recipientEmail: null, recipientName: null, message: null, stripePaymentIntentId: null, createdAt: at, updatedAt: at, paidAt: at, expiresAt: at,
    giftCard: { title: "Gift" }, buyer: { id: "buyer-1", name: "Ada", email: "ada@example.test" }, redemptions: [],
  };
  const payment = { id: "pay-1", orderId: "order-1", amountMinor: 1200, refundedMinor: 200, currency: "GBP", status: "SPENT", createdAt: at };

  it("lists the orders the card paid for, by order number", async () => {
    m.purchasedGiftCard.findUnique.mockResolvedValue({ ...card, payments: [payment, { ...payment, id: "pay-2", orderId: "gone" }] });
    m.order.findMany.mockResolvedValue([{ id: "order-1", orderNumber: "EKI-1" }]);

    const result = await giftCardsService.adminGetPurchased("card-1");

    expect(result.payments).toEqual([
      { id: "pay-1", orderId: "order-1", orderNumber: "EKI-1", amountMinor: 1200, refundedMinor: 200, currency: "GBP", status: "SPENT", createdAt: at.toISOString() },
      expect.objectContaining({ id: "pay-2", orderNumber: null }),
    ]);
    expect(JSON.stringify(result)).not.toContain(card.code);
  });

  it("doesn't look for orders when the card was never spent", async () => {
    m.purchasedGiftCard.findUnique.mockResolvedValue({ ...card, payments: [] });
    expect((await giftCardsService.adminGetPurchased("card-1")).payments).toEqual([]);
    expect(m.order.findMany).not.toHaveBeenCalled();
  });
});

describe("listPromoCodes", () => {
  it("asks for the store's name with each code", async () => {
    m.promoCode.findMany.mockResolvedValue([]);
    await promosService.listPromoCodes();
    expect(m.promoCode.findMany.mock.calls[0][0].include).toEqual({ vendor: { select: { storeName: true, storeSlug: true } } });
  });
});
