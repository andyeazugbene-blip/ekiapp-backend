import { Prisma } from "@prisma/client";

/**
 * Two transactions wanted the same rows and the database let only one through.
 * Nothing was saved, so it is safe to try again. Prisma reports it as P2034 for
 * its own queries and as P2010 with the database's code for raw ones. An order
 * number we made up that turns out to be taken is the same thing: the next try
 * makes another one.
 */
export function lostRace(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  if (error.code === "P2002") return /orderNumber|(^|[_,])reference([_,]|$)/.test(String((error.meta as { target?: unknown } | undefined)?.target ?? ""));
  const code = (error.meta as { code?: unknown } | undefined)?.code;
  return error.code === "P2010" && (code === "40001" || code === "40P01");
}

/**
 * A short wait of random length before the next try. Buyers who collided once
 * would collide again if they all came back at the same moment.
 */
export const waitAfterLostRace = (attempt: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(400, 40 * 2 ** attempt)));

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
 */
export async function settleOnce<T>(work: () => Promise<T>): Promise<T> {
  for (let clashes = 0; ; clashes += 1) {
    try {
      return await retryLostRace(work, 15);
    } catch (error) {
      if (clashes >= 2 || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      await waitAfterLostRace(clashes);
    }
  }
}
