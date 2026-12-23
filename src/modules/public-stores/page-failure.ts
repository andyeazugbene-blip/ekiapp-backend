import type { Request, Response } from "express";
import { logger, serializeError } from "../../lib/logger";

/**
 * 404 for something that isn't there, 500 for anything else. A 500 is logged with its cause,
 * and never kept by browsers or the CDN, so the page works again as soon as the cause is gone.
 */
export function pageFailure(request: Request, response: Response, error: unknown): 404 | 500 {
  if ((error as { statusCode?: number } | null)?.statusCode === 404) return 404;
  logger.error("A public page could not be shown", { path: request.path, ...serializeError(error) });
  response.setHeader("Cache-Control", "no-store");
  return 500;
}
