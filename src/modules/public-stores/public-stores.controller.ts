import { logger } from "../../lib/logger";
import { readGiftCardCode } from "./gift-card-box";
import type { Request, Response } from "express";

import { buyerOrderAction } from "../home-cook/buyer-order-actions";
import { readGift } from "./gifts";
import { readOrderTrackToken } from "./order-track-link";
import { AppError } from "../../shared/errors/app-error";
import { countAppVisit, shareOf } from "./share-results";
import type { PublicStoreEventType, TrackPublicStoreEventInput } from "./public-stores.types";
import { parseMealLines } from "../home-cook/meal-basket.service";
import { publicStoresService } from "./public-stores.service";
import { postOrderReview, postOrderReviewPhoto } from "../growth/review-cards.service";
import { newBuyerOfferService } from "../growth/new-buyer-offer.service";
import { requestQuestionCode, sendQuestion } from "./ask-seller";
import { followsService } from "../follows/follows.service";
import { demandService } from "../home-cook/demand.service";
import { appWelcomeService } from "../growth/app-welcome.service";
import { EARLY_COOKIE, earlyAccessService } from "../growth/early-access.service";

const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;
const VALID_EVENTS = new Set<PublicStoreEventType>([
  "open",
  "add_to_cart",
  "start_checkout",
  "place_order",
  "track_order",
  "reorder",
  "open_in_app",
  "save_vendor",
  "share",
]);

function requireUserId(request: Request): string {
  if (!request.user) {
    throw new AppError("Unauthorized", 401);
  }
  return request.user.id;
}

function parseSlug(request: Request): string {
  const slug = String(request.params.slug ?? "").trim().toLowerCase();
  if (!slug || slug.length > 200 || !/^[a-z0-9-]+$/.test(slug)) {
    throw new AppError("Store not found", 404);
  }
  return slug;
}

function parseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

function parseTrackEventInput(body: unknown): TrackPublicStoreEventInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("Invalid request body", 400);
  }

  const raw = body as Record<string, unknown>;
  if (typeof raw.event !== "string" || !VALID_EVENTS.has(raw.event as PublicStoreEventType)) {
    throw new AppError("Invalid event", 400);
  }

  return {
    event: raw.event as PublicStoreEventType,
    source: typeof raw.source === "string" ? raw.source : undefined,
    productId: typeof raw.productId === "string" ? raw.productId : undefined,
    productName: typeof raw.productName === "string" ? raw.productName : undefined,
    quantity: typeof raw.quantity === "number" ? raw.quantity : raw.quantity != null ? Number(raw.quantity) : undefined,
    orderTotal: typeof raw.orderTotal === "number" ? raw.orderTotal : raw.orderTotal != null ? Number(raw.orderTotal) : undefined,
    orderIds: Array.isArray(raw.orderIds) ? raw.orderIds.filter((value): value is string => typeof value === "string") : undefined,
    items: Array.isArray(raw.items) ? (raw.items as TrackPublicStoreEventInput["items"]) : undefined,
  };
}

function parseLookupEmail(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("Invalid request body", 400);
  }

  const raw = body as Record<string, unknown>;
  if (typeof raw.email !== "string" || !raw.email.trim() || !raw.email.includes("@")) {
    throw new AppError("Valid email address required", 400);
  }

  return raw.email.trim().toLowerCase();
}

function parseGlobalLookupEmail(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("Invalid request body", 400);
  }

  const raw = body as Record<string, unknown>;
  const value = typeof raw.email === "string" ? raw.email : typeof raw.contact === "string" ? raw.contact : "";
  if (!value.trim() || !value.includes("@")) {
    throw new AppError("Valid email address required", 400);
  }
  return value.trim().toLowerCase();
}

function parseLookupVerification(body: unknown): { email: string; code: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("Invalid request body", 400);
  }

  const raw = body as Record<string, unknown>;
  const email = typeof raw.email === "string" ? raw.email : typeof raw.contact === "string" ? raw.contact : "";
  if (!email.trim() || !email.includes("@")) {
    throw new AppError("Valid email address required", 400);
  }
  if (typeof raw.code !== "string" || !/^\d{6}$/.test(raw.code.trim())) {
    throw new AppError("Code must be a 6-digit number", 400);
  }

  return {
    email: email.trim().toLowerCase(),
    code: raw.code.trim(),
  };
}

function parseAttemptKey(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9-]{20,64}$/.test(value) ? value : undefined;
}

