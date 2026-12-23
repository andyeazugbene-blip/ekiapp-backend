import { AsyncLocalStorage } from "node:async_hooks";

import { Prisma } from "@prisma/client";

/** No free database connection in time, or the transaction ran out of time and was undone. Either way nothing was saved. */
const NO_ROOM = new Set(["P2024", "P2028"]);

/**
 * Two transactions wanted the same rows and the database let only one through.
 * Nothing was saved, so it is safe to try again. Prisma reports it as P2034 for
 * its own queries and as P2010 with the database's code for raw ones. An order
 * number we made up that turns out to be taken is the same thing: the next try
 * makes another one.
 *
 * A deadlock often arrives as an "unknown" error that only names the database's code. 25P02 is the
 * same race seen one step later: a step inside the transaction lost it, that step's error was only
 * logged, and the database then refused the rest.
 */
export function lostRace(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientUnknownRequestError) return /code: "(40001|40P01|25P02)"/.test(error.message);
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034" || NO_ROOM.has(error.code)) return true;
  if (error.code === "P2002") return /orderNumber|(^|[_,])reference([_,]|$)/.test(String((error.meta as { target?: unknown } | undefined)?.target ?? ""));
  const code = (error.meta as { code?: unknown } | undefined)?.code;
  return error.code === "P2010" && (code === "40001" || code === "40P01");
}

/**
 * A short wait of random length before the next try. Buyers who collided once
 * would collide again if they all came back at the same moment. The room to spread out
 * keeps growing: a kitchen that shares its link gets dozens of buyers in one second.
 */
export const waitAfterLostRace = (attempt: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(2500, 40 * 2 ** attempt)));

/** Runs a transaction again when another one won the same rows. Only for work that is all inside one transaction. */
export async function retryLostRace<T>(work: () => Promise<T>, retries = 6): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= retries || !lostRace(error)) throw error;
      await waitAfterLostRace(attempt);
    }
  }
}

/**
 * For writing down money that has already moved, so it tries longer. Two payments landing together must both be saved,
 * and a clash over a row both wanted to add first (a seller's wallet, say) is settled by looking
 * again. If it still clashes it really is the same thing twice, and the caller answers that.
 *
 * One at a time on this server, because these all touch the same few tables and mostly collide when a busy cooking
 * day is paid for. Only the try itself holds the turn, not the wait before the next one.
 */
export async function settleOnce<T>(work: () => Promise<T>): Promise<T> {
  for (let clashes = 0; ; clashes += 1) {
    try {
      return await retryLostRace(() => inTurn("money", work), 15);
    } catch (error) {
      if (clashes >= 2 || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      await waitAfterLostRace(clashes);
    }
  }
}

const queues = new Map<string, Promise<unknown>>();
const holding = new AsyncLocalStorage<Set<string>>();

/**
 * Work with the same key on this server waits its turn instead of colliding. It only saves time: two servers
 * can still collide, so the work inside must stay safe on its own and be ready to try again.
 * Work that already has the turn keeps it: waiting for itself would never end.
 */
export async function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const held = holding.getStore();
  if (held?.has(key)) return work();
  const start = () => holding.run(new Set([...(held ?? []), key]), work);
  const mine = (queues.get(key) ?? Promise.resolve()).then(start, start);
  const settled = mine.catch(() => undefined);
  queues.set(key, settled);
  try {
    return await mine;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}
