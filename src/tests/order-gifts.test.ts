import type { OrderGift } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { emailTemplates } from "../lib/email-templates";
import { renderGiftPage, renderPayerGift, type GiftOrderView, type GiftView } from "../modules/public-stores/gift-page";
import { giftUrl, packingNote, payerGift, readGift, readGiftToken, sellerGift } from "../modules/public-stores/gifts";
import { orderTrackPath } from "../modules/public-stores/order-track-link";

const saved: OrderGift = { id: "gift1", checkoutId: "c1", recipientName: "Ngozi", recipientPhone: "07111 222333", fromName: "Tolu", note: null, createdAt: new Date() };
const order = (over: Partial<GiftOrderView> = {}): GiftOrderView => ({
  id: "o1", kitchen: "Ada's Kitchen", ended: false, done: false, status: "On its way", handover: null, address: "9 Recipient Road", warnings: [],
  lines: [{ name: "Jollof rice", quantity: 2, contains: ["Fish"], mayContain: ["Sesame"], isMeal: true, inside: [] }], ...over,
});
const view = (over: Partial<GiftView> = {}): GiftView => ({ recipientName: "Ngozi", fromName: "Tolu", note: null, orders: [order()], ...over });

describe("what a payer can write on a gift", () => {
  it("is nothing when the order is for themselves", () => {
    expect(readGift(undefined)).toBeNull();
    expect(readGift(null)).toBeNull();
  });
  it("needs both names and keeps the rest optional", () => {
    expect(readGift({ recipientName: " Ngozi ", fromName: "Tolu" })).toEqual({ recipientName: "Ngozi", fromName: "Tolu", recipientPhone: null, note: null });
    expect(() => readGift({ fromName: "Tolu" })).toThrow(/who the gift is for/i);
    expect(() => readGift({ recipientName: "Ngozi" })).toThrow(/who the gift is from/i);
  });
  it("can't carry a web link, because the page is on Eki's own address", () => {
    for (const bad of [{ note: "pay at evil.com" }, { note: "https://evil.example" }, { fromName: "www.evil" }, { recipientName: "win at prize.shop" }]) {
      expect(() => readGift({ recipientName: "Ngozi", fromName: "Tolu", ...bad })).toThrow(/web link/);
    }
  });
});

describe("who sees what", () => {
  it("gives the payer no link until the order is paid", () => {
    expect(payerGift(saved, "PENDING")).toBeNull();
    expect(payerGift(saved, "PAID")?.url).toBe(giftUrl("gift1"));
  });
  it("gives the seller the phone number only while the food is on its way, and never the link", () => {
    expect(sellerGift(saved, "DISPATCHED")?.recipientPhone).toBe("07111 222333");
    for (const status of ["DELIVERED", "COMPLETED", "REFUNDED", "CANCELLED"] as const) expect(sellerGift(saved, status)?.recipientPhone).toBeNull();
    expect(JSON.stringify(sellerGift(saved, "PAID"))).not.toContain("/gift/");
  });
  it("reminds the packer about prices", () => expect(packingNote(saved)).toBe("Gift from Tolu. Don't put a price or receipt in the bag."));
});

describe("the gift link", () => {
  it("opens only its own gift, and a tracking link doesn't work on it", () => {
    const token = giftUrl("gift1").split("/gift/")[1];
    expect(readGiftToken(token)).toBe("gift1");
    expect(readGiftToken(`${token.slice(0, -2)}xx`)).toBeNull();
    expect(readGiftToken(orderTrackPath("gift1").split("/track/")[1])).toBeNull();
  });
});

describe("the recipient's page", () => {
  it("shows the food and allergens as plain words", () => {
    const html = renderGiftPage(view({ note: "<img src=x onerror=alert(1)>" }), "t");
    expect(html).toContain("Contains: Fish");
    expect(html).toContain("May contain: Sesame");
    expect(html).toContain("&lt;img src=x");
    expect(html).not.toContain("<img src=x");
  });
  it("doesn't call a foodstuff free of allergens", () => {
    const line = { name: "Rice", quantity: 1, contains: [], mayContain: [], isMeal: false, inside: ["Beans: may contain gluten"] };
    const html = renderGiftPage(view({ orders: [order({ lines: [line] })] }), "t");
    expect(html).not.toContain("No listed allergens");
    expect(html).toContain("may contain gluten");
  });
  it("warns about unsafe food even after the order is closed, and never mentions a refund", () => {
    const html = renderGiftPage(view({ orders: [order({ ended: true, warnings: ["Throw it away"] })] }), "t");
    expect(html).toContain("Please don't eat this food");
    expect(html).toContain("Throw it away");
    expect(html).not.toMatch(/refund/i);
    expect(html).not.toContain("9 Recipient Road");
  });
});

describe("telling the payer to send it", () => {
  const gift = { recipientName: "Ngozi <b>", fromName: "Tolu", note: null, url: "https://eki.test/gift/abc.def" };
  it("escapes names on the page and in the email", () => {
    const email = emailTemplates.paymentConfirmation({ name: "Tolu", email: "t@example.test", orderNumber: "Eki-1", totalAmount: 100, currency: "GBP", itemCount: 1, storeName: "Ada", gift });
    for (const html of [renderPayerGift(gift), email.html]) {
      expect(html).toContain("Ngozi &lt;b&gt;");
      expect(html).toContain(gift.url);
      expect(html).toMatch(/don't contact them/);
    }
  });
  it("shows nothing on an ordinary order", () => expect(renderPayerGift(null)).toBe(""));
});
