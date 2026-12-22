/**
 * What buyers search for (handbook 9 and 9a), kept so that nobody can be picked out:
 * no account, address or IP is stored, only a one-way code that changes every
 * month, the words, the country and the town. Sellers only ever see a word once
 * enough different people have searched for it. Deleted after 90 days.
 */
import crypto from "crypto";

import { env } from "../../config/env";
import { keepAlive } from "../../lib/after-response";
import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { resolveMarketCode } from "../../shared/currency";

export const MIN_SEARCHERS = 5;
const KEEP_DAYS = 90;
const DAY = 86_400_000;

/** One spelling per search: lower case, no accents or symbols. Null when it isn't worth keeping. */
export function cleanTerm(raw: string): string | null {
  const term = raw.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\s'-]/g, " ").replace(/\s+/g, " ").trim();
  return term.length >= 3 && term.length <= 40 && !/[@\d]/.test(raw) ? term : null;
}

const visitor = (identity: string, now: Date): string =>
  crypto.createHmac("sha256", env.jwtSecret).update(`demand-search:${now.toISOString().slice(0, 7)}:${identity}`).digest("base64url").slice(0, 22);

export const demandSearches = {
  /** Never throws and never slows the search down. */
  note(raw: string | undefined, who: { userId?: string; ip?: string; agent?: string; country?: string }): void {
    const term = raw ? cleanTerm(raw) : null;
    if (!term || (!who.userId && !who.ip)) return;
    const work = this.record(term, who).catch((error) => logger.warn("Search not counted", serializeError(error)));
    keepAlive()?.(work);
  },

  async record(term: string, who: { userId?: string; ip?: string; agent?: string; country?: string }, now = new Date()): Promise<void> {
    let country = who.country && /^[A-Z]{2}$/.test(who.country) ? who.country : null;
    let place = "";
    if (who.userId) {
      const [user, address] = await Promise.all([
        prisma.user.findUnique({ where: { id: who.userId }, select: { role: true, isTest: true, country: true, vendor: { select: { id: true } } } }),
        prisma.buyerAddress.findFirst({ where: { buyerId: who.userId, removedAt: null }, select: { city: true }, orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }] }),
      ]);
      // Sellers look up their own dishes; only buyers' searches are demand.
      if (!user || user.isTest || user.role !== "BUYER" || user.vendor) return;
      country = resolveMarketCode(user.country) ?? country;
      place = address?.city.trim().toLowerCase().slice(0, 60) ?? "";
    }
    if (!country) return;
    const visitorKey = visitor(who.userId ?? `${who.ip}|${who.agent ?? ""}`, now);
    const day = new Date(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
    // Searching as you type sends "jol", "jollo", "jollof". Only the longest one is kept.
    const today = await prisma.demandSearch.findMany({ where: { visitorKey, day }, select: { id: true, term: true } });
    if (today.length >= 30 || today.some((row) => row.term.startsWith(term))) return;
    const shorter = today.filter((row) => term.startsWith(row.term)).map((row) => row.id);
    if (shorter.length > 0) await prisma.demandSearch.deleteMany({ where: { id: { in: shorter } } });
    await prisma.demandSearch.createMany({ data: [{ day, term, country, place, visitorKey }], skipDuplicates: true });
  },

  /** Words searched for by enough different people, nearest first: the seller's town if it has enough, else the country. */
  async top(country: string, town: string | null, days: number, now = new Date()): Promise<{ area: "TOWN" | "COUNTRY"; items: { term: string; people: number }[] }> {
    const rows = await prisma.demandSearch.findMany({ where: { country, day: { gte: new Date(now.getTime() - days * DAY) } }, select: { term: true, place: true, day: true, visitorKey: true }, take: 50_000, orderBy: { day: "desc" } });
    const count = (list: typeof rows) => {
      const seen = new Map<string, Map<string, Set<string>>>();
      for (const row of list) {
        const months = seen.get(row.term) ?? new Map<string, Set<string>>();
        const month = row.day.toISOString().slice(0, 7);
        months.set(month, (months.get(month) ?? new Set<string>()).add(row.visitorKey));
        seen.set(row.term, months);
      }
      // Codes change each month, so the busiest month is the only count that can't include someone twice.
      return [...seen].map(([term, months]) => ({ term, people: Math.max(...[...months.values()].map((keys) => keys.size)) })).filter((row) => row.people >= MIN_SEARCHERS).sort((a, b) => b.people - a.people || a.term.localeCompare(b.term)).slice(0, 8);
    };
    const near = town ? count(rows.filter((row) => row.place === town.trim().toLowerCase())) : [];
    return near.length > 0 ? { area: "TOWN", items: near } : { area: "COUNTRY", items: count(rows) };
  },

  async cleanUp(now = new Date()): Promise<{ deleted: number }> {
    const gone = await prisma.demandSearch.deleteMany({ where: { day: { lt: new Date(now.getTime() - KEEP_DAYS * DAY) } } });
    return { deleted: gone.count };
  },
};
