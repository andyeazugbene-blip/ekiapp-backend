import { Router } from "express";
import type { Request } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { adminNumbersService } from "./admin-numbers.service";
import { requireAdminPermission } from "../../middlewares/require-admin-permission";
import { require2fa } from "../../middlewares/require-2fa";
import { AppError } from "../../shared/errors/app-error";
import { asyncHandler } from "../../shared/utils/async-handler";
import { requireAuditReason } from "../../shared/utils/audit";
import { addFoodstuffs, bothSidesTotals, sidesReport, todayList } from "./both-sides.service";
import { bookingsService, cancelForLateBalance } from "./bookings.service";
import { chefService } from "./chef.service";
import { cookTogetherService } from "./cook-together.service";
import { cardShared } from "./card-reposts";
import { cookingDaysService } from "./cooking-days.service";
import { demandService } from "./demand.service";
import { demandDashboard } from "./demand-dashboard.service";
import { kitchenWrappedService } from "./kitchen-wrapped";
import { experiencesService } from "./experiences.service";
import { foodIncidentsService } from "./food-incidents.service";
import { courierService } from "./courier.service";
import { handoverService } from "./handover.service";
import { homeCookReviewService } from "./home-cook-review.service";
import { homeCookSetupService } from "./home-cook-setup.service";
import { collectionPointsService } from "./collection-points.service";
import { groupDeliveriesService } from "./group-deliveries.service";
import { kitchenChangesService } from "./kitchen-changes.service";
import { kitchenPrepService } from "./kitchen-prep.service";
import { kitchenScheduleService } from "./kitchen-schedule.service";
import { kitsService } from "./kits.service";
import { mealOffersService } from "./meal-offers.service";
import { mealBoxesService } from "./meal-boxes.service";
import { stallsService } from "./stalls.service";
import { mealPlansService } from "./meal-plans.service";
import { manualOrdersService } from "./manual-orders.service";
import { marketFoodRulesService } from "./market-food-rules.service";
import { mealsService } from "./meals.service";
import { recipesService } from "./recipes.service";
import { shoppingListsService } from "./shopping-lists.service";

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
  const result = await mealsService.setStatus(userId(request), String(request.params.id), body(request).status);
  if (body(request).status === "LIVE") demandService.nudge(userId(request));
  response.json(result);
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
  const result = await cookingDaysService.setStatus(userId(request), String(request.params.id), body(request).status);
  if (body(request).status === "OPEN") demandService.nudge(userId(request));
  response.json(result);
}));

