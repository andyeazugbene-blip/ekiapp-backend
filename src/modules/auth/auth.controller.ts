import type { Request, Response } from "express";

import { env } from "../../config/env";
import { AppError } from "../../shared/errors/app-error";
import { authService } from "./auth.service";
import { destinationsService } from "./destinations.service";
import {
  validateForgotPasswordInput,
  validateLoginInput,
  validateRegisterInput,
  validateResetPasswordInput,
  validateUpdateProfileInput,
} from "./auth.validation";

export async function register(request: Request, response: Response): Promise<void> {
  const input = validateRegisterInput(request.body);
  const result = await authService.register(input);
  response.status(201).json(result);
}

export async function login(request: Request, response: Response): Promise<void> {
  const input = validateLoginInput(request.body);
  const result = await authService.login(input, {
    ip: request.ip,
    userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : null,
    code: request.get("x-2fa-code") ?? null,
  });
  response.status(200).json(result);
}

const VENDOR_PORTAL_COOKIE = "eki_vp_session";

/**
 * Sign-in for the server-rendered vendor business portal (/business-portal,
 * /vendor/subscription). Reuses the same credential check as the main login
 * but rejects non-vendor accounts and sets an httpOnly session cookie so the
 * portal route can gate the HTML server-side, instead of shipping the page
 * publicly and relying only on a client-side login screen.
 */
export async function vendorPortalLogin(request: Request, response: Response): Promise<void> {
  const input = validateLoginInput(request.body);
  const result = await authService.login(input, {
    ip: request.ip,
    userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : null,
    code: request.get("x-2fa-code") ?? null,
  });

  // Someone who owns a store may be in buying mode in the app; they're still a vendor here.
  if (result.user.role !== "VENDOR" && !(await authService.ownsStore(result.user.id))) {
    throw new AppError("This sign-in is for vendor accounts only.", 403);
  }

  response.cookie(VENDOR_PORTAL_COOKIE, result.token, {
    httpOnly: true,
    secure: env.nodeEnv === "production",
    sameSite: "lax",
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  });
  response.status(200).json(result);
}

export async function me(request: Request, response: Response): Promise<void> {
  if (!request.user) {
    throw new AppError("Unauthorized", 401);
  }
  const user = await authService.getCurrentUser(request.user.id);
  response.status(200).json({ user });
}

export async function myDestinations(request: Request, response: Response): Promise<void> {
  if (!request.user) {
    throw new AppError("Unauthorized", 401);
  }
  response.status(200).json({ destinations: await destinationsService.getForUser(request.user.id) });
}

export async function updateProfile(request: Request, response: Response): Promise<void> {
  if (!request.user) {
    throw new AppError("Unauthorized", 401);
  }
  const input = validateUpdateProfileInput(request.body);
  const user = await authService.updateProfile(request.user.id, input);
  response.status(200).json({ user });
}

export async function forgotPassword(request: Request, response: Response): Promise<void> {
  const input = validateForgotPasswordInput(request.body);
  const result = await authService.forgotPassword(input);
  response.status(200).json(result);
}

export async function resetPassword(request: Request, response: Response): Promise<void> {
  const input = validateResetPasswordInput(request.body);
  const result = await authService.resetPassword(input);
  response.status(200).json(result);
}

export async function verifyEmail(request: Request, response: Response): Promise<void> {
  const token = typeof request.body?.token === "string" ? request.body.token.trim() : "";
  if (!token) throw new AppError("Token is required", 400);
  const result = await authService.verifyEmail(token);
  response.status(200).json(result);
}

export async function switchRole(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  const result = await authService.switchRole(request.user.id);
  response.status(200).json(result);
}

export async function logout(request: Request, response: Response): Promise<void> {
  if (!request.user) throw new AppError("Unauthorized", 401);
  await authService.logout(request.user.id);
  response.status(200).json({ message: "Logged out" });
}
