import "dotenv/config";

function getRequiredEnv(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function getJwtSecret(): string {
  const value = getRequiredEnv("JWT_SECRET");
  const nodeEnv = process.env.NODE_ENV ?? "development";
  // In production, require a strong secret. 32 bytes ≈ 256 bits, which matches
  // the HS256 output size and is the minimum length the spec recommends.
  // Test/dev keep using the short fixture secret so the existing test fixtures
  // (`test-secret-key-for-testing-only`) keep working.
  if (nodeEnv === "production" && value.length < 32) {
    throw new Error(
      "JWT_SECRET is too short for production. Use at least 32 characters " +
      "(e.g. `node -e \"console.log(require('crypto').randomBytes(48).toString('base64'))\"`).",
    );
  }
  // Reject the obvious placeholder value that ships in .env.example.
  if (value === "change_me_in_production") {
    throw new Error("JWT_SECRET still set to the example placeholder. Generate a real secret.");
  }
  return value;
}

function getPort(): number {
  const rawPort = process.env.PORT ?? "4000";
  const port = Number(rawPort);

  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("PORT must be a positive integer");
  }

  return port;
}

function getPlatformFeeBps(): number {
  const rawValue = process.env.PLATFORM_FEE_BPS ?? "1000";
  const platformFeeBps = Number(rawValue);

  if (!Number.isInteger(platformFeeBps) || platformFeeBps < 0 || platformFeeBps > 10000) {
    throw new Error("PLATFORM_FEE_BPS must be an integer between 0 and 10000");
  }

  return platformFeeBps;
}

// PRICE_APPROVAL_TIMEOUT_HOURS / FULFILMENT_STALE_THRESHOLD_HOURS /
// PAYOUT_STUCK_THRESHOLD_HOURS used to live here as env-var reads. Client
// decision (2026-09-22): these are now real, admin-editable settings
// (AdminPlatformSetting, via admin-platform-settings.service.ts) instead —
// an admin changes them from admin-web without file/redeploy access. This
// is the one and only place they were ever read from process.env; that
// path no longer exists, so there is exactly one authoritative source
// left (the DB), not two that could drift out of sync.

const DEFAULT_ADMIN_WEB_URL = "https://admin-web-gray-six.vercel.app";

/**
 * Where the Admin site lives. In production it is never the shop site: that
 * site has no admin pages, so an invitation pointing there cannot be opened.
 */
export function resolveAdminWebUrl(configured: string | undefined, shopUrl: string, isProduction: boolean): string {
  const clean = (url: string): string => url.trim().replace(/\/+$/, "");
  const site = (url: string): string => clean(url).toLowerCase().replace(/^https?:\/\/(www\.)?/, "");
  const chosen = clean(configured ?? "");
  if (!isProduction) return chosen || clean(shopUrl);
  return /^https:\/\//i.test(chosen) && site(chosen) !== site(shopUrl) ? chosen : DEFAULT_ADMIN_WEB_URL;
}

const frontendUrl = (process.env.FRONTEND_URL ?? process.env.PUBLIC_WEB_URL ?? "https://culinarytales.app").replace(/\/+$/, "");

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: getPort(),
  databaseUrl: getRequiredEnv("DATABASE_URL"),
  stripeSecretKey: getRequiredEnv("STRIPE_SECRET_KEY"),
  stripeWebhookSecret: getRequiredEnv("STRIPE_WEBHOOK_SECRET"),
  stripeIdentityWebhookSecret: process.env.STRIPE_IDENTITY_WEBHOOK_SECRET ?? "",
  defaultCurrency: process.env.DEFAULT_CURRENCY ?? "eur",
  platformFeeBps: getPlatformFeeBps(),
  jwtSecret: getJwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
  adminJwtExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN ?? "12h",
  publicStoreBaseUrl: (process.env.PUBLIC_STORE_BASE_URL ?? "https://culinarytales.app").replace(/\/+$/, ""),
  frontendUrl,
  adminWebUrl: resolveAdminWebUrl(process.env.ADMIN_WEB_URL, frontendUrl, process.env.NODE_ENV === "production"),
  // Google/Apple Sign-In — optional. Each is a client-facing identifier
  // (not a secret) needed to validate the `aud` claim on a verified
  // provider token. Absent entirely = that provider's routes return
  // 503 OAUTH_PROVIDER_NOT_CONFIGURED rather than crashing boot, since
  // this is an additive feature that must not take down existing auth.
  googleClientIds: [
    process.env.GOOGLE_IOS_CLIENT_ID,
    process.env.GOOGLE_ANDROID_CLIENT_ID,
    process.env.GOOGLE_WEB_CLIENT_ID,
  ].filter((v): v is string => Boolean(v && v.trim())),
  appleBundleId: process.env.APPLE_BUNDLE_ID ?? "",
} as const;
