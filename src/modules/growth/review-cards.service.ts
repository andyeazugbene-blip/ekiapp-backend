/**
 * Handbook M07, "What your buyers said": a card from a real review, made only
 * when the buyer said yes. The words are the buyer's own and can't be edited.
 * The buyer can take the yes back at any time, and the card page then stops
 * working. Saying yes is never needed to leave a review and earns nothing.
 */
import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { esc } from "../public-stores/page-widgets";
import { publicOrigin } from "../public-stores/public-seo";
import { baseStyles } from "../public-stores/public-stores.page";
import { lines, renderSvgSharePage, shortLink, type CardFormat } from "../public-stores/share-cards";
import { shareWording } from "../reviews/review-share";
import { dishTitle } from "../home-cook/meal-orders";
import { photosOf, saveWebReviewPhoto } from "../reviews/review-photos";
import { reviewsService } from "../reviews/reviews.service";

const firstName = (name: string) => name.trim().split(/\s+/)[0] || "A buyer";
const REVIEW = { id: true, rating: true, comment: true, status: true, shareOk: true, photoIds: true } as const;

/** The different dishes or listings in one order, for "by dish" reviews. */
export const dishesOf = (items: { productId: string; productTitle: string; mealSnapshot: unknown }[]): { id: string; name: string }[] =>
  [...new Map(items.map((item) => [item.productId, { id: item.productId, name: dishTitle(item) }])).values()];

/** What the buyer sees for one order: their review, or a blank form. */
export async function reviewForOrder(userId: string, orderId: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, buyerId: userId, guestLinkPending: false }, select: { vendorId: true } });
  if (!order?.vendorId) throw new AppError("Order not found", 404);
  const [vendor, review, sharing, items] = await Promise.all([
    prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeName: true } }),
    prisma.review.findFirst({ where: { buyerId: userId, orderId }, orderBy: { createdAt: "desc" }, select: REVIEW }),
    launchSettingsService.isOn("HOME_COOK"),
    prisma.orderItem.findMany({ where: { orderId }, select: { productId: true, productTitle: true, mealSnapshot: true }, orderBy: { createdAt: "asc" } }),
  ]);
  const photos = review ? (await photosOf([review])).get(review.id) ?? [] : [];
  return { vendorId: order.vendorId, review: review && { ...review, photoIds: undefined, photos }, dishes: dishesOf(items), meal: items.some((item) => item.mealSnapshot !== null), sharing, wording: shareWording(vendor?.storeName ?? "The seller") };
}

export async function setReviewShare(userId: string, reviewId: string, on: boolean) {
  const review = await prisma.review.findFirst({ where: { id: reviewId, buyerId: userId }, select: { id: true, vendorId: true } });
  if (!review) throw new AppError("Review not found", 404);
  const vendor = await prisma.vendor.findUnique({ where: { id: review.vendorId }, select: { storeName: true } });
  const row = await prisma.review.update({ where: { id: review.id }, data: { shareOk: on, shareOkAt: on ? new Date() : null, shareWording: on ? shareWording(vendor?.storeName ?? "The seller") : null }, select: REVIEW });
  return { review: row };
}

/** Everything the seller may turn into a card, newest first. */
export async function reviewCardsFor(userId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true, storeSlug: true } });
  if (!vendor) throw new AppError("Only sellers can do this", 403);
  const written = { vendorId: vendor.id, status: "APPROVED", comment: { not: null } } as const;
  const [platformOn, rows, notShared] = await Promise.all([
    launchSettingsService.isOn("HOME_COOK"),
    prisma.review.findMany({ where: { ...written, shareOk: true }, orderBy: { createdAt: "desc" }, take: 50 }),
    prisma.review.count({ where: { ...written, shareOk: false } }),
  ]);
  const photos = await photosOf(rows);
  const buyers = await prisma.user.findMany({ where: { id: { in: rows.map((row) => row.buyerId) } }, select: { id: true, name: true } });
  return {
    platformOn,
    notShared,
    items: rows.map((row) => ({
      id: row.id, photos: photos.get(row.id) ?? [], rating: row.rating, quote: row.comment, name: firstName(buyers.find((buyer) => buyer.id === row.buyerId)?.name ?? ""), createdAt: row.createdAt.toISOString(),
      path: `/store/${encodeURIComponent(vendor.storeSlug)}/card/review/${encodeURIComponent(row.id)}`,
    })),
  };
}

export async function reviewCard(slug: string, reviewId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { storeSlug: slug }, select: { id: true, storeName: true, storeSlug: true, isSuspended: true } });
  const review = vendor && !vendor.isSuspended && (await launchSettingsService.isOn("HOME_COOK"))
    ? await prisma.review.findFirst({ where: { id: reviewId, vendorId: vendor.id, status: "APPROVED", shareOk: true, comment: { not: null } } })
    : null;
  if (!vendor || !review?.comment) throw new AppError("This review isn't available to share.", 404);
  const buyer = await prisma.user.findUnique({ where: { id: review.buyerId }, select: { name: true } });
  return { storeName: vendor.storeName, storeSlug: vendor.storeSlug, rating: review.rating, quote: review.comment.replace(/\s+/g, " ").trim(), name: firstName(buyer?.name ?? ""), url: `${publicOrigin()}/store/${encodeURIComponent(vendor.storeSlug)}?src=card` };
}

const STAR = "M0 -26L7.6 -8.1L27 -6.4L12.4 6.4L16.7 25.4L0 15.3L-16.7 25.4L-12.4 6.4L-27 -6.4L-7.6 -8.1Z";

