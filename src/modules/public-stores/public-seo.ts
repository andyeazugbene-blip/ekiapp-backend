import type { Request, Response } from "express";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { mealPath } from "./menu-widgets";
import type { PublicProduct, PublicStore } from "./public-stores.types";

/**
 * What link previews (WhatsApp, Instagram, Facebook) and search engines read.
 * Only facts held for the store go in: no rating and no verified claim.
 */

/** The address visitors end up on. The bare domain redirects to www. */
export function publicOrigin(): string {
  return env.publicStoreBaseUrl === "https://culinarytales.app" ? "https://www.culinarytales.app" : env.publicStoreBaseUrl;
}

const FALLBACK_IMAGE = "/assets/public-site/hero-phone-mockup.jpg";
const MAX_DESCRIPTION = 200;

function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** JSON that is safe inside a <script> tag, whatever a seller typed. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function shorten(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_DESCRIPTION ? flat : `${flat.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…`;
}

function webImage(...candidates: (string | null | undefined)[]): string {
  return candidates.find((url): url is string => typeof url === "string" && /^https?:\/\//i.test(url)) ?? `${publicOrigin()}${FALLBACK_IMAGE}`;
}

function money(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

function head(input: { title: string; description: string; url: string; image: string; imageAlt: string; type: string; extra?: string; data: unknown; hidden?: boolean }): string {
  return `<link rel="canonical" href="${attr(input.url)}" />
  ${input.hidden ? `<meta name="robots" content="noindex" />` : ""}
  <meta property="og:site_name" content="Eki" />
  <meta property="og:type" content="${input.type}" />
  <meta property="og:title" content="${attr(input.title)}" />
  <meta property="og:description" content="${attr(input.description)}" />
  <meta property="og:url" content="${attr(input.url)}" />
  <meta property="og:image" content="${attr(input.image)}" />
  <meta property="og:image:alt" content="${attr(input.imageAlt)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${attr(input.title)}" />
  <meta name="twitter:description" content="${attr(input.description)}" />
  <meta name="twitter:image" content="${attr(input.image)}" />
  ${input.extra ?? ""}
  <script type="application/ld+json">${scriptJson(input.data)}</script>`;
}

export function storeUrl(slug: string): string {
  return `${publicOrigin()}/store/${encodeURIComponent(slug)}`;
}

export function productUrl(slug: string, productId: string): string {
  return `${storeUrl(slug)}/product/${encodeURIComponent(productId)}`;
}

export function storeHead(store: PublicStore, products: PublicProduct[]): string {
  const url = storeUrl(store.storeSlug);
  const place = [store.city, store.country].filter(Boolean).join(", ");
  const description = shorten(store.description?.trim() || `Shop ${store.storeName}${place ? ` from ${place}` : ""} and pay securely on Eki.`);
  const image = webImage(store.coverImage, store.avatar, products.find((product) => product.images[0])?.images[0]);
  return head({
    title: store.storeName,
    description,
    url,
    image,
    imageAlt: store.storeName,
    type: "website",
    hidden: store.isTest,
    data: {
      "@context": "https://schema.org",
      "@type": "Store",
      name: store.storeName,
      url,
      image,
      description,
      ...(place ? { address: { "@type": "PostalAddress", ...(store.city ? { addressLocality: store.city } : {}), ...(store.country ? { addressCountry: store.country } : {}) } } : {}),
    },
  });
}

/** WhatsApp shows only a title, a line of text and a photo, so the price goes in the title. */
export function productHead(store: PublicStore, product: Pick<PublicProduct, "id" | "title" | "description" | "priceInCents" | "currency" | "images" | "category" | "stock">, url = productUrl(store.storeSlug, product.id)): string {
  const price = money(product.priceInCents, product.currency);
  const amount = (product.priceInCents / 100).toFixed(2);
  const currency = product.currency.toUpperCase();
  const available = product.stock > 0;
  const description = shorten(`From ${store.storeName}. ${product.description?.trim() || "Order and pay securely on Eki."}`);
  const image = webImage(product.images[0], store.coverImage, store.avatar);
  return head({
    title: `${product.title} · ${price}`,
    description,
    url,
    image,
    imageAlt: product.title,
    type: "product",
    hidden: store.isTest,
    extra: `<meta property="product:price:amount" content="${amount}" />
  <meta property="product:price:currency" content="${attr(currency)}" />
  <meta property="product:availability" content="${available ? "in stock" : "out of stock"}" />`,
    data: {
      "@context": "https://schema.org",
      "@type": "Product",
      name: product.title,
      sku: product.id,
      image: [image],
      ...(product.description?.trim() ? { description: shorten(product.description) } : {}),
      ...(product.category ? { category: product.category } : {}),
      offers: {
        "@type": "Offer",
        url,
        price: amount,
        priceCurrency: currency,
        availability: `https://schema.org/${available ? "InStock" : "OutOfStock"}`,
        seller: { "@type": "Organization", name: store.storeName },
      },
    },
  });
}

export const NO_INDEX = `<meta name="robots" content="noindex" />`;

export function getRobotsTxt(_request: Request, response: Response): void {
  response.setHeader("Cache-Control", "public, max-age=3600, s-maxage=3600");
  response.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${publicOrigin()}/sitemap.xml\n`);
}

const STATIC_PAGES = ["/", "/store", "/sell", "/help", "/find-order", "/privacy", "/terms", "/refund-policy", "/cookie-policy"];
/** A sitemap file may hold 50,000 addresses, but the server can send at most 4.5 MB at once: about 28,000 of ours. */
const MAX_SITEMAP_PRODUCTS = 18_000;
const MAX_SITEMAP_MEALS = 4_000;
const MAX_SITEMAP_SEASONS = 1_000;

/** Every open, real store with something on sale, its products and its meals. Demo and suspended stores stay out. */
export async function getSitemap(_request: Request, response: Response): Promise<void> {
  const products = await prisma.product.findMany({
    where: { isActive: true, vendor: { isSuspended: false, isTest: false } },
    select: { id: true, updatedAt: true, vendor: { select: { storeSlug: true } } },
    orderBy: { updatedAt: "desc" },
    take: MAX_SITEMAP_PRODUCTS,
  });

  const meals = await launchSettingsService.isOn("HOME_COOK") ? await prisma.meal.findMany({
    where: { status: "LIVE", vendor: { isSuspended: false, isTest: false, sellingCategories: { some: { category: "HOME_COOK", status: "APPROVED" } } } },
    select: { productId: true, updatedAt: true, vendor: { select: { storeSlug: true } } },
    orderBy: { updatedAt: "desc" },
    take: MAX_SITEMAP_MEALS,
  }) : [];

  const seasons = await launchSettingsService.isOn("HOME_COOK") ? await prisma.seasonalEvent.findMany({
    where: { status: "PUBLISHED", orderBy: { gt: new Date() }, vendor: { isSuspended: false, isTest: false } },
    select: { id: true, updatedAt: true, vendor: { select: { storeSlug: true } } },
    orderBy: { updatedAt: "desc" },
    take: MAX_SITEMAP_SEASONS,
  }) : [];

  const entry = (url: string, updated?: Date) =>
    `<url><loc>${attr(url)}</loc>${updated ? `<lastmod>${updated.toISOString().slice(0, 10)}</lastmod>` : ""}</url>`;

  const stores = new Map<string, Date>();
  for (const { vendor, updatedAt } of [...products, ...meals]) {
    const seen = stores.get(vendor.storeSlug);
    if (!seen || seen < updatedAt) stores.set(vendor.storeSlug, updatedAt);
  }

  const urls = [
    ...STATIC_PAGES.map((path) => entry(`${publicOrigin()}${path}`)),
    ...[...stores].map(([slug, updated]) => entry(storeUrl(slug), updated)),
    ...products.map((product) => entry(productUrl(product.vendor.storeSlug, product.id), product.updatedAt)),
    ...meals.map((meal) => entry(`${publicOrigin()}${mealPath(meal.vendor.storeSlug, meal.productId)}`, meal.updatedAt)),
    ...seasons.map((season) => entry(`${storeUrl(season.vendor.storeSlug)}/season/${encodeURIComponent(season.id)}`, season.updatedAt)),
  ];
  response.setHeader("Cache-Control", "public, max-age=3600, s-maxage=3600");
  response.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`);
}
