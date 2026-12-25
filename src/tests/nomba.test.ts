import crypto from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ session: null as null | { provider: string; sealed: string; expiresAt: Date } }));
vi.mock("../lib/prisma", () => {
  const db = {
    $executeRaw: async () => 1,
    providerSession: {
      findUnique: async () => store.session,
      upsert: async ({ create }: { create: { provider: string; sealed: string; expiresAt: Date } }) => { store.session = create; },
    },
  };
  return { prisma: { ...db, $transaction: async (work: (tx: typeof db) => unknown) => work(db) } };
});

import { koboToNaira, nairaToKobo, nomba } from "../lib/nomba";
import { ProviderRefused } from "../lib/provider-refused";

const KEYS = { NOMBA_ACCOUNT_ID: "acc", NOMBA_CLIENT_ID: "cid", NOMBA_CLIENT_SECRET: "secret", NOMBA_WEBHOOK_KEY: "SampleSignatureKey123" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const signedIn = (token = "tok-1") => json(200, { code: "00", data: { access_token: token, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() } });
const web = vi.fn();
/** Answers in order; every sign-in gets a new token unless told otherwise. */
const answers = (...list: (Response | Error)[]) => {
  let signIns = 0;
  web.mockImplementation(async (url: string) => {
    if (url.endsWith("/v1/auth/token/issue")) return signedIn(`tok-${++signIns}`);
    const next = list.shift();
    if (!next || next instanceof Error) throw next ?? new Error("no more answers");
    return next;
  });
};
const calls = () => web.mock.calls.map(([url, init]) => ({ url: String(url), token: init.headers.Authorization as string | undefined, body: init.body ? JSON.parse(init.body) : null })).filter((c) => !c.url.endsWith("/issue"));

beforeEach(() => {
  vi.unstubAllEnvs(); web.mockReset(); vi.stubGlobal("fetch", web); nomba.reset(); store.session = null;
  for (const [name, value] of Object.entries(KEYS)) vi.stubEnv(name, value);
  vi.stubEnv("NOMBA_MODE", "live"); vi.stubEnv("NOMBA_BASE_URL", ""); vi.stubEnv("VERCEL_ENV", "");
});

describe("amounts", () => {
  it("changes kobo to naira without rounding", () => {
    expect([1, 100, 1005, 2_000_000_00, 999_999_999_99].map(koboToNaira)).toEqual(["0.01", "1.00", "10.05", "2000000.00", "999999999.99"]);
    for (const wrong of [0, -5, 1.5, NaN]) expect(() => koboToNaira(wrong)).toThrow();
  });
  it("reads naira back exactly, and refuses anything that isn't a plain amount", () => {
    expect(["202.8", 202.8, "10000.00", "0.29", 1.1, "5.100"].map(nairaToKobo)).toEqual([20280, 20280, 1_000_000, 29, 110, 510]);
    for (const wrong of ["", "1,000.00", "-5", "1e3", "10.005", null, undefined, {}, NaN]) expect(nairaToKobo(wrong)).toBeNull();
  });
});

describe("when it is on", () => {
  it("needs every key", () => {
    expect(nomba.isConfigured()).toBe(true);
    vi.stubEnv("NOMBA_WEBHOOK_KEY", "");
    expect(nomba.isConfigured()).toBe(false);
    expect(nomba.status()).toEqual({ configured: false, detail: "Missing: NOMBA_WEBHOOK_KEY" });
  });
  it("never runs on play money on the live server", () => {
    vi.stubEnv("VERCEL_ENV", "production"); vi.stubEnv("NOMBA_MODE", "sandbox");
    expect(nomba.isConfigured()).toBe(false);
    vi.stubEnv("NOMBA_MODE", "");
    expect(nomba.isConfigured()).toBe(false);
  });
  it("can't be pointed at another address on the live server", async () => {
    vi.stubEnv("VERCEL_ENV", "production"); vi.stubEnv("NOMBA_BASE_URL", "http://evil.test");
    answers(json(200, { code: "00", data: { id: "t", status: "SUCCESS" } }));
    await nomba.findPayment({ orderReference: "r" });
    expect(calls()[0]!.url.startsWith("https://api.nomba.com/")).toBe(true);
  });
});

describe("notices", () => {
  const body = { event_type: "payment_success", requestId: "rq", data: { merchant: { userId: "u", walletId: "w" }, transaction: { transactionId: "t", type: "online_checkout", time: "2025-09-29T10:51:44Z", responseCode: "null", transactionAmount: 10 } } };
  const time = "2025-09-29T10:51:45Z";
  const sign = (key: string) => crypto.createHmac("sha256", key).update(`payment_success:rq:u:w:t:online_checkout:2025-09-29T10:51:44Z::${time}`).digest("base64");
  it("accepts Nomba's signature, in the order its docs give", () => expect(nomba.verifyWebhook(body, sign(KEYS.NOMBA_WEBHOOK_KEY), time)).toBe(true));
  it("refuses another key, another time, a changed id and nothing at all", () => {
    const good = sign(KEYS.NOMBA_WEBHOOK_KEY);
    expect(nomba.verifyWebhook(body, sign("other"), time)).toBe(false);
    expect(nomba.verifyWebhook(body, good, "2030-01-01T00:00:00Z")).toBe(false);
    expect(nomba.verifyWebhook({ ...body, requestId: "rq2" }, good, time)).toBe(false);
    expect(nomba.verifyWebhook(body, "", time)).toBe(false);
    expect(nomba.verifyWebhook(null, good, time)).toBe(false);
  });
});

describe("the session", () => {
  const row = () => json(200, { code: "00", data: { id: "t", status: "SUCCESS" } });
  it("is shared, encrypted, and used until it is refused", async () => {
    answers(row(), row(), json(401, { code: "401" }), row());
    await Promise.all([nomba.findPayment({ orderReference: "a" }), nomba.findPayment({ orderReference: "b" })]);
    expect(new Set(calls().map((c) => c.token))).toEqual(new Set(["Bearer tok-1"]));
    expect(Buffer.from(store.session!.sealed, "base64").toString("latin1")).not.toContain("tok-1");
    await nomba.findPayment({ orderReference: "c" });
    expect(calls().at(-1)!.token).toBe("Bearer tok-2");
  });
  it("another copy of the server uses the saved one instead of ending it", async () => {
    answers(row(), row());
    await nomba.findPayment({ orderReference: "a" });
    nomba.reset();
    await nomba.findPayment({ orderReference: "b" });
    expect(web.mock.calls.filter(([url]) => String(url).endsWith("/issue"))).toHaveLength(1);
  });
});

describe("asking about a payment", () => {
  it("only a real not-found means nobody paid", async () => {
    answers(json(200, { code: "01", description: "Transaction not found", data: null }), json(403, { code: "403", data: null }), json(503, { code: "503", data: null }));
    expect((await nomba.findPayment({ orderReference: "r" })).state).toBe("none");
    await expect(nomba.findPayment({ orderReference: "r" })).rejects.toThrow();
    await expect(nomba.findPayment({ orderReference: "r" })).rejects.toThrow();
  });
  it("an unknown status is never read as paid", async () => {
    const states = ["SUCCESS", "PAYMENT_SUCCESSFUL", "PAYMENT SUCCESSFUL", "PENDING_BILLING", "SOMETHING NEW", "PAYMENT_FAILED", "REFUND"];
    answers(...states.map((status) => json(200, { code: "00", data: { id: "t", status } })));
    const seen = [];
    for (const _ of states) seen.push((await nomba.findPayment({ orderReference: "r" })).state);
    expect(seen).toEqual(["paid", "paid", "paid", "open", "open", "failed", "failed"]);
  });
});

describe("refunds", () => {
  it("sends naira for a part and no amount for all of it", async () => {
    const yes = () => json(200, { code: "00", data: { success: true } });
    answers(yes(), yes());
    await nomba.refund("t", 100_050); await nomba.refund("t");
    expect(calls().map((c) => c.body)).toEqual([{ transactionId: "t", amount: 1000.5 }, { transactionId: "t" }]);
  });
  it("tells a clear no from silence", async () => {
    answers(json(400, { code: "400", description: "not supported" }), json(200, { code: "00", data: { success: false, message: "no" } }));
    await expect(nomba.refund("t")).rejects.toBeInstanceOf(ProviderRefused);
    await expect(nomba.refund("t")).rejects.toBeInstanceOf(ProviderRefused);
    for (const unclear of [json(500, { code: "500" }), json(409, { code: "409" }), json(429, { code: "429" }), json(200, {}), new Response("<html>", { status: 502 }), new TypeError("fetch failed")]) {
      answers(unclear);
      const error = await nomba.refund("t").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ProviderRefused);
    }
  });
});

describe("the buyer's payment page", () => {
  const input = { reference: "eki-1", amountKobo: 1_150_100, email: "a@example.test", callbackUrl: "https://x.test/back", metadata: { orderId: "o" } };
  it("asks in naira", async () => {
    answers(json(200, { code: "00", data: { checkoutLink: "https://checkout.nomba.com/pay/1", orderReference: "nid" } }));
    expect(await nomba.createCheckout(input)).toEqual({ url: "https://checkout.nomba.com/pay/1", orderId: "nid" });
    expect(calls()[0]!.body.order).toMatchObject({ amount: "11501.00", currency: "NGN", orderReference: "eki-1" });
  });
  it("never sends a buyer to anything but a web page", async () => {
    answers(json(200, { code: "00", data: { checkoutLink: "javascript:alert(1)" } }));
    await expect(nomba.createCheckout(input)).rejects.toThrow();
  });
});
