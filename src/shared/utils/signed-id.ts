import crypto from "crypto";

import { env } from "../../config/env";

/**
 * A link token that carries one record id and can't be guessed or changed.
 * `purpose` keeps a token made for one kind of link from working on another.
 */
function signature(purpose: string, id: string): string {
  return crypto.createHmac("sha256", env.jwtSecret).update(`${purpose}:${id}`).digest("base64url");
}

export function signId(purpose: string, id: string): string {
  return `${Buffer.from(id, "utf8").toString("base64url")}.${signature(purpose, id)}`;
}

/** A short number made from a record's id. It is the same every time, so nothing has to be stored or sent twice. */
export function shortCode(purpose: string, id: string): string {
  const digest = crypto.createHmac("sha256", env.jwtSecret).update(`${purpose}:${id}`).digest();
  return String(digest.readUInt32BE(0) % 10_000).padStart(4, "0");
}

export function readSignedId(purpose: string, token: string): string | null {
  const [idPart, sig, extra] = (token ?? "").split(".");
  if (!idPart || !sig || extra !== undefined) return null;
  const id = Buffer.from(idPart, "base64url").toString("utf8");
  if (!id) return null;
  const expected = Buffer.from(signature(purpose, id));
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? id : null;
}
