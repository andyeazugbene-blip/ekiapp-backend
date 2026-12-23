/**
 * Home Cook handbook 9b loop 6, "Kitchen Wrapped": a month or year in numbers
 * for the seller to share. Real data only, no buyer names, no earnings, and the
 * seller chooses which numbers appear.
 */
import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { esc } from "../public-stores/page-widgets";
import { publicOrigin, storeUrl } from "../public-stores/public-seo";
import { lines as cardLines, renderSvgSharePage, shortLink, type CardFormat } from "../public-stores/share-cards";
import { requireKitchen } from "./home-cook-setup.service";

export const WRAPPED_STATS = ["portions", "days", "dish", "returning", "places"] as const;
export type WrappedStat = (typeof WRAPPED_STATS)[number];
type Period = "month" | "year";
const PURPOSE = "kitchen_wrapped";
const DONE = ["DELIVERED", "COMPLETED"] as const;

export function wrappedRange(period: Period, at: string): { from: Date; to: Date; label: string } {
  const month = /^(\d{4})-(\d{2})$/.exec(at);
  const year = /^(\d{4})$/.exec(at);
  if (period === "month" && month) {
    const y = Number(month[1]), m = Number(month[2]);
    if (m < 1 || m > 12) throw new AppError("Choose a month.", 400);
    const from = new Date(Date.UTC(y, m - 1, 1));
    return { from, to: new Date(Date.UTC(y, m, 1)), label: new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(from) };
  }
  if (period === "year" && year) {
    const y = Number(year[1]);
    return { from: new Date(Date.UTC(y, 0, 1)), to: new Date(Date.UTC(y + 1, 0, 1)), label: String(y) };
  }
  throw new AppError("Choose a month or a year.", 400);
}

/** "LS1 4AB" gives "LS1". Places are counted, never shown. */
export function outwardCode(address: string | null): string | null {
  const match = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*\d[A-Z]{2}\b/i.exec(address ?? "");
  return match ? match[1].toUpperCase() : null;
}

export async function wrappedStats(vendorId: string, period: Period, at: string, now = new Date()) {
  const { from, to, label } = wrappedRange(period, at);
  const end = to < now ? to : now;
  const orders = await prisma.order.findMany({
    where: { vendorId, isTest: false, status: { in: [...DONE] }, createdAt: { gte: from, lt: end } },
    select: { buyerId: true, deliveryAddress: true, items: { where: { product: { meal: { isNot: null } } }, select: { productId: true, quantity: true } } },
  });
  const byDish = new Map<string, number>();
  let portions = 0;
  for (const order of orders) for (const item of order.items) { portions += item.quantity; byDish.set(item.productId, (byDish.get(item.productId) ?? 0) + item.quantity); }
  const top = [...byDish].sort((a, b) => b[1] - a[1])[0];
  const dish = top ? await prisma.product.findUnique({ where: { id: top[0] }, select: { title: true } }) : null;
  const buyers = new Map<string, number>();
  for (const order of orders) buyers.set(order.buyerId, (buyers.get(order.buyerId) ?? 0) + 1);
  const earlier = buyers.size
    ? new Set((await prisma.order.findMany({ where: { vendorId, isTest: false, status: { in: [...DONE] }, createdAt: { lt: from }, buyerId: { in: [...buyers.keys()] } }, select: { buyerId: true }, distinct: ["buyerId"] })).map((row) => row.buyerId))
    : new Set<string>();
  const returning = [...buyers].filter(([id, count]) => count > 1 || earlier.has(id)).length;
  const places = new Set(orders.map((order) => outwardCode(order.deliveryAddress)).filter(Boolean)).size;
  const days = await prisma.cookingDay.count({ where: { vendorId, status: { not: "DRAFT" }, NOT: { goAhead: false }, date: { gte: from, lt: end } } });
  return { period, at, label, portions, days, dish: dish && top ? { title: dish.title, portions: top[1] } : null, returning, places };
}
export type Wrapped = Awaited<ReturnType<typeof wrappedStats>>;

