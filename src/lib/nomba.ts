import crypto from "crypto";

import { constantTimeEqual } from "../shared/utils/crypto";
import { logger } from "./logger";
import { prisma } from "./prisma";
import { ProviderRefused } from "./provider-refused";

/**
 * Nomba, the payment company for Nigeria. Amounts are kobo here and naira on Nomba's side.
 * Does nothing until its keys are set. Docs: https://developer.nomba.com
 */

const TIMEOUT_MS = 15_000;
/** A session lasts 30 minutes. Nomba asks for a new one at least 5 minutes before that. */
const RENEW_EARLY_MS = 5 * 60_000;
const BANKS_FOR_MS = 12 * 60 * 60_000;

const isLiveServer = () => (process.env.VERCEL_ENV ? process.env.VERCEL_ENV === "production" : process.env.NODE_ENV === "production");
const isSandbox = () => (process.env.NOMBA_MODE ?? "sandbox").trim().toLowerCase() !== "live";

function settings() {
  const accountId = process.env.NOMBA_ACCOUNT_ID?.trim() ?? "";
  const clientId = process.env.NOMBA_CLIENT_ID?.trim() ?? "";
  const clientSecret = process.env.NOMBA_CLIENT_SECRET?.trim() ?? "";
  const webhookKey = process.env.NOMBA_WEBHOOK_KEY?.trim() ?? "";
  const missing = !accountId || !clientId || !clientSecret || !webhookKey;
  // Play money must never pay for a real order.
  if (missing || (isLiveServer() && isSandbox())) return null;
  const base = (!isLiveServer() && process.env.NOMBA_BASE_URL?.trim()) || (isSandbox() ? "https://sandbox.nomba.com" : "https://api.nomba.com");
  return { accountId, clientId, clientSecret, webhookKey, base: base.replace(/\/+$/, "") };
}

type Settings = NonNullable<ReturnType<typeof settings>>;

function required(): Settings {
  const found = settings();
  if (!found) throw new Error("Nomba is not configured");
  return found;
}

// ─── Money ──────────────────────────────────────────────────────────────────

export function koboToNaira(kobo: number): string {
  if (!Number.isSafeInteger(kobo) || kobo <= 0) throw new Error("Amount must be a whole number of kobo above zero");
  return `${Math.floor(kobo / 100)}.${String(kobo % 100).padStart(2, "0")}`;
}

/** Null when it isn't a plain amount with at most two decimals. */
export function nairaToKobo(naira: unknown): number | null {
  const text = typeof naira === "number" ? String(naira) : typeof naira === "string" ? naira.trim() : "";
  const match = /^(\d{1,12})(?:\.(\d{1,2})0*)?$/.exec(text);
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : null;
}

// ─── Session ────────────────────────────────────────────────────────────────

const sealKey = (config: Settings) => Buffer.from(crypto.hkdfSync("sha256", config.clientSecret, config.accountId, "eki nomba session", 32));

function seal(config: Settings, token: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sealKey(config), iv);
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

/** Null when it was sealed with other keys, for example before they were changed. */
function unseal(config: Settings, sealed: string): string | null {
  try {
    const raw = Buffer.from(sealed, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", sealKey(config), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

let held: { token: string; until: number } | null = null;
let renewing: Promise<string> | null = null;

async function signIn(config: Settings): Promise<{ token: string; expiresAt: Date }> {
  const answer = await send(config, "POST", "/v1/auth/token/issue", {
    grant_type: "client_credentials", client_id: config.clientId, client_secret: config.clientSecret,
  }, null);
  const data = answer.data as { access_token?: unknown; expiresAt?: unknown } | null;
  if (!answer.ok || typeof data?.access_token !== "string") throw new Error(`Nomba sign-in failed (${answer.status})`);
  const stated = typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : NaN;
  return { token: data.access_token, expiresAt: new Date(Number.isNaN(stated) ? Date.now() + 25 * 60_000 : stated) };
}

/** Nomba keeps one session per business: a second sign-in ends the first. So one server signs in and the rest share it. */
async function renew(config: Settings, refused?: string): Promise<string> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('nomba-session'))`;
    const saved = await tx.providerSession.findUnique({ where: { provider: "nomba" } });
    const shared = saved && saved.expiresAt.getTime() - RENEW_EARLY_MS > Date.now() ? unseal(config, saved.sealed) : null;
    if (saved && shared && shared !== refused) {
      held = { token: shared, until: saved.expiresAt.getTime() - RENEW_EARLY_MS };
      return shared;
    }
    const { token, expiresAt } = await signIn(config);
    const sealed = seal(config, token);
    await tx.providerSession.upsert({ where: { provider: "nomba" }, create: { provider: "nomba", sealed, expiresAt }, update: { sealed, expiresAt } });
    held = { token, until: expiresAt.getTime() - RENEW_EARLY_MS };
    return token;
  }, { timeout: TIMEOUT_MS + 5_000, maxWait: TIMEOUT_MS });
}

async function session(config: Settings, refused?: string): Promise<string> {
  if (held && held.until > Date.now() && held.token !== refused) return held.token;
  renewing ??= renew(config, refused).finally(() => { renewing = null; });
  return renewing;
}

// ─── Requests ───────────────────────────────────────────────────────────────

interface Answer { ok: boolean; status: number; code: string; data: unknown; message: string }

async function send(config: Settings, method: "GET" | "POST", path: string, body: unknown, token: string | null): Promise<Answer> {
  const response = await fetch(`${config.base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", accountId: config.accountId, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "error",
  });
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const code = String(json?.code ?? "");
  return {
    ok: response.ok && ["00", "200", "201"].includes(code),
    status: response.status,
    code,
    data: json?.data ?? null,
    message: String(json?.description ?? json?.message ?? "").slice(0, 200),
  };
}

