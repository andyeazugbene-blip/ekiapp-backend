/** A buyer's regular meal box: starting it, changing it, and charging one box at a time. */
import { lostRace, waitAfterLostRace } from "../../lib/lost-race";
import type { MealBox, MealBoxMenu, MealPlan, MealPlanBox, OrderFulfilment, Prisma } from "@prisma/client";
import { Prisma as PrismaErrors } from "@prisma/client";

import { env } from "../../config/env";
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { notificationsService } from "../notifications/notifications.service";
import type { AgreedBuyer } from "../public-stores/agreed-payment";
import { ensureGuestBuyer } from "../public-stores/public-stores.service";
import { releaseUnpaidCheckout } from "../public-stores/unpaid-checkout";
import { tellCook } from "./buyer-messages";
import { blockersFor, localDay } from "./home-cook-eligibility";
import { loadKitchen, type Kitchen } from "./home-cook-setup.service";
import { oneOf, optionalText, wholeNumber, type Input } from "./input";
import { addDays, coversPostcode, dateToDay, dayLimit, dayToDate, left, momentOf, weekdayName, weekdayOf } from "./kitchen-calendar";
import { CARD_PAGE_MS, loadDateRules, loadSchedule, loadUse } from "./kitchen-use";
import { shareAgreedPrice } from "./manual-orders.service";
import type { MealGroup, PricedMealLine } from "./meal-basket.service";
import { boxAfter, boxesBetween, chargeAt, chargeDay, dayInWeek, EVERY, lastTryAt, menuFixedAt, skipBy, weekOf } from "./meal-box-dates";
import { contentsText, hasNewAllergen, portionsOf, priceBox, readPicks } from "./meal-box-picks";
import { costMealGroups, createMealOrders } from "./meal-orders";

const LINK = "meal-box";
export const SETUP_KIND = "meal_box_setup";
export const CHARGE_KIND = "meal_box";
const DAY_MS = 86_400_000;
const LOOK_AHEAD_DAYS = 60;

export const planUrl = (id: string): string => `${env.frontendUrl}/meal-box/${signId(LINK, id)}`;
export const readPlanToken = (token: string): string | null => readSignedId(LINK, token);

type BoxRow = MealBox & { menus: MealBoxMenu[] };
type PlanRow = MealPlan & { box: BoxRow; boxes: MealPlanBox[] };
const PLAN = { box: { include: { menus: true } }, boxes: { orderBy: { date: "desc" }, take: 12 } } satisfies Prisma.MealPlanInclude;
const loadPlan = (id: string): Promise<PlanRow | null> => prisma.mealPlan.findUnique({ where: { id }, include: PLAN });
const linesOf = (row: MealPlanBox): PricedMealLine[] => (row.lines ?? []) as unknown as PricedMealLine[];
const boxOn = (plan: PlanRow, date: string): MealPlanBox | undefined => plan.boxes.find((row) => dateToDay(row.date) === date);

export const totalOf = (plan: Pick<MealPlan, "priceInCents" | "deliveryFeeInCents">): number => plan.priceInCents + plan.deliveryFeeInCents;
export const takingBoxes = (kitchen: Kitchen | null): kitchen is Kitchen => kitchen !== null && !kitchen.vendor.isTest && blockersFor("MADE_TO_ORDER", kitchen.eligibility).length === 0;

