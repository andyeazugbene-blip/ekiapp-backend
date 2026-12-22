import { Router, type Request, type Response } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { appPassRateLimiter, authRateLimiter, emailCodeRateLimiter } from "../../middlewares/rate-limit";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { asyncHandler } from "../../shared/utils/async-handler";
import { launchSettingsService } from "../admin/launch-settings.service";
import { authService } from "../auth/auth.service";
import { priceBasket } from "../supply/trade-prices";
import { appWelcomeService } from "./app-welcome.service";
import { earlyAccessService } from "./early-access.service";
import { loyaltyService } from "./loyalty.service";
import { newBuyerOfferService } from "./new-buyer-offer.service";

function userId(request: Request): string {
  const id = (request as Request & { user?: { id?: string } }).user?.id;
  if (!id) throw new AppError("Unauthorized", 401);
  return id;
}
const body = (request: Request) => (request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {});
async function sellerVendorId(request: Request): Promise<string> {
  const vendor = await prisma.vendor.findUnique({ where: { userId: userId(request) }, select: { id: true } });
  if (!vendor) throw new AppError("Only sellers can do this", 403);
  return vendor.id;
}

/**
 * Mounted at /web-orders. "Ordered on the web? Find your order" (AD04 to AD06):
 * the buyer proves the email with a code, signs in to the app and their web
 * orders, follows and welcome offers move in.
 */
export const webOrdersRouter = Router();
webOrdersRouter.get("/preview", asyncHandler(async (request: Request, response: Response) => {
  response.json(await appWelcomeService.preview(request.query.t));
}));
webOrdersRouter.post("/welcome-quote", appPassRateLimiter, asyncHandler(async (request: Request, response: Response) => {
  response.setHeader("Cache-Control", "no-store");
  response.json(await appWelcomeService.quote(body(request).appToken, body(request).slug));
}));
webOrdersRouter.post("/code", emailCodeRateLimiter, asyncHandler(async (request: Request, response: Response) => {
  response.json(await appWelcomeService.sendCode(body(request)));
}));
webOrdersRouter.post("/confirm", authRateLimiter, asyncHandler(async (request: Request, response: Response) => {
  const { userId: id } = await appWelcomeService.confirmCode(body(request));
  const session = await authService.sessionAfterEmailCode(id, { ip: request.ip, userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : null });
  response.json({ ...session, saved: await appWelcomeService.saveWebOrders(id) });
}));
webOrdersRouter.post("/save", authenticate, asyncHandler(async (request: Request, response: Response) => {
  response.json(await appWelcomeService.saveWebOrders(userId(request)));
}));
webOrdersRouter.get("/welcome-offers", authenticate, asyncHandler(async (request: Request, response: Response) => {
  response.json({ items: await appWelcomeService.mine(userId(request)) });
}));
/** The one seller-paid discount the app checkout will take off, per store in the basket. */
webOrdersRouter.get("/discounts", authenticate, asyncHandler(async (request: Request, response: Response) => {
  const ids = String(request.query.vendorIds ?? "").split(",").map((id) => id.trim()).filter(Boolean).slice(0, 20);
  const vendors = await prisma.vendor.findMany({ where: { id: { in: ids } }, select: { id: true, currency: true } });
  const items: { vendorId: string; label: string; terms: Record<string, unknown>; expiresAt: string; productIds?: string[]; minOrderMinor?: number | null }[] = [];
  const cart = await prisma.cart.findUnique({ where: { buyerId: userId(request) }, select: { items: { select: { productId: true, quantity: true, product: { select: { priceInCents: true, vendorId: true } } } } } });
  const prices = await priceBasket(userId(request), cart?.items ?? []);
  const atTrade = new Set((cart?.items ?? []).filter((item) => prices.get(item.productId)!.atTrade).map((item) => item.product.vendorId));
  for (const vendor of vendors) {
    if (atTrade.has(vendor.id)) continue;
    const pick = await appWelcomeService.pick(userId(request), vendor.id, vendor.currency);
    if (pick) items.push({ vendorId: vendor.id, label: pick.label, terms: { ...pick.terms, currency: pick.currency }, expiresAt: pick.expiresAt.toISOString() });
    if (pick) continue;
    // The app basket holds foodstuffs only, so an offer for one cooking day never shows here.
    const first = await newBuyerOfferService.pickForAccount(userId(request), vendor.id, vendor.currency);
    if (first && !first.cookingDayId) items.push({ vendorId: vendor.id, label: first.label, terms: { ...first.terms, currency: first.currency }, expiresAt: first.expiresAt.toISOString(), productIds: first.productIds, minOrderMinor: first.minOrderMinor });
  }
  response.json({ items, giftsOn: await launchSettingsService.isOn("HOME_COOK") });
}));
webOrdersRouter.post("/handoff", authenticate, asyncHandler(async (request: Request, response: Response) => {
  response.json(appWelcomeService.handoffToken(userId(request)));
}));

