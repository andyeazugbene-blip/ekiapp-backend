/** WhatsApp Business messages, sent through Meta's own Cloud API. Nothing is sent until every key below is set. */
import crypto from "crypto";

import { constantTimeEqual } from "../shared/utils/crypto";

const TIMEOUT_MS = 10_000;

function settings() {
  const { WHATSAPP_TOKEN: token, WHATSAPP_PHONE_NUMBER_ID: numberId, WHATSAPP_APP_SECRET: secret, WHATSAPP_VERIFY_TOKEN: verifyToken, WHATSAPP_SELLER_TEMPLATE: template } = process.env;
  return token && numberId && secret && verifyToken && template ? { token, numberId, template, language: process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en" } : null;
}

export const whatsAppConnected = (): boolean => settings() !== null;

/** One line each: a template value is plain text inside an approved message. */
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

export type WhatsAppResult = { ok: true; id: string | null } | { ok: false; error: string };

/**
 * Sends the approved seller message. Its body has three gaps (kitchen, title,
 * message) and its button opens Eki's link with `linkToken` at the end.
 * Accepted by Meta isn't delivered: that comes later, on the webhook.
 */
export async function sendSellerWhatsApp(input: { to: string; storeName: string; title: string; message: string; linkToken: string }): Promise<WhatsAppResult> {
  const config = settings();
  if (!config) return { ok: false, error: "whatsapp_not_connected" };
  const base = process.env.WHATSAPP_API_URL || "https://graph.facebook.com/v27.0";
  const text = (value: string) => ({ type: "text", text: oneLine(value) });
  try {
    const response = await fetch(`${base}/${encodeURIComponent(config.numberId)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({
        messaging_product: "whatsapp", recipient_type: "individual", to: input.to, type: "template",
        template: {
          name: config.template, language: { code: config.language },
          components: [
            { type: "body", parameters: [text(input.storeName), text(input.title), text(input.message)] },
            { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: encodeURIComponent(input.linkToken) }] },
          ],
        },
      }),
    });
    const body = (await response.json().catch(() => null)) as { messages?: { id?: string }[]; error?: { code?: number } } | null;
    // Meta's own words can repeat the phone number, so only its code is kept.
    if (!response.ok) return { ok: false, error: `whatsapp_${body?.error?.code ?? response.status}` };
    return { ok: true, id: body?.messages?.[0]?.id ?? null };
  } catch {
    return { ok: false, error: "whatsapp_no_answer" };
  }
}

export function verifyWhatsAppSignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  return constantTimeEqual(header.slice(7), crypto.createHmac("sha256", secret).update(rawBody).digest("hex"));
}

const DIAL_CODES: Record<string, string> = {
  AD: "376", AL: "355", AT: "43", AU: "61", BA: "387", BE: "32", BG: "359", CA: "1", CH: "41", CY: "357", CZ: "420", DE: "49", DK: "45", EE: "372",
  ES: "34", FI: "358", FR: "33", GB: "44", GH: "233", GR: "30", HR: "385", HU: "36", IE: "353", IS: "354", IT: "39", KE: "254", LI: "423", LT: "370",
  LU: "352", LV: "371", MC: "377", MD: "373", ME: "382", MK: "389", MT: "356", NG: "234", NL: "31", NO: "47", PL: "48", PT: "351", RO: "40", RS: "381",
  SE: "46", SI: "386", SK: "421", SM: "378", US: "1", ZA: "27",
};

/** "07700 900123" typed in the UK becomes "+447700900123". Null when it can't be a full number. */
export function whatsAppNumber(typed: string, country: string | null): string | null {
  const plain = typed.replace(/\(0\)/g, "").replace(/[^\d+]/g, "");
  const code = country ? DIAL_CODES[country] : undefined;
  let digits: string;
  if (plain.startsWith("+")) digits = plain.slice(1);
  else if (plain.startsWith("00")) digits = plain.slice(2);
  else if (!code) return null;
  else if (plain.startsWith(code) && plain.length >= code.length + 9) digits = plain;
  else digits = code + plain.replace(/^0/, "");
  return /^[1-9]\d{8,14}$/.test(digits) ? `+${digits}` : null;
}