const moneyText = (cents: number, currency: string, locale: string): string => new Intl.NumberFormat(locale, { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
export const dayName = (date: string, locale: string): string => new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(dayToDate(date));
const clockText = (at: Date, kitchen: Kitchen): string => new Intl.DateTimeFormat(kitchen.place.rules.dateLocale, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: kitchen.profile.timeZone }).format(at);

/** What the cook decided for the week a date falls in. Null means the box's usual menu. */
export const menuFor = (box: BoxRow, date: string): MealBoxMenu | null => box.menus.find((menu) => dateToDay(menu.date) === weekOf(date)) ?? null;
const picksFor = (box: BoxRow, date: string) => {
  const menu = menuFor(box, date);
  if (menu?.off) return null;
  return readPicks(menu ? menu.picks : box.fixedMenu ? box.picks : []);
};

interface Room { closed: boolean; left: number | null; paused: boolean }
/** Days off and how many portions are left, for a run of dates. */
async function roomOn(client: Prisma.TransactionClient | typeof prisma, vendorId: string, from: string, to: string): Promise<(date: string) => Room> {
  const [use, schedule, rules] = await Promise.all([loadUse(client, vendorId, from, to), loadSchedule(client, vendorId), loadDateRules(client, vendorId, from, to)]);
  return (date) => ({ paused: schedule?.input.paused === true, closed: rules.get(date)?.closed === true, left: left(dayLimit(schedule?.input ?? null, rules.get(date)), use.get(date)?.portions) });
}

/** The first box someone starting now can still get, and whether the kitchen has room for the ones after it. */
async function firstBox(client: Prisma.TransactionClient | typeof prisma, kitchen: Kitchen, box: BoxRow, weekday: number, now: Date): Promise<string | null> {
  const { timeZone } = kitchen.profile;
  const today = localDay(now, timeZone);
  const last = addDays(today, LOOK_AHEAD_DAYS);
  const room = await roomOn(client, kitchen.vendor.id, today, last);
  // A pause stops new people. Boxes people already have carry on, like orders that are already in.
  if (room(today).paused) return null;
  const fits = (date: string): boolean => { const day = room(date); return !day.closed && (day.left === null || day.left >= box.portions); };
  for (let date = today; date <= last; date = addDays(date, 1)) {
    if (weekdayOf(date) !== weekday || skipBy(date, timeZone) <= now || !fits(date)) continue;
    const picks = picksFor(box, date);
    // Without a menu it can still be set in time, but not once the time for that has passed.
    if (picks === null || (picks.length === 0 && menuFixedAt(date, timeZone) <= now)) continue;
    const later = boxesBetween(date, box.frequency, date, last).slice(1, 4);
    return later.every((next) => room(next).closed || fits(next)) ? date : null;
  }
  return null;
}

async function deliveryArea(kitchen: Kitchen, postcode: string, weekday: number) {
  const areas = await prisma.kitchenDeliveryArea.findMany({ where: { vendorId: kitchen.vendor.id }, orderBy: { feeInCents: "asc" } });
  const covered = areas.filter((area) => area.postcodes.some((code) => coversPostcode(code, postcode, kitchen.profile.countryCode)));
  if (covered.length === 0) throw new AppError(`This kitchen doesn't deliver to ${postcode}.`, 409, undefined, "DELIVERY_AREA_NOT_COVERED");
  const running = covered.find((area) => area.weekdays.length === 0 || area.weekdays.includes(weekday));
  if (!running) throw new AppError(`This kitchen doesn't deliver to ${postcode} on ${weekdayName(weekday, kitchen.place.rules.dateLocale)}.`, 409, undefined, "DELIVERY_AREA_NOT_COVERED");
  return running;
}

export interface StartInput { weekday: number; fulfilment: OrderFulfilment; postcode: string | null; streetAddress: string | null; city: string | null }
export function readStart(input: Input): StartInput {
  return {
    weekday: wholeNumber(input.weekday, "Day", 0, 6),
    fulfilment: oneOf(input.fulfilment, "way to get your box", ["COLLECTION", "LOCAL_DELIVERY"] as const),
    postcode: optionalText(input.postcode, "Postcode", 12)?.toUpperCase() ?? null,
    streetAddress: optionalText(input.streetAddress, "Street address", 160), city: optionalText(input.city, "Town or city", 80),
  };
}

async function quoteFor(client: Prisma.TransactionClient | typeof prisma, kitchen: Kitchen, box: BoxRow, start: StartInput, now: Date) {
  if (!box.weekdays.includes(start.weekday)) throw new AppError("Choose one of the days for this box", 400);
  if (start.fulfilment === "COLLECTION" ? !box.collectionOn : !box.deliveryOn) throw new AppError("Choose how you'll get your box", 400);
  let deliveryFeeInCents = 0;
  if (start.fulfilment === "LOCAL_DELIVERY") {
    if (!start.postcode) throw new AppError("Add your postcode", 400);
    const area = await deliveryArea(kitchen, start.postcode, start.weekday);
    if (box.priceInCents < area.minOrderInCents) throw new AppError(`This box is below the smallest order for ${start.postcode}.`, 409, undefined, "BELOW_MINIMUM");
    deliveryFeeInCents = area.feeInCents;
  }
  const firstOn = await firstBox(client, kitchen, box, start.weekday, now);
  if (!firstOn) throw new AppError("This day is full right now. Please choose another day or come back later.", 409, undefined, "BOX_FULL");
  const locale = kitchen.place.rules.dateLocale;
  const { timeZone } = kitchen.profile;
  const total = moneyText(box.priceInCents + deliveryFeeInCents, box.currency, locale);
  const chargedOn = weekdayName(weekdayOf(chargeDay(firstOn)), locale);
  const rhythm = box.frequency === "MONTHLY" ? "each month, the day before your box," : `on ${chargedOn} ${box.frequency === "WEEKLY" ? "each week" : "every 2 weeks"}`;
  return {
    firstOn, deliveryFeeInCents, totalInCents: box.priceInCents + deliveryFeeInCents,
    firstText: dayName(firstOn, locale),
    consent: `You'll be charged ${total} ${rhythm} until you cancel. The first payment is on ${dayName(chargeDay(firstOn), locale)}, for your box on ${dayName(firstOn, locale)}. Skip or pause any time before ${new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(skipBy(firstOn, timeZone))}, 2 days before a box. Cancel any time before you're charged.`,
  };
}

const openPlans = (now: Date): Prisma.MealPlanWhereInput => ({ OR: [{ status: { in: ["ACTIVE", "PAUSED"] } }, { status: "PENDING", createdAt: { gt: new Date(now.getTime() - CARD_PAGE_MS) } }] });

/** What a buyer reads before saying yes. Null when the box isn't open to new people. */
export async function openBox(boxId: string, vendorId: string): Promise<{ kitchen: Kitchen; box: BoxRow } | null> {
  const [kitchen, box] = await Promise.all([loadKitchen(vendorId), prisma.mealBox.findFirst({ where: { id: boxId, vendorId, status: "LIVE" }, include: { menus: true } })]);
  return takingBoxes(kitchen) && box ? { kitchen, box } : null;
}

async function requireOpenBox(boxId: string, vendorId: string) {
  const open = await openBox(boxId, vendorId);
  if (!open) throw new AppError("This meal box isn't open to new people right now.", 409, undefined, "BOX_CLOSED");
  return open;
}

export async function tellPlanBuyer(plan: Pick<MealPlan, "id" | "buyerId" | "vendorId" | "title">, message: { title: string; body: string; button?: string; key: string }): Promise<void> {
  try {
    const [buyer, vendor] = await Promise.all([
      prisma.user.findUnique({ where: { id: plan.buyerId }, select: { email: true } }),
      prisma.vendor.findUnique({ where: { id: plan.vendorId }, select: { storeName: true } }),
    ]);
    if (!buyer) return;
    await notificationsService.enqueue({ userId: plan.buyerId, type: "ORDER_PAID", title: message.title, body: message.body, dedupeKey: `meal-box:${plan.id}:${message.key}`, data: { type: "meal_box", planId: plan.id, url: planUrl(plan.id) } });
    const mail = emailTemplates.mealBox({ title: message.title, body: message.body, boxName: plan.title, storeName: vendor?.storeName ?? "The kitchen", url: planUrl(plan.id), button: message.button ?? "Manage my meal box" });
    await enqueueEmail({ to: buyer.email, subject: mail.subject, html: mail.html });
  } catch (error) {
    logger.error("Could not tell a buyer about their meal box", { planId: plan.id, ...serializeError(error) });
  }
}

const firstNameOf = async (buyerId: string): Promise<string> => ((await prisma.user.findUnique({ where: { id: buyerId }, select: { name: true } }))?.name ?? "A buyer").split(" ")[0];

// ---------- Saving a card ----------

async function openCardPage(plan: MealPlan, buyer: { email: string }, words: string, back: string): Promise<string> {
  const customerId = plan.stripeCustomerId ?? (await stripe.customers.create({ email: buyer.email, metadata: { mealPlanId: plan.id } }, { idempotencyKey: `meal-box-customer-${plan.id}` })).id;
  const metadata = { kind: SETUP_KIND, mealPlanId: plan.id };
  const session = await stripe.checkout.sessions.create({
    mode: "setup",
    customer: customerId,
    payment_method_types: ["card"],
    success_url: `${planUrl(plan.id)}?card={CHECKOUT_SESSION_ID}`,
    cancel_url: back,
    custom_text: { submit: { message: words.slice(0, 1000) } },
    metadata,
    setup_intent_data: { metadata },
  });
  if (!session.url) throw new AppError("The card page didn't open. Please try again.", 502, undefined, "PAYMENT_PAGE_FAILED");
  await prisma.mealPlan.update({ where: { id: plan.id }, data: { stripeCustomerId: customerId, stripeSessionId: session.id } });
  return session.url;
}

async function forget(paymentMethodId: string | null): Promise<void> {
  if (paymentMethodId) await stripe.paymentMethods.detach(paymentMethodId).catch(() => undefined);
}

/** Runs when Stripe says the card is saved, and again when the buyer comes back. Whichever is first does the work. */
export async function finishCardPage(sessionId: string): Promise<boolean> {
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["setup_intent.payment_method"] });
  const planId = session.metadata?.kind === SETUP_KIND ? session.metadata.mealPlanId : null;
  const setup = typeof session.setup_intent === "object" ? session.setup_intent : null;
  const card = setup && typeof setup.payment_method === "object" ? setup.payment_method : null;
  if (!planId || session.status !== "complete" || setup?.status !== "succeeded" || !card) return false;
  const plan = await loadPlan(planId);
  if (!plan || plan.stripePaymentMethodId === card.id) return Boolean(plan);
  if (plan.status === "CANCELLED") {
    await forget(card.id);
    return false;
  }
  const kitchen = await loadKitchen(plan.vendorId);
  if (!kitchen) return false;
  const now = new Date();
  const { timeZone } = kitchen.profile;
  const saved = { stripePaymentMethodId: card.id, cardBrand: card.card?.brand ?? null, cardLast4: card.card?.last4 ?? null };

  if (plan.status === "PENDING") {
    let firstOn = dateToDay(plan.firstOn);
    while (skipBy(firstOn, timeZone) <= now) firstOn = boxAfter(dateToDay(plan.firstOn), plan.frequency, firstOn);
    const started = await prisma.mealPlan.updateMany({ where: { id: plan.id, status: "PENDING" }, data: { ...saved, status: "ACTIVE", startedAt: now, firstOn: dayToDate(firstOn), nextOn: dayToDate(firstOn), nextAt: now } });
    if (started.count !== 1) return true;
    const locale = kitchen.place.rules.dateLocale;
    await tellPlanBuyer(plan, { key: "started", title: `Your ${plan.title} starts ${dayName(firstOn, locale)}`, body: `${plan.consentText}\n\nWe email you what's in each box before you're charged.` });
    await tellCook(plan.vendorId, { title: "New meal box subscriber", body: `${await firstNameOf(plan.buyerId)} subscribed to ${plan.title}. Their first box is ${dayName(firstOn, locale)}.`, data: { type: "meal_box_seller", boxId: plan.boxId }, dedupeKey: `meal-box-new:${plan.id}` });
    await stepPlan(plan.id, now);
    return true;
  }

  const changed = await prisma.mealPlan.updateMany({ where: { id: plan.id, stripePaymentMethodId: plan.stripePaymentMethodId, status: { not: "CANCELLED" } }, data: saved });
  if (changed.count !== 1) return true;
  await forget(plan.stripePaymentMethodId);
  const failed = plan.nextOn ? boxOn(plan, dateToDay(plan.nextOn)) : undefined;
  if (failed?.status === "FAILED" && now < lastTryAt(dateToDay(failed.date), timeZone)) await prisma.mealPlanBox.updateMany({ where: { id: failed.id, status: "FAILED" }, data: { status: "READY" } });
  if (plan.status === "PAUSED" && plan.failedInARow > 0) await mealPlansService.resume(plan.id, now);
  else await prisma.mealPlan.update({ where: { id: plan.id }, data: { nextAt: now } });
  await stepPlan(plan.id, now);
  return true;
}