/** Mounted at /loyalty. M15: a buyer's stamp cards. */
export const loyaltyRouter = Router();
loyaltyRouter.use(authenticate);
loyaltyRouter.get("/mine", asyncHandler(async (request: Request, response: Response) => {
  response.json({ items: await loyaltyService.mine(userId(request)) });
}));
loyaltyRouter.get("/store/:slug", asyncHandler(async (request: Request, response: Response) => {
  response.json({ card: await loyaltyService.forStore(userId(request), String(request.params.slug)) });
}));
/** Mounted at /growth/loyalty. M13: the seller's stamp card. */
export const loyaltySellerRouter = Router();
loyaltySellerRouter.use(authenticate);
loyaltySellerRouter.get("/", asyncHandler(async (request: Request, response: Response) => {
  response.json(await loyaltyService.sellerView(userId(request)));
}));
loyaltySellerRouter.put("/", asyncHandler(async (request: Request, response: Response) => {
  response.json(await loyaltyService.update(userId(request), body(request)));
}));

/** Mounted at /growth/new-buyer-offer. M06: the seller's first-order offer. */
export const newBuyerOfferSellerRouter = Router();
newBuyerOfferSellerRouter.use(authenticate);
newBuyerOfferSellerRouter.get("/", asyncHandler(async (request: Request, response: Response) => {
  response.json(await newBuyerOfferService.sellerView(userId(request)));
}));
newBuyerOfferSellerRouter.get("/options", asyncHandler(async (request: Request, response: Response) => {
  response.json(await newBuyerOfferService.options(userId(request)));
}));
newBuyerOfferSellerRouter.post("/", asyncHandler(async (request: Request, response: Response) => {
  response.status(201).json(await newBuyerOfferService.start(userId(request), body(request)));
}));
newBuyerOfferSellerRouter.post("/end", asyncHandler(async (request: Request, response: Response) => {
  response.json(await newBuyerOfferService.end(userId(request)));
}));

/** Mounted at /growth/early-access. AD09: the seller's early access window. */
export const earlyAccessSellerRouter = Router();
earlyAccessSellerRouter.use(authenticate);
earlyAccessSellerRouter.get("/", asyncHandler(async (request: Request, response: Response) => {
  response.json(await earlyAccessService.sellerView(userId(request)));
}));
earlyAccessSellerRouter.put("/", asyncHandler(async (request: Request, response: Response) => {
  response.json(await earlyAccessService.update(userId(request), body(request).hours));
}));

/** Mounted at /growth/app-welcome for sellers (AD08). */
export const appWelcomeSellerRouter = Router();
appWelcomeSellerRouter.use(authenticate);
appWelcomeSellerRouter.get("/", asyncHandler(async (request: Request, response: Response) => {
  response.json(await appWelcomeService.sellerView(await sellerVendorId(request)));
}));
appWelcomeSellerRouter.put("/", asyncHandler(async (request: Request, response: Response) => {
  response.json(await appWelcomeService.update(await sellerVendorId(request), body(request)));
}));
