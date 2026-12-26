/** Pictures and the font of the public website. Each path is written out, so the live build packs the files. */
import path from "node:path";
import type { Request, Response } from "express";

// Raise this when a file changes: browsers keep these for a year.
const VERSION = "1";
const FILES: Record<string, string> = {
  "egusi_raw.webp": path.join(__dirname, "site/egusi_raw.webp"),
  "egusi_cooked.webp": path.join(__dirname, "site/egusi_cooked.webp"),
  "rice_raw.webp": path.join(__dirname, "site/rice_raw.webp"),
  "rice_cooked.webp": path.join(__dirname, "site/rice_cooked.webp"),
  "plantain_raw.webp": path.join(__dirname, "site/plantain_raw.webp"),
  "plantain_cooked.webp": path.join(__dirname, "site/plantain_cooked.webp"),
  "logo-green.webp": path.join(__dirname, "site/logo-green.webp"),
  "logo-white.webp": path.join(__dirname, "site/logo-white.webp"),
  "icon-180.png": path.join(__dirname, "site/icon-180.png"),
  "share.jpg": path.join(__dirname, "site/share.jpg"),
  "inter.woff2": path.join(__dirname, "site/inter.woff2"),
};

export const siteFile = (name: string): string => `/assets/public-site/${VERSION}/${name}`;

export function getSiteFile(request: Request, response: Response): void {
  const file = Object.hasOwn(FILES, String(request.params.name)) ? FILES[String(request.params.name)] : undefined;
  if (!file) {
    response.status(404).type("text").send("Not found");
    return;
  }
  response.sendFile(file, { maxAge: "365d", immutable: true });
}
