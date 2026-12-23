/** Web store pages: what visitors, link previews and search engines are shown. */
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ on: true }));
vi.mock("../modules/admin/launch-settings.service", async () => {
  const actual = await vi.importActual<typeof import("../modules/admin/launch-settings.service")>("../modules/admin/launch-settings.service");
  return { ...actual, launchSettingsService: { ...actual.launchSettingsService, isOn: vi.fn(async () => settings.on) } };
});

import app from "../app";
import { appWelcomeService } from "../modules/growth/app-welcome.service";
import { newBuyerOfferService } from "../modules/growth/new-buyer-offer.service";
import { loyaltyService } from "../modules/growth/loyalty.service";
import { prisma } from "../lib/prisma";
import { orderTrackPath } from "../modules/public-stores/order-track-link";
import { publicStoresService } from "../modules/public-stores/public-stores.service";
import { homeCookPageData } from "../modules/public-stores/booking-pages";
import { signId } from "../shared/utils/signed-id";

const store = {
  vendorId: "v1", storeName: "Mama <Chi>", storeSlug: "mama-chi", shareUrl: "https://culinarytales.app/store/mama-chi", description: "Garri & \"egusi\"",
  avatar: null, coverImage: "https://cdn.example/cover.jpg", city: "Leeds", country: "GB", verificationStatus: "PENDING", rating: null, reviewCount: 0,
  totalProducts: 1, deliveryCountries: ["GB"], createdAt: new Date("2026-05-01"),
} as never;
const product = {
  id: "p1", title: "Garri </script><script>alert(1)</script>", description: "White garri", priceInCents: 1250, currency: "gbp",
  images: ["https://cdn.example/garri.jpg"], category: null, stock: 4, weightGrams: 1000, createdAt: new Date("2026-06-01"),
} as never;
const order = {
  id: "order-1", orderNumber: "EKI-1", vendorId: "v1", vendorName: "Mama Chi", vendorSlug: "mama-chi", vendorCity: "Leeds", currency: "GBP",
  subtotal: 12.5, delivery: 5, platformFee: 0, total: 17.5, createdAt: new Date().toISOString(), estimatedDeliveryLabel: "2-4 days",
  items: [{ productId: "p1", name: "Garri", image: null, quantity: 1, price: 12.5, unitLabel: "1kg" }],
  contact: { firstName: "A", lastName: "B", email: "a@example.com", phone: "", addressLine1: "1 Road", city: "Leeds", postcode: "LS1", country: "GB" },
  status: "accepted", source: "backend", backendOrderId: "order-1", backendOrderIds: ["order-1"],
} as never;

// No test may wait for the exchange-rate site; the page then uses its built-in rates.
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(homeCookPageData, "services").mockResolvedValue(null);
  vi.spyOn(appWelcomeService, "offerText").mockResolvedValue(null);
  vi.spyOn(newBuyerOfferService, "publicOffer").mockResolvedValue(null);
  vi.spyOn(prisma.order, "findUnique").mockResolvedValue(null);
  vi.spyOn(prisma.order, "findMany").mockResolvedValue([]);
  vi.spyOn(homeCookPageData, "linkedOrder").mockResolvedValue(null);
  settings.on = true;
  vi.spyOn(publicStoresService, "getStoreBySlug").mockResolvedValue(store);
  vi.spyOn(publicStoresService, "listStoreProducts").mockResolvedValue({ items: [product], nextCursor: null } as never);
  vi.spyOn(publicStoresService, "deliveryCountryNames").mockResolvedValue(["France", "United Kingdom"]);
  vi.spyOn(publicStoresService, "getStoreProductById").mockResolvedValue(product);
  vi.spyOn(publicStoresService, "getMenu").mockResolvedValue(null);
  vi.spyOn(publicStoresService, "getStalls").mockResolvedValue([]);
  vi.spyOn(publicStoresService, "getTogether").mockResolvedValue([]);
  vi.spyOn(publicStoresService, "recordEvent").mockResolvedValue(undefined as never);
});

