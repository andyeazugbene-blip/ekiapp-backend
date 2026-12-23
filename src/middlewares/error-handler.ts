import type { NextFunction, Request, Response } from "express";
import { Prisma } from "@prisma/client";

import { logger, serializeError } from "../lib/logger";
import { lostRace } from "../lib/lost-race";
import { captureException } from "../lib/sentry";
import { AppError } from "../shared/errors/app-error";

/** Prisma: too long, wrong type, or out of range for its column. */
const DOES_NOT_FIT = new Set(["P2000", "P2005", "P2006", "P2007", "P2009", "P2019", "P2020", "P2033"]);

/** What was sent could not be read at all: broken JSON, too big, or an address with a stray "%". The sender's mistake, not a crash. */
function unreadableRequest(error: unknown): { status: number; message: string } | null {
  if (!(error instanceof Error)) return null;
  const status = Number((error as { status?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode);
  const fromReader = typeof (error as { type?: unknown }).type === "string" || error instanceof URIError;
  if (!fromReader || !(status >= 400 && status < 500)) return null;
  if (status === 413) return { status, message: "That is too big to send. Try a smaller file or less text." };
  return { status, message: "We couldn't read that request. Please try again." };
}

export function errorHandler(
  error: unknown,
  request: Request,
  response: Response,
  _next: NextFunction,
): void {
  const requestContext = {
    method: request.method,
    path: request.path,
    requestId: (request.headers["x-request-id"] as string) ?? undefined,
    userId: request.user?.id,
  };

  if (error instanceof AppError) {
    if (error.statusCode >= 500) {
      logger.error("Unhandled application error", {
        ...requestContext,
        statusCode: error.statusCode,
        ...serializeError(error),
      });
      captureException(error, { ...requestContext, statusCode: error.statusCode });
    } else {
      logger.warn("Request rejected", {
        ...requestContext,
        statusCode: error.statusCode,
        message: error.message,
      });
    }
    response.status(error.statusCode).json({
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      details: error.details ?? null,
    });
    return;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2025" || error.code === "P2002")) {
    // A record that isn't there, or the same thing saved twice at the same moment. Not a crash.
    logger.warn("Database request rejected", { ...requestContext, ...serializeError(error) });
    const missing = error.code === "P2025";
    response.status(missing ? 404 : 409).json({
      message: missing ? "We couldn't find that. It may have been removed." : "That was already saved. Refresh and check before trying again.",
      details: null,
    });
    return;
  }

  if (lostRace(error)) {
    logger.error("Two requests wanted the same rows", { ...requestContext, ...serializeError(error) });
    response.status(409).json({ message: "Lots of people are using Eki right now. Refresh to see if this went through, then try again.", code: "TRY_AGAIN", details: null });
    return;
  }

  const refused = unreadableRequest(error);
  if (refused) {
    logger.warn("Request could not be read", { ...requestContext, statusCode: refused.status, ...serializeError(error) });
    response.status(refused.status).json({ message: refused.message, details: null });
    return;
  }

  const wrongKind = error instanceof Prisma.PrismaClientValidationError;
  if (wrongKind || (error instanceof Prisma.PrismaClientKnownRequestError && DOES_NOT_FIT.has(error.code))) {
    // A word where a number belongs, or a number too big to keep. The first kind can also be our own mistake, so it still raises an alarm.
    logger.error("Value did not fit the database", { ...requestContext, ...serializeError(error) });
    if (wrongKind) captureException(error, requestContext);
    response.status(400).json({ message: "Some of those details aren't in the right format. Please check them and try again.", details: null });
    return;
  }

  if (error instanceof Prisma.PrismaClientInitializationError) {
    logger.error("Database initialization error", {
      ...requestContext,
      ...serializeError(error),
    });
    captureException(error, requestContext);
    response.status(503).json({
      message: "Database unavailable",
    });
    return;
  }

  logger.error("Unhandled server error", {
    ...requestContext,
    ...serializeError(error),
  });
  captureException(error, requestContext);

  // The details are in the log. They can hold file paths and queries, so they never go to the caller.
  response.status(500).json({ message: "Internal server error" });
}
