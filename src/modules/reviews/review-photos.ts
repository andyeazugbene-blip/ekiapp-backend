/** Handbook B09: photos on a review. They are kept as upload ids and shown only while Content review allows them. */
import crypto from "crypto";

import { prisma } from "../../lib/prisma";
import { storePublicObject } from "../../lib/storage";
import { AppError } from "../../shared/errors/app-error";

export const MAX_REVIEW_PHOTOS = 4;
const MAX_BYTES = 3 * 1024 * 1024;

/** The real kind of picture, from its first bytes. What the sender says it is doesn't count. */
export function pictureKind(bytes: Buffer): { type: string; ext: string } | null {
  if (bytes.length > 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { type: "image/jpeg", ext: "jpg" };
  if (bytes.length > 12 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { type: "image/png", ext: "png" };
  if (bytes.length > 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return { type: "image/webp", ext: "webp" };
  return null;
}

/** A photo sent from the private order page, which has no sign-in and so can't use the app's upload links. */
export async function saveWebReviewPhoto(orderId: string, ownerId: string, image: unknown): Promise<{ id: string; url: string }> {
  const bytes = typeof image === "string" && image.length < MAX_BYTES * 1.4 ? Buffer.from(image.replace(/^data:[^,]*,/, ""), "base64") : null;
  if (!bytes || bytes.length > MAX_BYTES) throw new AppError("This photo is too large. Choose a smaller one.", 413);
  const kind = pictureKind(bytes);
  if (!kind) throw new AppError("Choose a JPEG, PNG or WebP photo.", 400);
  const folder = `review/${ownerId}/${orderId}-`;
  // A few spare, so changing your mind about a photo doesn't lock the form.
  if ((await prisma.uploadAsset.count({ where: { ownerId, category: "review", key: { startsWith: folder } } })) >= MAX_REVIEW_PHOTOS * 3) throw new AppError("That's a lot of photos for one order. Use the ones you've added.", 429);
  const key = `${folder}${crypto.randomBytes(8).toString("hex")}.${kind.ext}`;
  const url = await storePublicObject(key, bytes, kind.type);
  const asset = await prisma.uploadAsset.create({ data: { ownerId, category: "review", key, publicUrl: url, contentType: kind.type, sizeBytes: bytes.length, status: "COMPLETED", completedAt: new Date() }, select: { id: true } });
  return { id: asset.id, url };
}

/** Only the buyer's own finished review uploads, and never one used somewhere else. */
export async function usablePhotos(buyerId: string, wanted: string[]): Promise<string[]> {
  const ids = [...new Set(wanted)];
  if (ids.length === 0) return [];
  if (ids.length > MAX_REVIEW_PHOTOS) throw new AppError(`Add up to ${MAX_REVIEW_PHOTOS} photos.`, 400);
  const found = await prisma.uploadAsset.count({ where: { id: { in: ids }, ownerId: buyerId, category: "review", status: "COMPLETED", entityId: null, moderationStatus: { notIn: ["REMOVED", "REJECTED"] } } });
  if (found !== ids.length) throw new AppError("One of your photos didn't upload. Remove it and add it again.", 400);
  return ids;
}

/** Links to show, keyed by review. A photo taken down in Content review is left out. */
export async function photosOf(reviews: { id: string; photoIds?: string[] }[]): Promise<Map<string, string[]>> {
  const ids = reviews.flatMap((review) => review.photoIds ?? []);
  if (ids.length === 0) return new Map();
  const assets = await prisma.uploadAsset.findMany({ where: { id: { in: ids }, moderationStatus: { notIn: ["REMOVED", "REJECTED"] } }, select: { id: true, publicUrl: true } });
  const urls = new Map(assets.map((asset) => [asset.id, asset.publicUrl]));
  return new Map(reviews.map((review) => [review.id, (review.photoIds ?? []).flatMap((id) => urls.get(id) ?? [])]));
}
