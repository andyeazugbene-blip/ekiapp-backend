import { Router, type Request, type Response } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { AppError } from "../../shared/errors/app-error";
import { asyncHandler } from "../../shared/utils/async-handler";
import { campaignsService } from "./campaigns.service";
import { reviewCardsFor } from "./review-cards.service";
import { seasonsService } from "./seasons.service";

function userId(request: Request): string {
  const id = (request as Request & { user?: { id?: string } }).user?.id;
  if (!id) throw new AppError("Unauthorized", 401);
  return id;
}
const body = (request: Request) => (request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {});
const id = (request: Request) => String(request.params.id);

/** Mounted at /growth/campaigns for sellers. The service checks the campaign belongs to the caller's store. */
export const campaignsSellerRouter = Router();
campaignsSellerRouter.use(authenticate);
campaignsSellerRouter.get("/", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.list(userId(request))); }));
campaignsSellerRouter.post("/", asyncHandler(async (request: Request, response: Response) => { response.status(201).json(await campaignsService.save(userId(request), body(request))); }));
campaignsSellerRouter.post("/preview", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.preview(userId(request), body(request))); }));
campaignsSellerRouter.get("/options", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.options(userId(request))); }));
campaignsSellerRouter.get("/:id", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.detail(userId(request), id(request))); }));
campaignsSellerRouter.put("/:id", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.save(userId(request), body(request), id(request))); }));
campaignsSellerRouter.post("/:id/schedule", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.schedule(userId(request), id(request), body(request))); }));
campaignsSellerRouter.post("/:id/cancel", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.cancel(userId(request), id(request))); }));

/** Mounted at /growth/seasons. M08 and M16: seasonal pages. */
export const seasonsSellerRouter = Router();
seasonsSellerRouter.use(authenticate);
seasonsSellerRouter.get("/", asyncHandler(async (request: Request, response: Response) => { response.json(await seasonsService.list(userId(request))); }));
seasonsSellerRouter.post("/", asyncHandler(async (request: Request, response: Response) => { response.status(201).json(await seasonsService.save(userId(request), body(request))); }));
seasonsSellerRouter.get("/options", asyncHandler(async (request: Request, response: Response) => { response.json(await seasonsService.options(userId(request))); }));
seasonsSellerRouter.get("/:id", asyncHandler(async (request: Request, response: Response) => { response.json(await seasonsService.detail(userId(request), id(request))); }));
seasonsSellerRouter.put("/:id", asyncHandler(async (request: Request, response: Response) => { response.json(await seasonsService.save(userId(request), body(request), id(request))); }));
seasonsSellerRouter.post("/:id/publish", asyncHandler(async (request: Request, response: Response) => { response.json(await seasonsService.publish(userId(request), id(request))); }));
seasonsSellerRouter.post("/:id/end", asyncHandler(async (request: Request, response: Response) => { response.json(await seasonsService.end(userId(request), id(request))); }));

/** Mounted at /growth/review-cards. M07: reviews the buyer said may be shown. */
export const reviewCardsSellerRouter = Router();
reviewCardsSellerRouter.use(authenticate);
reviewCardsSellerRouter.get("/", asyncHandler(async (request: Request, response: Response) => { response.json(await reviewCardsFor(userId(request))); }));

/** Mounted at /store-messages for buyers: a campaign opened in the app, and stopping a store's messages. */
export const storeMessagesRouter = Router();
storeMessagesRouter.use(authenticate);
const token = (request: Request) => (typeof body(request).token === "string" ? body(request).token as string : "");
storeMessagesRouter.post("/open", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.open(userId(request), token(request))); }));
storeMessagesRouter.post("/stop", asyncHandler(async (request: Request, response: Response) => { response.json(await campaignsService.stop(userId(request), token(request))); }));

/** The link inside a campaign email. The signed code can't be guessed, and the page it leads to is public. */
export async function followCampaignLink(request: Request, response: Response): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.redirect(302, await campaignsService.follow(String(request.params.token)));
}
