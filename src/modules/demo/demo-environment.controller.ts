import type { Request, Response } from "express";

import { AppError } from "../../shared/errors/app-error";
import { recordAudit, requireAuditReason } from "../../shared/utils/audit";
import { adminDemoAccountsService } from "../admin/admin-demo-accounts.service";
import { DEMO_REMINDER_TYPES, demoEnvironmentService, type DemoReminderType } from "./demo-environment.service";

function actorOf(request: Request): string {
  if (!request.user) throw new AppError("Unauthorized", 401);
  return request.user.id;
}

function idOf(request: Request): string {
  const id = request.params.id;
  if (typeof id !== "string" || id.length === 0) throw new AppError("Invalid id", 400);
  return id;
}

export async function listDemoEnvironments(_request: Request, response: Response): Promise<void> {
  response.json({ items: await demoEnvironmentService.list() });
}

export async function getDemoEnvironment(request: Request, response: Response): Promise<void> {
  response.json(await demoEnvironmentService.get(idOf(request)));
}

/**
 * Creates a demo environment, either from an existing demo account (ownerUserId)
 * or with a new demo login (email and password). It starts empty: populate fills it.
 */
export async function createDemoEnvironment(request: Request, response: Response): Promise<void> {
  const actorId = actorOf(request);
  const reason = requireAuditReason(request.body?.reason, "demo environment reason");
  const body = request.body ?? {};
  let ownerUserId = typeof body.ownerUserId === "string" ? body.ownerUserId : "";
  if (!ownerUserId) {
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!email.includes("@")) throw new AppError("Valid email required", 400);
    if (password.length < 8) throw new AppError("Password must be at least 8 characters", 400);
    const created = await adminDemoAccountsService.createAndProvision({
      email, password, reason, name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : "Demo Vendor",
      storeName: typeof body.storeName === "string" && body.storeName.trim() ? body.storeName.trim() : "Eki Demo Foods",
      country: typeof body.country === "string" && body.country.trim() ? body.country.trim() : "GB",
      supplier: true,
    });
    ownerUserId = created.userId;
  }
  const environment = await demoEnvironmentService.adopt(actorId, { ownerUserId, name: body.environmentName, catalogue: body.catalogue });
  await recordAudit({ request, actorId, action: "demo_environment.create", entityType: "DemoEnvironment", entityId: environment.id, reason, afterState: { ownerUserId }, failClosed: true });
  response.status(201).json(environment);
}

export async function updateDemoEnvironment(request: Request, response: Response): Promise<void> {
  const actorId = actorOf(request);
  const body = request.body ?? {};
  const result = await demoEnvironmentService.update(idOf(request), { name: body.name, includeStatusGallery: body.includeStatusGallery, historyDays: body.historyDays });
  await recordAudit({ request, actorId, action: "demo_environment.update", entityType: "DemoEnvironment", entityId: result.id, afterState: { name: result.name, includeStatusGallery: result.includeStatusGallery, historyDays: result.historyDays } });
  response.json(result);
}

function runAction(action: "populate" | "reset" | "restore") {
  return async (request: Request, response: Response): Promise<void> => {
    const actorId = actorOf(request);
    const reason = requireAuditReason(request.body?.reason, `demo ${action} reason`);
    const id = idOf(request);
    const result = action === "reset" ? await demoEnvironmentService.reset(id) : await demoEnvironmentService[action](id, actorId);
    await recordAudit({ request, actorId, action: `demo_environment.${action}`, entityType: "DemoEnvironment", entityId: id, reason, afterState: { summary: result.summary }, failClosed: true });
    response.json(result);
  };
}

export const populateDemoEnvironment = runAction("populate");
export const resetDemoEnvironment = runAction("reset");
export const restoreDemoEnvironment = runAction("restore");

export async function updateDemoCatalogue(request: Request, response: Response): Promise<void> {
  const actorId = actorOf(request);
  const reason = requireAuditReason(request.body?.reason, "demo catalogue reason");
  const id = idOf(request);
  const result = await demoEnvironmentService.updateCatalogue(id, actorId, request.body?.catalogue);
  await recordAudit({ request, actorId, action: "demo_environment.catalogue", entityType: "DemoEnvironment", entityId: id, reason, afterState: { summary: result.summary }, failClosed: true });
  response.json(result);
}

export async function setDemoPassword(request: Request, response: Response): Promise<void> {
  const actorId = actorOf(request);
  const reason = requireAuditReason(request.body?.reason, "demo password reason");
  const id = idOf(request);
  await demoEnvironmentService.setPassword(id, request.body?.password);
  // The password itself is never written to the audit log.
  await recordAudit({ request, actorId, action: "demo_environment.password", entityType: "DemoEnvironment", entityId: id, reason, failClosed: true });
  response.json({ ok: true });
}

/** POST /admin/demo-environments/:id/reminders — run the abandoned-cart and reorder reminders now. */
export async function sendDemoReminders(request: Request, response: Response): Promise<void> {
  const actorId = actorOf(request);
  const reason = requireAuditReason(request.body?.reason, "demo reminders reason");
  const id = idOf(request);
  const requested = request.body?.types;
  const types = Array.isArray(requested) ? requested.filter((type): type is DemoReminderType => (DEMO_REMINDER_TYPES as readonly string[]).includes(type)) : [...DEMO_REMINDER_TYPES];
  if (types.length === 0) throw new AppError("Choose abandoned cart or reorder reminders.", 400);
  const result = await demoEnvironmentService.sendRemindersNow(id, types);
  await recordAudit({ request, actorId, action: "demo_environment.reminders", entityType: "DemoEnvironment", entityId: id, reason, afterState: { scheduled: result.scheduled, runs: result.runs.length }, failClosed: true });
  response.json(result);
}
