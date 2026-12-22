/**
 * Handbook 8: which shares bring orders.
 *
 * A link the seller shares carries where it was shared ("?source=whatsapp").
 * Opening one counts a visit for that seller, remembers the place in a cookie
 * that ends with the browser session, and sends the visitor on to the plain
 * address. The cookie holds the place and the store, never who the visitor is.
 * Paying at that store saves the place on the payment.
 */
import type { NextFunction, Request, Response } from "express";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { findVendorBySlug } from "./public-stores.service";

const PLACES = {
  whatsapp: "WhatsApp", instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", sms: "Text message", email: "Email",
  copy: "Copied link", qr: "QR code", card: "Share picture", poll: "Poll", more: "Other apps", other: "Somewhere else",
} as const;
export type SharePlace = keyof typeof PLACES;
export const sharePlaceLabel = (place: string): string => (place in PLACES ? PLACES[place as SharePlace] : PLACES.other);

const COOKIE = "eki_share";
const PARAMS = ["source", "src", "utm_source"];
const SAME: Record<string, SharePlace> = { direct: "copy", link: "copy", ig: "instagram", fb: "facebook", wa: "whatsapp", text: "sms", wrapped: "card", season: "card", review: "card", share: "more" };
const TAGGED_PAGES = /^\/(store|stall|together)\/([^/]+)(\/(product|meal|experience|season|poll|box|collect)\/[^/]+)?\/?$/;
/** Chat apps and search engines open a link to draw its preview. That isn't a visit. */
const PREVIEWS = /bot\b|crawl|spider|facebookexternalhit|facebookcatalog|^whatsapp|skypeuripreview|curl|wget|python/i;
const STORE = /^[a-z0-9-]{1,80}$/;

export function sharePlace(raw: unknown): SharePlace | null {
  const value = typeof raw === "string" ? raw.trim().toLowerCase().slice(0, 40) : "";
  if (!value) return null;
  if (value in PLACES) return value as SharePlace;
  if (value in SAME) return SAME[value];
  for (const place of ["whatsapp", "instagram", "facebook", "tiktok"] as const) if (value.includes(place)) return place;
  return "other";
}

async function storesBehind(kind: string, key: string): Promise<{ id: string; storeSlug: string }[]> {
  const select = { id: true, storeSlug: true } as const;
  if (kind === "store") {
    const store = await findVendorBySlug(decodeURIComponent(key).toLowerCase()).catch(() => null);
    return store ? [{ id: store.id, storeSlug: store.storeSlug }] : [];
  }
  if (kind === "stall") {
    const stall = await prisma.stall.findUnique({ where: { id: key }, select: { vendorId: true } });
    return stall ? prisma.vendor.findMany({ where: { id: stall.vendorId }, select }) : [];
  }
  const day = await prisma.cookTogether.findUnique({ where: { id: key }, select: { hostId: true, guestId: true } });
  return day ? prisma.vendor.findMany({ where: { id: { in: [day.hostId, day.guestId] } }, select }) : [];
}

const today = (): Date => new Date(new Date().toISOString().slice(0, 10));

async function countVisit(vendorIds: string[], place: SharePlace): Promise<void> {
  for (const vendorId of vendorIds) {
    await prisma.shareVisitCount.upsert({
      where: { vendorId_place_day: { vendorId, place, day: today() } },
      create: { vendorId, place, day: today(), visits: 1 },
      update: { visits: { increment: 1 } },
    });
  }
}

