import { env } from "../../config/env";
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { readSignedId, signId } from "../../shared/utils/signed-id";

const PURPOSE = "store-question";

/** The private page for one web question: its messages and a box to write back. */
export const questionUrl = (conversationId: string): string => `${env.frontendUrl}/question/${signId(PURPOSE, conversationId)}`;
export const readQuestionToken = (token: string): string | null => readSignedId(PURPOSE, token);

/** Someone who asked from the web may not have the app, so the answer goes to their email too. */
export async function emailWebAnswer(conversationId: string, buyerId: string, storeName: string, text: string): Promise<void> {
  try {
    const buyer = await prisma.user.findUnique({ where: { id: buyerId }, select: { email: true, vendor: { select: { id: true } } } });
    if (!buyer || buyer.vendor) return;
    const mail = emailTemplates.storeAnswer({ storeName, text, url: questionUrl(conversationId) });
    await enqueueEmail({ to: buyer.email, subject: mail.subject, html: mail.html });
  } catch (error) {
    logger.error("Could not email a store's answer", { conversationId, errorMessage: error instanceof Error ? error.message : String(error) });
  }
}