// ---------- One box at a time ----------

type Step = "again" | Date | null;

/** Nobody is charged, and the buyer hears why. */
async function miss(plan: PlanRow, date: string, reason: string, kitchen: Kitchen | null, row?: MealPlanBox): Promise<Step> {
  if (row) {
    const moved = await prisma.mealPlanBox.updateMany({ where: { id: row.id, status: row.status }, data: { status: "MISSED", reason } });
    if (moved.count !== 1) return "again";
  } else {
    const made = await prisma.mealPlanBox.createMany({ data: [{ planId: plan.id, date: dayToDate(date), status: "MISSED", reason }], skipDuplicates: true });
    if (made.count !== 1) return "again";
  }
  const day = dayName(date, kitchen?.place.rules.dateLocale ?? "en-GB");
  const why: Record<string, string> = {
    COOK_OFF: "The cook isn't making boxes that week.",
    NO_MENU: "The cook didn't choose a menu in time.",
    KITCHEN_CLOSED: "The kitchen isn't open that day.",
    MENU_CHANGED: "Something in the box changed after we told you what was in it.",
  };
  await tellPlanBuyer(plan, { key: `missed:${date}`, title: `No meal box on ${day}`, body: `${why[reason] ?? "We couldn't get this box ready in time."} You won't be charged for it. Your next box is not affected.` });
  if (reason === "NO_MENU" || reason === "MENU_CHANGED") await tellCook(plan.vendorId, { title: `${plan.title}: no boxes on ${day}`, body: reason === "NO_MENU" ? "You didn't set a menu in time, so nobody was charged." : "A meal's allergens changed after buyers were told what was in the box, so we didn't charge them.", data: { type: "meal_box_seller", boxId: plan.boxId }, dedupeKey: `meal-box-missed:${plan.boxId}:${date}` });
  return "again";
}