export function reviewSvg(card: { storeName: string; rating: number; quote: string; name: string; url: string }, format: CardFormat): string {
  const story = format === "story";
  const w = 1080;
  const h = story ? 1920 : 1080;
  const parts = [`<path fill="#076B51" d="M0 0H${w}V${h}H0Z"/>`];
  const text = (y: number, size: number, weight: number, fill: string, value: string) => parts.push(`<text x="90" y="${y}" font-family="Inter, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(value)}</text>`);
  lines(card.storeName, 28, 2).forEach((line, i) => text((story ? 180 : 130) + i * 62, 52, 800, "#FFFFFF", line));
  // Short words can be large; long ones step down so the whole quote fits where it can.
  const steps: [number, number, number][] = story ? [[88, 20, 8], [68, 26, 11], [52, 34, 15]] : [[70, 25, 6], [54, 33, 8], [42, 42, 10]];
  const words = `“${card.quote}”`;
  const [size, wide, most] = steps.find(([, max, rows]) => lines(words, max, 99).length <= rows) ?? steps[2];
  const rows = lines(words, wide, most);
  const step = Math.round(size * 1.28);
  const block = rows.length * step;
  const starsY = Math.round(story ? Math.max(420, (h - block) / 2 - 90) : 280);
  for (let i = 0; i < 5; i += 1) parts.push(`<path transform="translate(${117 + i * 66} ${starsY})" d="${STAR}" fill="${i < card.rating ? "#FFE29A" : "#2F8A70"}"/>`);
  rows.forEach((line, i) => text(starsY + 110 + i * step, size, 700, "#FFFFFF", line));
  text(starsY + 110 + block + 20, story ? 46 : 38, 600, "#CFEBDF", `${card.name}, Eki buyer`);
  text(h - (story ? 110 : 64), story ? 40 : 34, 700, "#FFE29A", shortLink(card.url));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
}

export async function getReviewCardPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  const slug = String(request.params.slug ?? "");
  const id = String(request.params.reviewId ?? "");
  const format: CardFormat = request.query.format === "feed" ? "feed" : "story";
  try {
    const card = await reviewCard(slug, id);
    response.status(200).send(renderSvgSharePage({
      storeName: card.storeName, storeSlug: card.storeSlug, heading: "Share this review",
      label: `${card.rating} out of 5 stars for ${card.storeName}. “${card.quote}” ${card.name}.`,
      note: `${card.name} said you may show these words with their first name. They can change their mind, so make a new card each time you post.`,
      message: `“${card.quote}” ${card.name}. Order from ${card.storeName}: ${card.url}`,
      svg: reviewSvg(card, format), photoBox: { x: 0, y: 0, w: 0, h: 0 }, photo: null, format,
      base: `/store/${encodeURIComponent(slug)}/card/review/${encodeURIComponent(id)}`,
    }));
  } catch (error) {
    const missing = (error as { statusCode?: number }).statusCode === 404;
    response.status(missing ? 404 : 500).send(`${baseStyles("Not found | Eki", "Not found")}<div class="shell"><p style="padding:40px 16px">${missing ? "This review can't be shared. The buyer may have changed their mind." : "Something went wrong. Please try again."}</p></div></body></html>`);
  }
}

// ── The private order page on the web ──

/** A guest's review from their private order link. Only a finished order, once. */
export async function postOrderReview(orderId: string, body: Record<string, unknown>) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { buyerId: true, vendorId: true, status: true } });
  if (!order?.vendorId || !(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Order not found", 404);
  if (typeof body.reviewId === "string") return setReviewShare(order.buyerId, body.reviewId, body.shareOk === true);
  if (order.status !== "DELIVERED" && order.status !== "COMPLETED") throw new AppError("You can leave a review once you have your order.", 409);
  const rating = Number(body.rating);
  const comment = typeof body.comment === "string" ? body.comment.trim() : "";
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new AppError("Choose from 1 to 5 stars", 400);
  if (!comment || comment.length > 1000) throw new AppError("Write your review in up to 1,000 characters", 400);
  const items = dishesOf(await prisma.orderItem.findMany({ where: { orderId }, select: { productId: true, productTitle: true, mealSnapshot: true } }));
  // With one dish there is nothing to ask. With more, the buyer can say which one, or leave it about the whole order.
  const productId = items.length === 1 ? items[0].id : items.find((item) => item.id === body.productId)?.id;
  if (await prisma.review.findFirst({ where: { orderId, buyerId: order.buyerId }, select: { id: true } })) throw new AppError("Already reviewed", 409);
  const photoIds = Array.isArray(body.photoIds) ? body.photoIds.filter((id): id is string => typeof id === "string") : [];
  const review = await reviewsService.createReview(order.buyerId, { orderId, vendorId: order.vendorId, productId, rating, comment, shareOk: body.shareOk === true, photoIds });
  return { review: { id: review.id, rating: review.rating, comment: review.comment, status: review.status, shareOk: review.shareOk } };
}

/** One photo for a review that isn't sent yet, from the private order page. */
export async function postOrderReviewPhoto(orderId: string, body: Record<string, unknown>) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { buyerId: true, status: true } });
  if (!order || !(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Order not found", 404);
  if (order.status !== "DELIVERED" && order.status !== "COMPLETED") throw new AppError("You can leave a review once you have your order.", 409);
  return { photo: await saveWebReviewPhoto(orderId, order.buyerId, body.image) };
}