describe("link previews", () => {
  it("a store link carries its photo and name, and claims no rating or verification", async () => {
    const { text } = await request(app).get("/store/mama-chi").expect(200);
    expect(text).toContain('<meta property="og:image" content="https://cdn.example/cover.jpg" />');
    expect(text).toContain('<meta property="og:title" content="Mama &lt;Chi&gt;" />');
    const data = text.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)?.[1] ?? "";
    expect(JSON.parse(data)).toBeTruthy();
    expect(data).not.toMatch(/rating|verified/i);
  });

  it("a product link carries its photo, name and price", async () => {
    const { text } = await request(app).get("/store/mama-chi/product/p1").expect(200);
    expect(text).toContain('<meta property="og:image" content="https://cdn.example/garri.jpg" />');
    expect(text).toMatch(/og:title" content="[^"]*£12\.50/);
    expect(text).toMatch(/"price":"?12\.50?/);
  });

  it.each(["/store/mama-chi", "/store/mama-chi/product/p1", "/store/mama-chi/cart", "/store/mama-chi/checkout"])("a product name can't run code on %s", async (path) => {
    const { text } = await request(app).get(path).expect(200);
    expect(text).not.toContain("<script>alert(1)");
  });
});

describe("web checkout page", () => {
  it("starts empty, with the seller email box unticked", async () => {
    const { text } = await request(app).get("/store/mama-chi/checkout").expect(200);
    expect(text).not.toMatch(/Amara|Okafor|buyer@eki\.app|14 Broad Street/);
    expect(text).toMatch(/<input type="checkbox" name="sellerEmailOptIn" value="yes" \/>/);
    expect(text).toContain('content="noindex"');
  });
});

describe("the country at checkout", () => {
  it.each([["France", "Europe"], ["GB", "United Kingdom"], ["Canada", "Canada"]])("a store in %s starts on %s", async (country, chosen) => {
    vi.spyOn(publicStoresService, "getStoreBySlug").mockResolvedValue({ ...(store as object), country } as never);
    vi.spyOn(publicStoresService, "deliveryCountryNames").mockResolvedValue(["Canada", "Europe", "United Kingdom", "United States"]);
    const { text } = await request(app).get("/store/mama-chi/checkout").expect(200);
    expect(text).toContain(`<option selected>${chosen}</option>`);
    expect(text.match(/<option selected>/g)).toHaveLength(1);
  });
});

describe("Admin switches", () => {
  it("turning them off removes Follow, the app bar and the email box", async () => {
    settings.on = false;
    const shop = await request(app).get("/store/mama-chi").expect(200);
    expect(shop.text).not.toContain('id="eki-follow"');
    expect(shop.text).not.toContain('id="eki-app-bar"');
    const checkout = await request(app).get("/store/mama-chi/checkout").expect(200);
    expect(checkout.text).not.toContain('name="sellerEmailOptIn"');
  });
});

describe("order tracking", () => {
  it("opens from the private link, and tells search engines and other sites nothing", async () => {
    const find = vi.spyOn(publicStoresService, "getStoreOrderById").mockResolvedValue({ store, order, ended: null });
    const response = await request(app).get(orderTrackPath("order-1")).expect(200);
    expect(find).toHaveBeenCalledWith("order-1");
    expect(response.text).toContain("EKI-1");
    expect(response.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" });
  });

  it("a guessed, changed or borrowed link opens nothing", async () => {
    const find = vi.spyOn(publicStoresService, "getStoreOrderById");
    const good = orderTrackPath("order-1").replace("/track/", "");
    const [, signature] = good.split(".");
    for (const token of ["order-1", "EKI-1", `${Buffer.from("order-2").toString("base64url")}.${signature}`, `${good}x`, signId("store-follow", "order-1")]) {
      await request(app).get(`/track/${token}`).expect(404);
    }
    expect(find).not.toHaveBeenCalled();
  });

  it("the old order-number addresses show no order", async () => {
    for (const path of ["/store/mama-chi/track/EKI-1", "/store/mama-chi/order/EKI-1"]) {
      const response = await request(app).get(path).expect(302);
      expect(response.headers.location).toBe("/find-order");
    }
  });
});

describe("after payment", () => {
  it("a paid order gets its private tracking link", async () => {
    vi.spyOn(publicStoresService, "getStoreOrdersByCheckoutSession").mockResolvedValue({ paid: true, orders: [{ ...(order as object), trackPath: orderTrackPath("order-1") }] } as never);
    const { text } = await request(app).get("/store/mama-chi/confirmed?session_id=cs_1").expect(200);
    expect(text).toContain(orderTrackPath("order-1"));
    expect(text).not.toMatch(/\$5/);
  });

  it.each([true, false])("a second web order mentions stamps only when the seller has a stamp card (%s)", async (open) => {
    vi.spyOn(publicStoresService, "getStoreBySlug").mockResolvedValue({ ...(store as object), storeName: "Cash $& Carry" } as never);
    vi.spyOn(publicStoresService, "getStoreOrdersByCheckoutSession").mockResolvedValue({ paid: true, orders: [{ ...(order as object), trackPath: "/track/x" }] } as never);
    vi.spyOn(prisma.order, "findUnique").mockResolvedValue({ id: "order-1", buyerId: "b1", createdAt: new Date() } as never);
    vi.spyOn(prisma.order, "count").mockResolvedValue(2);
    vi.spyOn(loyaltyService, "isOpen").mockResolvedValue(open);
    const { text } = await request(app).get("/store/mama-chi/confirmed?session_id=cs_1").expect(200);
    expect(text).toContain("ordered twice from Cash $&amp; Carry");
    expect(text.includes("keep your loyalty stamps")).toBe(open);
    expect(text).not.toContain("<!--eki-app-invite-->");
  });

  it("an unpaid one is never called confirmed", async () => {
    vi.spyOn(publicStoresService, "getStoreOrdersByCheckoutSession").mockResolvedValue({ paid: false, orders: [{ ...(order as object), trackPath: "/track/x" }] } as never);
    const { text } = await request(app).get("/store/mama-chi/confirmed?session_id=cs_1").expect(200);
    expect(text).not.toContain("Order confirmed");
    expect(text).not.toContain("/track/x");
  });
});

describe("files for search engines and app links", () => {
  it("robots.txt keeps private pages out and points at the sitemap", async () => {
    const { text } = await request(app).get("/robots.txt").expect(200);
    expect(text).toMatch(/Sitemap: https:\/\/\S+\/sitemap\.xml/);
    expect(text).not.toMatch(/^Disallow: \/$/m);
  });

  it("the sitemap leaves out demo and suspended stores", async () => {
    const find = vi.spyOn(prisma.product, "findMany").mockResolvedValue([] as never);
    vi.spyOn(prisma.meal, "findMany").mockResolvedValue([] as never);
    const seasons = vi.spyOn(prisma.seasonalEvent, "findMany").mockResolvedValue([] as never);
    await request(app).get("/sitemap.xml").expect(200).expect("content-type", /xml/);
    expect(seasons.mock.calls[0][0]).toMatchObject({ where: { status: "PUBLISHED", vendor: { isTest: false, isSuspended: false } } });
    expect(find.mock.calls[0][0]).toMatchObject({ where: { isActive: true, vendor: { isTest: false, isSuspended: false } } });
  });

  it.each([["iPhone", "apps.apple.com"], ["Android", "play.google.com"]])("Get the app sends %s to its own store", async (agent, host) => {
    const response = await request(app).get("/get-app").set("User-Agent", `Mozilla/5.0 (${agent})`).expect(302);
    expect(response.headers.location).toContain(host);
  });
});