function parseCheckoutBody(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("Invalid request body", 400);
  }

  const raw = body as Record<string, unknown>;
  const requireText = (field: string) => {
    const value = typeof raw[field] === "string" ? raw[field].trim() : "";
    if (!value) {
      throw new AppError(`${field} is required`, 400);
    }
    return value;
  };

  const items = Array.isArray(raw.items)
    ? raw.items.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new AppError("Each cart item must be valid", 400);
        }
        const entry = item as Record<string, unknown>;
        const productId = typeof entry.productId === "string" ? entry.productId.trim() : "";
        const quantity = Number(entry.quantity);
        if (!productId || !Number.isInteger(quantity) || quantity < 1) {
          throw new AppError("Each cart item must include a productId and quantity", 400);
        }
        return { productId, quantity };
      })
    : [];

  const meals = parseMealLines(raw.meals);
  if (items.length === 0 && meals.length === 0) {
    throw new AppError("Your cart is empty", 400);
  }
  // Someone collecting a meal has no address to give.
  // A group order already knows where it goes.
  const needsAddress = items.length > 0 || meals.some((meal) => meal.fulfilment === "COURIER" || (meal.fulfilment === "LOCAL_DELIVERY" && !meal.group));
  const address = (field: string) => (needsAddress ? requireText(field) : typeof raw[field] === "string" ? raw[field].trim() : "");

  return {
    firstName: requireText("firstName"),
    lastName: requireText("lastName"),
    email: requireText("email").toLowerCase(),
    phone: requireText("phone"),
    streetAddress: address("streetAddress"),
    city: address("city"),
    postcode: address("postcode"),
    country: address("country"),
    promoCode: typeof raw.promoCode === "string" && raw.promoCode.trim() ? raw.promoCode.trim().toUpperCase() : undefined,
    // Older pages and app builds send no key and check out as before.
    attemptKey: parseAttemptKey(raw.attemptKey),
    previousAttemptKey: parseAttemptKey(raw.previousAttemptKey),
    sellerEmailOptIn: raw.sellerEmailOptIn === true,
    sellerWhatsAppOptIn: raw.sellerWhatsAppOptIn === true,
    appToken: typeof raw.appToken === "string" && raw.appToken.length <= 400 ? raw.appToken : undefined,
    newBuyerProof: typeof raw.newBuyerProof === "string" && raw.newBuyerProof.length <= 800 ? raw.newBuyerProof : undefined,
    newBuyerShown: raw.newBuyerShown === true,
    gift: readGift(raw.gift),
    giftCardCode: readGiftCardCode(raw.giftCardCode),
    items,
    meals,
  };
}

export async function getPublicStorePromo(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const code = String(request.params.code ?? "").trim().toUpperCase();
  if (!code) throw new AppError("Promo code is required", 400);
  const promo = await publicStoresService.getPublicPromo(slug, code);
  response.status(200).json({ promo });
}

export async function requestGlobalPublicStoreOrderLookup(request: Request, response: Response): Promise<void> {
  const email = parseGlobalLookupEmail(request.body);
  const found = await publicStoresService.requestGuestOrderLookupCodeByEmail(email);
  response.status(200).json({
    found,
    emailHint: email,
    message: found ? "A verification code has been sent to your email." : "No order found for this email address.",
  });
}

export async function verifyGlobalPublicStoreOrderLookup(request: Request, response: Response): Promise<void> {
  const { email, code } = parseLookupVerification(request.body);
  const orders = await publicStoresService.verifyGuestOrderLookupByEmail(email, code);
  response.status(200).json({ orders });
}

export async function getPublicStore(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const store = await publicStoresService.getStoreBySlug(slug);
  response.status(200).json({ store });
}

export async function listPublicStoreProducts(
  request: Request,
  response: Response,
): Promise<void> {
  const slug = parseSlug(request);
  const limit = parseLimit(request.query.limit);
  const cursor = request.query.cursor ? String(request.query.cursor) : undefined;
  const category = request.query.category ? String(request.query.category) : undefined;

  const result = await publicStoresService.listStoreProducts(slug, { limit, cursor, category });
  response.status(200).json(result);
}

export async function trackPublicStoreEvent(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const input = parseTrackEventInput(request.body);
  const analytics = await publicStoresService.recordEvent(slug, input, request.user?.id);
  // Browsers name the site they are on. The app doesn't, and its visits are counted here.
  if (input.event === "open" && !request.get("origin")) await countAppVisit(slug, input.source).catch((error: unknown) => logger.warn("Could not count an app visit", { slug, error: String(error) }));
  response.status(200).json({ analytics });
}