// Stage 8: buyers waiting for a meal, and polls on what to cook next.
homeCookRouter.get("/me/wrapped", asyncHandler(async (request, response) => {
  response.json(await kitchenWrappedService.mine(userId(request), request.query.period, request.query.at));
}));
homeCookRouter.post("/me/wrapped/card", asyncHandler(async (request, response) => {
  response.json(await kitchenWrappedService.cardLink(userId(request), body(request)));
}));
homeCookRouter.get("/me/demand", asyncHandler(async (request, response) => {
  response.json(await demandService.sellerDemand(userId(request)));
}));
homeCookRouter.get("/me/demand/dashboard", asyncHandler(async (request, response) => {
  response.json(await demandDashboard(userId(request), request.query.days));
}));
homeCookRouter.post("/me/polls", asyncHandler(async (request, response) => {
  response.status(201).json(await demandService.createPoll(userId(request), body(request)));
}));
homeCookRouter.post("/me/polls/:id/close", asyncHandler(async (request, response) => {
  response.json(await demandService.closePoll(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/me/polls/:id/announce", asyncHandler(async (request, response) => {
  response.json(await demandService.announcePoll(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.get("/meals/:id/alert", asyncHandler(async (request, response) => {
  response.json(await demandService.waitlistStatus(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/meals/:id/alert", asyncHandler(async (request, response) => {
  response.json(await demandService.joinWaitlist(userId(request), String(request.params.id)));
}));
homeCookRouter.delete("/meals/:id/alert", asyncHandler(async (request, response) => {
  response.json(await demandService.leaveWaitlist(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/me/cooking-days/:id/shared", asyncHandler(async (request, response) => {
  response.json(await cardShared(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/me/cooking-days/:id/duplicate", asyncHandler(async (request, response) => {
  response.status(201).json(await cookingDaysService.duplicate(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.delete("/me/cooking-days/:id", asyncHandler(async (request, response) => {
  await cookingDaysService.remove(userId(request), String(request.params.id));
  response.status(204).end();
}));

homeCookRouter.get("/me/courier", asyncHandler(async (request, response) => {
  response.json(await courierService.get(userId(request)));
}));
homeCookRouter.put("/me/courier", asyncHandler(async (request, response) => {
  response.json(await courierService.save(userId(request), body(request)));
}));
homeCookRouter.post("/me/orders/:id/parcel", asyncHandler(async (request, response) => {
  response.json(await courierService.send(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.post("/me/orders/:id/parcel-problem", asyncHandler(async (request, response) => {
  response.json(await courierService.problem(userId(request), String(request.params.id), body(request)));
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

// Private recipes, shopping lists and what a day cost.
homeCookRouter.get("/me/recipes", asyncHandler(async (request, response) => {
  response.json(await recipesService.list(userId(request)));
}));
homeCookRouter.get("/me/recipes/:mealId", asyncHandler(async (request, response) => {
  response.json(await recipesService.get(userId(request), String(request.params.mealId)));
}));
homeCookRouter.put("/me/recipes/:mealId", asyncHandler(async (request, response) => {
  response.json(await recipesService.save(userId(request), String(request.params.mealId), body(request)));
}));
homeCookRouter.delete("/me/recipes/:mealId", asyncHandler(async (request, response) => {
  response.json(await recipesService.remove(userId(request), String(request.params.mealId)));
}));
homeCookRouter.get("/me/shopping", asyncHandler(async (request, response) => {
  response.json(await shoppingListsService.home(userId(request)));
}));
homeCookRouter.post("/me/shopping", asyncHandler(async (request, response) => {
  response.status(201).json(await shoppingListsService.create(userId(request), body(request)));
}));
homeCookRouter.get("/me/shopping/:id", asyncHandler(async (request, response) => {
  response.json(await shoppingListsService.get(userId(request), String(request.params.id)));
}));
homeCookRouter.post("/me/shopping/:id/refresh", asyncHandler(async (request, response) => {
  response.json(await shoppingListsService.refresh(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.put("/me/shopping/:id/have", asyncHandler(async (request, response) => {
  response.json(await shoppingListsService.saveHave(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.put("/me/shopping/:id/received", asyncHandler(async (request, response) => {
  response.json(await shoppingListsService.saveReceived(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.put("/me/shopping/:id/costs", asyncHandler(async (request, response) => {
  response.json(await shoppingListsService.saveCosts(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.post("/me/shopping/:id/basket", asyncHandler(async (request, response) => {
  response.json(await shoppingListsService.addToBasket(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.delete("/me/shopping/:id", asyncHandler(async (request, response) => {
  await shoppingListsService.remove(userId(request), String(request.params.id));
  response.status(204).end();
}));

// Offers on meals.
homeCookRouter.get("/me/meal-offers", asyncHandler(async (request, response) => {
  response.json(await mealOffersService.view(userId(request)));
}));
homeCookRouter.post("/me/meal-offers", asyncHandler(async (request, response) => {
  response.status(201).json(await mealOffersService.create(userId(request), body(request)));
}));
homeCookRouter.post("/me/meal-offers/:id/end", asyncHandler(async (request, response) => {
  response.json(await mealOffersService.end(userId(request), String(request.params.id)));
}));

// Ingredient kits, and sellers who run both sides.
homeCookRouter.get("/me/kits/for-meal/:mealId", asyncHandler(async (request, response) => {
  response.json(await kitsService.forMeal(userId(request), String(request.params.mealId)));
}));
homeCookRouter.post("/me/kits", asyncHandler(async (request, response) => {
  response.status(201).json(await kitsService.create(userId(request), body(request)));
}));
homeCookRouter.get("/me/kits/:id", asyncHandler(async (request, response) => {
  response.json(await kitsService.get(userId(request), String(request.params.id)));
}));
homeCookRouter.put("/me/kits/:id", asyncHandler(async (request, response) => {
  response.json(await kitsService.update(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.put("/me/kits/:id/on-sale", asyncHandler(async (request, response) => {
  response.json(await kitsService.setOnSale(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.delete("/me/kits/:id", asyncHandler(async (request, response) => {
  await kitsService.remove(userId(request), String(request.params.id));
  response.status(204).end();
}));
homeCookRouter.get("/me/today", asyncHandler(async (request, response) => {
  response.json(await todayList(userId(request)));
}));
homeCookRouter.get("/me/sides", asyncHandler(async (request, response) => {
  response.json(await sidesReport(userId(request), request.query.period));
}));
homeCookRouter.post("/me/foodstuffs", asyncHandler(async (request, response) => {
  response.json(await addFoodstuffs(userId(request)));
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

// ---------- Stage 10: group collection points and group deliveries ----------
homeCookRouter.get("/me/cooking-days/:id/points", asyncHandler(async (request, response) => {
  response.json(await collectionPointsService.forDay(userId(request), request.params.id));
}));
homeCookRouter.post("/me/points", asyncHandler(async (request, response) => {
  response.status(201).json(await collectionPointsService.save(userId(request), null, body(request)));
}));
homeCookRouter.get("/me/points/:id", asyncHandler(async (request, response) => {
  response.json(await collectionPointsService.get(userId(request), String(request.params.id)));
}));
homeCookRouter.put("/me/points/:id", asyncHandler(async (request, response) => {
  response.json(await collectionPointsService.save(userId(request), String(request.params.id), body(request)));
}));
homeCookRouter.post("/me/points/:id/status", asyncHandler(async (request, response) => {
  response.json(await collectionPointsService.setStatus(userId(request), String(request.params.id), body(request).status));
}));
homeCookRouter.delete("/me/points/:id", asyncHandler(async (request, response) => {
  await collectionPointsService.remove(userId(request), String(request.params.id));
  response.status(204).send();
}));
homeCookRouter.get("/me/groups", asyncHandler(async (request, response) => {
  response.json(await groupDeliveriesService.list(userId(request)));
}));
homeCookRouter.get("/me/groups/:kind/:id", asyncHandler(async (request, response) => {
  response.json(await groupDeliveriesService.get(userId(request), request.params.kind, String(request.params.id)));
}));
homeCookRouter.post("/me/groups/:kind/:id/packed", asyncHandler(async (request, response) => {
  response.json(await groupDeliveriesService.setPacked(userId(request), request.params.kind, String(request.params.id), body(request)));
}));
homeCookRouter.post("/me/groups/:kind/:id/confirm", asyncHandler(async (request, response) => {
  response.json(await groupDeliveriesService.confirm(userId(request), request.params.kind, String(request.params.id)));
}));
homeCookRouter.post("/me/groups/:kind/:id/stop", asyncHandler(async (request, response) => {
  response.json(await groupDeliveriesService.stop(userId(request), request.params.kind, String(request.params.id)));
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

// ---------- Stage 5 and 6: bookings, private chef, dining experiences ----------
const id = (request: Request): string => String(request.params.id);

homeCookRouter.get("/me/bookings", asyncHandler(async (request, response) => {
  response.json(await bookingsService.listForSeller(userId(request), request.query.tab));
}));
homeCookRouter.get("/me/bookings/:id", asyncHandler(async (request, response) => {
  response.json(await bookingsService.forSeller(userId(request), id(request)));
}));
homeCookRouter.post("/me/bookings/:id/quote", asyncHandler(async (request, response) => {
  response.json(await bookingsService.sendQuote(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/bookings/:id/decline", asyncHandler(async (request, response) => {
  await bookingsService.forSeller(userId(request), id(request));
  response.json(await bookingsService.cancel(id(request), { who: "SELLER", actorId: userId(request), reason: String(body(request).reason ?? "").trim().slice(0, 500) || "The seller can't take this one." }));
}));
homeCookRouter.post("/me/bookings/:id/cancel", asyncHandler(async (request, response) => {
  await bookingsService.forSeller(userId(request), id(request));
  const reason = String(body(request).reason ?? "").trim().slice(0, 500);
  if (reason.length < 5) throw new AppError("Tell the buyer why you're cancelling", 400);
  response.json(body(request).lateBalance === true
    ? await cancelForLateBalance(userId(request), id(request), reason)
    : await bookingsService.cancel(id(request), { who: "SELLER", actorId: userId(request), reason, percent: 100 }));
}));
homeCookRouter.post("/me/bookings/:id/arrived", asyncHandler(async (request, response) => {
  response.json(await bookingsService.arrive(userId(request), id(request)));
}));
homeCookRouter.post("/me/bookings/:id/complete", asyncHandler(async (request, response) => {
  response.json(await bookingsService.complete(userId(request), id(request)));
}));
homeCookRouter.post("/me/bookings/:id/messages", asyncHandler(async (request, response) => {
  await bookingsService.forSeller(userId(request), id(request));
  response.status(201).json(await bookingsService.message(id(request), "SELLER", body(request).body));
}));
homeCookRouter.get("/my-bookings", asyncHandler(async (request, response) => {
  response.json({ items: await bookingsService.listForBuyer(userId(request)) });
}));

homeCookRouter.get("/my-meal-boxes", asyncHandler(async (request, response) => {
  response.json({ items: await mealPlansService.listForBuyer(userId(request)) });
}));
homeCookRouter.get("/me/meal-boxes", asyncHandler(async (request, response) => {
  response.json(await mealBoxesService.list(userId(request)));
}));
homeCookRouter.post("/me/meal-boxes", asyncHandler(async (request, response) => {
  response.status(201).json(await mealBoxesService.save(userId(request), null, body(request)));
}));
homeCookRouter.get("/me/meal-boxes/:id", asyncHandler(async (request, response) => {
  response.json(await mealBoxesService.get(userId(request), id(request)));
}));
homeCookRouter.put("/me/meal-boxes/:id", asyncHandler(async (request, response) => {
  response.json(await mealBoxesService.save(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/meal-boxes/:id/status", asyncHandler(async (request, response) => {
  response.json(await mealBoxesService.setStatus(userId(request), id(request), body(request).status));
}));
homeCookRouter.put("/me/meal-boxes/:id/week", asyncHandler(async (request, response) => {
  response.json(await mealBoxesService.setWeek(userId(request), id(request), body(request)));
}));

homeCookRouter.get("/me/together", asyncHandler(async (request, response) => {
  response.json(await cookTogetherService.list(userId(request)));
}));
homeCookRouter.post("/me/together", asyncHandler(async (request, response) => {
  response.status(201).json(await cookTogetherService.invite(userId(request), body(request)));
}));
homeCookRouter.get("/me/together/:id", asyncHandler(async (request, response) => {
  response.json(await cookTogetherService.get(userId(request), id(request)));
}));
homeCookRouter.post("/me/together/:id/accept", asyncHandler(async (request, response) => {
  response.json(await cookTogetherService.accept(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/together/:id/open", asyncHandler(async (request, response) => {
  response.json(await cookTogetherService.open(userId(request), id(request)));
}));
homeCookRouter.post("/me/together/:id/end", asyncHandler(async (request, response) => {
  response.json(await cookTogetherService.end(userId(request), id(request)));
}));
homeCookRouter.get("/me/stalls", asyncHandler(async (request, response) => {
  response.json(await stallsService.list(userId(request)));
}));
homeCookRouter.post("/me/stalls", asyncHandler(async (request, response) => {
  response.status(201).json(await stallsService.save(userId(request), null, body(request)));
}));
homeCookRouter.get("/me/stalls/:id", asyncHandler(async (request, response) => {
  response.json(await stallsService.get(userId(request), id(request)));
}));
homeCookRouter.put("/me/stalls/:id", asyncHandler(async (request, response) => {
  response.json(await stallsService.save(userId(request), id(request), body(request)));
}));
homeCookRouter.delete("/me/stalls/:id", asyncHandler(async (request, response) => {
  await stallsService.remove(userId(request), id(request));
  response.status(204).end();
}));
homeCookRouter.post("/me/stalls/:id/status", asyncHandler(async (request, response) => {
  response.json(await stallsService.setStatus(userId(request), id(request), body(request).status));
}));
homeCookRouter.post("/me/stalls/:id/cancel", asyncHandler(async (request, response) => {
  response.json(await stallsService.cancel(userId(request), id(request), body(request)));
}));
homeCookRouter.get("/me/stalls/:id/tap", asyncHandler(async (request, response) => {
  response.json(await stallsService.tapState(userId(request), id(request)));
}));
homeCookRouter.post("/me/stalls/:id/tap/key", asyncHandler(async (request, response) => {
  response.set("Cache-Control", "no-store").json(await stallsService.tapKey(userId(request), id(request)));
}));
homeCookRouter.post("/me/stalls/:id/sales", asyncHandler(async (request, response) => {
  response.status(201).json(await stallsService.addSale(userId(request), id(request), body(request)));
}));
homeCookRouter.get("/me/stalls/:id/sales/:saleId", asyncHandler(async (request, response) => {
  response.json(await stallsService.getSale(userId(request), id(request), String(request.params.saleId)));
}));
homeCookRouter.post("/me/stalls/:id/sales/:saleId/remove", asyncHandler(async (request, response) => {
  response.json(await stallsService.removeSale(userId(request), id(request), String(request.params.saleId)));
}));

homeCookRouter.get("/me/chef", asyncHandler(async (request, response) => {
  response.json(await chefService.getProfile(userId(request)));
}));
homeCookRouter.put("/me/chef", asyncHandler(async (request, response) => {
  response.json(await chefService.saveProfile(userId(request), body(request)));
}));
homeCookRouter.get("/me/packages", asyncHandler(async (request, response) => {
  response.json(await chefService.listPackages(userId(request)));
}));
homeCookRouter.post("/me/packages", asyncHandler(async (request, response) => {
  response.status(201).json(await chefService.savePackage(userId(request), null, body(request)));
}));
homeCookRouter.get("/me/packages/:id", asyncHandler(async (request, response) => {
  response.json(await chefService.getPackage(userId(request), id(request)));
}));
homeCookRouter.put("/me/packages/:id", asyncHandler(async (request, response) => {
  response.json(await chefService.savePackage(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/packages/:id/status", asyncHandler(async (request, response) => {
  response.json(await chefService.setPackageStatus(userId(request), id(request), body(request).status));
}));
homeCookRouter.delete("/me/packages/:id", asyncHandler(async (request, response) => {
  await chefService.removePackage(userId(request), id(request));
  response.status(204).end();
}));

homeCookRouter.get("/me/venues", asyncHandler(async (request, response) => {
  response.json(await experiencesService.venues(userId(request)));
}));
homeCookRouter.post("/me/venues", asyncHandler(async (request, response) => {
  response.status(201).json(await experiencesService.saveVenue(userId(request), null, body(request)));
}));
homeCookRouter.put("/me/venues/:id", asyncHandler(async (request, response) => {
  response.json(await experiencesService.saveVenue(userId(request), id(request), body(request)));
}));
homeCookRouter.put("/me/venues/:id/document", asyncHandler(async (request, response) => {
  response.json(await experiencesService.attachVenueEvidence(userId(request), id(request), body(request).documentId));
}));
homeCookRouter.post("/me/venues/:id/submit", asyncHandler(async (request, response) => {
  response.json(await experiencesService.submitVenue(userId(request), id(request)));
}));
homeCookRouter.get("/me/experiences", asyncHandler(async (request, response) => {
  response.json(await experiencesService.list(userId(request)));
}));
homeCookRouter.post("/me/experiences", asyncHandler(async (request, response) => {
  response.status(201).json(await experiencesService.save(userId(request), null, body(request)));
}));
homeCookRouter.get("/me/experiences/:id", asyncHandler(async (request, response) => {
  response.json(await experiencesService.get(userId(request), id(request)));
}));
homeCookRouter.put("/me/experiences/:id", asyncHandler(async (request, response) => {
  response.json(await experiencesService.save(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/experiences/:id/status", asyncHandler(async (request, response) => {
  response.json(await experiencesService.setStatus(userId(request), id(request), body(request).status));
}));
homeCookRouter.post("/me/sessions", asyncHandler(async (request, response) => {
  response.status(201).json(await experiencesService.saveSession(userId(request), null, body(request)));
}));
homeCookRouter.put("/me/sessions/:id", asyncHandler(async (request, response) => {
  response.json(await experiencesService.saveSession(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/sessions/:id/open", asyncHandler(async (request, response) => {
  response.json(await experiencesService.openSession(userId(request), id(request)));
}));
homeCookRouter.post("/me/sessions/:id/move", asyncHandler(async (request, response) => {
  response.json(await experiencesService.moveSession(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/sessions/:id/cancel", asyncHandler(async (request, response) => {
  response.json(await experiencesService.cancelSessionAsHost(userId(request), id(request), body(request).reason));
}));
homeCookRouter.post("/me/sessions/:id/repeat", asyncHandler(async (request, response) => {
  response.status(201).json(await experiencesService.repeatSession(userId(request), id(request), body(request)));
}));
homeCookRouter.post("/me/sessions/:id/message", asyncHandler(async (request, response) => {
  response.json(await experiencesService.messageGuests(userId(request), id(request), body(request)));
}));
homeCookRouter.get("/me/sessions/:id/guests", asyncHandler(async (request, response) => {
  response.json(await experiencesService.guests(userId(request), id(request)));
}));
homeCookRouter.post("/me/sessions/:id/check-in", asyncHandler(async (request, response) => {
  response.json(await experiencesService.checkIn(userId(request), id(request), body(request)));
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

adminHomeCookRouter.get("/activation", asyncHandler(requireAdminPermission("analytics.read")), asyncHandler(async (request, response) => {
  response.json(await adminNumbersService.activation(request.query.days, request.query.country));
}));
adminHomeCookRouter.post("/activation/:vendorId/remind", canReview, asyncHandler(async (request, response) => {
  response.json(await adminNumbersService.remind(String(request.params.vendorId), body(request), userId(request), request));
}));
adminHomeCookRouter.get("/sales", asyncHandler(requireAdminPermission("analytics.read")), asyncHandler(async (request, response) => {
  response.json(await adminNumbersService.sales(request.query.days));
}));
adminHomeCookRouter.get("/memberships", asyncHandler(requireAdminPermission("subscriptions.read")), asyncHandler(async (request, response) => {
  response.json(await adminNumbersService.memberships(request.query));
}));

adminHomeCookRouter.get("/both-sides", canRead, asyncHandler(async (request, response) => {
  response.json(await bothSidesTotals(request.query.days));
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

adminHomeCookRouter.get("/bookings", canRead, asyncHandler(async (request, response) => {
  response.json(await bookingsService.adminList(request.query));
}));
adminHomeCookRouter.get("/bookings/:id", canRead, asyncHandler(async (request, response) => {
  response.json(await bookingsService.adminDetail(String(request.params.id)));
}));
adminHomeCookRouter.post("/bookings/:id/actions", canReview, asyncHandler(async (request, response) => {
  response.json(await bookingsService.adminAct(String(request.params.id), { ...body(request), reason: requireAuditReason(body(request).reason) }, userId(request), request));
}));
adminHomeCookRouter.get("/venues", canRead, asyncHandler(async (request, response) => {
  response.json(await experiencesService.adminVenues(request.query.status));
}));
adminHomeCookRouter.post("/venues/:id/review", canReview, asyncHandler(async (request, response) => {
  response.json(await experiencesService.reviewVenue(String(request.params.id), body(request), userId(request), request));
}));
adminHomeCookRouter.get("/sessions", canRead, asyncHandler(async (_request, response) => {
  response.json(await experiencesService.adminSessions());
}));
adminHomeCookRouter.post("/sessions/:id/cancel", canReview, asyncHandler(async (request, response) => {
  response.json(await experiencesService.adminCancelSession(String(request.params.id), requireAuditReason(body(request).reason), userId(request), request));
}));
