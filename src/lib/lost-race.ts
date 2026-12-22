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
