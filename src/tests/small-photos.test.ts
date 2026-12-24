/** Buyers download small copies of photos, and still see the original when a copy can't be made. */
import { readFileSync } from "fs";
import { join } from "path";
import { runInNewContext } from "vm";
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
import { homeCookPageData } from "../modules/public-stores/booking-pages";
import { publicStoresService } from "../modules/public-stores/public-stores.service";
import { PHOTO_QUALITY, PHOTO_WIDTH, photoSrc, SMALL_PHOTO_JS, smallPhoto, USE_ORIGINAL } from "../modules/public-stores/small-photo";

const HOST = "https://pub-29ae2f4344894a4bb136efd5be978924.r2.dev";
const PHOTO = `${HOST}/product/u1/1796259881115-02150a5bf282926c.PNG`;
const small = (url: string, width: number) => `/_vercel/image?url=${encodeURIComponent(url)}&w=${width}&q=75`;
const inHtml = (url: string) => url.replace(/&/g, "&amp;");

const LEFT_ALONE = [
  `${HOST}/message/u1/a.png`, `${HOST}/verification/u1/a.png`, `${HOST}/dispute_evidence/u1/a.png`, `${HOST}/delivery_proof/u1/a.png`,
  `${PHOTO}?v=1`, "https://example.com/product/u1/a.png", `${HOST}.evil.com/product/a.png`, `http://${HOST.slice(8)}/product/a.png`, "/product/a.png", "", "javascript:alert(1)",
];

describe("the link to a small photo", () => {
  it("is made for Eki's own public photos", () => {
    expect(smallPhoto(PHOTO, "list")).toBe(small(PHOTO, 480));
    expect(smallPhoto(PHOTO, "full")).toBe(small(PHOTO, 1080));
    for (const path of ["avatar/u1/a.jpg", "cover/u1/a.webp", "review/u1/o1-a.jpg", "seed-egusi.png"]) expect(smallPhoto(`${HOST}/${path}`, "list")).toBe(small(`${HOST}/${path}`, 480));
  });

  it("is not made for private files or other sites", () => {
    for (const url of LEFT_ALONE) expect(smallPhoto(url, "list")).toBe(url);
  });

  it("falls back to the original once, and can't break out of the tag", () => {
    expect(photoSrc(PHOTO, "list")).toBe(`src="${inHtml(small(PHOTO, 480))}" data-full="${PHOTO}" onerror="${USE_ORIGINAL}"`);
    expect(photoSrc(`https://example.com/a.png" onload="alert(1)`, "list")).not.toContain(`" onload="`);
    expect(photoSrc(`${HOST}/product/a" onload="alert(1)`, "list")).not.toContain(`" onload="`);
    const img = { src: small(PHOTO, 480), dataset: { full: PHOTO }, onerror: () => undefined as unknown };
    runInNewContext(`(function(){ ${USE_ORIGINAL} }).call(img)`, { img });
    expect(img.src).toBe(PHOTO);
    expect(img.onerror).toBeNull();
  });

  it("is the same in the browser as on the server", () => {
    const inBrowser = runInNewContext(`${SMALL_PHOTO_JS}; smallPhoto`, { encodeURIComponent }) as (url: string, width?: number) => string;
    for (const url of [PHOTO, `${HOST}/seed-egusi.png`, ...LEFT_ALONE]) {
      expect(inBrowser(url)).toBe(smallPhoto(url, "list"));
      expect(inBrowser(url, PHOTO_WIDTH.full)).toBe(smallPhoto(url, "full"));
    }
  });

  it("is allowed by the settings in vercel.json", () => {
    const { images } = JSON.parse(readFileSync(join(__dirname, "..", "..", "vercel.json"), "utf8")) as { images: { sizes: number[]; qualities: number[]; remotePatterns: { protocol: string; hostname: string; pathname: string }[] } };
    const allowed = (url: string) => images.remotePatterns.some((rule) => `${rule.protocol}://${rule.hostname}` === new URL(url).origin && new RegExp(rule.pathname).test(new URL(url).pathname));
    expect(images.sizes).toEqual(Object.values(PHOTO_WIDTH));
    expect(images.qualities).toEqual([PHOTO_QUALITY]);
    for (const path of ["product/u1/a.PNG", "avatar/u1/a.jpg", "cover/u1/a.webp", "review/u1/o1-a.jpg", "seed-egusi.png"]) expect(allowed(`${HOST}/${path}`)).toBe(true);
    for (const path of ["message/u1/a.png", "verification/u1/a.png", "dispute_evidence/u1/a.png", "delivery_proof/u1/a.png"]) expect(allowed(`${HOST}/${path}`)).toBe(false);
  });
});