function readCookie(request: Request): { place: SharePlace; stores: string[] } | null {
  const found = (request.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`));
  const [place, ...stores] = found ? found.slice(COOKIE.length + 1).split("~") : [];
  if (!place || !(place in PLACES) || stores.length === 0 || !stores.every((store) => STORE.test(store))) return null;
  return { place: place as SharePlace, stores };
}

/** The address without its share tag. Always a path on this site. */
function plainAddress(request: Request): string {
  const url = new URL(request.originalUrl, "https://eki.invalid");
  for (const name of PARAMS) url.searchParams.delete(name);
  return `${url.pathname.replace(/^\/+/, "/")}${url.search}`;
}

export async function rememberShare(request: Request, response: Response, next: NextFunction): Promise<void> {
  const page = request.method === "GET" ? TAGGED_PAGES.exec(request.path) : null;
  const place = page ? sharePlace(PARAMS.map((name) => request.query[name]).find((value) => typeof value === "string" && value !== "")) : null;
  if (!page || !place || PREVIEWS.test(request.get("user-agent") ?? "")) return next();
  try {
    if (!(await launchSettingsService.isOn("SHARE_RESULTS"))) return next();
    const stores = await storesBehind(page[1], page[2]);
    if (stores.length === 0) return next();
    const slugs = stores.map((store) => store.storeSlug).filter((slug) => STORE.test(slug));
    const before = readCookie(request);
    if (!before || before.place !== place || !slugs.every((slug) => before.stores.includes(slug))) await countVisit(stores.map((store) => store.id), place);
    if (slugs.length > 0) {
      response.cookie(COOKIE, [place, ...slugs].join("~"), { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", encode: String });
    }
    response.setHeader("Cache-Control", "private, no-store");
    response.redirect(302, plainAddress(request));
  } catch (error) {
    // The visitor always gets the page, whatever happens to the count.
    logger.error("Could not count a shared link", { path: request.path, errorMessage: error instanceof Error ? error.message : String(error) });
    if (!response.headersSent) next();
  }
}

/** Where this buyer's link was shared, when it was a link to one of these stores. */
export function shareForStore(share: { place: string; stores: string[] } | null | undefined, storeSlugs: string[]): string | null {
  return share && storeSlugs.some((slug) => share.stores.includes(slug)) ? share.place : null;
}

export const shareOf = (request: Request) => readCookie(request);

/** The Eki app opened a shared link itself, so no web page counted it. */
export async function countAppVisit(slug: string, source: string | undefined): Promise<void> {
  const place = sharePlace(source);
  if (!place || source === "direct" || !(await launchSettingsService.isOn("SHARE_RESULTS"))) return;
  await countVisit((await storesBehind("store", slug)).map((store) => store.id), place);
}

const DAYS = [7, 30, 90];

export async function getShareResults(request: Request, response: Response): Promise<void> {
  const days = DAYS.includes(Number(request.query.days)) ? Number(request.query.days) : 30;
  const vendor = await prisma.vendor.findUnique({ where: { userId: request.user?.id ?? "" }, select: { id: true, storeSlug: true, currency: true } });
  if (!vendor) throw new AppError("Vendor profile required", 403);
  if (!(await launchSettingsService.isOn("SHARE_RESULTS"))) {
    response.status(200).json({ on: false, days, currency: vendor.currency, places: [] });
    return;
  }
  const since = new Date(Date.now() - days * 86_400_000);
  const real = { vendorId: vendor.id, createdAt: { gte: since }, status: { notIn: ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] as ("PENDING" | "FAILED" | "CANCELLED" | "REFUNDED")[] } };
  const [visits, webOrders, appEvents] = await Promise.all([
    prisma.shareVisitCount.groupBy({ by: ["place"], where: { vendorId: vendor.id, day: { gte: new Date(since.toISOString().slice(0, 10)) } }, _sum: { visits: true } }),
    prisma.order.findMany({ where: { ...real, checkout: { shareSource: { not: null } } }, select: { id: true, totalAmount: true, currency: true, checkout: { select: { shareSource: true } } } }),
    prisma.auditLog.findMany({ where: { actorId: vendor.id, entityType: "PUBLIC_STORE_EVENT", action: "public_store.place_order", createdAt: { gte: since } }, select: { metadata: true }, take: 2000 }),
  ]);
  const orders = new Map(webOrders.map((order) => [order.id, { place: sharePlace(order.checkout?.shareSource) ?? "other", amount: order.totalAmount, currency: order.currency }]));

  // Orders placed inside the app say where the link came from. Only real, paid orders of this store count.
  const fromApp = new Map<string, SharePlace>();
  for (const { metadata } of appEvents) {
    const event = (metadata ?? {}) as { source?: unknown; orderIds?: unknown };
    const place = event.source === "direct" || event.source === "unknown" ? null : sharePlace(event.source);
    if (place && Array.isArray(event.orderIds)) for (const id of event.orderIds) if (typeof id === "string" && !orders.has(id)) fromApp.set(id, place);
  }
  if (fromApp.size > 0) {
    const rows = await prisma.order.findMany({ where: { ...real, id: { in: [...fromApp.keys()] } }, select: { id: true, totalAmount: true, currency: true } });
    for (const row of rows) orders.set(row.id, { place: fromApp.get(row.id) ?? "other", amount: row.totalAmount, currency: row.currency });
  }

  const places = new Map<SharePlace, { visits: number; orders: number; salesInCents: number }>();
  const row = (place: SharePlace) => { const found = places.get(place) ?? { visits: 0, orders: 0, salesInCents: 0 }; places.set(place, found); return found; };
  for (const visit of visits) row(sharePlace(visit.place) ?? "other").visits += visit._sum.visits ?? 0;
  for (const order of orders.values()) {
    const entry = row(order.place);
    entry.orders += 1;
    if (order.currency.toUpperCase() === vendor.currency.toUpperCase()) entry.salesInCents += order.amount;
  }
  response.status(200).json({
    on: true, days, currency: vendor.currency,
    places: [...places].map(([place, totals]) => ({ place, label: PLACES[place], ...totals })).sort((a, b) => b.orders - a.orders || b.visits - a.visits || a.label.localeCompare(b.label)),
  });
}
