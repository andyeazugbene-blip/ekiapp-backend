/**
 * How many WhatsApp messages a seller may still send. Meta charges Eki for each
 * one, so there is a limit per seller and a most that Eki spends in 30 days.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { whatsAppConnected } from "../../lib/whatsapp";
import { launchSettingsService } from "../admin/launch-settings.service";
import { membershipTrialService } from "../subscriptions/membership-trial.service";

const DAYS_30 = 30 * 86_400_000;

export const whatsAppOn = async (): Promise<boolean> => whatsAppConnected() && (await launchSettingsService.isOn("SELLER_WHATSAPP"));

export interface WhatsAppAllowance { limit: number; left: number }

async function hasMembership(vendorId: string, now: Date): Promise<boolean> {
  const trial = await prisma.membershipTrial.count({ where: { vendorId, endedAt: null, endsAt: { gt: now } } });
  return trial > 0 || membershipTrialService.isPaidMember(vendorId);
}

/** Null when this seller can't use WhatsApp at all. Messages still waiting to go out are already counted. */
export async function whatsAppAllowance(vendor: { id: string; isTest: boolean }, now = new Date(), client: Prisma.TransactionClient = prisma): Promise<WhatsAppAllowance | null> {
  if (vendor.isTest || !(await whatsAppOn())) return null;
  const [member, cents, most] = await Promise.all([
    hasMembership(vendor.id, now), launchSettingsService.get("WHATSAPP_PRICE_CENTS"), launchSettingsService.get("WHATSAPP_MOST_EUR"),
  ]);
  const limit = await launchSettingsService.get(member ? "WHATSAPP_MEMBER_MESSAGES" : "WHATSAPP_FREE_MESSAGES");
  const counted = { channel: "WHATSAPP", OR: [{ status: "WAITING" }, { status: "SENT", sentAt: { gte: new Date(now.getTime() - DAYS_30) } }] };
  const mine = await client.sellerCampaignRecipient.count({ where: { ...counted, vendorId: vendor.id } });
  const everyone = await client.sellerCampaignRecipient.count({ where: counted });
  return { limit, left: Math.max(0, Math.min(limit - mine, Math.floor((most * 100) / cents) - everyone)) };
}