async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
  const config = required();
  const token = await session(config);
  const answer = await send(config, method, path, body, token);
  // Turned away at the door, so nothing happened and asking again is safe.
  return answer.status === 401 ? send(config, method, path, body, await session(config, token)) : answer;
}

/** Too early, too late, too many, or "already exists": none of these says whether something happened. */
const UNCLEAR = new Set([408, 409, 425, 429]);

/** Nomba understood the request and turned it down, as opposed to breaking half way. */
const turnedDown = (answer: Answer) => !answer.ok && answer.status < 500 && !UNCLEAR.has(answer.status) && answer.code !== "" && !/^(5|409)/.test(answer.code);

function fail(what: string, answer: Answer): never {
  const text = `${what}: ${answer.message || "no reason given"} (${answer.status}/${answer.code || "none"})`;
  if (turnedDown(answer)) throw new ProviderRefused(text);
  throw new Error(text);
}

const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");

// ─── What Eki uses ──────────────────────────────────────────────────────────

export interface NombaPayment {
  state: "paid" | "open" | "failed" | "none";
  transactionId: string;
  orderReference: string;
  orderId: string;
  /** All the buyer paid, Nomba's fee included when the buyer covers it. */
  paidKobo: number | null;
  feeKobo: number;
  currency: string;
  status: string;
}

function paymentState(status: string): NombaPayment["state"] {
  const clean = status.toUpperCase().replace(/[\s-]+/g, "_");
  if (clean === "SUCCESS" || clean === "PAYMENT_SUCCESSFUL") return "paid";
  if (/FAIL|CANCEL|REFUND|REVERS|DECLIN|EXPIRED/.test(clean)) return "failed";
  return "open";
}

export interface NombaBank { code: string; name: string }
let banks: { list: NombaBank[]; until: number } | null = null;

