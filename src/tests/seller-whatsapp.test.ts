/** Sellers' WhatsApp messages: the number, the send, the limits and STOP. */
import crypto from "crypto";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ permissionMany: vi.fn(), logFind: vi.fn(), logMany: vi.fn(), recipientMany: vi.fn(), recipientCount: vi.fn(), trialCount: vi.fn(), get: vi.fn(), isOn: vi.fn(), paid: vi.fn() }));
vi.mock("../lib/prisma", () => ({
  prisma: {
    sellerPermission: { updateMany: m.permissionMany }, communicationLog: { findFirst: m.logFind, updateMany: m.logMany },
    sellerCampaignRecipient: { updateMany: m.recipientMany, count: m.recipientCount }, membershipTrial: { count: m.trialCount },
  },
}));
vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn: m.isOn, get: m.get } }));
vi.mock("../modules/subscriptions/membership-trial.service", () => ({ membershipTrialService: { isPaidMember: m.paid } }));

import { sendSellerWhatsApp, whatsAppNumber } from "../lib/whatsapp";
import { handleWhatsAppWebhook } from "../modules/communications/whatsapp-webhook.routes";
import { whatsAppAllowance } from "../modules/growth/whatsapp-allowance";

const connect = () => {
  for (const [key, value] of Object.entries({ WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "111", WHATSAPP_APP_SECRET: "shh", WHATSAPP_VERIFY_TOKEN: "v", WHATSAPP_SELLER_TEMPLATE: "seller_news" })) vi.stubEnv(key, value);
};
beforeEach(() => { vi.resetAllMocks(); connect(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("the number typed at checkout", () => {
  it.each([
    ["07700 900123", "GB", "+447700900123"], ["+44 (0)7700 900123", "GB", "+447700900123"], ["0044 7700 900123", "FR", "+447700900123"],
    ["333 123 4567", "IT", "+393331234567"], ["447700900123", "GB", "+447700900123"], ["(415) 555-0100", "US", "+14155550100"],
  ])("%s in %s becomes %s", (typed, country, full) => expect(whatsAppNumber(typed, country)).toBe(full));
  it.each([["123", "GB"], ["07700 900123", null], ["", "GB"]])("refuses %s in %s", (typed, country) => expect(whatsAppNumber(typed, country)).toBeNull());
});

describe("sending", () => {
  const message = { to: "+447700900123", storeName: "Mama's Kitchen", title: "Sunday jollof", message: "Hot\nand   fresh", linkToken: "a.b+c" };
  it("uses the approved message, on one line, with Eki's link", async () => {
    const send = vi.fn(async () => ({ ok: true, json: async () => ({ messages: [{ id: "wamid.1" }] }) }));
    vi.stubGlobal("fetch", send);
    expect(await sendSellerWhatsApp(message)).toEqual({ ok: true, id: "wamid.1" });
    const [url, init] = send.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toContain("/111/messages");
    const { template, type } = JSON.parse(init.body);
    expect(type).toBe("template");
    expect(template.components[0].parameters.map((entry: { text: string }) => entry.text)).toEqual(["Mama's Kitchen", "Sunday jollof", "Hot and fresh"]);
    expect(template.components[1].parameters[0].text).toBe("a.b%2Bc");
  });
  it("keeps only Meta's error code, and sends nothing before it is connected", async () => {
    const send = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 131026, message: "to +447700900123" } }) }));
    vi.stubGlobal("fetch", send);
    expect(await sendSellerWhatsApp(message)).toEqual({ ok: false, error: "whatsapp_131026" });
    vi.stubEnv("WHATSAPP_TOKEN", "");
    expect(await sendSellerWhatsApp(message)).toEqual({ ok: false, error: "whatsapp_not_connected" });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("how many are left", () => {
  const set = (values: Record<string, number>) => m.get.mockImplementation(async (key: string) => values[key]);
  const values = { WHATSAPP_PRICE_CENTS: 10, WHATSAPP_MOST_EUR: 5, WHATSAPP_FREE_MESSAGES: 20, WHATSAPP_MEMBER_MESSAGES: 100 };
  beforeEach(() => { m.isOn.mockResolvedValue(true); m.trialCount.mockResolvedValue(0); m.paid.mockResolvedValue(false); set(values); });
  it("counts the seller's own limit", async () => {
    m.recipientCount.mockResolvedValue(8);
    expect(await whatsAppAllowance({ id: "v1", isTest: false })).toEqual({ limit: 20, left: 12 });
  });
  it("stops at the most Eki spends, across all sellers", async () => {
    m.trialCount.mockResolvedValue(1);
    m.recipientCount.mockResolvedValueOnce(2).mockResolvedValueOnce(47);
    expect(await whatsAppAllowance({ id: "v1", isTest: false })).toEqual({ limit: 100, left: 3 });
  });
  it("is closed for demo stores, when switched off and before it is connected", async () => {
    expect(await whatsAppAllowance({ id: "v1", isTest: true })).toBeNull();
    m.isOn.mockResolvedValueOnce(false);
    expect(await whatsAppAllowance({ id: "v1", isTest: false })).toBeNull();
    vi.stubEnv("WHATSAPP_SELLER_TEMPLATE", "");
    expect(await whatsAppAllowance({ id: "v1", isTest: false })).toBeNull();
  });
});

describe("what WhatsApp tells us back", () => {
  const post = async (value: object, secret = "shh") => {
    const body = Buffer.from(JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: "111" }, ...value } }] }] }));
    const signature = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
    const response = { code: 0, status(code: number) { this.code = code; return this; }, json() { return this; } };
    await handleWhatsAppWebhook({ body, header: () => signature } as unknown as Request, response as unknown as Response);
    return response.code;
  };
  it.each(["STOP", " stop. ", "Unsubscribe"])("%s ends every seller's messages to that number", async (words) => {
    expect(await post({ messages: [{ from: "447700900123", text: { body: words } }] })).toBe(200);
    expect(m.permissionMany).toHaveBeenCalledWith(expect.objectContaining({ where: { destination: "+447700900123", channel: "WHATSAPP", status: "GRANTED" } }));
  });
  it("leaves other replies alone, and refuses an unsigned call", async () => {
    await post({ messages: [{ from: "447700900123", text: { body: "Please don't stop cooking" } }] });
    expect(await post({ messages: [{ from: "447700900123", text: { body: "STOP" } }] }, "wrong")).toBe(400);
    expect(m.permissionMany).not.toHaveBeenCalled();
  });
  it("counts a message that never arrived as failed", async () => {
    m.logFind.mockResolvedValue({ id: "log1" });
    m.logMany.mockResolvedValue({ count: 1 });
    await post({ statuses: [{ id: "wamid.1", status: "failed", errors: [{ code: 131026 }] }] });
    expect(m.recipientMany).toHaveBeenCalledWith({ where: { logId: "log1", status: "SENT" }, data: { status: "FAILED", reason: "whatsapp_131026" } });
  });
});
