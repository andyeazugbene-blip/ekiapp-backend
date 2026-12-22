import { Prisma } from "@prisma/client";

/**
 * Two transactions wanted the same rows and the database let only one through.
 * Nothing was saved, so it is safe to try again. Prisma reports it as P2034 for
 * its own queries and as P2010 with the database's code for raw ones.
 */
export function lostRace(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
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