/** Fixes what is in the box and tells the buyer, a day before they can no longer skip it. */
async function prepare(plan: PlanRow, date: string, kitchen: Kitchen | null, now: Date): Promise<Step> {
  if (!takingBoxes(kitchen)) return miss(plan, date, "KITCHEN_CLOSED", kitchen);
  const { timeZone } = kitchen.profile;
  if (chargeAt(date, timeZone) <= now) return miss(plan, date, "LATE", kitchen);
  const picks = picksFor(plan.box, date);
  if (picks === null) return miss(plan, date, "COOK_OFF", kitchen);
  if (picks.length === 0) return miss(plan, date, "NO_MENU", kitchen);
  if ((await roomOn(prisma, plan.vendorId, date, date))(date).closed) return miss(plan, date, "KITCHEN_CLOSED", kitchen);
  const lines = await priceBox(kitchen, picks).catch(() => null);
  if (!lines) return miss(plan, date, "NO_MENU", kitchen);
  const made = await prisma.mealPlanBox.createMany({ data: [{ planId: plan.id, date: dayToDate(date), status: "READY", lines: lines as unknown as Prisma.InputJsonValue }], skipDuplicates: true });
  if (made.count !== 1) return "again";
  const locale = kitchen.place.rules.dateLocale;
  const by = skipBy(date, timeZone);
  await tellPlanBuyer(plan, {
    key: `ready:${date}`,
    title: `Your meal box for ${dayName(date, locale)}`,
    body: `${contentsText(lines)}\n\n${plan.fulfilment === "COLLECTION" ? "Collect it" : "We bring it"} ${plan.fromTime} to ${plan.toTime}. You'll be charged ${moneyText(totalOf(plan), plan.currency, locale)} on ${dayName(chargeDay(date), locale)}.${by > now ? ` Don't want this one? Skip it before ${clockText(by, kitchen)}.` : ""}`,
    button: by > now ? "See or skip this box" : undefined,
  });
  return "again";
}

async function sendCharge(plan: PlanRow, row: MealPlanBox, kitchen: Kitchen, now: Date): Promise<Step> {
  const order = row.orderId ? await prisma.order.findUnique({ where: { id: row.orderId }, select: { id: true, orderNumber: true, status: true, checkoutId: true, totalAmount: true } }) : null;
  if (!order?.checkoutId || !plan.stripeCustomerId || !plan.stripePaymentMethodId) return failCharge(plan, row, kitchen, order?.checkoutId ?? null, now);
  if (!["PENDING", "FAILED"].includes(order.status)) {
    await prisma.mealPlanBox.updateMany({ where: { id: row.id, status: "CHARGING" }, data: { status: "PAID" } });
    await prisma.mealPlan.update({ where: { id: plan.id }, data: { failedInARow: 0 } });
    return "again";
  }
  if (order.status === "FAILED") return failCharge(plan, row, kitchen, order.checkoutId, now);
  try {
    const intent = await stripe.paymentIntents.create({
      amount: order.totalAmount, currency: plan.currency.toLowerCase(), customer: plan.stripeCustomerId, payment_method: plan.stripePaymentMethodId,
      off_session: true, confirm: true, payment_method_types: ["card"],
      description: `${plan.title}, ${kitchen.vendor.storeName}`,
      metadata: { kind: CHARGE_KIND, checkoutId: order.checkoutId, buyerId: plan.buyerId, orderIds: order.id, vendorIds: plan.vendorId, orderNumber: order.orderNumber, mealPlanId: plan.id, walletDeduction: "0" },
    }, { idempotencyKey: `meal-box-${row.id}-${row.attempts}` });
    if (intent.status === "succeeded") {
      // The order itself is marked paid by Stripe's signed message, like every other order.
      await prisma.mealPlanBox.updateMany({ where: { id: row.id, status: "CHARGING" }, data: { status: "PAID" } });
      await prisma.mealPlan.update({ where: { id: plan.id }, data: { failedInARow: 0 } });
      return "again";
    }
    if (intent.status === "processing") return new Date(now.getTime() + 3_600_000);
    await stripe.paymentIntents.cancel(intent.id).catch(() => undefined);
    return failCharge(plan, row, kitchen, order.checkoutId, now);
  } catch (error) {
    const { type, code, statusCode } = error as { type?: string; code?: string; statusCode?: number };
    // The bank said no, or Stripe won't take this request at all. Anything else may still have gone through, so the same request is sent again.
    if (type === "StripeCardError" || (type === "StripeInvalidRequestError" && statusCode !== 429)) {
      if (type !== "StripeCardError") logger.error("A meal box charge was refused by Stripe", { planId: plan.id, code });
      return failCharge(plan, row, kitchen, order.checkoutId, now);
    }
    logger.warn("A meal box charge has no answer yet; it is sent again with the same key", { planId: plan.id, type, code });
    return new Date(now.getTime() + 10 * 60_000);
  }
}

/** A failed charge is never an order. The buyer can still save this box with another card. */
async function failCharge(plan: PlanRow, row: MealPlanBox, kitchen: Kitchen, checkoutId: string | null, now: Date): Promise<Step> {
  if (checkoutId) await releaseUnpaidCheckout(checkoutId);
  const moved = await prisma.mealPlanBox.updateMany({ where: { id: row.id, status: "CHARGING" }, data: { status: "FAILED", reason: "CARD", orderId: null } });
  if (moved.count !== 1) return "again";
  // A second try for the same box isn't a second box in a row.
  const inARow = row.attempts > 1 ? plan.failedInARow : plan.failedInARow + 1;
  const date = dateToDay(row.date);
  const stop = inARow >= 2;
  await prisma.mealPlan.update({ where: { id: plan.id }, data: { failedInARow: inARow } });
  const locale = kitchen.place.rules.dateLocale;
  const until = lastTryAt(date, kitchen.profile.timeZone);
  const open = until > now;
  await tellPlanBuyer(plan, {
    key: `failed:${date}:${row.attempts}`,
    title: "We couldn't take payment for your meal box",
    body: `${open ? `Update your card by ${clockText(until, kitchen)} to get your box on ${dayName(date, locale)}.` : `You won't get a box on ${dayName(date, locale)}. Update your card to get your next box.`} Your bank may ask you to confirm the card.${stop ? " This is the second box in a row we couldn't charge, so your meal box is paused after this one until you update your card." : ""} You haven't been charged.`,
    button: "Update card",
  });
  await tellCook(plan.vendorId, { title: "A meal box payment didn't go through", body: `${await firstNameOf(plan.buyerId)}'s ${plan.title} for ${dayName(date, locale)} isn't paid. Don't make it unless a new order arrives.`, data: { type: "meal_box_seller", boxId: plan.boxId }, dedupeKey: `meal-box-failed:${row.id}:${row.attempts}` });
  return "again";
}

