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

export function readSignedId(purpose: string, token: string): string | null {
  const [idPart, sig, extra] = (token ?? "").split(".");
  if (!idPart || !sig || extra !== undefined) return null;
  const id = Buffer.from(idPart, "base64url").toString("utf8");
  if (!id) return null;
  const expected = Buffer.from(signature(purpose, id));
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? id : null;
}
