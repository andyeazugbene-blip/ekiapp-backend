import crypto from "crypto";

import { Prisma } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../errors/app-error";

/**
 * Counts tries in the database, so the limit is the same whichever copy of the
 * server answers. A count kept in one copy's memory starts again on the next.
 */
const keyOf = (name: string) => crypto.createHash("sha256").update(name).digest("hex");

/** Unit tests replace the database, so shared counts are off there unless a test asks for them. */
const active = () => process.env.NODE_ENV !== "test" || process.env.SHARED_COUNTS === "on";

/** A slow database must not hold up every sign-in while it counts. */
const PATIENCE_MS = 1000;
function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("took too long")), PATIENCE_MS); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export interface SharedCount { count: number; resetAt: Date }

/** Adds one and returns the new total. Null when the count can't be kept: the caller's own limit still applies. */
export async function countOne(name: string, windowMs: number): Promise<SharedCount | null> {
  if (!active()) return null;
  const now = new Date();
  const ends = new Date(now.getTime() + windowMs);
  try {
    const count = prisma.$queryRaw<SharedCount[]>(Prisma.sql`
      INSERT INTO "RequestCount" ("key", "count", "resetAt") VALUES (${keyOf(name)}, 1, ${ends})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "RequestCount"."resetAt" <= ${now} THEN 1 ELSE "RequestCount"."count" + 1 END,
        "resetAt" = CASE WHEN "RequestCount"."resetAt" <= ${now} THEN ${ends} ELSE "RequestCount"."resetAt" END
      RETURNING "count", "resetAt"`);
    const [row] = await inTime(count);
    // Old rows are of no use to anyone. Now and then is enough.
    if (crypto.randomInt(200) === 0) await prisma.requestCount.deleteMany({ where: { resetAt: { lt: now } } });
    return row ?? null;
  } catch (error) {
    logger.warn("Shared request count unavailable", { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Gives one try back. */
export async function uncountOne(name: string): Promise<void> {
  if (!active()) return;
  await prisma.requestCount.updateMany({ where: { key: keyOf(name), count: { gt: 0 } }, data: { count: { decrement: 1 } } }).catch(() => undefined);
}

/** True while there are tries left. */
export async function allowance(name: string, max: number, windowMs: number): Promise<boolean> {
  const seen = await countOne(name, windowMs);
  return !seen || seen.count <= max;
}

const HOUR_MS = 60 * 60_000;
const CODE_MESSAGE = "We've already sent several codes. Use the newest one, or try again in an hour.";

/**
 * How many codes one email address or phone can be sent. Counted for the address
 * itself, so changing network doesn't help someone who floods an inbox or keeps
 * asking for new codes to guess.
 */
export async function allowCode(kind: string, contact: string, max = 6): Promise<void> {
  if (!(await allowance(`code:${kind}:${contact.trim().toLowerCase()}`, max, HOUR_MS))) {
    throw new AppError(CODE_MESSAGE, 429, undefined, "TOO_MANY_CODES");
  }
}
