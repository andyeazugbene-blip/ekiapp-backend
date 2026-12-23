/** The meals side of a web store: what a buyer sees, chooses and is told. */
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../modules/admin/launch-settings.service", async () => {
  const actual = await vi.importActual<typeof import("../modules/admin/launch-settings.service")>("../modules/admin/launch-settings.service");
  return { ...actual, launchSettingsService: { ...actual.launchSettingsService, isOn: vi.fn(async () => true) } };
});

import app from "../app";
import { prisma } from "../lib/prisma";
import { appWelcomeService } from "../modules/growth/app-welcome.service";
import { newBuyerOfferService } from "../modules/growth/new-buyer-offer.service";
import type { PublicMenu } from "../modules/home-cook/meal-basket.service";
import { publicStoresService } from "../modules/public-stores/public-stores.service";
import { homeCookPageData } from "../modules/public-stores/booking-pages";

const NASTY = `Jollof </script><img src=x onerror=alert(1)>`;
const store = {
  vendorId: "v1", storeName: "Ada's Kitchen", storeSlug: "ada", shareUrl: "https://culinarytales.app/store/ada", description: null, avatar: null, coverImage: null,
  city: "Leeds", country: "GB", verificationStatus: "PENDING", rating: null, reviewCount: 0, totalProducts: 0, deliveryCountries: [], createdAt: new Date("2026-05-01"),
};
const product = { id: "p1", vendorId: "v1", title: "Garri", description: null, priceInCents: 1250, currency: "GBP", images: [], category: null, stock: 4, weightGrams: 1000, createdAt: new Date("2026-06-01") };
const menu = {
  paused: false, currency: "GBP",
  kitchen: { name: "Ada's Kitchen", cuisines: ["Nigerian"], cookingStyle: null, serviceArea: "Leeds", businessAddress: "1 Market Row", timeZone: "Europe/London", dateLocale: "en-GB", words: { collection: "Collection", postcode: "Postcode" }, tax: {}, prepacked: false, registered: false, ratingUrl: null },
  collection: { area: "Headingley" }, delivery: { areas: [{ name: "Leeds", feeInCents: 300, minOrderInCents: 0, weekdays: [5, 6], orderByTime: "12:00" }] },
  meals: [{
    id: "m1", createdAt: new Date("2026-07-01"), title: NASTY, description: null, images: [], fromPriceInCents: 900,
    sizes: [{ id: "s1", label: "Regular", priceInCents: 900, portions: 1, available: true }, { id: "s2", label: "Family", priceInCents: 2500, portions: 4, available: true }],
    groups: [{ id: "g1", name: "Protein", min: 1, max: 1, options: [{ id: "o1", label: "Chicken", priceInCents: 200, priceBySize: {}, allergens: [], notWith: [], available: true }] }],
    allergens: ["Celery"], mayContain: ["Nuts"], ingredients: null, dietary: ["HALAL"], careNote: null, prepacked: false, storage: null, useBy: null, madeToOrder: true, readyMade: false, stock: null, soldOut: false,
  }],
  cookingDays: [], orderDates: [{ date: "2027-01-08", windows: [{ from: "16:00", to: "18:00", maxOrders: null }] }], readyDates: [], boxes: [],
} as unknown as PublicMenu;
const placed = (id: string, when: string) => ({
  id, orderNumber: `EKI-${id}`, vendorName: "Ada's Kitchen", vendorSlug: "ada", currency: "GBP", items: [], contact: {}, status: "placed", trackPath: `/track/${id}`,
  handover: { kind: "COLLECTION", label: "Collection", when, address: "1 Market Row, Leeds", note: "Blue door", cookingDay: null },
});

// No test may wait for the exchange-rate site; the page then uses its built-in rates.
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(homeCookPageData, "services").mockResolvedValue(null);
  vi.spyOn(appWelcomeService, "offerText").mockResolvedValue(null);
  vi.spyOn(newBuyerOfferService, "publicOffer").mockResolvedValue(null);
  vi.spyOn(prisma.order, "findUnique").mockResolvedValue(null);
  vi.spyOn(prisma.kit, "findFirst").mockResolvedValue(null);
  vi.spyOn(prisma.review, "findMany").mockResolvedValue([]);
  vi.spyOn(prisma.review, "count").mockResolvedValue(0);
  vi.spyOn(prisma.review, "aggregate").mockResolvedValue({ _avg: { rating: null } } as never);
  vi.spyOn(homeCookPageData, "linkedOrder").mockResolvedValue(null);
  vi.spyOn(publicStoresService, "getStoreBySlug").mockResolvedValue(store as never);
  vi.spyOn(publicStoresService, "listStoreProducts").mockResolvedValue({ items: [], nextCursor: null } as never);
  vi.spyOn(publicStoresService, "deliveryCountryNames").mockResolvedValue(["United Kingdom"]);
  vi.spyOn(publicStoresService, "getMenu").mockResolvedValue(menu);
  vi.spyOn(publicStoresService, "getStalls").mockResolvedValue([]);
  vi.spyOn(publicStoresService, "getTogether").mockResolvedValue([]);
  vi.spyOn(publicStoresService, "recordEvent").mockResolvedValue(undefined as never);
});
const page = async (path: string, status = 200) => (await request(app).get(path).expect(status)).text;

