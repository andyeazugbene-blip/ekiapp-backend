/**
 * Home Cook handbook 8 (M03) and 9b loops 1 and 2: share cards for a cooking day.
 *
 * The card text comes from live counts at the moment it is made and says so
 * ("as at 10:00"). A posted image can't change, so the seller is prompted to
 * post a fresh one when the state changes; the link on it always opens the
 * live page. No buyer names, no earnings.
 */
import { pageFailure } from "./page-failure";
import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { loadKitchen } from "../home-cook/home-cook-setup.service";
import { publicMenu } from "../home-cook/meal-basket.service";
import { mealPath } from "./menu-widgets";
import { esc } from "./page-widgets";
import { baseStyles, renderTopbar } from "./public-stores.page";
import { publicOrigin, scriptJson, storeUrl } from "./public-seo";
import { PHOTO_WIDTH, SMALL_PHOTO_JS } from "./small-photo";

export type CardFormat = "story" | "feed";
const SIZE: Record<CardFormat, { w: number; h: number }> = { story: { w: 1080, h: 1920 }, feed: { w: 1080, h: 1080 } };

export interface CookingDayCard {
  storeName: string;
  storeSlug: string;
  title: string;
  dayLabel: string;
  headline: string;
  detail: string | null;
  asAt: string;
  url: string;
  photo: string | null;
  state: "OPEN" | "LAST_FEW" | "NEEDS_MORE" | "SOLD_OUT" | "COOKING" | "HAPPENING" | "CANCELLED" | "CLOSED";
}

/** "Last few portions" only when 25% or fewer remain and some are left. */
export function cardState(input: { open: boolean; left: number | null; max: number | null; minimum: number | null; ordered: number; goAhead: boolean | null; ordersClosed: boolean; cookingToday: boolean }): CookingDayCard["state"] {
  if (input.goAhead === false) return "CANCELLED";
  if (input.ordersClosed) return input.cookingToday ? "COOKING" : input.goAhead === true || input.minimum === null ? "HAPPENING" : "CLOSED";
  if (!input.open) return "CLOSED";
  if (input.left === 0) return "SOLD_OUT";
  if (input.minimum !== null && input.ordered < input.minimum) return "NEEDS_MORE";
  if (input.left !== null && input.max !== null && input.max > 0 && input.left / input.max <= 0.25) return "LAST_FEW";
  if (input.minimum !== null) return "HAPPENING";
  return "OPEN";
}

const uploadOrigin = (): string | null => {
  const base = (process.env.S3_PUBLIC_URL ?? process.env.UPLOAD_BASE_URL ?? "").trim();
  try { return base ? new URL(base).origin : null; } catch { return null; }
};

/** Photos only from Eki's own upload store, so the browser can draw them and nothing else is fetched. */
export function cardPhoto(images: string[]): string | null {
  const origin = uploadOrigin();
  const first = images[0];
  if (!origin || !first) return null;
  try { return new URL(first).origin === origin ? first : null; } catch { return null; }
}

const dayFormat = (date: Date) => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(date);
const clock = (date: Date, timeZone: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone }).format(date);

export async function cookingDayCard(slug: string, dayId: string, now = new Date()): Promise<CookingDayCard> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Not found", 404);
  const vendor = await prisma.vendor.findUnique({ where: { storeSlug: slug }, select: { id: true, storeName: true, storeSlug: true, isSuspended: true } });
  if (!vendor || vendor.isSuspended) throw new AppError("Store not found", 404);
  const day = await prisma.cookingDay.findFirst({
    where: { id: dayId, vendorId: vendor.id, status: { not: "DRAFT" } },
    include: { meals: { include: { meal: { include: { product: { select: { title: true, images: true } } } } } } },
  });
  if (!day) throw new AppError("This cooking day isn't available.", 404);
  const kitchen = await loadKitchen(vendor.id);
  const menu = kitchen ? await publicMenu(kitchen, now) : null;
  const live = menu?.cookingDays.find((entry) => entry.id === day.id) ?? null;
  const timeZone = kitchen?.profile.timeZone ?? "Europe/London";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone }).format(now);
  const dateKey = day.date.toISOString().slice(0, 10);
  const titles = day.meals.map((entry) => entry.meal.product.title);
  const title = day.name?.trim() || (titles.length === 1 ? titles[0] : titles.slice(0, 2).join(" and ") + (titles.length > 2 ? " and more" : ""));
  const left = live ? live.portionsLeft : null;
  const ordered = live?.portionsOrdered ?? 0;
  const state = cardState({
    open: day.status === "OPEN" && !!live,
    left,
    max: day.maxPortions,
    minimum: day.minPortions,
    ordered,
    goAhead: day.goAhead,
    ordersClosed: day.orderBy <= now,
    cookingToday: dateKey === today,
  });
  const dayLabel = dayFormat(day.date);
  const headline = {
    OPEN: "Taking orders",
    LAST_FEW: "Last few portions",
    NEEDS_MORE: `${(day.minPortions ?? 0) - ordered} more and ${vendor.storeName} cooks on ${dayLabel.split(" ")[0]}`,
    SOLD_OUT: "Sold out. Join the waitlist",
    COOKING: "Cooking now",
    HAPPENING: `It's happening: ${vendor.storeName} cooks on ${dayLabel.split(" ")[0]}`,
    CANCELLED: "This cooking day didn't go ahead",
    CLOSED: "Orders have closed",
  }[state];
  const detail = (state === "OPEN" || state === "LAST_FEW" || state === "HAPPENING") && left !== null && day.maxPortions
    ? `${left} of ${day.maxPortions} left`
    : state === "NEEDS_MORE" ? `${ordered} of ${day.minPortions} reserved. Full refund if it doesn't go ahead.` : null;
  const firstMeal = day.meals[0];
  const path = day.meals.length === 1 && firstMeal ? mealPath(vendor.storeSlug, firstMeal.productId) : `/store/${encodeURIComponent(vendor.storeSlug)}`;
  return {
    storeName: vendor.storeName,
    storeSlug: vendor.storeSlug,
    title,
    dayLabel,
    headline,
    detail,
    asAt: `as at ${clock(now, timeZone)}`,
    url: `${publicOrigin()}${path}?src=card`,
    photo: firstMeal ? cardPhoto(firstMeal.meal.product.images) : null,
    state,
  };
}

