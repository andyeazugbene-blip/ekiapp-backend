/** Handbook M16: the public page for a season, and its share card. */
import type { Request, Response } from "express";

import { seasonsService, type SeasonContent } from "../growth/seasons.service";
import { mealPath } from "./menu-widgets";
import { esc } from "./page-widgets";
import { publicOrigin } from "./public-seo";
import { baseStyles, renderTopbar } from "./public-stores.page";
import { cardPhoto, cardSvg, renderSvgSharePage, type CardFormat } from "./share-cards";
import { photoSrc } from "./small-photo";

type Page = Awaited<ReturnType<typeof seasonsService.publicPage>>;

const STYLES = `<style>
    .sn{max-width:760px;margin:0 auto;padding:18px 16px 56px}
    .sn-hero{padding:24px 20px;border-radius:18px;background:#0d2a20;color:#fff}
    .sn-hero h1{margin:0 0 8px;font-size:28px;line-height:1.2}
    .sn-hero p{margin:0;font-size:16px;line-height:1.5;color:rgba(255,255,255,.86);white-space:pre-line}
    .sn-hero .sn-by{margin-top:14px;font-weight:700;color:#ffe29a}
    .sn h2{margin:26px 0 10px;font-size:20px}
    .sn-card{margin-bottom:12px;padding:16px;border:1px solid #e1e6e2;border-radius:16px;background:#fff}
    .sn-card h3{margin:0 0 4px;font-size:17px}
    .sn-card p{margin:0;font-size:14px;line-height:1.5;color:#4b5563}
    .sn-list{margin:12px 0 0;padding:0;list-style:none}
    .sn-list a{display:flex;align-items:center;gap:12px;min-height:60px;padding:8px 0;border-top:1px solid #eef1ef;color:#111827;text-decoration:none;font-weight:600}
    .sn-list img,.sn-list .sn-blank{flex-shrink:0;width:52px;height:52px;border-radius:12px;object-fit:cover;background:#f2e8da}
    .sn-list span.sn-name{flex:1;min-width:0}
    .sn-list small{font-size:14px;font-weight:600;color:#134f3b;white-space:nowrap}
    .sn-list small.is-gone{color:#6b7280}
    .sn-plain{margin:0}.sn-plain li:first-child a{border-top:0}
    .sn-btn{display:flex;align-items:center;justify-content:center;min-height:50px;margin-top:14px;border-radius:12px;background:#134f3b;color:#fff;font-weight:700;text-decoration:none}
    .sn-draft{margin-bottom:12px;padding:12px 14px;border-radius:12px;background:#fff4d6;font-size:14px}
    .sn a:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

const price = (minor: number, currency: string) => {
  try { return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(minor / 100); } catch { return `${(minor / 100).toFixed(2)} ${currency}`; }
};
const longDay = (day: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
const photo = (url: string | null) => (url ? `<img ${photoSrc(url, "list")} alt="" loading="lazy" />` : `<span class="sn-blank"></span>`);

/** Photos come from uploads, so the first one that is Eki's own can go on the card and link previews. */
const firstPhoto = (content: SeasonContent) => cardPhoto([...content.days.flatMap((day) => day.meals.map((meal) => meal.image)), ...content.products.map((product) => product.image)].filter((url): url is string => Boolean(url)).slice(0, 1));

export function renderSeasonPage(page: Page): string {
  const store = `/store/${encodeURIComponent(page.storeSlug)}`;
  const { days, products, party } = page.content;
  const url = `${publicOrigin()}${store}/season/${encodeURIComponent(page.id)}`;
  const image = firstPhoto(page.content);
  const description = `${page.storeName}. ${page.intro.replace(/\s+/g, " ")}`.slice(0, 180);
  const head = page.state === "OPEN" && !page.isTest
    ? `<link rel="canonical" href="${esc(url)}" /><meta property="og:type" content="website" /><meta property="og:title" content="${esc(page.title)}" /><meta property="og:description" content="${esc(description)}" /><meta property="og:url" content="${esc(url)}" />${image ? `<meta property="og:image" content="${esc(image)}" />` : ""}`
    : `<meta name="robots" content="noindex" />`;
  const dayCards = days.map((day) => `<div class="sn-card">
        <h3>${esc(day.name ? `${day.name}, ${longDay(day.date)}` : longDay(day.date))}</h3>
        <p>Order by ${esc(day.orderBy)}${day.left === null ? "" : day.left === 0 ? ". Sold out" : `. ${day.left} ${day.left === 1 ? "portion" : "portions"} left`}</p>
        <ul class="sn-list">${day.meals.map((meal) => `<li><a href="${esc(mealPath(page.storeSlug, meal.id))}">${photo(meal.image)}<span class="sn-name">${esc(meal.title)}</span><small${meal.soldOut ? ` class="is-gone"` : ""}>${meal.soldOut ? "Sold out" : "Choose"}</small></a></li>`).join("")}</ul>
      </div>`).join("");
  const body = page.state === "CLOSED"
    ? `<div class="sn-card"><h3>Orders have closed</h3><p>This page closed on ${esc(page.orderByText)}. See what ${esc(page.storeName)} is selling now.</p><a class="sn-btn" href="${store}">Visit the store</a></div>`
    : `${days.length ? `<h2>Cooked for you</h2>${dayCards}` : ""}
      ${products.length ? `<h2>Foodstuffs</h2><div class="sn-card"><ul class="sn-list sn-plain">${products.map((product) => `<li><a href="${store}/product/${encodeURIComponent(product.id)}">${photo(product.image)}<span class="sn-name">${esc(product.title)}</span><small${product.inStock ? "" : ` class="is-gone"`}>${product.inStock ? esc(price(product.priceInCents, product.currency)) : "Sold out"}</small></a></li>`).join("")}</ul></div>` : ""}
      ${party ? `<h2>Feeding a crowd?</h2><div class="sn-card"><p>Tell ${esc(page.storeName)} about your party and get a quote before you pay.</p><a class="sn-btn" href="${store}#book">Request a quote</a></div>` : ""}
      ${!days.length && !products.length && !party ? `<div class="sn-card"><h3>Nothing left to order here</h3><p>See what else ${esc(page.storeName)} is selling.</p><a class="sn-btn" href="${store}">Visit the store</a></div>` : ""}`;
  return `${baseStyles(`${page.title} | ${page.storeName}`, description, head + STYLES)}
  <div class="shell">
    ${renderTopbar(`<a class="top-btn" href="${store}">Visit store</a>`)}
    <main class="sn">
      ${page.state === "DRAFT" ? `<p class="sn-draft">Only you can see this. Publish it in the app to open it to buyers.</p>` : ""}
      <div class="sn-hero"><p>${esc(page.storeName)} · ${esc(page.eventText)}</p><h1>${esc(page.title)}</h1><p>${esc(page.intro)}</p>${page.state === "CLOSED" ? "" : `<p class="sn-by">Order by ${esc(page.orderByText)}</p>`}</div>
      ${body}
    </main>
  </div>
