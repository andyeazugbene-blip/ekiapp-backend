/**
 * The private way into the sellers' plans page.
 *
 * The app asks for a link while the seller is signed in. The link works once, for
 * ten minutes, and turns into a session that opens this page only: it can't read
 * orders, change the store or sign in anywhere else. Only fingerprints are stored.
 */
import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { publicOrigin } from "../public-stores/public-seo";

const LINK_MS = 10 * 60_000;
export const PLANS_SESSION_MS = 2 * 60 * 60_000;
const LINKS_PER_HOUR = 30;
const fingerprint = (secret: string) => createHash("sha256").update(secret).digest("hex");
const looksRight = (secret: unknown): secret is string => typeof secret === "string" && /^[\w-]{43}$/.test(secret);

export type PlansVisitor = { vendorId: string; userId: string; email: string; storeName: string };

export const plansLinkService = {
  async create(userId: string): Promise<{ url: string }> {
    const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true } });
    if (!vendor) throw new AppError("Vendor profile required", 403);
    const now = Date.now();
    if ((await prisma.plansPageLink.count({ where: { vendorId: vendor.id, createdAt: { gt: new Date(now - 3_600_000) } } })) >= LINKS_PER_HOUR) {
      throw new AppError("You've opened this page many times. Try again in an hour.", 429);
    }
    await prisma.plansPageLink.deleteMany({ where: { vendorId: vendor.id, createdAt: { lt: new Date(now - 24 * 3_600_000) } } });
    const secret = randomBytes(32).toString("base64url");
    await prisma.plansPageLink.create({ data: { vendorId: vendor.id, tokenHash: fingerprint(secret), expiresAt: new Date(now + LINK_MS) } });
    return { url: `${publicOrigin()}/membership?k=${secret}` };
  },

  /** Uses the link up. Returns the page's own session, or null for a wrong, old or used link. */
  async open(secret: unknown): Promise<string | null> {
    if (!looksRight(secret)) return null;
    const session = randomBytes(32).toString("base64url");
    const now = new Date();
    const used = await prisma.plansPageLink.updateMany({
      where: { tokenHash: fingerprint(secret), usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now, sessionHash: fingerprint(session), sessionExpiresAt: new Date(now.getTime() + PLANS_SESSION_MS) },
    });
    return used.count === 1 ? session : null;
  },

  async visitor(session: unknown): Promise<PlansVisitor | null> {
    if (!looksRight(session)) return null;
    const row = await prisma.plansPageLink.findUnique({
      where: { sessionHash: fingerprint(session) },
      select: { sessionExpiresAt: true, vendor: { select: { id: true, storeName: true, isSuspended: true, user: { select: { id: true, email: true, isSuspended: true } } } } },
    });
    if (!row?.sessionExpiresAt || row.sessionExpiresAt <= new Date() || row.vendor.isSuspended || row.vendor.user.isSuspended) return null;
    return { vendorId: row.vendor.id, userId: row.vendor.user.id, email: row.vendor.user.email, storeName: row.vendor.storeName };
  },
};
