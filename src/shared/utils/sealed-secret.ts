import crypto from "crypto";

const PREFIX = "s1:";

/** Set ADMIN_CODE_KEY to encrypt. Its own key, so changing JWT_SECRET can never lock every admin out. */
function key(): Buffer | null {
  const raw = process.env.ADMIN_CODE_KEY?.trim() ?? "";
  return raw.length >= 32 ? crypto.createHash("sha256").update(raw).digest() : null;
}

export const isSealed = (value: string): boolean => value.startsWith(PREFIX);
export const canSeal = (): boolean => key() !== null;

/** Encrypts a secret for the database. Without a key it is kept as it is, as before. */
export function seal(plain: string): string {
  const k = key();
  if (!k || !plain) return plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", k, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** The secret itself, or null when it was encrypted with a key this server doesn't have. */
export function unseal(stored: string): string | null {
  if (!isSealed(stored)) return stored;
  const k = key();
  if (!k) return null;
  try {
    const bytes = Buffer.from(stored.slice(PREFIX.length), "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", k, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
