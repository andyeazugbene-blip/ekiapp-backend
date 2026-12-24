import crypto from "crypto";

const RAW = /^[a-f0-9]{64}$/;

/** What is kept for a one-time link. Someone who reads the database can't turn it back into the link. */
export function storedToken(token: string): string {
  return `h1:${crypto.createHash("sha256").update(token).digest("hex")}`;
}

/**
 * The values a link's token may be stored under. Links sent before tokens were
 * hashed are stored as they are, and still have to work until they expire.
 * Only the shape we send is accepted, so a stored value is never a working link.
 */
export function tokenLookup(token: unknown): { in: string[] } | null {
  return typeof token === "string" && RAW.test(token) ? { in: [storedToken(token), token] } : null;
}