async function charge(plan: PlanRow, row: MealPlanBox, kitchen: Kitchen | null, now: Date): Promise<Step> {
  const date = dateToDay(row.date);
  if (!kitchen || momentOf(date, "00:00", kitchen.profile.timeZone) <= now) return miss(plan, date, "LATE", kitchen, row);
  if (!takingBoxes(kitchen) || (await roomOn(prisma, plan.vendorId, date, date))(date).closed) return miss(plan, date, "KITCHEN_CLOSED", kitchen, row);
  const told = linesOf(row);
  const today = await priceBox(kitchen, told.map((line) => {
    const snapshot = line.snapshot as unknown as { size: { id: string }; choices: { optionId: string }[] };
    return { mealId: line.productId, sizeId: snapshot.size.id, optionIds: snapshot.choices.map((choice) => choice.optionId), quantity: line.quantity };
  })).catch(() => null);
  if (!today || hasNewAllergen(told, today)) return miss(plan, date, "MENU_CHANGED", kitchen, row);

  const group: MealGroup = {
    key: row.id, method: "MADE_TO_ORDER", cookingDayId: null, cookingDayName: null, date, from: plan.fromTime, to: plan.toTime, fulfilment: plan.fulfilment,
    lines: shareAgreedPrice(told, plan.priceInCents), subtotalInCents: plan.priceInCents, deliveryFeeInCents: plan.deliveryFeeInCents,
  };
  const groups = await costMealGroups(plan.vendorId, [group]);
  const buyer = await prisma.user.findUniqueOrThrow({ where: { id: plan.buyerId }, select: { id: true, email: true, emailVerifiedAt: true } });
  const placed = await prisma.$transaction(async (tx) => {
    const claimed = await tx.mealPlanBox.updateMany({ where: { id: row.id, status: "READY" }, data: { status: "CHARGING", attempts: { increment: 1 } } });
    if (claimed.count !== 1) return false;
    const live = await tx.mealPlan.count({ where: { id: plan.id, status: { in: ["ACTIVE", "PAUSED"] } } });
    if (live !== 1) throw new AppError("This meal box was cancelled", 409, undefined, "PLAN_CANCELLED");
    const checkout = await tx.checkout.create({
      data: {
        buyerId: buyer.id, totalAmount: totalOf(plan), currency: plan.currency, status: "PENDING", attemptKey: `meal-box:${row.id}:${row.attempts + 1}`,
        metadata: { source: "public_store", kind: "meal_box", storeSlug: kitchen.vendor.storeSlug, buyerEmail: buyer.email, buyerPhone: plan.phone ?? "", deliveryAddress: plan.deliveryAddress ?? "" },
      },
      select: { id: true },
    });
    const [order] = await createMealOrders(tx, { kitchen, groups, checkoutId: checkout.id, buyer: { id: buyer.id, guestLinkPending: plan.guestLinkPending && buyer.emailVerifiedAt === null }, currency: plan.currency, deliveryAddress: plan.deliveryAddress ?? "", placesHeld: true });
    await tx.mealPlanBox.update({ where: { id: row.id }, data: { orderId: order.id } });
    return true;
  }).catch((error) => {
    if (error instanceof AppError && error.code === "PLAN_CANCELLED") return false;
    throw error;
  });
  if (!placed) return "again";
  const fresh = await prisma.mealPlanBox.findUniqueOrThrow({ where: { id: row.id } });
  return sendCharge(plan, fresh, kitchen, now);
}

async function stepOnce(plan: PlanRow, now: Date): Promise<Step> {
  if (!plan.nextOn || (plan.status !== "ACTIVE" && plan.status !== "PAUSED")) return null;
  const kitchen = await loadKitchen(plan.vendorId);
  const timeZone = kitchen?.profile.timeZone ?? "Europe/London";
  const date = dateToDay(plan.nextOn);
  const row = boxOn(plan, date);
  if (!row) {
    if (plan.status === "PAUSED") return null;
    const fixed = menuFixedAt(date, timeZone);
    return fixed > now ? fixed : prepare(plan, date, kitchen, now);
  }
  if (row.status === "READY") {
    if (menuFor(plan.box, date)?.off) return miss(plan, date, "COOK_OFF", kitchen, row);
    const at = chargeAt(date, timeZone);
    return at > now ? at : charge(plan, row, kitchen, now);
  }
  if (row.status === "CHARGING") return kitchen ? sendCharge(plan, row, kitchen, now) : new Date(now.getTime() + 3_600_000);
  if (row.status === "FAILED" && lastTryAt(date, timeZone) > now) return lastTryAt(date, timeZone);
  // This box is settled, one way or another. On to the next.
  const pause = row.status === "FAILED" && plan.failedInARow >= 2 && plan.status === "ACTIVE";
  const next = boxAfter(dateToDay(plan.firstOn), plan.frequency, date);
  await prisma.mealPlan.updateMany({ where: { id: plan.id, nextOn: plan.nextOn }, data: { nextOn: dayToDate(next), ...(pause ? { status: "PAUSED", pausedAt: now } : {}) } });
  return "again";
}

/** Moves one plan as far as it can go right now. Safe to run twice at once: every change claims its row first. */
export async function stepPlan(id: string, now = new Date()): Promise<void> {
  for (let turn = 0; turn < 40; turn += 1) {
    const plan = await loadPlan(id);
    if (!plan) return;
    const next = await stepOnce(plan, now);
    if (next === "again") continue;
    await prisma.mealPlan.updateMany({ where: { id, nextOn: plan.nextOn, status: plan.status }, data: { nextAt: next } });
    return;
  }
}

const tooLate = (kitchen: Kitchen, date: string): AppError => new AppError(`It's too late to change your box for ${dayName(date, kitchen.place.rules.dateLocale)}. You can still cancel before you're charged.`, 409, undefined, "TOO_LATE");

async function mine(id: string): Promise<{ plan: PlanRow; kitchen: Kitchen }> {
  const plan = await loadPlan(id);
  const kitchen = plan ? await loadKitchen(plan.vendorId) : null;
  if (!plan || !kitchen || plan.status === "PENDING") throw new AppError("This link doesn't work", 404);
  return { plan, kitchen };
}
const running = (plan: PlanRow): void => { if (plan.status === "CANCELLED") throw new AppError("This meal box is cancelled.", 409, undefined, "PLAN_CANCELLED"); };

