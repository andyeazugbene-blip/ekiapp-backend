import { AppError } from "../../shared/errors/app-error";
import { UPLOAD_ENTITY_TYPES } from "./uploads.types";
import type { CompleteUploadInput, RequestUploadInput, UploadCategory, UploadEntityType } from "./uploads.types";

const ALLOWED_CATEGORIES: Set<string> = new Set(["product", "avatar", "cover", "verification", "message", "dispute_evidence", "delivery_proof", "review"]);

const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const ALLOWED_DOC_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

export function validateRequestUploadInput(input: unknown): RequestUploadInput {
  if (!input || typeof input !== "object") {
    throw new AppError("Invalid request body", 400);
  }
  const raw = input as Record<string, unknown>;

  if (typeof raw.filename !== "string" || raw.filename.trim().length === 0) {
    throw new AppError("Invalid filename", 400);
  }

  if (typeof raw.contentType !== "string" || raw.contentType.trim().length === 0) {
    throw new AppError("Invalid contentType", 400);
  }

  if (typeof raw.category !== "string" || !ALLOWED_CATEGORIES.has(raw.category)) {
    throw new AppError("Invalid category (product, avatar, cover, verification, message, dispute_evidence, delivery_proof, review)", 400);
  }

  const category = raw.category as UploadCategory;
  const contentType = raw.contentType.trim().toLowerCase();

  // Validate content type based on category
  if (category === "verification" || category === "dispute_evidence") {
    if (!ALLOWED_DOC_TYPES.has(contentType)) {
      throw new AppError("Verification documents must be JPEG, PNG, WebP, or PDF", 400);
    }
  } else {
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      throw new AppError("Images must be JPEG, PNG, WebP, or GIF", 400);
    }
  }

  return {
    filename: raw.filename.trim(),
    contentType,
    category,
  };
}

export function validateCompleteUploadInput(input: unknown): CompleteUploadInput {
  if (!input || typeof input !== "object") {
    throw new AppError("Invalid request body", 400);
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.assetId !== "string" || raw.assetId.trim().length === 0) {
    throw new AppError("Invalid assetId", 400);
  }
  if (typeof raw.key !== "string" || raw.key.trim().length === 0) {
    throw new AppError("Invalid key", 400);
  }
  const sizeBytes = raw.sizeBytes === undefined ? undefined : Number(raw.sizeBytes);
  if (sizeBytes !== undefined && (!Number.isInteger(sizeBytes) || sizeBytes <= 0)) {
    throw new AppError("Invalid sizeBytes", 400);
  }
  let entityType: UploadEntityType | undefined;
  let entityId: string | undefined;
  if (raw.entityType !== undefined && raw.entityType !== null && raw.entityType !== "") {
    if (typeof raw.entityType !== "string" || !(UPLOAD_ENTITY_TYPES as readonly string[]).includes(raw.entityType)) {
      throw new AppError("Invalid entityType", 400);
    }
    if (typeof raw.entityId !== "string" || raw.entityId.trim().length === 0 || raw.entityId.length > 64) {
      throw new AppError("entityId is required with entityType", 400);
    }
    entityType = raw.entityType as UploadEntityType;
    entityId = raw.entityId.trim();
  }
  return { assetId: raw.assetId.trim(), key: raw.key.trim(), sizeBytes, entityType, entityId };
}
