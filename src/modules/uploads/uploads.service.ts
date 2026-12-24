import crypto from "crypto";

import { generatePresignedRead, deleteStoredObject, generatePresignedUpload, isStorageConfigured, storedObjectInfo } from "../../lib/storage";
import { AppError } from "../../shared/errors/app-error";
import type { CompleteUploadInput, RequestUploadInput, UploadUrlResponse } from "./uploads.types";
import { prisma } from "../../lib/prisma";

const MAX_SIZES: Record<string, number> = {
  product: 5 * 1024 * 1024,
  avatar: 2 * 1024 * 1024,
  cover: 5 * 1024 * 1024,
  verification: 10 * 1024 * 1024,
  message: 5 * 1024 * 1024,
  dispute_evidence: 10 * 1024 * 1024,
  delivery_proof: 5 * 1024 * 1024,
  review: 5 * 1024 * 1024,
};

function generateKey(userId: string, input: RequestUploadInput): string {
  // The ending comes from the kind of file we allowed, never from the name we were given.
  const safeExt = mimeToExt(input.contentType);
  const hash = crypto.randomBytes(8).toString("hex");
  const timestamp = Date.now();
  return `${input.category}/${userId}/${timestamp}-${hash}${safeExt}`;
}

function mimeToExt(mime: string): string {
  const map: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "application/pdf": ".pdf",
  };
  return map[mime] ?? ".bin";
}

/** A photo or PDF never starts like a web page, a script or a program. */
function looksHarmful(bytes: Buffer): boolean {
  const text = bytes.toString("latin1").replace(/^\u00ef\u00bb\u00bf/, "").trimStart().toLowerCase();
  return text.startsWith("<") || text.startsWith("#!") || text.startsWith("mz") || bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
}

/**
 * Best-effort "what is this upload attached to" for the Content Review queue
 * (handbook 7). Client-supplied product ids are only accepted when the caller
 * owns the product; avatar/cover/verification are inferred from the owner.
 */
async function resolveEntity(
  userId: string,
  category: string,
  input: CompleteUploadInput,
): Promise<{ entityType: string; entityId: string } | null> {
  try {
    if (category === "avatar") return { entityType: "user", entityId: userId };
    if (category === "cover" || category === "verification") {
      const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
      if (vendor) return { entityType: category === "cover" ? "store" : "vendor_verification", entityId: vendor.id };
      return null;
    }
    if (input.entityType && input.entityId) {
      if (input.entityType === "product") {
        const product = await prisma.product.findFirst({ where: { id: input.entityId, vendor: { userId } }, select: { id: true } });
        return product ? { entityType: "product", entityId: product.id } : null;
      }
      if (input.entityType === "message" || input.entityType === "review") {
        return { entityType: input.entityType, entityId: input.entityId };
      }
    }
  } catch {
    // Linking is best-effort; never fail an upload over it.
  }
  return null;
}

export const uploadsService = {
  async requestUploadUrl(userId: string, input: RequestUploadInput): Promise<UploadUrlResponse> {
    // If storage is not configured, return a clear error instead of fake URLs
    if (!isStorageConfigured()) {
      throw new AppError(
        "File upload is not available. Storage service is not configured.",
        503,
      );
    }

    const key = generateKey(userId, input);
    const result = await generatePresignedUpload(key, input.contentType, input.category);

    if (!result) {
      throw new AppError("Failed to generate upload URL", 502);
    }

    const asset = await prisma.uploadAsset.create({
      data: {
        ownerId: userId,
        category: input.category,
        key: result.key,
        publicUrl: result.publicUrl ?? null,
        contentType: input.contentType,
        status: "REQUESTED",
      },
    });

    return { ...result, assetId: asset.id };
  },

  async completeUpload(userId: string, input: CompleteUploadInput): Promise<{ assetId: string; key: string; publicUrl?: string; privateReadUrl?: string }> {
    const asset = await prisma.uploadAsset.findUnique({ where: { id: input.assetId } });
    if (!asset || asset.ownerId !== userId || asset.key !== input.key) {
      throw new AppError("Upload asset not found", 404);
    }
    if (asset.status === "COMPLETED") {
      return {
        assetId: asset.id,
        key: asset.key,
        publicUrl: asset.publicUrl ?? undefined,
        privateReadUrl: asset.category === "verification" ? await generatePresignedRead(asset.key) : undefined,
      };
    }

    const maxSize = MAX_SIZES[asset.category] ?? MAX_SIZES.product;
    if (input.sizeBytes && input.sizeBytes > maxSize) {
      await prisma.uploadAsset.update({ where: { id: asset.id }, data: { status: "FAILED", sizeBytes: input.sizeBytes } });
      throw new AppError(`File is too large for ${asset.category} uploads`, 413);
    }

    const stored = await storedObjectInfo(asset.key);
    if (!stored) {
      throw new AppError("Uploaded object was not found in storage", 409);
    }
    // Checked against what is really there: the size and type in the request are only what the sender says.
    const refuse = async (message: string, status: number): Promise<never> => {
      await deleteStoredObject(asset.key).catch(() => undefined);
      await prisma.uploadAsset.update({ where: { id: asset.id }, data: { status: "FAILED", sizeBytes: stored.sizeBytes } });
      throw new AppError(message, status);
    };
    if (stored.sizeBytes !== null && stored.sizeBytes > maxSize) await refuse(`File is too large for ${asset.category} uploads`, 413);
    const realType = stored.contentType?.split(";")[0].trim().toLowerCase();
    if ((realType && realType !== asset.contentType) || looksHarmful(stored.firstBytes)) await refuse("This file isn't a photo or PDF we can accept.", 415);

    const entity = await resolveEntity(userId, asset.category, input);

    const completed = await prisma.uploadAsset.update({
      where: { id: asset.id },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        sizeBytes: stored.sizeBytes ?? input.sizeBytes ?? asset.sizeBytes,
        ...(entity ? { entityType: entity.entityType, entityId: entity.entityId } : {}),
      },
    });

    return {
      assetId: completed.id,
      key: completed.key,
      publicUrl: completed.publicUrl ?? undefined,
      privateReadUrl: completed.category === "verification" ? await generatePresignedRead(completed.key) : undefined,
    };
  },

  async listAdminUploads(query: { category?: string; status?: string }) {
    return prisma.uploadAsset.findMany({
      where: {
        ...(query.category ? { category: query.category } : {}),
        ...(query.status ? { status: query.status as "REQUESTED" | "COMPLETED" | "FAILED" } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
  },

  async getAdminReadUrl(assetId: string) {
    const asset = await prisma.uploadAsset.findUnique({ where: { id: assetId } });
    if (!asset || asset.status !== "COMPLETED") {
      throw new AppError("Completed upload asset not found", 404);
    }
    return {
      asset,
      readUrl: asset.category === "verification"
        ? await generatePresignedRead(asset.key)
        : asset.publicUrl ?? await generatePresignedRead(asset.key),
    };
  },
};