export const mealPlansService = {
  async quote(vendorId: string, boxId: string, start: StartInput, now = new Date()) {
    const { kitchen, box } = await requireOpenBox(boxId, vendorId);
    return quoteFor(prisma, kitchen, box, start, now);
  },

  /** U02. Nothing is charged here: the buyer agrees to the words, then saves a card on Stripe's page. */
  async start(vendorId: string, boxId: string, start: StartInput, buyerInput: AgreedBuyer, agreed: { totalInCents: number; consent: unknown; attemptKey: string }, now = new Date()): Promise<{ checkoutUrl: string }> {
    const { kitchen, box } = await requireOpenBox(boxId, vendorId);
    if (agreed.consent !== true) throw new AppError("Tick the box to agree to the regular payments", 400, undefined, "CONSENT_NEEDED");
    if (start.fulfilment === "LOCAL_DELIVERY" && (!start.streetAddress || !start.city)) throw new AppError("Add your delivery address", 400);
    const back = `${env.frontendUrl}/store/${encodeURIComponent(kitchen.vendor.storeSlug)}/box/${encodeURIComponent(box.id)}`;
    const buyer = await ensureGuestBuyer(buyerInput);
    const attemptKey = `${box.id}:${agreed.attemptKey}`;
    const make = () => prisma.$transaction(async (tx) => {
      const earlier = await tx.mealPlan.findUnique({ where: { attemptKey } });
      if (earlier) return earlier;
      const quote = await quoteFor(tx, kitchen, box, start, now);
      if (quote.totalInCents !== agreed.totalInCents) throw new AppError("The price changed. Please look at it again.", 409, undefined, "PRICE_CHANGED");
      const places = await tx.mealPlan.count({ where: { boxId: box.id, ...openPlans(now) } });
      if (places >= box.maxSubscribers) throw new AppError("This meal box is full right now.", 409, undefined, "BOX_FULL");
      return tx.mealPlan.create({
        data: {
          boxId: box.id, vendorId, buyerId: buyer.id, guestLinkPending: buyer.guestLinkPending, title: box.title, frequency: box.frequency, portions: box.portions,
          priceInCents: box.priceInCents, deliveryFeeInCents: quote.deliveryFeeInCents, currency: box.currency, weekday: start.weekday, fromTime: box.fromTime, toTime: box.toTime,
          fulfilment: start.fulfilment, deliveryAddress: start.fulfilment === "LOCAL_DELIVERY" ? [start.streetAddress, start.city, start.postcode].join(", ") : null,
          postcode: start.fulfilment === "LOCAL_DELIVERY" ? start.postcode : null, phone: buyerInput.phone || null, firstOn: dayToDate(quote.firstOn), attemptKey, consentText: quote.consent, consentAt: now,
        },
      });
    }, { isolationLevel: "Serializable" });
    let plan: MealPlan | null = null;
    for (let tries = 0; plan === null; tries += 1) {
      try {
        plan = await make();
      } catch (error) {
        const beaten = lostRace(error) || (error instanceof PrismaErrors.PrismaClientKnownRequestError && error.code === "P2002");
        if (!beaten) throw error;
        if (tries >= 6) throw new AppError("Lots of people are ordering right now. Please try again.", 409, undefined, "TRY_AGAIN");
        await waitAfterLostRace(tries);
      }
    }
    if (plan.status !== "PENDING" || plan.buyerId !== buyer.id) throw new AppError("This meal box has already started. Check your email for its page.", 409, undefined, "ALREADY_STARTED");
    return { checkoutUrl: await openCardPage(plan, buyer, plan.consentText, back) };
  },

  /** U03, for the page behind the buyer's private link. */
  async view(id: string, now = new Date()) {
    const { plan, kitchen } = await mine(id);
    const { timeZone } = kitchen.profile;
    const date = plan.nextOn ? dateToDay(plan.nextOn) : null;
    const row = date ? boxOn(plan, date) : undefined;
    const picks = date && !row ? picksFor(plan.box, date) : null;
    const lines = row?.lines ? linesOf(row) : picks?.length ? await priceBox(kitchen, picks).catch(() => []) : [];
    const canChange = date !== null && plan.status === "ACTIVE" && skipBy(date, timeZone) > now && (!row || row.status === "READY");
    const failed = row?.status === "FAILED" || (plan.status === "PAUSED" && plan.failedInARow > 0);
    return {
      plan, kitchen, date, lines, canChange, failed,
      // Still coming although the plan is paused, because it was too late to stop it.
      stillComing: date !== null && (row?.status === "READY" || row?.status === "CHARGING"),
      saveBy: date && row?.status === "FAILED" ? lastTryAt(date, timeZone) : null,
      skipBy: date ? skipBy(date, timeZone) : null,
      chargeOn: date ? chargeDay(date) : null,
      skipped: plan.boxes.filter((entry) => entry.status === "SKIPPED" && skipBy(dateToDay(entry.date), timeZone) > now).map((entry) => dateToDay(entry.date)).sort(),
      paid: plan.boxes.filter((entry) => entry.status === "PAID" && entry.orderId).map((entry) => ({ date: dateToDay(entry.date), orderId: entry.orderId! })),
      otherDays: plan.box.status === "ENDED" ? [] : plan.box.weekdays.filter((weekday) => weekday !== plan.weekday),
    };
  },

  async skip(id: string, now = new Date()): Promise<void> {
    const { plan, kitchen } = await mine(id);
    running(plan);
    if (plan.status !== "ACTIVE" || !plan.nextOn) throw new AppError("Your meal box is paused, so there is nothing to skip.", 409, undefined, "PAUSED");
    const date = dateToDay(plan.nextOn);
    if (skipBy(date, kitchen.profile.timeZone) <= now) throw tooLate(kitchen, date);
    const row = boxOn(plan, date);
    if (row) {
      const moved = await prisma.mealPlanBox.updateMany({ where: { id: row.id, status: "READY" }, data: { status: "SKIPPED" } });
      if (moved.count !== 1) throw tooLate(kitchen, date);
    } else await prisma.mealPlanBox.createMany({ data: [{ planId: plan.id, date: plan.nextOn, status: "SKIPPED" }], skipDuplicates: true });
    await stepPlan(plan.id, now);
  },

  async unskip(id: string, value: unknown, now = new Date()): Promise<void> {
    const { plan, kitchen } = await mine(id);
    running(plan);
    const row = plan.boxes.find((entry) => entry.status === "SKIPPED" && dateToDay(entry.date) === value);
    if (!row || plan.status !== "ACTIVE" || !plan.nextOn) throw new AppError("This box can't be put back.", 409);
    const date = dateToDay(row.date);
    if (skipBy(date, kitchen.profile.timeZone) <= now) throw tooLate(kitchen, date);
    const room = (await roomOn(prisma, plan.vendorId, date, date))(date);
    if (room.closed || (room.left !== null && room.left < plan.portions)) throw new AppError("The kitchen is full that day now.", 409, undefined, "BOX_FULL");
    await prisma.$transaction([
      prisma.mealPlanBox.deleteMany({ where: { id: row.id, status: "SKIPPED" } }),
      prisma.mealPlan.update({ where: { id: plan.id }, data: { nextOn: row.date < plan.nextOn ? row.date : plan.nextOn, nextAt: now } }),
    ]);
    await stepPlan(plan.id, now);
  },

  /** A box it is too late to skip still comes. Nothing after it does. */
  async pause(id: string, now = new Date()): Promise<void> {
    const { plan, kitchen } = await mine(id);
    running(plan);
    if (plan.status === "PAUSED") return;
    const row = plan.nextOn ? boxOn(plan, dateToDay(plan.nextOn)) : undefined;
    if (row?.status === "READY" && skipBy(dateToDay(row.date), kitchen.profile.timeZone) > now) await prisma.mealPlanBox.deleteMany({ where: { id: row.id, status: "READY" } });
    await prisma.mealPlan.updateMany({ where: { id: plan.id, status: "ACTIVE" }, data: { status: "PAUSED", pausedAt: now, failedInARow: 0 } });
    await tellCook(plan.vendorId, { title: "A meal box is paused", body: `${await firstNameOf(plan.buyerId)} paused ${plan.title}.`, data: { type: "meal_box_seller", boxId: plan.boxId }, dedupeKey: `meal-box-paused:${plan.id}:${now.toISOString().slice(0, 10)}` });
  },

  async resume(id: string, now = new Date()): Promise<void> {
    const { plan, kitchen } = await mine(id);
    running(plan);
    if (plan.status !== "PAUSED") return;
    if (plan.box.status === "ENDED") throw new AppError("The cook stopped this meal box.", 409, undefined, "BOX_CLOSED");
    const row = plan.nextOn ? boxOn(plan, dateToDay(plan.nextOn)) : undefined;
    // The box it was too late to stop is still open, so carry on from there.
    if (row && (row.status === "READY" || row.status === "CHARGING" || (row.status === "FAILED" && lastTryAt(dateToDay(row.date), kitchen.profile.timeZone) > now))) {
      await prisma.mealPlan.updateMany({ where: { id: plan.id, status: "PAUSED" }, data: { status: "ACTIVE", pausedAt: null, failedInARow: 0, nextAt: now } });
      return stepPlan(plan.id, now);
    }
    let first = await firstBox(prisma, kitchen, { ...plan.box, portions: plan.portions, frequency: plan.frequency }, plan.weekday, now);
    // Never a date that was already settled before the pause.
    const done = new Set(plan.boxes.map((entry) => dateToDay(entry.date)));
    while (first && done.has(first)) first = boxAfter(first, plan.frequency, first);
    if (!first) throw new AppError("The kitchen is full on your day right now. Try another day or try again later.", 409, undefined, "BOX_FULL");
    await prisma.mealPlan.updateMany({ where: { id: plan.id, status: "PAUSED" }, data: { status: "ACTIVE", pausedAt: null, failedInARow: 0, firstOn: dayToDate(first), nextOn: dayToDate(first), nextAt: now } });
    await stepPlan(plan.id, now);
  },

  async changeDay(id: string, value: unknown, now = new Date()): Promise<void> {
    const { plan, kitchen } = await mine(id);
    running(plan);
    const weekday = wholeNumber(value, "Day", 0, 6);
    if (weekday === plan.weekday) return;
    if (plan.box.status === "ENDED" || !plan.box.weekdays.includes(weekday)) throw new AppError("Choose one of the days for this box", 400);
    if (plan.fulfilment === "LOCAL_DELIVERY") await deliveryArea(kitchen, plan.postcode ?? "", weekday);
    if (plan.status === "PAUSED" || !plan.nextOn) {
      await prisma.mealPlan.update({ where: { id: plan.id }, data: { weekday } });
      return;
    }
    const old = dateToDay(plan.nextOn);
    const row = boxOn(plan, old);
    if (skipBy(old, kitchen.profile.timeZone) <= now || (row && row.status !== "READY")) throw tooLate(kitchen, old);
    const step = plan.frequency === "WEEKLY" ? 7 : plan.frequency === "TWO_WEEKLY" ? 14 : 28;
    let date = dayInWeek(weekOf(old), weekday);
    while (skipBy(date, kitchen.profile.timeZone) <= now) date = addDays(date, step === 7 ? 7 : step);
    const ahead = boxesBetween(date, plan.frequency, date, addDays(date, 21));
    const room = await roomOn(prisma, plan.vendorId, date, addDays(date, 21));
    if (ahead.some((entry) => { const day = room(entry); return !day.closed && day.left !== null && day.left < plan.portions; })) throw new AppError("The kitchen is full that day. Please choose another.", 409, undefined, "BOX_FULL");
    await prisma.$transaction(async (tx) => {
      if (row) {
        const gone = await tx.mealPlanBox.deleteMany({ where: { id: row.id, status: "READY" } });
        if (gone.count !== 1) throw tooLate(kitchen, old);
      }
      await tx.mealPlan.update({ where: { id: plan.id }, data: { weekday, firstOn: dayToDate(date), nextOn: dayToDate(date), nextAt: now } });
    });
    await stepPlan(plan.id, now);
  },

  /** Always allowed. A box already paid for still comes, or is refunded like any other order. */
  async cancel(id: string, by: "BUYER" | "COOK" | "ACCOUNT_CLOSED" | "EKI", now = new Date()): Promise<void> {
    const plan = await loadPlan(id);
    if (!plan || plan.status === "CANCELLED") return;
    const charging = plan.boxes.some((row) => row.status === "CHARGING");
    if (charging && by === "BUYER") throw new AppError("Your next box is being paid for right now. Try again in a few minutes.", 409, undefined, "CHARGING");
    const done = await prisma.mealPlan.updateMany({ where: { id, status: { not: "CANCELLED" } }, data: { status: "CANCELLED", cancelledAt: now, cancelledBy: by, nextOn: null, nextAt: null, stripePaymentMethodId: null } });
    if (done.count !== 1) return;
    await prisma.mealPlanBox.updateMany({ where: { planId: id, status: { in: ["READY", "FAILED"] } }, data: { status: "MISSED", reason: "CANCELLED" } });
    await forget(plan.stripePaymentMethodId);
    if (plan.status === "PENDING" || by === "ACCOUNT_CLOSED") return;
    const coming = plan.boxes.filter((row) => row.status === "PAID" && row.date.getTime() > now.getTime() - DAY_MS);
    await tellPlanBuyer(plan, {
      key: "cancelled",
      title: by === "BUYER" ? "Your meal box is cancelled" : `${plan.title} has ended`,
      body: `${by === "COOK" ? "The cook stopped making this meal box. " : by === "EKI" ? "Eki stopped this meal box. " : ""}You won't be charged again.${coming.length > 0 ? " The box you already paid for still comes." : ""}`,
      button: "See my meal box",
    });
    if (by === "BUYER") await tellCook(plan.vendorId, { title: "A meal box was cancelled", body: `${await firstNameOf(plan.buyerId)} cancelled ${plan.title}.${coming.length > 0 ? " The box they already paid for is still on." : ""}`, data: { type: "meal_box_seller", boxId: plan.boxId }, dedupeKey: `meal-box-cancelled:${plan.id}` });
  },

  /** Before an account is closed or deleted, so nobody is charged for a kitchen or a buyer that is gone. */
  async closeFor(who: { buyerId?: string; vendorId?: string }): Promise<void> {
    const rows = await prisma.mealPlan.findMany({ where: { ...who, status: { not: "CANCELLED" } }, select: { id: true } });
    for (const { id } of rows) await this.cancel(id, who.buyerId ? "ACCOUNT_CLOSED" : "EKI");
    if (who.buyerId) await prisma.mealPlan.updateMany({ where: { buyerId: who.buyerId }, data: { deliveryAddress: null, postcode: null, phone: null } });
  },

  async updateCard(id: string): Promise<{ checkoutUrl: string }> {
    const { plan } = await mine(id);
    running(plan);
    const buyer = await prisma.user.findUniqueOrThrow({ where: { id: plan.buyerId }, select: { email: true } });
    return { checkoutUrl: await openCardPage(plan, buyer, "This card replaces the old one for your meal box.", planUrl(plan.id)) };
  },

  /** Boxes started with an email nobody has proved yet stay out of that account's list. */
  async listForBuyer(buyerId: string) {
    const user = await prisma.user.findUnique({ where: { id: buyerId }, select: { emailVerifiedAt: true } });
    const rows = await prisma.mealPlan.findMany({ where: { buyerId, status: { not: "PENDING" }, ...(user?.emailVerifiedAt ? {} : { guestLinkPending: false }) }, include: PLAN, orderBy: { createdAt: "desc" }, take: 50 });
    const vendors = await prisma.vendor.findMany({ where: { id: { in: rows.map((row) => row.vendorId) } }, select: { id: true, storeName: true } });
    return rows.map((plan) => ({
      id: plan.id, title: plan.title, storeName: vendors.find((vendor) => vendor.id === plan.vendorId)?.storeName ?? "", status: plan.status, frequency: plan.frequency,
      nextOn: plan.status === "ACTIVE" && plan.nextOn ? dateToDay(plan.nextOn) : null, fromTime: plan.fromTime, totalInCents: totalOf(plan), currency: plan.currency,
      needsCard: plan.status !== "CANCELLED" && plan.failedInARow > 0, url: planUrl(plan.id),
    }));
  },

  async sweep(now = new Date()) {
    const stale = await prisma.mealPlan.updateMany({ where: { status: "PENDING", createdAt: { lt: new Date(now.getTime() - DAY_MS) } }, data: { status: "CANCELLED", cancelledAt: now, cancelledBy: "NOT_FINISHED" } });
    const due = await prisma.mealPlan.findMany({ where: { status: { in: ["ACTIVE", "PAUSED"] }, nextAt: { lte: now } }, select: { id: true }, orderBy: { nextAt: "asc" }, take: 200 });
    let failed = 0;
    for (const { id } of due) {
      try {
        await stepPlan(id, now);
      } catch (error) {
        failed += 1;
        logger.error("A meal box could not be moved on", { planId: id, ...serializeError(error) });
        await prisma.mealPlan.updateMany({ where: { id }, data: { nextAt: new Date(now.getTime() + 15 * 60_000) } });
      }
    }
    return { looked: due.length, failed, neverFinished: stale.count, reminded: await remindCooks(now) };
  },
};

