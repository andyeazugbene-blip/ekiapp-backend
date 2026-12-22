import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";

/**
 * Bug fix 2026-10-11 ("prevent duplicate notifications across repeated
 * scheduler runs and overlapping jobs"): a job triggered externally every
 * few minutes (see .github/workflows/automation-scheduler.yml) can, in
 * theory, still be running when the next tick fires — or collide with the
 * combined daily-sweep cron hitting the same job name at the same moment.
 * A real Postgres session advisory lock (pg_try_advisory_lock), one per
 * job NAME, makes a second concurrent call to the SAME job a no-op
 * (`{skipped: true}`) instead of running the detector logic twice in
 * parallel. This is on top of, not instead of, the per-automation DB-level
 * dedupe (AutomationRun.dedupeKey unique constraint) — that one stops a
 * duplicate SEND; this one stops duplicate WORK (two detector passes
 * racing the same eligibility reads) from happening at all.
 *
 * Uses an interactive $transaction specifically so the lock-acquire and
 * lock-release queries are guaranteed to run on the SAME underlying
 * connection — Postgres advisory locks are session-scoped, and two
 * separate pooled queries are not guaranteed to share a session. The job
 * function itself still uses the normal shared `prisma` client for its
 * own work; only the advisory lock pair is pinned to this one connection.
 */
export async function withJobLock(name: string, fn: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${name})) AS locked`;
      if (!rows[0]?.locked) {
        logger.warn(`Cron: ${name} skipped — already running elsewhere (advisory lock held)`);
        return { skipped: true, reason: "already_running" };
      }
      try {
        return await fn();
      } finally {
        await tx.$queryRaw`SELECT pg_advisory_unlock(hashtext(${name}))`;
      }
    },
    { timeout: 120_000, maxWait: 10_000 },
  );
}
