import { Router, type NextFunction, type Request, type Response } from "express";

import { authenticate, optionalAuthenticate } from "../../middlewares/authenticate";
import { AppError } from "../../shared/errors/app-error";
import { asyncHandler } from "../../shared/utils/async-handler";
import { suppliersService } from "./suppliers.service";

const userId = (request: Request): string => {
  if (!request.user) throw new AppError("Unauthorized", 401);
  return request.user.id;
};
const body = (request: Request) => (request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {});
const id = (request: Request) => String(request.params.id);

/** Mounted at /supply. Trade prices are private, so nothing here may be kept by a cache. */
export const supplyRouter = Router();
supplyRouter.use((_request: Request, response: Response, next: NextFunction) => { response.setHeader("Cache-Control", "private, no-store"); next(); });
// Someone who was sent a link reads who invited them before they have an account: the name and town only.
supplyRouter.get("/invites/:id", optionalAuthenticate, asyncHandler(async (request, response) => { response.json(await suppliersService.invitation(id(request), request.user?.id ?? null)); }));
supplyRouter.use(authenticate);

// The cook's suppliers.
supplyRouter.get("/suppliers", asyncHandler(async (request, response) => { response.json(await suppliersService.mine(userId(request))); }));
supplyRouter.post("/suppliers", asyncHandler(async (request, response) => { response.status(201).json(await suppliersService.save(userId(request), body(request))); }));
supplyRouter.get("/suppliers/:id", asyncHandler(async (request, response) => { response.json(await suppliersService.supplier(userId(request), id(request))); }));
supplyRouter.delete("/suppliers/:id", asyncHandler(async (request, response) => { await suppliersService.remove(userId(request), id(request)); response.status(204).end(); }));
supplyRouter.post("/suppliers/:id/ask", asyncHandler(async (request, response) => { response.json(await suppliersService.ask(userId(request), id(request))); }));
supplyRouter.post("/suppliers/:id/basket", asyncHandler(async (request, response) => { response.json(await suppliersService.addToBasket(userId(request), id(request), suppliersService.parseWanted(body(request)))); }));
supplyRouter.get("/receipts/:id", asyncHandler(async (request, response) => { response.json(await suppliersService.receipt(userId(request), id(request))); }));

// The foodstuff seller's side.
supplyRouter.get("/selling", asyncHandler(async (request, response) => { response.json(await suppliersService.supplierHome(userId(request))); }));
supplyRouter.post("/selling/link", asyncHandler(async (request, response) => { response.json(await suppliersService.newLink(userId(request))); }));
supplyRouter.get("/selling/prices", asyncHandler(async (request, response) => { response.json(await suppliersService.prices(userId(request))); }));
supplyRouter.put("/selling/prices", asyncHandler(async (request, response) => { response.json(await suppliersService.savePrices(userId(request), body(request))); }));
supplyRouter.post("/selling/cooks/:id", asyncHandler(async (request, response) => { response.json(await suppliersService.decide(userId(request), id(request), body(request))); }));
