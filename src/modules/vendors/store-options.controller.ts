import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { isAway } from "./store-break";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const NOTE_MAX = 160;
const FIRST_SECTIONS = ["meals", "foodstuffs"] as const;

async function read(userId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    select: {
      id: true, awaySince: true, awayUntil: true, awayNote: true, firstSection: true,
      _count: { select: { products: { where: { isActive: true, meal: { is: null }, experience: { is: null } } }, meals: { where: { status: "LIVE" } } } },
    },
  });
  if (!vendor) throw new AppError("Vendor profile required", 403);
  const away = isAway(vendor);
  return {
    away,
    awayUntil: away && vendor.awayUntil ? vendor.awayUntil.toISOString().slice(0, 10) : null,
    awayNote: away ? vendor.awayNote : null,
    firstSection: FIRST_SECTIONS.find((section) => section === vendor.firstSection) ?? null,
    /** The question about sections only means something with both on sale. */
    hasMeals: vendor._count.meals > 0,
    hasBoth: vendor._count.products > 0 && vendor._count.meals > 0,
  };
}

function userId(request: Request): string {
  if (!request.user) throw new AppError("Unauthorized", 401);
  return request.user.id;
}

/** GET /api/vendors/me/store-options */
export async function getStoreOptions(request: Request, response: Response): Promise<void> {
  response.json(await read(userId(request)));
}

/** PUT /api/vendors/me/store-options: only what is sent changes. */
export async function setStoreOptions(request: Request, response: Response): Promise<void> {
  const owner = userId(request);
  const input = (request.body ?? {}) as Record<string, unknown>;
  const data: { awaySince?: Date | null; awayUntil?: Date | null; awayNote?: string | null; firstSection?: string | null } = {};
  if (input.away !== undefined) {
    if (typeof input.away !== "boolean") throw new AppError("Choose to start or end your break", 400);
    data.awaySince = input.away ? new Date() : null;
    data.awayUntil = null;
    data.awayNote = null;
    if (input.away && input.awayNote !== undefined && input.awayNote !== null) {
      if (typeof input.awayNote !== "string") throw new AppError("Write your message in words", 400);
      const note = input.awayNote.replace(/\s+/g, " ").trim();
      if (note.length > NOTE_MAX) throw new AppError(`Keep your message under ${NOTE_MAX} letters`, 400);
      data.awayNote = note || null;
    }
    if (input.away && input.awayUntil !== undefined && input.awayUntil !== null) {
      const back = typeof input.awayUntil === "string" && DAY.test(input.awayUntil) ? new Date(`${input.awayUntil}T00:00:00Z`) : null;
      if (!back || Number.isNaN(back.getTime()) || back.toISOString().slice(0, 10) !== input.awayUntil) throw new AppError("Choose the day you open again", 400);
      if (back.getTime() <= Date.now()) throw new AppError("Choose a day after today to open again", 400);
      if (back.getTime() > Date.now() + 366 * DAY_MS) throw new AppError("Choose a day within the next year", 400);
      data.awayUntil = back;
    }
  }
  if (input.firstSection !== undefined) {
    if (input.firstSection !== null && !FIRST_SECTIONS.some((section) => section === input.firstSection)) throw new AppError("Choose which section opens first", 400);
    data.firstSection = input.firstSection as string | null;
  }
  await read(owner);
  await prisma.vendor.update({ where: { userId: owner }, data });
  response.json(await read(owner));
}