export async function getVendorPublicStoreAnalytics(request: Request, response: Response): Promise<void> {
  const userId = requireUserId(request);
  const requestedStoreSlug = typeof request.query.storeSlug === "string" ? request.query.storeSlug.trim().toLowerCase() : undefined;
  const analytics = await publicStoresService.getDetailedAnalyticsForUser(userId, requestedStoreSlug);
  response.status(200).json({ analytics });
}

export async function requestPublicStoreOrderLookup(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const email = parseLookupEmail(request.body);

  try {
    await publicStoresService.requestGuestOrderLookupCode(slug, email);
  } catch {
    // Always return success to avoid order/email enumeration.
  }

  response.status(200).json({ message: "If matching orders exist, a verification code has been sent." });
}

export async function verifyPublicStoreOrderLookup(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const { email, code } = parseLookupVerification(request.body);
  const orders = await publicStoresService.verifyGuestOrderLookup(slug, email, code);
  response.status(200).json({ orders });
}

export async function createPublicStoreCheckoutSession(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const parsed = parseCheckoutBody(request.body);
  // The Eki app opens this page with a short-lived pass, so the order lands in the app account.
  const input = { ...parsed, signedInUserId: request.user?.id ?? appWelcomeService.readHandoff(parsed.appToken) ?? undefined };
  const result = await publicStoresService.createGuestCheckoutSession(slug, { ...input, share: shareOf(request) });
  response.status(201).json(result);
}

export async function getPublicMenu(request: Request, response: Response): Promise<void> {
  response.setHeader("Cache-Control", "private, no-store");
  const slug = parseSlug(request);
  const [menu, stalls, together] = await Promise.all([publicStoresService.getMenu(slug, { userId: request.user?.id, cookie: request.headers.cookie }), publicStoresService.getStalls(slug), publicStoresService.getTogether(slug)]);
  response.status(200).json({ menu, stalls, together });
}

/** Handbook AD09: swaps the Eki app's pass for an early access cookie on this store's pages. */
export async function postEarlyPass(request: Request, response: Response): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  const pass = await earlyAccessService.cookieFor(request.body?.appToken, parseSlug(request));
  if (!pass) {
    response.status(200).json({ early: false });
    return;
  }
  response.cookie(EARLY_COOKIE, pass.value, { httpOnly: true, sameSite: "lax", secure: request.secure || process.env.NODE_ENV === "production", path: "/", maxAge: pass.maxAgeSeconds * 1000 });
  response.status(200).json({ early: true });
}

export async function quotePublicDelivery(request: Request, response: Response): Promise<void> {
  response.status(200).json(await publicStoresService.quoteDelivery(parseSlug(request), { country: request.body?.country, items: request.body?.items }));
}

export async function quotePublicMeals(request: Request, response: Response): Promise<void> {
  const postcode = typeof request.body?.postcode === "string" ? request.body.postcode.trim().slice(0, 20) : "";
  const code = typeof request.body?.promoCode === "string" ? request.body.promoCode.trim().slice(0, 60) : "";
  response.status(200).json(await publicStoresService.quoteMeals(parseSlug(request), parseMealLines(request.body?.meals), postcode || null, { userId: request.user?.id, cookie: request.headers.cookie }, code || null));
}

/** Handbook M06: a guest proves their email at checkout to get the store's first-order offer. */
export async function requestNewBuyerCode(request: Request, response: Response): Promise<void> {
  await newBuyerOfferService.sendCode(parseSlug(request), parseLookupEmail(request.body));
  response.status(200).json({ message: "We sent a 6-digit code to your email." });
}

export async function confirmNewBuyerCode(request: Request, response: Response): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  const code = String(request.body?.code ?? "").trim();
  if (!/^\d{6}$/.test(code)) throw new AppError("Enter the 6-digit code from your email", 400);
  response.status(200).json(await newBuyerOfferService.confirmCode(parseSlug(request), parseLookupEmail(request.body), code));
}

export async function quoteNewBuyerOffer(request: Request, response: Response): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  const raw = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
  const text = (value: unknown, max: number) => (typeof value === "string" && value.length <= max ? value.trim() : "");
  const items = (Array.isArray(raw.items) ? raw.items.slice(0, 100) : []).flatMap((entry) => {
    const item = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const quantity = Number(item.quantity);
    return typeof item.productId === "string" && Number.isInteger(quantity) && quantity > 0 ? [{ productId: item.productId, quantity }] : [];
  });
  response.status(200).json(await publicStoresService.quoteNewBuyer(parseSlug(request), {
    proof: text(raw.proof, 800) || undefined, appToken: text(raw.appToken, 400) || undefined, items, meals: parseMealLines(raw.meals), postcode: text(raw.postcode, 20) || null, phone: text(raw.phone, 40) || null,
  }, { userId: request.user?.id, cookie: request.headers.cookie }));
}