</body>
</html>`;
}

const failed = (response: Response, error: unknown) => {
  const missing = (error as { statusCode?: number }).statusCode === 404;
  response.status(missing ? 404 : 500).send(`${baseStyles("Not found | Eki", "Not found")}<div class="shell"><p style="padding:40px 16px">${missing ? "This page isn't available." : "Something went wrong. Please try again."}</p></div></body></html>`);
};

export async function getSeasonPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  try {
    const page = await seasonsService.publicPage(String(request.params.slug ?? ""), String(request.params.id ?? ""), request.query.preview);
    // What is left changes by the minute, so only a short shared copy is kept.
    if (page.state === "OPEN") response.setHeader("Cache-Control", "public, max-age=15, s-maxage=30");
    response.status(200).send(renderSeasonPage(page));
  } catch (error) {
    failed(response, error);
  }
}

export async function getSeasonCardPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  const format: CardFormat = request.query.format === "feed" ? "feed" : "story";
  const slug = String(request.params.slug ?? "");
  const id = String(request.params.id ?? "");
  try {
    const page = await seasonsService.publicPage(slug, id, null);
    if (page.state !== "OPEN") throw Object.assign(new Error("closed"), { statusCode: 404 });
    const names = [...page.content.days.flatMap((day) => day.meals.map((meal) => meal.title)), ...page.content.products.map((product) => product.title), ...(page.content.party ? ["Party food"] : [])];
    const what = [...new Set(names)];
    const title = what.length > 3 ? `${what.slice(0, 2).join(", ")} and ${what.length - 2} more` : what.join(", ") || page.storeName;
    const url = `${publicOrigin()}/store/${encodeURIComponent(slug)}/season/${encodeURIComponent(id)}?src=card`;
    const image = firstPhoto(page.content);
    const { svg, photoBox } = cardSvg({ storeName: page.storeName, title, dayLabel: `For ${page.eventText}`, headline: page.title, detail: `Order by ${page.orderByText}`, asAt: "Order on Eki", url, photo: image }, format);
    response.status(200).send(renderSvgSharePage({
      storeName: page.storeName, storeSlug: page.storeSlug, heading: "Share your seasonal page",
      label: `${page.storeName}: ${page.title}. ${title}. For ${page.eventText}. Order by ${page.orderByText}.`,
      note: "Post it with the copied link. The link always opens the live page, so buyers see what is still on sale.",
      message: `${page.title}. ${title}. Order by ${page.orderByText}: ${url}`,
      svg, photoBox, photo: image, format, base: `/store/${encodeURIComponent(slug)}/card/season/${encodeURIComponent(id)}`,
    }));
  } catch (error) {
    failed(response, error);
  }
}
