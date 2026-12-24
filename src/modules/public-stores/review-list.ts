/** B01 and B02: what buyers said, on the store and dish pages. Only reviews of finished orders that passed review. */
import { reviewsService } from "../reviews/reviews.service";
import { esc } from "./page-widgets";
import { photoSrc } from "./small-photo";

const STYLES = `<style>
    .rvl{margin:20px 0 28px}
    .rvl h2{margin:0 0 4px;font-size:18px}
    .rvl .rvl-sum{margin:0 0 10px;font-size:14px;color:#374151}
    .rvl ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}
    .rvl li{padding:14px;border:1px solid #dbe7dd;border-radius:14px;background:#fff;font-size:14px;line-height:1.5;color:#374151;overflow-wrap:anywhere}
    .rvl li b{display:block;color:#111827}
    .rvl .rvl-stars{color:#b45309;letter-spacing:1px}
    .rvl .rvl-photos{display:flex;gap:8px;margin-top:10px;overflow-x:auto}
    .rvl .rvl-photos img{width:84px;height:84px;border-radius:10px;object-fit:cover;flex:none;background:#eef8ee}
  </style>`;

export async function renderReviewList(of: { vendorId: string } | { productId: string }, locale: string): Promise<string> {
  const found = await reviewsService.listPublicReviews({ ...of, limit: 5 }).catch(() => null);
  if (!found || found.totalReviews === 0 || found.averageRating === null) return "";
  const day = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const average = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(found.averageRating);
  return `${STYLES}<section class="rvl" id="reviews"><h2>What buyers say</h2>
      <p class="rvl-sum"><span class="rvl-stars" aria-hidden="true">★</span> ${average} · ${found.totalReviews} ${found.totalReviews === 1 ? "review" : "reviews"}. Only people with a finished order can review.</p>
      <ul>${found.items.map((item) => `<li><b>${esc(item.buyerDisplayName)}</b><span class="rvl-stars" role="img" aria-label="${item.rating} out of 5 stars">${"★".repeat(item.rating)}${"☆".repeat(5 - item.rating)}</span> <small>${esc(day.format(item.createdAt))}</small>${item.comment ? `<br />${esc(item.comment)}` : ""}${item.photos.length > 0 ? `<div class="rvl-photos">${item.photos.map((url, at) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><img ${photoSrc(url, "list")} alt="Photo ${at + 1} from ${esc(item.buyerDisplayName)}" loading="lazy" /></a>`).join("")}</div>` : ""}</li>`).join("")}</ul>
    </section>`;
}
