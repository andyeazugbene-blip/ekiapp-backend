/**
 * Home Cook handbook, app download incentive: "The one reminder email (day 7,
 * if the buyer hasn't installed) is sent only to buyers who ticked marketing
 * consent for that seller." Runs in the daily sweep.
 */
import { env } from "../../config/env";
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { commsPauseService } from "../communications/comms-pause.service";
import { communicationService } from "../communications/communication.service";
import { sellerPermissionService } from "../communications/seller-permission.service";
import { appWelcomeService, WELCOME_DAYS } from "./app-welcome.service";

export const REMINDER_EVENT = "app_welcome_reminder";
const DAY = 86400_000;

export async function sendAppWelcomeReminders(now = new Date()): Promise<{ sent: number; skipped: number }> {
  if (!(await launchSettingsService.isOn("WEB_APP_PROMPTS")) || (await commsPauseService.isCommsPaused())) return { sent: 0, skipped: 0 };
  // Seven days after the order, with two days' grace if a run was missed. The log stops a second send.
  const orders = await prisma.order.findMany({
    where: {
      createdAt: { gte: new Date(now.getTime() - 9 * DAY), lt: new Date(now.getTime() - 7 * DAY) },
      isTest: false,
      vendorId: { not: null },
      status: { notIn: ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] },
      checkout: { metadata: { path: ["source"], equals: "public_store" } },
    },
    select: { buyerId: true, vendorId: true, createdAt: true, checkout: { select: { metadata: true } }, buyer: { select: { email: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  let sent = 0;
  let skipped = 0;
  const seen = new Set<string>();
  for (const order of orders) {
    const vendorId = order.vendorId as string;
    const key = `${order.buyerId}|${vendorId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const placedInApp = (order.checkout?.metadata as { placedInApp?: unknown } | null)?.placedInApp === true;
    const title = `App reminder: ${vendorId}`;
    const [installed, saved, already, states] = await Promise.all([
      prisma.pushToken.count({ where: { userId: order.buyerId } }),
      prisma.appWelcomeGrant.count({ where: { userId: order.buyerId, vendorId } }),
      prisma.communicationLog.count({ where: { recipientId: order.buyerId, eventKey: REMINDER_EVENT, title } }),
      sellerPermissionService.statesFor(vendorId, [order.buyerId]),
    ]);
    const permission = states.get(order.buyerId);
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { storeName: true, isTest: true } });
    if (!vendor || placedInApp || vendor.isTest || installed > 0 || saved > 0 || already > 0 || permission?.state !== "granted") {
      skipped += 1;
      continue;
    }
    const unsubscribeUrl = sellerPermissionService.unsubscribeUrl(permission.permissionId);
    const until = new Date(order.createdAt.getTime() + WELCOME_DAYS * DAY).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
    const template = emailTemplates.appWelcomeReminder({
      storeName: vendor.storeName,
      offer: await appWelcomeService.offerText(vendorId),
      until,
      getAppUrl: `${env.frontendUrl}/get-app`,
      unsubscribeUrl,
    });
    const result = await enqueueEmail({
      to: order.buyer.email,
      subject: template.subject,
      html: template.html,
      headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    await communicationService.logOnly({
      recipientId: order.buyerId,
      recipientType: "BUYER",
      eventKey: REMINDER_EVENT,
      channel: "email",
      title,
      body: template.subject,
      status: result.ok ? "SENT" : "FAILED",
      providerRef: result.ok ? result.id ?? null : null,
      statusDetail: result.ok ? "provider_accepted" : result.error ?? "send_failed",
    });
    if (result.ok) sent += 1;
  }
  return { sent, skipped };
}