describe("web store pages", () => {
  const store = {
    vendorId: "v1", storeName: "Ada", storeSlug: "ada", shareUrl: "https://culinarytales.app/store/ada", description: null, avatar: `${HOST}/avatar/u1/a.png`, coverImage: null,
    city: "Leeds", country: "GB", verificationStatus: "PENDING", rating: null, reviewCount: 0, totalProducts: 1, deliveryCountries: [], createdAt: new Date("2026-05-01"),
  };
  const product = { id: "p1", vendorId: "v1", title: "Garri", description: null, priceInCents: 1250, currency: "GBP", images: [PHOTO], category: null, stock: 4, weightGrams: 1000, createdAt: new Date("2026-06-01") };
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(homeCookPageData, "services").mockResolvedValue(null);
    vi.spyOn(appWelcomeService, "offerText").mockResolvedValue(null);
    vi.spyOn(newBuyerOfferService, "publicOffer").mockResolvedValue(null);
    vi.spyOn(prisma.review, "findMany").mockResolvedValue([]);
    vi.spyOn(prisma.review, "count").mockResolvedValue(0);
    vi.spyOn(prisma.review, "aggregate").mockResolvedValue({ _avg: { rating: null } } as never);
    vi.spyOn(publicStoresService, "getStoreBySlug").mockResolvedValue(store as never);
    vi.spyOn(publicStoresService, "listStoreProducts").mockResolvedValue({ items: [product], nextCursor: null } as never);
    vi.spyOn(publicStoresService, "getStoreProductById").mockResolvedValue(product as never);
    vi.spyOn(publicStoresService, "deliveryCountryNames").mockResolvedValue(["United Kingdom"]);
    vi.spyOn(publicStoresService, "getMenu").mockResolvedValue(null);
    vi.spyOn(publicStoresService, "getStalls").mockResolvedValue([]);
    vi.spyOn(publicStoresService, "getTogether").mockResolvedValue([]);
  });

  const pageOf = async (path: string) => { const page = await request(app).get(path); expect(page.status).toBe(200); return page.text; };
  const shown = (html: string) => [...html.replace(/<script[\s\S]*?<\/script>/g, "").matchAll(/<img [^>]*?src="([^"]+)"/g)].map((match) => match[1]);

  it("shows list photos small", async () => {
    const html = await pageOf("/store/ada");
    expect(shown(html)).toContain(inHtml(small(PHOTO, 480)));
    expect(shown(html).filter((src) => src.startsWith(HOST))).toEqual([]);
  });

  it("shows the product photo larger, and shares the original", async () => {
    const html = await pageOf("/store/ada/product/p1");
    expect(shown(html)).toContain(inHtml(small(PHOTO, 1080)));
    expect(html).toContain(`<meta property="og:image" content="${PHOTO}" />`);
    expect(html).toContain(`<meta name="twitter:image" content="${PHOTO}" />`);
  });

  it("gives the basket and checkout scripts the same helper, and they still run", async () => {
    for (const path of ["/store/ada/cart", "/store/ada/checkout"]) {
      const html = await pageOf(path);
      expect(html).toContain(SMALL_PHOTO_JS);
      expect(html).toContain(`onerror="${USE_ORIGINAL}"`);
      for (const script of html.matchAll(/<script(?![^>]*json)[^>]*>([\s\S]*?)<\/script>/g)) expect(() => new Function(script[1])).not.toThrow();
    }
  });
});