function statLines(stats: Wrapped, show: WrappedStat[]): string[] {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const all: Record<WrappedStat, string | null> = {
    portions: stats.portions ? plural(stats.portions, "portion cooked", "portions cooked") : null,
    days: stats.days ? plural(stats.days, "cooking day", "cooking days") : null,
    dish: stats.dish ? `Most loved: ${stats.dish.title}` : null,
    returning: stats.returning ? plural(stats.returning, "returning buyer", "returning buyers") : null,
    places: stats.places ? plural(stats.places, "place served", "places served") : null,
  };
  return show.map((key) => all[key]).filter((line): line is string => !!line);
}

/** Each chosen number as a big value with a small label under it. */
export function statTiles(stats: Wrapped, show: WrappedStat[]): { value: string; label: string; text?: boolean }[] {
  const tiles: Record<WrappedStat, { value: string; label: string; text?: boolean } | null> = {
    portions: stats.portions ? { value: String(stats.portions), label: stats.portions === 1 ? "portion cooked" : "portions cooked" } : null,
    days: stats.days ? { value: String(stats.days), label: stats.days === 1 ? "cooking day" : "cooking days" } : null,
    dish: stats.dish ? { value: stats.dish.title, label: "most loved dish", text: true } : null,
    returning: stats.returning ? { value: String(stats.returning), label: stats.returning === 1 ? "returning buyer" : "returning buyers" } : null,
    places: stats.places ? { value: String(stats.places), label: stats.places === 1 ? "place served" : "places served" } : null,
  };
  return show.map((key) => tiles[key]).filter((tile): tile is NonNullable<typeof tile> => !!tile);
}

export function wrappedSvg(head: { storeName: string; heading: string; label: string; link: string }, tiles: { value: string; label: string; text?: boolean }[], format: CardFormat): string {
  const story = format === "story";
  const w = 1080, h = story ? 1920 : 1080;
  const parts: string[] = [`<rect width="${w}" height="${h}" fill="#076B51"/>`];
  const block = (x: number, y: number, size: number, weight: number, fill: string, value: string, max: number, most: number) => {
    const rows = cardLines(value, max, most);
    rows.forEach((line, i) => parts.push(`<text x="${x}" y="${y + i * Math.round(size * 1.18)}" font-family="Inter, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(line)}</text>`));
    return y + rows.length * Math.round(size * 1.18);
  };
  if (story) {
    let y = block(80, 200, 50, 700, "#CFEBDF", head.storeName, 32, 2);
    y = block(80, y + 70, 96, 800, "#FFFFFF", head.heading, 17, 2);
    y = block(80, y + 10, 58, 700, "#FFE29A", head.label, 28, 1);
    // Centre the numbers in the space left above the link.
    const tall = (tile: { text?: boolean }) => (tile.text ? 76 : 104) + 50 + 70;
    const total = tiles.reduce((sum, tile) => sum + tall(tile), 0);
    y = Math.max(y + 140, Math.round((y + h - 140) / 2 - total / 2) + 100);
    for (const tile of tiles) {
      if (tile.text) block(80, y, 64, 800, "#FFFFFF", tile.value, 26, 1);
      else block(80, y, 104, 800, "#FFFFFF", tile.value, 12, 1);
      block(80, y + 62, 42, 600, "#CFEBDF", tile.label, 36, 1);
      y += tall(tile);
    }
  } else {
    block(80, 130, 40, 700, "#CFEBDF", head.storeName, 40, 1);
    block(80, 220, 64, 800, "#FFFFFF", head.heading, 27, 1);
    block(80, 300, 46, 700, "#FFE29A", head.label, 34, 1);
    tiles.forEach((tile, i) => {
      const x = i % 2 === 0 ? 80 : 560;
      const y = 450 + Math.floor(i / 2) * 175;
      const end = tile.text ? block(x, y, 42, 800, "#FFFFFF", tile.value, 18, 1) : block(x, y, 76, 800, "#FFFFFF", tile.value, 9, 1);
      block(x, end - 4, 30, 600, "#CFEBDF", tile.label, 24, 1);
    });
  }
  block(80, h - 64, story ? 40 : 32, 700, "#FFE29A", shortLink(head.link), 60, 1);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
}

