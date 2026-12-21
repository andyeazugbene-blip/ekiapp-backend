import type { NextFunction, Request, Response } from "express";

import { AppError } from "../../shared/errors/app-error";
import { guestOrderLinkService } from "./guest-order-link.service";

function userId(request: Request): string {
  if (!request.user) throw new AppError("Unauthorized", 401);
  return request.user.id;
}

export async function getGuestOrders(request: Request, response: Response): Promise<void> {
  response.status(200).json({ waiting: await guestOrderLinkService.countWaiting(userId(request)) });
}

export async function sendGuestOrderCode(request: Request, response: Response): Promise<void> {
  response.status(200).json(await guestOrderLinkService.sendCode(userId(request)));
}

export async function confirmGuestOrders(request: Request, response: Response): Promise<void> {
  const code = typeof request.body?.code === "string" ? request.body.code.trim() : "";
  if (!/^\d{6}$/.test(code)) throw new AppError("Enter the 6-digit code from your email.", 400);
  response.status(200).json(await guestOrderLinkService.confirm(userId(request), code));
}

export function requireLinkedOrder(request: Request, _response: Response, next: NextFunction): void {
  guestOrderLinkService.assertLinked(String(request.params.id), userId(request)).then(() => next(), next);
}
