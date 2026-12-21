import { Router } from "express";
import type { Request } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { requireAdminPermission } from "../../middlewares/require-admin-permission";
import { require2fa } from "../../middlewares/require-2fa";
import { AppError } from "../../shared/errors/app-error";
import { asyncHandler } from "../../shared/utils/async-handler";
import { requireAuditReason } from "../../shared/utils/audit";
import { cookingDaysService } from "./cooking-days.service";
import { foodIncidentsService } from "./food-incidents.service";
import { handoverService } from "./handover.service";
import { homeCookReviewService } from "./home-cook-review.service";
import { homeCookSetupService } from "./home-cook-setup.service";
import { kitchenChangesService } from "./kitchen-changes.service";
import { kitchenPrepService } from "./kitchen-prep.service";
import { kitchenScheduleService } from "./kitchen-schedule.service";
import { manualOrdersService } from "./manual-orders.service";
import { marketFoodRulesService } from "./market-food-rules.service";
import { mealsService } from "./meals.service";

function userId(request: Request): string {
  if (!request.user) throw new AppError("Unauthorized", 401);
  return request.user.id;
}
const body = (request: Request): Record<string, unknown> =>
  request.body && typeof request.body === "object" && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {};

/** A seller's own kitchen setup. Mounted at /api/home-cook; every address acts on the signed-in seller only. */
export const homeCookRouter = Router();
homeCookRouter.use(authenticate);
homeCookRouter.get("/options", asyncHandler(async (_request, response) => {
  response.json(homeCookSetupService.options());
}));
homeCookRouter.get("/places", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.placeInfo(request.query.country, request.query.region));
}));
homeCookRouter.get("/me", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.getState(userId(request)));
}));
homeCookRouter.put("/me/kitchen", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.saveKitchen(userId(request), body(request)));
}));
homeCookRouter.put("/me/methods", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.saveMethods(userId(request), body(request)));
}));
homeCookRouter.put("/me/checks/:key", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.submitCheck(userId(request), String(request.params.key), body(request)));
}));
homeCookRouter.put("/me/declarations", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.saveDeclarations(userId(request), body(request)));
}));
homeCookRouter.post("/me/submit", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.submitForReview(userId(request)));
}));
homeCookRouter.post("/me/waitlist", asyncHandler(async (request, response) => {
  response.json(await homeCookSetupService.joinWaitlist(userId(request)));
}));

