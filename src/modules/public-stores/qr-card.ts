/** Handbook D07: a store's QR code as a picture to print or post. */
import type { Request, Response } from "express";

import { esc } from "./page-widgets";
import { publicOrigin } from "./public-seo";
import { baseStyles } from "./public-stores.page";
import { findVendorBySlug } from "./public-stores.service";
import { qrPath } from "./qr-code";
import { lines, renderSvgSharePage, shortLink, type CardFormat } from "./share-cards";

function qrCardSvg(storeName: string, address: string, format: CardFormat): string {
  const story = format === "story", w = 1080, h = story ? 1920 : 1080;
  const side = story ? 760 : 560, top = story ? 560 : 290, left = (w - side) / 2, edge = 44;
  const text = (y: number, size: number, weight: number, fill: string, value: string) => `<text x="${w / 2}" y="${y}" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(value)}</text>`;
  const size = story ? 80 : 56;
  const name = lines(storeName, story ? 17 : 26, 2);
  const first = (story ? 330 : 130) - (name.length - 1) * size * 0.5;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#076B51"/>${name.map((line, i) => text(Math.round(first + i * size * 1.15), size, 800, "#FFFFFF", line)).join("")}${text(story ? 480 : 236, story ? 46 : 36, 600, "#CFEBDF", "Scan to see what's on and order")}<rect x="${left - edge}" y="${top - edge + 20}" width="${side + edge * 2}" height="${side + edge * 2}" rx="40" fill="#FFFFFF"/><path fill="#111111" d="${qrPath(address, left, top + 20, side)}"/>${text(h - (story ? 260 : 76), story ? 42 : 34, 700, "#FFE29A", shortLink(address))}</svg>`;
}

export async function getQrCardPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  const format: CardFormat = request.query.format === "story" ? "story" : "feed";
  const store = await findVendorBySlug(String(request.params.slug ?? "").toLowerCase()).catch(() => null);
  if (!store) {
    response.status(404).send(`${baseStyles("Not found | Eki", "Not found")}<div class="shell"><p style="padding:40px 16px">We can't find this store.</p></div></body></html>`);
    return;
  }
  const page = `${publicOrigin()}/store/${encodeURIComponent(store.storeSlug)}`;
  response.status(200).send(renderSvgSharePage({
    storeName: store.storeName, storeSlug: store.storeSlug, heading: "Your QR code",
    label: `QR code that opens ${store.storeName}`,
    note: "Print it on labels, bags, menus or a poster. It always opens your live store. Test it with your own phone before you print a lot.",
    message: `Order from ${store.storeName}: ${page}?source=copy`,
    svg: qrCardSvg(store.storeName, `${page}?source=qr`, format), photoBox: { x: 0, y: 0, w: 0, h: 0 }, photo: null, format, base: `/store/${encodeURIComponent(store.storeSlug)}/card/qr`,
    tabs: ["Tall poster", "Square"],
  }));
}