export function lines(text: string, max: number, most = 3): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\s+/).filter(Boolean)) {
    const word = raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
    const last = out[out.length - 1];
    if (last !== undefined && (last + " " + word).length <= max) out[out.length - 1] = `${last} ${word}`;
    else out.push(word);
  }
  if (out.length > most) out.splice(most - 1, out.length, `${out[most - 1].slice(0, max - 1)}…`);
  return out;
}

/** "culinarytales.app/store/mama-t": short enough to read on a phone and type in. */
export function shortLink(url: string): string {
  const match = /^https?:\/\/(?:www\.)?([^/]+\/store\/[^/?#]+)/.exec(url);
  const text = match ? match[1] : url.replace(/^https?:\/\/(?:www\.)?/, "").replace(/[?#].*$/, "");
  return text.length > 44 ? `${text.slice(0, 43)}…` : text;
}

/**
 * The card drawing: text flows top to bottom so nothing overlaps whatever the
 * names are. All text is escaped. The photo box is a hole the browser fills
 * with the dish photo; without one the dish name sits there instead.
 */
export function cardSvg(card: Pick<CookingDayCard, "storeName" | "title" | "dayLabel" | "headline" | "detail" | "asAt" | "url"> & { photo?: string | null }, format: CardFormat): { svg: string; photoBox: { x: number; y: number; w: number; h: number } } {
  const { w, h } = SIZE[format];
  const story = format === "story";
  const photoBox = story ? { x: 80, y: 290, w: 920, h: 760 } : { x: 600, y: 80, w: 400, h: 400 };
  const parts: string[] = [];
  const text = (x: number, y: number, size: number, weight: number, fill: string, value: string, anchor = "start") =>
    parts.push(`<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="Inter, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(value)}</text>`);
  /** Writes a block from the baseline y and returns where the next block can start. */
  const block = (x: number, y: number, size: number, weight: number, fill: string, value: string, max: number, most = 3, anchor = "start") => {
    const rows = lines(value, max, most);
    rows.forEach((line, i) => text(x, y + i * Math.round(size * 1.18), size, weight, fill, line, anchor));
    return y + rows.length * Math.round(size * 1.18);
  };
  const b = photoBox;
  const hole = `M${b.x + 40} ${b.y}H${b.x + b.w - 40}A40 40 0 0 1 ${b.x + b.w} ${b.y + 40}V${b.y + b.h - 40}A40 40 0 0 1 ${b.x + b.w - 40} ${b.y + b.h}H${b.x + 40}A40 40 0 0 1 ${b.x} ${b.y + b.h - 40}V${b.y + 40}A40 40 0 0 1 ${b.x + 40} ${b.y}Z`;
  parts.push(`<path fill="#076B51" fill-rule="evenodd" d="M0 0H${w}V${h}H0Z ${hole}"/>`);
  if (!card.photo) {
    // No photo: the dish name, large, in the space the photo would take.
    const size = story ? 84 : 46;
    const rows = lines(card.title, story ? 18 : 14, 3);
    const first = b.y + b.h / 2 - ((rows.length - 1) * size * 1.18) / 2 + size * 0.35;
    block(b.x + b.w / 2, Math.round(first), size, 800, "#076B51", card.title, story ? 18 : 14, 3, "middle");
  }
  if (story) {
    block(80, 150, 52, 800, "#FFFFFF", card.storeName, 30, 2);
    let y = block(80, 1160, 88, 800, "#FFFFFF", card.headline, 19, 3);
    if (card.detail) y = block(80, y + 10, 50, 600, "#CFEBDF", card.detail, 32, 2);
    y = block(80, y + 40, 50, 700, "#FFFFFF", card.title, 32, 2);
    block(80, y, 46, 600, "#CFEBDF", card.dayLabel, 34, 1);
    text(80, h - 120, 40, 700, "#FFE29A", shortLink(card.url));
    text(80, h - 64, 32, 500, "#CFEBDF", card.asAt);
  } else {
    const y0 = block(80, 140, 46, 800, "#FFFFFF", card.storeName, 17, 2);
    block(80, y0 + 6, 38, 600, "#CFEBDF", card.dayLabel, 20, 2);
    let y = block(80, 600, 66, 800, "#FFFFFF", card.headline, 27, 2);
    if (card.detail) y = block(80, y + 6, 40, 600, "#CFEBDF", card.detail, 40, 2);
    block(80, y + 24, 40, 700, "#FFFFFF", card.title, 40, 1);
    text(80, h - 104, 34, 700, "#FFE29A", shortLink(card.url));
    text(80, h - 56, 28, 500, "#CFEBDF", card.asAt);
  }
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`, photoBox };
}

const CARD_STYLES = `<style>
  .card-page{max-width:560px;margin:0 auto;padding:18px 16px 48px}
  .card-page h1{font-size:24px;margin:4px 0 8px}
  .card-preview{width:100%;border-radius:18px;display:block;background:#076B51}
  .card-tabs{display:flex;gap:8px;margin:12px 0}
  .card-tabs a{flex:1;text-align:center;padding:10px;border-radius:20px;border:1px solid #CDD2D6;color:#111;text-decoration:none;font-weight:600}
  .card-tabs a[aria-current=true]{background:#076B51;color:#fff;border-color:#076B51}
  .card-actions button{width:100%;height:50px;border-radius:25px;border:0;background:#076B51;color:#fff;font-weight:700;font-size:16px;margin:6px 0}
  .card-actions button.line{background:#fff;color:#076B51;border:1px solid #076B51}
  .card-note{color:#5B6268;font-size:14px;line-height:1.5}
</style>`;

export function renderCardPage(card: CookingDayCard, format: CardFormat, base: string): string {
  const { svg, photoBox } = cardSvg(card, format);
  return renderSvgSharePage({
    storeName: card.storeName,
    storeSlug: card.storeSlug,
    heading: "Share your cooking day",
    label: `${card.storeName}: ${card.headline}. ${card.title}, ${card.dayLabel}.`,
    note: `This picture shows the cooking day ${card.asAt}. Once posted it can't change, so post a fresh one when things change. The link always opens the live page.`,
    message: `${card.headline}. ${card.title}, ${card.dayLabel}. Order here: ${card.url}`,
    svg,
    photoBox,
    photo: card.photo,
    format,
    base,
  });
}

export function renderSvgSharePage(page: { storeName: string; storeSlug: string; heading: string; label: string; note: string; message: string; svg: string; photoBox: { x: number; y: number; w: number; h: number }; photo: string | null; format: CardFormat; base: string; tabs?: [string, string] }): string {
  const { svg, photoBox, format, base } = page;
  const card = { storeName: page.storeName, storeSlug: page.storeSlug, headline: page.label, photo: page.photo };
  const message = page.message;
  const { w, h } = SIZE[format];
  const join = base.includes("?") ? "&" : "?";
  const tab = (value: CardFormat, label: string) => `<a href="${esc(base)}${join}format=${value}" aria-current="${format === value}">${label}</a>`;
  return `${baseStyles(`Share card | ${card.storeName}`, page.heading, `<meta name="robots" content="noindex" />${CARD_STYLES}`)}
  <div class="shell">
    ${renderTopbar(`<a class="top-btn" href="${esc(storeUrl(card.storeSlug))}">Visit store</a>`)}
    <main class="card-page">
      <h1>${esc(page.heading)}</h1>
      <div class="card-tabs">${tab("story", page.tabs?.[0] ?? "Status and Stories")}${tab("feed", page.tabs?.[1] ?? "Feed")}</div>
      <canvas id="card" width="${w}" height="${h}" class="card-preview" role="img" aria-label="${esc(page.label)}"></canvas>
      <div class="card-actions">
        <button type="button" id="share">Share image</button>
        <button type="button" class="line" id="download">Download image</button>
        <button type="button" class="line" id="copy">Copy message and link</button>
      </div>
      <p class="card-note" id="say" role="status"></p>
      <p class="card-note">${esc(page.note)}</p>
    </main>
  </div>
  <script>
    (function(){
      var card = ${scriptJson({ svg, photoBox, photo: card.photo, message, name: `${card.storeSlug}-${format}.png` })};
      var canvas = document.getElementById('card'); var ctx = canvas.getContext('2d');
      var say = document.getElementById('say');
      ${SMALL_PHOTO_JS}
      function overlay(){
        var img = new Image();
        img.onload = function(){ ctx.drawImage(img, 0, 0); };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(card.svg);
      }
      function photoBackground(){ if(card.photoBox.w){ ctx.fillStyle = '#F2E8DA'; ctx.fillRect(card.photoBox.x, card.photoBox.y, card.photoBox.w, card.photoBox.h); } }
      photoBackground();
      if(card.photo){
        var photo = new Image(); photo.crossOrigin = 'anonymous';
        photo.onload = function(){
          var b = card.photoBox, scale = Math.max(b.w / photo.width, b.h / photo.height);
          var sw = b.w / scale, sh = b.h / scale;
          ctx.drawImage(photo, (photo.width - sw) / 2, (photo.height - sh) / 2, sw, sh, b.x, b.y, b.w, b.h); overlay();
        };
        photo.onerror = function(){ photo.onerror = overlay; photo.src = card.photo; }; photo.src = smallPhoto(card.photo, ${PHOTO_WIDTH.full});
      } else overlay();
      function blob(){ return new Promise(function(done, fail){ try { canvas.toBlob(function(b){ b ? done(b) : fail(new Error('no image')); }, 'image/png'); } catch (e) { fail(e); } }); }
      document.getElementById('download').addEventListener('click', function(){
        blob().then(function(b){ var a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = card.name; a.click(); setTimeout(function(){ URL.revokeObjectURL(a.href); }, 2000); say.textContent = 'Saved.'; })
          .catch(function(){ say.textContent = 'This browser could not save the picture. Take a screenshot instead.'; });
      });
      document.getElementById('share').addEventListener('click', function(){
        blob().then(function(b){
          var file = new File([b], card.name, { type: 'image/png' });
          if(navigator.canShare && navigator.canShare({ files: [file] })) return navigator.share({ files: [file], text: card.message });
          if(navigator.share) return navigator.share({ text: card.message });
          throw new Error('no share');
        }).catch(function(error){ if(error && error.name === 'AbortError') return; say.textContent = 'Sharing isn\\'t available here. Download the image, then post it with the copied link.'; });
      });
      document.getElementById('copy').addEventListener('click', function(){
        (navigator.clipboard ? navigator.clipboard.writeText(card.message) : Promise.reject()).then(function(){ say.textContent = 'Copied.'; }).catch(function(){ say.textContent = card.message; });
      });
    })();
  </script>
</body>
</html>`;
}

export async function getCookingDayCardPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  const slug = String(request.params.slug ?? "");
  const dayId = String(request.params.dayId ?? "");
  const format: CardFormat = request.query.format === "feed" ? "feed" : "story";
  try {
    const card = await cookingDayCard(slug, dayId);
    response.status(200).send(renderCardPage(card, format, `/store/${encodeURIComponent(slug)}/card/day/${encodeURIComponent(dayId)}`));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(`${baseStyles("Not found | Eki", "Not found")}<div class="shell"><p style="padding:40px 16px">${status === 404 ? "This cooking day isn't available." : "Something went wrong. Please try again."}</p></div></body></html>`);
  }
}

/** GL01 on the confirmation page: how many more portions the cooking day needs, with a card to share. */
export async function renderFillThePot(slug: string, orderIds: string[]): Promise<string> {
  if (orderIds.length === 0) return "";
  const rows = await prisma.order.findMany({ where: { id: { in: orderIds }, cookingDayId: { not: null } }, select: { cookingDayId: true } });
  const dayId = rows[0]?.cookingDayId;
  if (!dayId) return "";
  const card = await cookingDayCard(slug, dayId).catch(() => null);
  if (!card || (card.state !== "NEEDS_MORE" && card.state !== "HAPPENING")) return "";
  const link = `/store/${encodeURIComponent(slug)}/card/day/${encodeURIComponent(dayId)}`;
  return `<div style="background:#fff;color:#101820;border-radius:18px;padding:18px;margin:16px 0;text-align:left">
        <strong style="font-size:18px">You've reserved your portion</strong>
        <p style="margin:8px 0 12px">${esc(card.headline)}.${card.state === "NEEDS_MORE" ? " If not enough are ordered by the deadline, everyone gets a full refund." : ""}</p>
        <a href="${esc(link)}" style="display:inline-block;background:#076B51;color:#fff;border-radius:22px;padding:11px 20px;font-weight:700;text-decoration:none">Share card</a>
      </div>`;
}
