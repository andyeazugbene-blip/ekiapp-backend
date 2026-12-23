import { Router } from "express";
import type { Request } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { AppError } from "../../shared/errors/app-error";
import { asyncHandler } from "../../shared/utils/async-handler";
import { followsService } from "./follows.service";
import { yourKitchens } from "./your-kitchens.service";

/** Stores a signed-in buyer follows. Mounted at /api/follows. */
export const followsRouter = Router();
followsRouter.use(authenticate);

function userId(request: Request): string {
  if (!request.user) throw new AppError("Unauthorized", 401);
  return request.user.id;
}

followsRouter.get("/", asyncHandler(async (request, response) => {
  response.status(200).json({ items: await followsService.list(userId(request)) });
}));
followsRouter.get("/kitchens", asyncHandler(async (request, response) => {
  response.status(200).json(await yourKitchens(userId(request)));
}));
followsRouter.get("/:vendorId", asyncHandler(async (request, response) => {
  response.status(200).json(await followsService.status(userId(request), String(request.params.vendorId)));
}));
followsRouter.put("/:vendorId", asyncHandler(async (request, response) => {
  response.status(200).json(await followsService.follow(userId(request), String(request.params.vendorId)));
}));
followsRouter.delete("/:vendorId", asyncHandler(async (request, response) => {
  response.status(200).json(await followsService.unfollow(userId(request), String(request.params.vendorId)));
}));
