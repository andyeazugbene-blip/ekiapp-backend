import type { PushToken } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";

const PUSH_STATUSES = new Set(["denied", "undetermined", "unsupported", "error"]);

export const pushTokensService = {
  async register(userId: string, token: string, platform?: string): Promise<PushToken> {
    // Validate Expo push token format
    if (!token.startsWith("ExponentPushToken[") && !token.startsWith("ExpoPushToken[")) {
      throw new AppError("Invalid Expo push token format", 400);
    }

    // token is globally unique — a device installation belongs to exactly
    // one user at a time. If this exact token was previously registered
    // under a DIFFERENT user (logout, then a different account signs in on
    // the same device), re-registering it here reassigns it to the current
    // user instead of leaving a stale second row that would keep pushing
    // to a device its old owner is no longer signed into.
    const saved = await prisma.pushToken.upsert({
      where: { token },
      update: { userId, platform },
      create: { userId, token, platform },
    });
    await prisma.user.update({ where: { id: userId }, data: { pushStatus: "registered", pushStatusDetail: platform ?? null, pushStatusAt: new Date() } });
    return saved;
  },

  /** The app reports why it couldn't register a phone, so support can see why push isn't arriving. */
  async recordStatus(userId: string, status: string, detail?: string) {
    if (!PUSH_STATUSES.has(status)) throw new AppError("Unknown push status", 400);
    await prisma.user.update({
      where: { id: userId },
      data: { pushStatus: status, pushStatusDetail: detail ? detail.slice(0, 300) : null, pushStatusAt: new Date() },
    });
  },

  async remove(userId: string, token: string): Promise<void> {
    const result = await prisma.pushToken.deleteMany({
      where: { userId, token },
    });
    if (result.count === 0) {
      throw new AppError("Push token not found", 404);
    }
  },
};
