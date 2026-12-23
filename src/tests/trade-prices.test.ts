/** Trade prices: when one applies, who may be given one, and what stops a payment. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, isOn } = vi.hoisted(() => ({ db: { tradePrice: { findMany: vi.fn() } }, isOn: vi.fn() }));
vi.mock("../lib/prisma", () => ({ prisma: db }));
vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn } }));

import { supplierGroups } from "../modules/home-cook/shopping-lists.service";
import type { Listing } from "../modules/home-cook/recipes.service";
import { ekiDiscountOn } from "../modules/supply/suppliers.service";
import { assertShownTradePrices, basketFor, priceBasket, tradePricesFor, unitPrice } from "../modules/supply/trade-prices";

const trade = (priceMinor: number, minQuantity = 1) => ({ supplierId: "s", priceMinor, minQuantity });
const line = (productId: string, quantity: number, priceInCents = 1000) => ({ productId, quantity, product: { priceInCents } });

beforeEach(() => { isOn.mockResolvedValue(true); db.tradePrice.findMany.mockReset().mockResolvedValue([]); });

describe("the price of one unit", () => {
  it("is the trade price from the smallest order up", () => {
    expect(unitPrice(1000, 4, trade(700, 5))).toEqual({ unitMinor: 1000, atTrade: false });
    expect(unitPrice(1000, 5, trade(700, 5))).toEqual({ unitMinor: 700, atTrade: true });
  });
  it("never costs a cook more than the shop price", () => {
    expect(unitPrice(600, 9, trade(700))).toEqual({ unitMinor: 600, atTrade: false });
    expect(unitPrice(600, 9, undefined)).toEqual({ unitMinor: 600, atTrade: false });
  });
});

describe("who gets a trade price", () => {
  it("asks only for active, saved links of this account's own open kitchen", async () => {
    await tradePricesFor("user-1", ["p", "p"]);
    expect(db.tradePrice.findMany.mock.calls[0][0].where).toEqual({
      productId: { in: ["p"] }, product: { offerType: "FOODSTUFF", isKit: false },
      vendor: { cooksSupplied: { some: { status: "ACTIVE", saved: true, cook: { userId: "user-1", isSuspended: false, closedAt: null, homeCookProfile: { isNot: null } } } } },
    });
  });
  it("gives none while Home Cook is off, or for an empty basket", async () => {
    await tradePricesFor("user-1", []);
    isOn.mockResolvedValue(false);
    expect((await tradePricesFor("user-1", ["p"])).size).toBe(0);
    expect(db.tradePrice.findMany).not.toHaveBeenCalled();
  });
});

describe("the basket", () => {
  beforeEach(() => db.tradePrice.findMany.mockResolvedValue([{ productId: "rice", vendorId: "s", priceMinor: 700, minQuantity: 5 }]));
  it("shows the price that will be charged, and leaves other items alone", async () => {
    const cart = await basketFor("u", { id: "c", items: [line("rice", 5), line("yam", 2, 900)] });
    expect(cart.items[0]).toMatchObject({ product: { priceInCents: 700 }, trade: { shopMinor: 1000, tradeMinor: 700, minQuantity: 5, atTrade: true } });
    expect(cart.items[1]).toEqual(line("yam", 2, 900));
  });
  it("stops the payment when the price shown is not the price now", async () => {
    const now = await priceBasket("u", [line("rice", 5)]);
    expect(() => assertShownTradePrices({ rice: 700 }, now)).not.toThrow();
    expect(() => assertShownTradePrices(undefined, now)).not.toThrow();
    expect(() => assertShownTradePrices({ rice: 650 }, now)).toThrow(/changed/);
  });
});

describe("the business receipt", () => {
  const groups = [{ vendorId: "a", normalizedTotalAmount: 3333 }, { vendorId: "b", normalizedTotalAmount: 3333 }, { vendorId: "c", normalizedTotalAmount: 3334 }];
  it("shares an Eki offer between suppliers, to the penny", () => {
    const share = (id: string, total: number) => ekiDiscountOn({ campaignDiscount: 1001, vendorGroups: groups }, id, total);
    expect(share("a", 3333) + share("b", 3333) + share("c", 3334)).toBe(1001);
  });
  it("takes nothing off without an offer, or for an order it can't place", () => {
    expect(ekiDiscountOn(null, "a", 100)).toBe(0);
    expect(ekiDiscountOn({ campaignDiscount: 0, vendorGroups: groups }, "a", 100)).toBe(0);
    expect(ekiDiscountOn({ campaignDiscount: 50, vendorGroups: groups }, "z", 100)).toBe(0);
  });
  it("uses the order's own currency", () => {
    expect(ekiDiscountOn({ campaignDiscount: 100, vendorGroups: [{ vendorId: "a", normalizedTotalAmount: 1000 }] }, "a", 2000)).toBe(200);
  });
});

describe("reordering from a shopping list", () => {
  const listing = (id: string, supplier: string | null, over = {}): Listing => ({ id, title: id, pack: { base: 1, unit: "kg" }, packMinor: null, available: true, ...(supplier ? { supplier: { id: supplier, name: supplier, shopMinor: 1000, trade: trade(700, 5), stock: 10, sameCurrency: true, ...over } } : {}) });
  const need = (productId: string | null, packs: number | null, short = 1) => ({ name: productId ?? "salt", productId, packs, short });
  it("keeps suppliers apart and leaves out everything else", () => {
    const groups = supplierGroups([need("rice", 5), need("yam", 1), need("own", 3), need(null, 2), need("oil", 0, 0)], [listing("rice", "ada"), listing("yam", "bola"), listing("own", null), listing("oil", "ada")], new Map());
    expect(groups.map((group) => [group.supplierId, group.items.map((item) => [item.productId, item.quantity, item.unitMinor])])).toEqual([["ada", [["rice", 5, 700]]], ["bola", [["yam", 1, 1000]]]]);
  });
  it("asks only for what isn't ordered yet", () => {
    const groups = (ordered: number) => supplierGroups([need("rice", 6)], [listing("rice", "ada")], new Map([["rice", { quantity: ordered }]]))[0];
    expect(groups(4).items[0]).toMatchObject({ quantity: 2, unitMinor: 1000 });
    expect(groups(6)).toMatchObject({ items: [], ordered: 1 });
  });
  it("adds two lines of the same listing up, and never guesses a number without a pack size", () => {
    expect(supplierGroups([need("rice", 2), need("rice", 3)], [listing("rice", "ada")], new Map())[0].items).toHaveLength(1);
    expect(supplierGroups([need("rice", null)], [listing("rice", "ada")], new Map())[0]).toMatchObject({ items: [], choose: ["rice"] });
  });
  it("says when there isn't enough, and shows no price in another currency", () => {
    expect(supplierGroups([need("rice", 11)], [listing("rice", "ada")], new Map())[0].items[0].enough).toBe(false);
    expect(supplierGroups([need("rice", 1)], [listing("rice", "ada", { sameCurrency: false })], new Map())[0].items[0].unitMinor).toBeNull();
  });
});
