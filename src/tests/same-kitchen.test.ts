import { describe, expect, it } from "vitest";
import type { PublicMenu } from "../modules/home-cook/meal-basket.service";
import { renderSameKitchen } from "../modules/public-stores/same-kitchen";
import type { PublicProduct, PublicStore } from "../modules/public-stores/public-stores.types";

const store = { storeSlug: "mama-t", storeName: "Mama T" } as unknown as PublicStore;
const meal = (id: string, over = {}) => ({ id, title: `Meal ${id}`, images: [], sizes: [{ id: "m" }], fromPriceInCents: 1200, soldOut: false, ...over });
const menuOf = (meals: unknown[], over = {}) => ({ currency: "GBP", paused: false, kitchen: { dateLocale: "en-GB" }, meals, ...over }) as unknown as PublicMenu;
const stuff = (id: string, over = {}) => ({ id, title: `Rice ${id}`, images: [], priceInCents: 925, currency: "GBP", stock: 5, ...over }) as unknown as PublicProduct;

describe("From the same kitchen", () => {
  it("shows nothing when the seller has nothing else", () => {
    expect(renderSameKitchen(store, { menu: menuOf([meal("a")]), foodstuffs: [], except: "a" })).toBe("");
    expect(renderSameKitchen(store, { menu: null, foodstuffs: [], except: "a" })).toBe("");
  });

  it("keeps a place for foodstuffs beside a long menu, and shows four at most", () => {
    const html = renderSameKitchen(store, { menu: menuOf(["a", "b", "c", "d", "e"].map((id) => meal(id))), foodstuffs: [stuff("1"), stuff("2"), stuff("3")], except: "a" });
    expect(html.match(/<li>/g)).toHaveLength(4);
    expect(html).toContain("Rice 1");
    expect(html).toContain("/store/mama-t/product/1");
    expect(html).toContain("/store/mama-t/meal/b");
    expect(html).not.toContain("Meal a");
  });

  it("leaves out what can't be bought and never runs a seller's text", () => {
    const html = renderSameKitchen(store, { menu: menuOf([meal("a", { soldOut: true }), meal("b", { title: "<script>x</script>" })]), foodstuffs: [stuff("1", { stock: 0 })], except: "z" });
    expect(html).not.toContain("Meal a");
    expect(html).not.toContain("Rice 1");
    expect(html).not.toContain("<script>");
    expect(renderSameKitchen(store, { menu: menuOf([meal("a")], { paused: true }), foodstuffs: [], except: "z" })).toBe("");
  });

  it("says From when a meal has more than one size", () => {
    expect(renderSameKitchen(store, { menu: menuOf([meal("a", { sizes: [{ id: "m" }, { id: "l" }] })]), foodstuffs: [], except: "z" })).toContain("From £12.00");
  });
});
