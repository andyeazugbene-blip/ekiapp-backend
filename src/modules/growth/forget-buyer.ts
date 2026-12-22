import type { Prisma } from "@prisma/client";

/**
 * A deleted account leaves no email or phone behind in the offers it was given.
 * The rows stay, because orders and a seller's budget are counted from them.
 * Its reviews can no longer be put on a seller's cards.
 */
export async function forgetBuyer(tx: Pick<Prisma.TransactionClient, "$executeRaw" | "review">, userId: string): Promise<void> {
  await tx.$executeRaw`UPDATE "NewBuyerClaim" SET "contactKey" = 'deleted:' || id, "phoneKey" = NULL WHERE "userId" = ${userId}`;
  await tx.$executeRaw`UPDATE "AppWelcomeGrant" SET "contactKey" = 'deleted:' || id WHERE "userId" = ${userId}`;
  await tx.review.updateMany({ where: { buyerId: userId, shareOk: true }, data: { shareOk: false, shareOkAt: null, shareWording: null } });
}