homeCookRouter.get("/me/meals", asyncHandler(async (request, response) => {
  response.json(await mealsService.list(userId(request)));
}));
homeCookRouter.post("/me/meals", asyncHandler(async (request, response) => {
  response.status(201).json(await mealsService.save(userId(request), null, body(request)));
}));
homeCookRouter.get("/me/meals/:id", asyncHandler(async (request, response) => {
  response.json(await mealsService.get(userId(request), String(request.params.id)));
}));
homeCookRouter.put("/me/meals/:id", asyncHandler(async (request, response) => {
  response.json(await mealsService.save(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.post("/me/meals/:id/status", asyncHandler(async (request, response) => {
  response.json(await mealsService.setStatus(userId(request), String(request.params.id), body(request).status));
}));
homeCookRouter.delete("/me/meals/:id", asyncHandler(async (request, response) => {
  await mealsService.remove(userId(request), String(request.params.id));
  response.status(204).end();
}));

homeCookRouter.get("/me/schedule", asyncHandler(async (request, response) => {
  response.json(await kitchenScheduleService.get(userId(request)));
}));
homeCookRouter.put("/me/schedule", asyncHandler(async (request, response) => {
  response.json(await kitchenScheduleService.save(userId(request), body(request)));
}));
homeCookRouter.post("/me/schedule/pause", asyncHandler(async (request, response) => {
  response.json(await kitchenScheduleService.setPaused(userId(request), body(request).paused));
}));
homeCookRouter.get("/me/calendar", asyncHandler(async (request, response) => {
  response.json(await kitchenScheduleService.calendar(userId(request), request.query.month));
}));
homeCookRouter.put("/me/calendar/:date", asyncHandler(async (request, response) => {
  response.json(await kitchenScheduleService.setDate(userId(request), request.params.date, body(request)));
}));

homeCookRouter.get("/me/cooking-days", asyncHandler(async (request, response) => {
  response.json(await cookingDaysService.list(userId(request)));
}));
homeCookRouter.post("/me/cooking-days", asyncHandler(async (request, response) => {
  response.status(201).json(await cookingDaysService.save(userId(request), null, body(request)));
}));
homeCookRouter.get("/me/cooking-days/:id", asyncHandler(async (request, response) => {
  response.json(await cookingDaysService.get(userId(request), String(request.params.id)));
}));
homeCookRouter.put("/me/cooking-days/:id", asyncHandler(async (request, response) => {
  response.json(await cookingDaysService.save(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.post("/me/cooking-days/:id/status", asyncHandler(async (request, response) => {
  response.json(await cookingDaysService.setStatus(userId(request), String(request.params.id), body(request).status));
}));
homeCookRouter.post("/me/cooking-days/:id/duplicate", asyncHandler(async (request, response) => {
  response.status(201).json(await cookingDaysService.duplicate(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.delete("/me/cooking-days/:id", asyncHandler(async (request, response) => {
  await cookingDaysService.remove(userId(request), String(request.params.id));
  response.status(204).end();
}));

homeCookRouter.post("/me/orders/:id/ready", asyncHandler(async (request, response) => {
  response.json(await handoverService.markReady(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/me/orders/:id/hand-over", asyncHandler(async (request, response) => {
  response.json(await handoverService.confirm(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.post("/me/orders/:id/missed", asyncHandler(async (request, response) => {
  response.json(await handoverService.markMissed(userId(request), String(request.params.id)));
}));

homeCookRouter.get("/me/prep", asyncHandler(async (request, response) => {
  response.json(await kitchenPrepService.prep(userId(request), request.query.date));
}));
homeCookRouter.put("/me/meals/:id/batch", asyncHandler(async (request, response) => {
  response.json(await kitchenPrepService.saveBatch(userId(request), String(request.params.id), body(request)));
}));

homeCookRouter.get("/me/outside-orders", asyncHandler(async (request, response) => {
  response.json(await manualOrdersService.list(userId(request)));
}));
homeCookRouter.post("/me/outside-orders", asyncHandler(async (request, response) => {
  response.status(201).json(await manualOrdersService.create(userId(request), body(request)));
}));
homeCookRouter.get("/me/outside-orders/:id", asyncHandler(async (request, response) => {
  response.json(await manualOrdersService.get(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/me/outside-orders/:id/actions", asyncHandler(async (request, response) => {
  response.json(await manualOrdersService.update(userId(request), String(request.params.id), body(request)));
}));

homeCookRouter.get("/me/changes/preview", asyncHandler(async (request, response) => {
  response.json(await kitchenChangesService.preview(userId(request), request.query));
}));
homeCookRouter.get("/me/changes", asyncHandler(async (request, response) => {
  response.json(await kitchenChangesService.list(userId(request)));
}));
homeCookRouter.post("/me/changes", asyncHandler(async (request, response) => {
  response.status(201).json(await kitchenChangesService.apply(userId(request), body(request)));
}));
homeCookRouter.get("/me/changes/:id", asyncHandler(async (request, response) => {
  response.json(await kitchenChangesService.get(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/me/food-reports", asyncHandler(async (request, response) => {
  response.status(201).json(await foodIncidentsService.report(userId(request), body(request)));
}));

/** Mounted inside the admin router, which already checks the caller is an admin. */
export const adminHomeCookRouter = Router();
const canRead = asyncHandler(requireAdminPermission("verification.read"));
const canReview = asyncHandler(requireAdminPermission("verification.mutate"));
const canReadRules = asyncHandler(requireAdminPermission("settings.read"));
const canChangeRules = asyncHandler(requireAdminPermission("settings.mutate"));
const with2fa = asyncHandler(require2fa);

adminHomeCookRouter.get("/kitchens", canRead, asyncHandler(async (request, response) => {
  response.json(await homeCookReviewService.list(request.query));
}));
adminHomeCookRouter.get("/kitchens/:vendorId", canRead, asyncHandler(async (request, response) => {
  response.json(await homeCookReviewService.detail(String(request.params.vendorId)));
}));
adminHomeCookRouter.post("/kitchens/:vendorId/checks/:key", canReview, asyncHandler(async (request, response) => {
  response.json(await homeCookReviewService.decideCheck(String(request.params.vendorId), String(request.params.key), body(request), userId(request), request));
}));
adminHomeCookRouter.post("/kitchens/:vendorId/decision", canReview, asyncHandler(async (request, response) => {
  response.json(await homeCookReviewService.decide(String(request.params.vendorId), body(request), userId(request), request));
}));

adminHomeCookRouter.get("/food-reports", canRead, asyncHandler(async (request, response) => {
  response.json(await foodIncidentsService.adminList(request.query));
}));
adminHomeCookRouter.get("/food-reports/:id", canRead, asyncHandler(async (request, response) => {
  response.json(await foodIncidentsService.adminDetail(String(request.params.id)));
}));
adminHomeCookRouter.post("/food-reports/:id/actions", canReview, asyncHandler(async (request, response) => {
  response.json(await foodIncidentsService.adminAct(String(request.params.id), body(request), userId(request), request));
}));

adminHomeCookRouter.get("/food-rules", canReadRules, asyncHandler(async (_request, response) => {
  response.json({ countries: await marketFoodRulesService.adminList() });
}));
adminHomeCookRouter.post("/food-rules", canChangeRules, asyncHandler(async (request, response) => {
  response.status(201).json({ rule: await marketFoodRulesService.createDraft(body(request), userId(request), request) });
}));
adminHomeCookRouter.put("/food-rules/:id", canChangeRules, asyncHandler(async (request, response) => {
  response.json({ rule: await marketFoodRulesService.updateDraft(String(request.params.id), body(request), userId(request), request) });
}));
adminHomeCookRouter.delete("/food-rules/:id", canChangeRules, asyncHandler(async (request, response) => {
  await marketFoodRulesService.discardDraft(String(request.params.id), userId(request), request);
  response.status(204).end();
}));
adminHomeCookRouter.post("/food-rules/:id/approve", canChangeRules, with2fa, asyncHandler(async (request, response) => {
  const input = body(request);
  response.json({ rule: await marketFoodRulesService.approve(String(request.params.id), input, userId(request), requireAuditReason(input.reason), request) });
}));
adminHomeCookRouter.post("/food-rules/:id/orders", canChangeRules, with2fa, asyncHandler(async (request, response) => {
  const input = body(request);
  response.json({ rule: await marketFoodRulesService.setOrdersOpen(String(request.params.id), input.open, userId(request), requireAuditReason(input.reason), request) });
}));