export const nomba = {
  isConfigured(): boolean {
    return settings() !== null;
  },

  /** For the Admin status page. Never returns a key. */
  status(): { configured: boolean; detail: string } {
    if (settings()) return { configured: true, detail: isSandbox() ? "Test keys (play money)" : "Live keys" };
    const names = ["NOMBA_ACCOUNT_ID", "NOMBA_CLIENT_ID", "NOMBA_CLIENT_SECRET", "NOMBA_WEBHOOK_KEY"].filter((name) => !process.env[name]?.trim());
    if (names.length === 4) return { configured: false, detail: "Not configured" };
    return { configured: false, detail: names.length ? `Missing: ${names.join(", ")}` : "Test keys can't be used on the live server" };
  },

  async ping(): Promise<void> {
    await session(required());
  },

  async createCheckout(input: { reference: string; amountKobo: number; email: string; callbackUrl: string; metadata: Record<string, string> }): Promise<{ url: string; orderId: string }> {
    const answer = await call("POST", "/v1/checkout/order", {
      order: {
        orderReference: input.reference, amount: koboToNaira(input.amountKobo), currency: "NGN",
        callbackUrl: input.callbackUrl, customerEmail: input.email, orderMetaData: input.metadata,
      },
    });
    const data = answer.data as { checkoutLink?: unknown; orderReference?: unknown } | null;
    const url = text(data?.checkoutLink);
    // The buyer is sent here, so nothing but a normal web address will do.
    if (!answer.ok || !(url.startsWith("https://") || (!isLiveServer() && url.startsWith("http://localhost")))) fail("Nomba checkout failed", answer);
    return { url, orderId: text(data?.orderReference) };
  },

  /** Asks Nomba itself. A notice or a returning buyer is never proof that money arrived. */
  async findPayment(by: { orderReference: string } | { transactionId: string }): Promise<NombaPayment> {
    const query = "transactionId" in by ? `transactionRef=${encodeURIComponent(by.transactionId)}` : `orderReference=${encodeURIComponent(by.orderReference)}`;
    const answer = await call("GET", `/v1/transactions/accounts/single?${query}`);
    const none: NombaPayment = { state: "none", transactionId: "", orderReference: "", orderId: "", paidKobo: null, feeKobo: 0, currency: "", status: "" };
    // Only a real "not found" counts. Being refused entry must not read as "never paid".
    if (answer.status === 404 || (answer.status === 200 && !answer.data && !/^5/.test(answer.code))) return none;
    if (!answer.ok) fail("Nomba payment check failed", answer);
    const row = answer.data as Record<string, unknown> | null;
    if (!row || !text(row.id)) return none;
    return {
      state: paymentState(text(row.status)),
      transactionId: text(row.id),
      orderReference: text(row.onlineCheckoutOrderReference),
      orderId: text(row.onlineCheckoutOrderId),
      paidKobo: nairaToKobo(row.onlineCheckoutAmount ?? row.amount),
      feeKobo: nairaToKobo(row.fixedCharge) ?? 0,
      currency: text(row.onlineCheckoutCurrency || row.currency).toUpperCase(),
      status: text(row.status),
    };
  },

  /** True when the page is closed and can't take money any more. */
  async cancelCheckout(orderId: string): Promise<boolean> {
    const answer = await call("POST", "/v1/checkout/order/cancel", { orderReference: orderId });
    return answer.ok && (answer.data as { success?: unknown } | null)?.success === true;
  },

  /** Leave the amount out to send back everything the buyer paid. Nomba has no repeat protection here, so call it once per refund. */
  async refund(transactionId: string, amountKobo?: number): Promise<void> {
    const answer = await call("POST", "/v1/checkout/refund", {
      transactionId, ...(amountKobo === undefined ? {} : { amount: Number(koboToNaira(amountKobo)) }),
    });
    const data = answer.data as { success?: unknown; message?: unknown } | null;
    if (answer.ok && data?.success === false) throw new ProviderRefused(`Nomba refund refused: ${text(data.message).slice(0, 200)}`);
    if (!answer.ok || data?.success !== true) fail("Nomba refund failed", answer);
  },

  async banks(): Promise<NombaBank[]> {
    if (banks && banks.until > Date.now()) return banks.list;
    const answer = await call("GET", "/v1/transfers/banks");
    if (!answer.ok) fail("Nomba bank list failed", answer);
    const raw = answer.data as unknown;
    const rows = Array.isArray(raw) ? raw : (raw as { results?: unknown } | null)?.results;
    const list = (Array.isArray(rows) ? rows : [])
      .map((row: Record<string, unknown>) => ({ code: text(row.code), name: text(row.name).trim() }))
      .filter((bank) => bank.code && bank.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (list.length === 0) throw new Error("Nomba returned no banks");
    banks = { list, until: Date.now() + BANKS_FOR_MS };
    return list;
  },

  /** The name the bank has on this account. Null when there is no such account. */
  async accountName(accountNumber: string, bankCode: string): Promise<string | null> {
    const answer = await call("POST", "/v1/transfers/bank/lookup", { accountNumber, bankCode });
    if ([200, 400, 404, 422].includes(answer.status) && turnedDown(answer)) return null;
    if (!answer.ok) fail("Nomba account check failed", answer);
    return text((answer.data as { accountName?: unknown } | null)?.accountName).trim() || null;
  },

  /**
   * Checks who sent a notice. Nomba signs only ids, type and time, never the amount
   * or the order, so read those from findPayment and not from the notice.
   */
  verifyWebhook(body: unknown, signature: string, timestamp: string): boolean {
    const key = settings()?.webhookKey;
    if (!key || !signature || !timestamp) return false;
    const event = (body ?? {}) as { event_type?: unknown; requestId?: unknown; data?: { merchant?: Record<string, unknown>; transaction?: Record<string, unknown> } };
    const merchant = event.data?.merchant ?? {};
    const transaction = event.data?.transaction ?? {};
    const responseCode = text(transaction.responseCode);
    const signed = [
      event.event_type, event.requestId, merchant.userId, merchant.walletId, transaction.transactionId,
      transaction.type, transaction.time, responseCode === "null" ? "" : responseCode, timestamp,
    ].map(text).join(":");
    return constantTimeEqual(crypto.createHmac("sha256", key).update(signed).digest("base64"), signature);
  },

  /** Forgets what is kept in memory. For tests. */
  reset(): void {
    held = null;
    banks = null;
    renewing = null;
  },
};

if (!settings()) logger.info("Nomba is not configured, so payments in Nigeria through it are off");