describe("a store with a kitchen", () => {
  it("a cook who sells no foodstuffs shows only the menu", async () => {
    const text = await page("/store/ada");
    expect(text).toContain("Choose your meal");
    expect(text).toContain("/store/ada/meal/m1");
    expect(text).not.toContain('id="store-search"');
    expect(text).not.toContain('role="tablist"');
  });

  it("tabs appear only when both can be bought", async () => {
    vi.spyOn(publicStoresService, "listStoreProducts").mockResolvedValue({ items: [product], nextCursor: null } as never);
    expect(await page("/store/ada")).toContain('role="tablist"');
    vi.spyOn(publicStoresService, "getMenu").mockResolvedValue(null);
    const foodstuffs = await page("/store/ada");
    expect(foodstuffs).not.toContain('role="tablist"');
    expect(foodstuffs).not.toContain("Choose your meal");
  });

  it("claims no check, rating or city that isn't on record", async () => {
    const text = await page("/store/ada");
    expect(text).not.toMatch(/Verified Vendor|4\.9|Birmingham/);
    vi.spyOn(publicStoresService, "getStoreBySlug").mockResolvedValue({ ...store, verificationStatus: "VERIFIED", rating: 4.5, reviewCount: 2 } as never);
    const verified = await page("/store/ada");
    expect(verified).toContain("Verified Vendor");
    expect(verified).toContain("4.5 ★ (2 reviews)");
  });

  it("a cook with no menu still shows the next market stall, safely", async () => {
    vi.spyOn(publicStoresService, "getMenu").mockResolvedValue(null);
    vi.spyOn(publicStoresService, "getStalls").mockResolvedValue([{ id: "stall1", name: "<script>x</script> Market", area: "Peckham", date: "2026-07-11", from: "11:00", to: "16:00", phase: "PREORDER", dateLocale: "en-GB" }]);
    const html = await page("/store/ada");
    expect(html).toContain('href="/stall/stall1"');
    expect(html).toContain("Pre-order and skip the queue");
    expect(html).not.toContain("<script>x</script>");
  });

  it("a paused kitchen says so and offers no prices to order", async () => {
    vi.spyOn(publicStoresService, "getMenu").mockResolvedValue({ ...menu, paused: true });
    expect(await page("/store/ada")).toContain("isn't taking orders right now");
    expect(await page("/store/ada/meal/m1")).not.toContain("Add to order");
  });
});

describe("a meal page", () => {
  it("shows choices, allergens and one button", async () => {
    const text = await page("/store/ada/meal/m1");
    for (const words of ["Choose your size", "Choose your protein", "Contains Celery", "May contain Nuts", "When do you want it?", "Add to order"]) expect(text).toContain(words);
  });

  it("a meal that isn't on the menu is not found", async () => {
    await page("/store/ada/meal/other", 404);
    vi.spyOn(publicStoresService, "getMenu").mockResolvedValue(null);
    await page("/store/ada/meal/m1", 404);
  });

  it.each(["/store/ada", "/store/ada/meal/m1", "/store/ada/cart", "/store/ada/checkout"])("a meal name can't run code on %s", async (path) => {
    const text = await page(path);
    expect(text).not.toContain("<img src=x");
    expect(text).not.toContain("Jollof </script>");
  });

  it("offers the ingredient kit, whose name can't run code", async () => {
    expect(await page("/store/ada/meal/m1")).not.toContain("Prefer to cook it?");
    vi.spyOn(prisma.kit, "findFirst").mockResolvedValue({ serves: 4, product: { id: "k1", title: "Kit </script><img src=x>", priceInCents: 950, stock: 3 } } as never);
    const text = await page("/store/ada/meal/m1");
    expect(text).toContain("Prefer to cook it?");
    expect(text).toContain("serves 4");
    expect(text).not.toContain("<img src=x");
    expect(text).not.toContain("Kit </script>");
  });

  it("still opens when the kit can't be read", async () => {
    vi.spyOn(prisma.kit, "findFirst").mockRejectedValue(new Error("no database"));
    expect(await page("/store/ada/meal/m1")).toContain("Add to order");
  });

  it("the collection address stays private until someone has paid", async () => {
    for (const path of ["/store/ada", "/store/ada/meal/m1", "/store/ada/checkout"]) expect(await page(path)).not.toContain("Blue door");
  });
});

it("after payment every order is listed with its own link and collection details", async () => {
  vi.spyOn(publicStoresService, "getStoreOrdersByCheckoutSession").mockResolvedValue({ paid: true, orders: [placed("a", "Fri 8 Jan, 16:00 to 18:00"), placed("b", "Sat 9 Jan, 12:00 to 13:00")] } as never);
  vi.spyOn(prisma.order, "findMany").mockResolvedValue([]);
  vi.spyOn(prisma.orderGift, "findFirst").mockResolvedValue(null);
  const text = await page("/store/ada/confirmed?session_id=cs_1");
  for (const words of ["/track/a", "/track/b", "Fri 8 Jan, 16:00 to 18:00", "Sat 9 Jan, 12:00 to 13:00", "1 Market Row, Leeds", "Blue door"]) expect(text).toContain(words);
});