export async function requestWebStoreFollow(request: Request, response: Response): Promise<void> {
  await followsService.requestWebCode(parseSlug(request), parseLookupEmail(request.body));
  response.status(200).json({ message: "We sent a 6-digit code to your email." });
}

export async function confirmWebStoreFollow(request: Request, response: Response): Promise<void> {
  const { email, code } = parseLookupVerification(request.body);
  response.status(200).json(await followsService.confirmWebCode(parseSlug(request), email, code));
}

export async function postQuestionCode(request: Request, response: Response): Promise<void> {
  await requestQuestionCode(parseSlug(request), parseLookupEmail(request.body), request.body);
  response.status(200).json({ message: "We sent a 6-digit code to your email." });
}

export async function postQuestion(request: Request, response: Response): Promise<void> {
  const { email, code } = parseLookupVerification(request.body);
  response.status(200).json(await sendQuestion(parseSlug(request), email, code, request.body));
}

function parseAlertTarget(body: unknown): { kind: "WAITLIST"; productId: string } | { kind: "POLL"; pollId: string } {
  const input = (body ?? {}) as Record<string, unknown>;
  const id = (value: unknown) => (typeof value === "string" && /^[a-z0-9]{10,40}$/i.test(value) ? value : null);
  if (input.kind === "WAITLIST" && id(input.productId)) return { kind: "WAITLIST", productId: id(input.productId)! };
  if (input.kind === "POLL" && id(input.pollId)) return { kind: "POLL", pollId: id(input.pollId)! };
  throw new AppError("Choose what to be told about.", 400);
}

/** Signed-in voters count once per account; others once per browser, and the route is rate-limited. */
function voterKey(request: Request, required: boolean): string | null {
  if (request.user?.id) return `u:${request.user.id}`;
  const raw = (request.body?.voter ?? request.query.voter) as unknown;
  if (typeof raw === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(raw)) return `b:${raw}`;
  if (required) throw new AppError("Please refresh the page and try again.", 400);
  return null;
}

export async function requestDemandAlert(request: Request, response: Response): Promise<void> {
  await demandService.requestAlertCode(parseSlug(request), parseLookupEmail(request.body), parseAlertTarget(request.body));
  response.status(200).json({ message: "We sent a 6-digit code to your email." });
}

export async function confirmDemandAlert(request: Request, response: Response): Promise<void> {
  const { email, code } = parseLookupVerification(request.body);
  response.status(200).json(await demandService.confirmAlert(parseSlug(request), email, code, parseAlertTarget(request.body)));
}

export async function getPublicPoll(request: Request, response: Response): Promise<void> {
  response.status(200).json(await demandService.publicPoll(parseSlug(request), String(request.params.pollId ?? ""), voterKey(request, false)));
}

export async function votePublicPoll(request: Request, response: Response): Promise<void> {
  const optionId = typeof request.body?.optionId === "string" ? request.body.optionId : "";
  response.status(200).json(await demandService.vote(parseSlug(request), String(request.params.pollId ?? ""), optionId, voterKey(request, true)!));
}

export async function removeWebStoreFollow(request: Request, response: Response): Promise<void> {
  const token = typeof request.body?.token === "string" ? request.body.token : "";
  response.status(200).json(await followsService.unfollowByToken(token));
}

export async function postWebReview(request: Request, response: Response): Promise<void> {
  const orderId = readOrderTrackToken(String(request.params.token ?? ""));
  if (!orderId) throw new AppError("Order not found", 404);
  response.status(200).json(await postOrderReview(orderId, (request.body ?? {}) as Record<string, unknown>));
}

export async function postWebReviewPhoto(request: Request, response: Response): Promise<void> {
  const orderId = readOrderTrackToken(String(request.params.token ?? ""));
  if (!orderId) throw new AppError("Order not found", 404);
  response.status(200).json(await postOrderReviewPhoto(orderId, (request.body ?? {}) as Record<string, unknown>));
}

export async function postOrderAction(request: Request, response: Response): Promise<void> {
  const orderId = readOrderTrackToken(String(request.params.token ?? ""));
  if (!orderId) throw new AppError("Order not found", 404);
  response.status(200).json(await buyerOrderAction(orderId, (request.body ?? {}) as Record<string, unknown>));
}
