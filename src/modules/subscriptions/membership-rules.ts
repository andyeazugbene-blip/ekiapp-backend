/** Shared by the plan limits and the membership trial; imports no services. */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";

/** A listing counts once, whatever dates, options or tickets it has. */
export const LIVE_LISTING: Prisma.ProductWhereInput = {
  OR: [{ offerType: "FOODSTUFF", isActive: true }, { meal: { status: "LIVE" } }, { chefPackage: { status: "LIVE" } }, { experience: { status: "LIVE" } }],
};

/** The card-free trial, only while it is running. Tolerates test doubles without the table. */
export async function runningTrial(vendorId: string, now = new Date()) {
  const delegate = (prisma as unknown as { membershipTrial?: { findUnique?: (args: unknown) => Promise<unknown> } }).membershipTrial;
  if (!delegate?.findUnique) return null;
  const trial = (await delegate.findUnique({ where: { vendorId } })) as Awaited<ReturnType<typeof prisma.membershipTrial.findUnique>>;
  return trial && !trial.endedAt && trial.endsAt > now ? trial : null;
}
