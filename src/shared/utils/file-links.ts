import { AppError } from "../errors/app-error";

const MAX_LINKS = 10;
const MAX_LENGTH = 2000;

/** A web address someone else will open. Anything but http(s), such as `javascript:`, could run code on their screen. */
export function isWebLink(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_LENGTH) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || (protocol === "http:" && process.env.NODE_ENV !== "production");
  } catch {
    return false;
  }
}

/** Links to photos or files sent with a report. Missing is fine, anything else must be real web addresses. */
export function fileLinks(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_LINKS || !raw.every(isWebLink)) {
    throw new AppError(`Add up to ${MAX_LINKS} photos or files.`, 400, undefined, "INVALID_EVIDENCE");
  }
  return raw;
}