function parseShow(value: unknown): WrappedStat[] {
  const list = Array.isArray(value) ? value : [];
  const show = WRAPPED_STATS.filter((key) => list.includes(key));
  if (show.length === 0) throw new AppError("Choose at least one number to show.", 400, undefined, "NOTHING_CHOSEN");
  return show;
}

export const kitchenWrappedService = {
  async mine(userId: string, period: unknown, at: unknown) {
    const { vendor } = await requireKitchen(userId);
    return wrappedStats(vendor.id, period === "year" ? "year" : "month", typeof at === "string" ? at : "");
  },

  /** A signed link to the card, carrying only the period and the numbers the seller chose. */
  async cardLink(userId: string, input: Record<string, unknown>) {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Not found", 404);
    const { vendor } = await requireKitchen(userId);
    const period: Period = input.period === "year" ? "year" : "month";
    const at = typeof input.at === "string" ? input.at : "";
    wrappedRange(period, at);
    const show = parseShow(input.show);
    const token = signId(PURPOSE, [vendor.id, period, at, show.join(",")].join("|"));
    return { url: `${publicOrigin()}/store/${encodeURIComponent(vendor.storeSlug)}/card/wrapped?t=${encodeURIComponent(token)}` };
  },
};

export async function getWrappedCardPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  const notFound = () => response.status(404).send("<!doctype html><p style=\"font-family:sans-serif;padding:40px\">This card isn't available.</p>");
  try {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) return void notFound();
    const token = typeof request.query.t === "string" ? request.query.t : "";
    const raw = readSignedId(PURPOSE, token);
    const [vendorId, period, at, showList] = (raw ?? "").split("|");
    const vendor = vendorId ? await prisma.vendor.findUnique({ where: { id: vendorId }, select: { storeName: true, storeSlug: true, isSuspended: true } }) : null;
    if (!raw || !vendor || vendor.isSuspended || vendor.storeSlug !== String(request.params.slug ?? "")) return void notFound();
    const stats = await wrappedStats(vendorId, period === "year" ? "year" : "month", at);
    const show = parseShow(showList.split(","));
    const lines = statLines(stats, show);
    const format: CardFormat = request.query.format === "feed" ? "feed" : "story";
    const heading = period === "year" ? "My year in the kitchen" : "My month in the kitchen";
    const svg = wrappedSvg({ storeName: vendor.storeName, heading, label: stats.label, link: storeUrl(vendor.storeSlug) }, statTiles(stats, show), format);
    response.status(200).send(renderSvgSharePage({
      storeName: vendor.storeName,
      storeSlug: vendor.storeSlug,
      heading: `Share ${heading.replace(/^My/, "your")}`,
      label: `${vendor.storeName}: ${heading}, ${stats.label}. ${lines.join(". ")}.`,
      note: "Only the numbers you chose are on this card. No buyer names and no earnings.",
      message: `${heading} with ${vendor.storeName}: ${lines.join(", ")}. Order here: ${storeUrl(vendor.storeSlug)}?src=wrapped`,
      svg,
      photoBox: { x: 0, y: 0, w: 0, h: 0 },
      photo: null,
      format,
      base: `/store/${encodeURIComponent(vendor.storeSlug)}/card/wrapped?t=${encodeURIComponent(token)}`,
    }));
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode && (error as { statusCode: number }).statusCode < 500) return void notFound();
    response.status(500).send("<!doctype html><p style=\"font-family:sans-serif;padding:40px\">Something went wrong. Please try again.</p>");
  }
}
