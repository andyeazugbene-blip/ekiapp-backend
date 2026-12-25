import { Router } from "express";
import type { Request, Response } from "express";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { verifyWhatsAppSignature } from "../../lib/whatsapp";
import { asyncHandler } from "../../shared/utils/async-handler";
import { constantTimeEqual } from "../../shared/utils/crypto";
import { sellerPermissionService } from "./seller-permission.service";

export const whatsAppWebhookRouter = Router();

interface Status { id?: string; status?: string; timestamp?: string; errors?: { code?: number }[] }
interface Inbound { from?: string; text?: { body?: string }; button?: { text?: string } }
interface Change { value?: { metadata?: { phone_number_id?: string }; statuses?: Status[]; messages?: Inbound[] } }

const STOP = /^\s*(stop|stop all|stopall|unsubscribe|end|quit|cancel|stopp|arr[eê]t|basta)\s*[.!]*\s*$/i;

async function applyStatus(status: Status): Promise<void> {
  if (!status.id) return;
  const log = await prisma.communicationLog.findFirst({ where: { providerRef: status.id, channel: "whatsapp" }, select: { id: true } });
  if (!log) return;
  const at = Number(status.timestamp) > 0 ? new Date(Number(status.timestamp) * 1000) : new Date();
  if (status.status === "delivered" || status.status === "read") {
    await prisma.communicationLog.updateMany({ where: { id: log.id, status: { in: ["QUEUED", "SENT"] } }, data: { status: "DELIVERED", deliveredAt: at } });
  } else if (status.status === "failed") {
    const reason = `whatsapp_${status.errors?.[0]?.code ?? "failed"}`;
    const failed = await prisma.communicationLog.updateMany({ where: { id: log.id, status: { in: ["QUEUED", "SENT"] } }, data: { status: "FAILED", statusDetail: reason } });
    // Not delivered, so it isn't counted as sent and gives its place in the allowance back.
    if (failed.count > 0) await prisma.sellerCampaignRecipient.updateMany({ where: { logId: log.id, status: "SENT" }, data: { status: "FAILED", reason } });
  }
}

export async function handleWhatsAppWebhook(request: Request, response: Response): Promise<void> {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret) {
    logger.error("WhatsApp webhook received but WHATSAPP_APP_SECRET is not set");
    response.status(503).json({ error: "Webhook is not configured" });
    return;
  }
  const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
  if (!verifyWhatsAppSignature(raw, request.header("x-hub-signature-256"), secret)) {
    response.status(400).json({ error: "Invalid signature" });
    return;
  }
  let changes: Change[];
  try {
    const event = JSON.parse(raw.toString("utf8")) as { entry?: { changes?: Change[] }[] };
    changes = (event.entry ?? []).flatMap((entry) => entry.changes ?? []);
  } catch {
    response.status(400).json({ error: "Invalid body" });
    return;
  }
  // A failure here returns 500, so Meta tries again. Every update is safe to repeat.
  for (const { value } of changes) {
    if (value?.metadata?.phone_number_id && value.metadata.phone_number_id !== process.env.WHATSAPP_PHONE_NUMBER_ID) continue;
    for (const message of value?.messages ?? []) {
      if (message.from && STOP.test(message.text?.body ?? message.button?.text ?? "")) await sellerPermissionService.stopNumber(`+${message.from.replace(/\D/g, "")}`);
    }
    for (const status of value?.statuses ?? []) await applyStatus(status);
  }
  response.status(200).json({ received: true });
}

/** Meta calls this once, when the owner connects the webhook. */
whatsAppWebhookRouter.get("/webhook", (request, response) => {
  const expected = process.env.WHATSAPP_VERIFY_TOKEN;
  const given = request.query["hub.verify_token"];
  const challenge = request.query["hub.challenge"];
  if (!expected || request.query["hub.mode"] !== "subscribe" || typeof given !== "string" || !constantTimeEqual(given, expected) || typeof challenge !== "string" || !/^\w{1,200}$/.test(challenge)) {
    response.sendStatus(403);
    return;
  }
  response.type("text/plain").send(challenge);
});
whatsAppWebhookRouter.post("/webhook", asyncHandler(handleWhatsAppWebhook));
