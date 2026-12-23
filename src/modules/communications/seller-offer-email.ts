import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { storeUrl } from "../public-stores/public-seo";
import { commsPauseService } from "./comms-pause.service";
import { communicationService } from "./communication.service";
import { sellerPermissionService } from "./seller-permission.service";

const EVENT_KEY = "vendor_offer_email";

/** One store's offer to one buyer who ticked that store's email box. Never throws. */
export async function sendSellerOfferEmail(
  vendor: { id: string; storeName: string; storeSlug: string },
  recipient: { buyerId: string; email: string; permissionId: string },
  message: string,
  repeatCutoff: Date,
): Promise<"sent" | "alreadySent" | "failed"> {
  try {
    if (await commsPauseService.isCommsPaused()) return "failed";
    const title = `An offer from ${vendor.storeName}`;
    const repeat = await prisma.communicationLog.findFirst({
      where: { recipientId: recipient.buyerId, eventKey: EVENT_KEY, title, body: message, status: { not: "FAILED" }, createdAt: { gte: repeatCutoff } },
      select: { id: true },
    });
    if (repeat) return "alreadySent";

    const unsubscribeUrl = sellerPermissionService.unsubscribeUrl(recipient.permissionId);
    const template = emailTemplates.sellerOffer({ storeName: vendor.storeName, storeUrl: storeUrl(vendor.storeSlug), message, unsubscribeUrl });
    const result = await enqueueEmail({
      to: recipient.email,
      subject: template.subject,
      html: template.html,
      headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    await communicationService.logOnly({
      recipientId: recipient.buyerId,
      recipientType: "BUYER",
      eventKey: EVENT_KEY,
      channel: "email",
      title,
      body: message,
      status: result.ok ? "SENT" : "FAILED",
      providerRef: result.ok ? result.id ?? null : null,
      statusDetail: result.ok ? "provider_accepted" : result.error ?? "send_failed",
    });
    return result.ok ? "sent" : "failed";
  } catch (error) {
    logger.warn("Seller offer email not sent", { vendorId: vendor.id, buyerId: recipient.buyerId, error: String(error) });
    return "failed";
  }
}