/** Two days before a menu is due, once a week, and only when somebody is waiting for that box. */
async function remindCooks(now: Date): Promise<number> {
  const boxes = await prisma.mealBox.findMany({ where: { fixedMenu: false, status: { in: ["LIVE", "CLOSED"] }, plans: { some: { status: "ACTIVE" } } }, include: { menus: true, plans: { where: { status: "ACTIVE", nextOn: { not: null } }, orderBy: { nextOn: "asc" }, take: 1, select: { nextOn: true } } }, take: 500 });
  let sent = 0;
  for (const box of boxes) {
    const date = box.plans[0]?.nextOn ? dateToDay(box.plans[0].nextOn) : null;
    if (!date || menuFor(box, date)) continue;
    const kitchen = await loadKitchen(box.vendorId);
    if (!kitchen) continue;
    const due = menuFixedAt(date, kitchen.profile.timeZone);
    if (due <= now || due.getTime() - now.getTime() > 2 * DAY_MS) continue;
    await tellCook(box.vendorId, { title: `Set the menu for ${box.title}`, body: `Choose what goes in the box for ${dayName(date, kitchen.place.rules.dateLocale)} before ${clockText(due, kitchen)}. Without a menu nobody is charged and there is no box.`, data: { type: "meal_box_seller", boxId: box.id }, dedupeKey: `meal-box-menu:${box.id}:${weekOf(date)}` });
    sent += 1;
  }
  return sent;
}

