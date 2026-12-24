import type { NextFunction, Request, Response } from "express";

import { authService } from "../modules/auth/auth.service";

/**
 * Simple in-memory rate limiter compatible with CommonJS (no ESM deps).
 * For production with multiple instances, replace with Redis-based logic.
 */

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  message: { error: string };
  skip?: (request: Request) => boolean;
  /** Who the count belongs to. The network address unless given. */
  who?: (request: Request) => string;
  /** Give an attempt back when it worked, so only failed ones add up. It counts while it runs, so sending many at once gains nothing. */
  onlyFailures?: boolean;
}) {
  const store = new Map<string, RateLimitEntry>();

  // Cleanup expired entries every minute
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store) {
      if (entry.resetAt <= now) store.delete(key);
    }
  }, 60_000).unref();

  return (request: Request, response: Response, next: NextFunction): void => {
    if (options.skip?.(request)) {
      next();
      return;
    }
    const key = options.who?.(request) ?? request.ip ?? "unknown";
    const now = Date.now();

    let entry = store.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + options.windowMs };
      store.set(key, entry);
    }

    entry.count++;

    // Standard headers
    response.setHeader("RateLimit-Limit", options.max);
    response.setHeader("RateLimit-Remaining", Math.max(0, options.max - entry.count));
    response.setHeader("RateLimit-Reset", Math.ceil(entry.resetAt / 1000));

    if (entry.count > options.max) {
      response.status(429).json(options.message);
      return;
    }

    if (options.onlyFailures) {
      const counted = entry;
      response.on("finish", () => { if (response.statusCode < 400) counted.count--; });
    }

    next();
  };
}

const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MESSAGE = { error: "Too many authentication attempts, please try again later." };

/** Resets, codes and links: every request counts, because each one can send an email. A signed-in person has their own count. */
export const authRateLimiter = createRateLimiter({ windowMs: AUTH_WINDOW_MS, max: 10, message: AUTH_MESSAGE, who: personOrNetwork });

/**
 * Signing in and joining. Ten wrong tries lock a network out for 15 minutes, as before.
 * Tries that work don't use those up, because phones on one mobile network or
 * event Wi-Fi share an address, but a network still has an overall ceiling.
 */
export const signInRateLimiter = [
  createRateLimiter({ windowMs: AUTH_WINDOW_MS, max: 60, message: AUTH_MESSAGE }),
  createRateLimiter({ windowMs: AUTH_WINDOW_MS, max: 10, message: AUTH_MESSAGE, onlyFailures: true }),
];

/** Its own count, so a busy coming-soon page on shared Wi-Fi can't lock anyone out of signing in. */
export const publicInterestRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: "Too many requests. Please try again later." },
});

/** Requests that send or check an emailed code, away from the sign-in limit. */
export const emailCodeRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 100_000 : 20,
  message: { error: "Too many attempts. Please try again later." },
});

/** Pages the Eki app opens, checking the app's signed pass. Its own count: opening a checkout must not use up a network's sign-in attempts. */
export const appPassRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 100_000 : 60,
  message: { error: "Too many requests. Please try again in a minute." },
});

/** Poll votes from the web. Anonymous votes count as interest only, but stop one person flooding a poll. */
export const pollVoteRateLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 100_000 : 30,
  message: { error: "Too many votes from here. Please try again later." },
});

export const paymentsRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: { error: "Too many payment requests, please try again later." },
});

/** The signed-in person, from a token this server signed. Anything else is counted by network address. */
function signedInPerson(request: Request): string | null {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  try {
    return `user:${authService.verifyToken(header.slice("Bearer ".length).trim()).sub}`;
  } catch {
    return null;
  }
}

function personOrNetwork(request: Request): string {
  return signedInPerson(request) ?? request.ip ?? "unknown";
}

/** Payment and email companies call these from a few addresses. Each checks the sender's signature itself. */
const SIGNED_WEBHOOKS = /^\/api\/(stripe|paystack|resend)\/webhook\/?(\?|$)/;

export const generalRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  // Workstream 3 investigation (community-buy-routes.test.ts full-suite
  // flakiness): confirmed via instrumentation that this is NOT cross-file
  // or cross-worker shared state — Vitest reloads this module fresh for
  // every test file (verified: one MODULE_LOAD per file, distinct closure/
  // Map each time). The real cause is simpler: community-buy-routes.test.ts
  // alone makes ~100 genuine HTTP requests against this exact middleware in
  // a single run (real Express app + supertest, not mocked), landing right
  // at — and, once WS3 added one more request-level test, occasionally
  // over — this production ceiling. Raised only when NODE_ENV=test (which
  // src/tests/setup.ts sets and no real deployment ever does).
  // A signed-in person has their own count, so shoppers on one network never
  // use up each other's. Visitors who aren't signed in share their network's.
  max: process.env.NODE_ENV === "test" ? 100_000 : 300,
  who: personOrNetwork,
  message: { error: "Too many requests, please try again later." },
  // Admin panel traffic has its own, higher budget (adminRateLimiter): one admin
  // page legitimately makes several calls (permissions, action-centre badges, data).
  skip: (request) => request.originalUrl.startsWith("/api/admin") || SIGNED_WEBHOOKS.test(request.originalUrl),
});

// Authenticated admin panel API: generous per-IP budget, still bounded.
export const adminRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 100_000 : 600,
  message: { error: "Too many requests, please try again later." },
  skip: (request) => !request.originalUrl.startsWith("/api/admin"),
});

// Gift card code redemption: tight per-IP limit to blunt code-guessing.
export const giftCardRedeemRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 100_000 : 10,
  message: { error: "Too many redemption attempts, please try again later." },
});
