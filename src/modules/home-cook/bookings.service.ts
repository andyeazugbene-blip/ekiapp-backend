import crypto from "crypto";
import type { BookingQuote, OrderFulfilment, Prisma, ServiceBooking } from "@prisma/client";

import { env } from "../../config/env";
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { assertNoBreak } from "../vendors/store-break";
import { AppError } from "../../shared/errors/app-error";
import { calculatePlatformFee } from "../../shared/pricing";
import { recordAudit } from "../../shared/utils/audit";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { releaseVendorEarnings } from "../../shared/utils/wallet-release";
import { notificationsService } from "../notifications/notifications.service";
import { disputeService } from "../paystack/dispute.service";
import { agreedAttemptKey, startAgreedPayment, type AgreedBuyer } from "../public-stores/agreed-payment";
import { resolveVendorCommission } from "../subscriptions/subscription-plan-utils";
import { refundBookingOrder } from "./booking-money";
import { BOOKING_TERMS, TERMS_NAME, buyerRefundPercent, readTerms, shareRefund, termsInWords, type BookingTerms } from "./booking-terms";
import { tellAdmins, tellCook } from "./buyer-messages";
import { blockersFor, localDay, type BlockerCode } from "./home-cook-eligibility";
import { loadKitchen, requireKitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, dayText, oneOf, optionalText, optionalWholeNumber, requiredText, wholeNumber, type Input } from "./input";
import { dateToDay, dayToDate, momentOf } from "./kitchen-calendar";
import { chefCanTake, kitchenRoomFor } from "./service-calendar";

const HOUR = 3_600_000;
const LINK = "booking";
const KINDS = ["PARTY_ORDER", "PRIVATE_CHEF"] as const;
type Kind = (typeof KINDS)[number];
const PAID_OUT = ["PENDING", "FAILED"];
/** C10: a thank you after the booking. The amount is the buyer's own choice. */
const TIP = "TIP";
const TIP_DAYS = 60;
const TIP_MIN = 100;
const TIP_MAX = 50_000;
/** After the seller says it's done, the buyer has this long to object before the seller is paid. */
const OBJECT_HOURS = 24;

export const bookingUrl = (id: string): string => `${env.frontendUrl}/booking/${signId(LINK, id)}`;
export const bookingPath = (id: string): string => `/booking/${signId(LINK, id)}`;
export const readBookingToken = (token: string): string | null => readSignedId(LINK, token);

export const KIND_WORDS: Record<Kind, string> = { PARTY_ORDER: "party order", PRIVATE_CHEF: "private chef booking" };

type Booking = ServiceBooking & { quotes: BookingQuote[]; vendor: { id: string; storeName: string; storeSlug: string; userId: string; currency: string; isSuspended: boolean } };
const INCLUDE = { quotes: { orderBy: { version: "asc" as const } }, vendor: { select: { id: true, storeName: true, storeSlug: true, userId: true, currency: true, isSuspended: true } } } satisfies Prisma.ServiceBookingInclude;

interface QuoteLine { name: string; detail: string | null; amountInCents: number }
const linesOf = (quote: BookingQuote): QuoteLine[] => quote.lines as unknown as QuoteLine[];

/** The quote that counts now: the one the buyer accepted, or the open one. */
const liveQuote = (booking: Booking): BookingQuote | null => [...booking.quotes].reverse().find((quote) => quote.status === "SENT" || quote.status === "ACCEPTED") ?? null;
const acceptedQuote = (booking: Booking): BookingQuote | null => [...booking.quotes].reverse().find((quote) => quote.status === "ACCEPTED") ?? null;
const openRevision = (booking: Booking): BookingQuote | null => (booking.status === "BOOKED" ? [...booking.quotes].reverse().find((quote) => quote.status === "SENT") ?? null : null);

async function load(id: string): Promise<Booking> {
  const booking = await prisma.serviceBooking.findUnique({ where: { id }, include: INCLUDE });
  if (!booking) throw new AppError("Booking not found", 404);
  return refresh(booking);
}

/** Every payment for the booking itself. A tip is extra: it never counts towards the price, the balance or a refund. */
async function payments(bookingId: string) {
  return prisma.order.findMany({
    where: { bookingId, OR: [{ bookingPart: null }, { bookingPart: { not: TIP } }] },
    select: { id: true, orderNumber: true, status: true, bookingPart: true, totalAmount: true, checkoutId: true, createdAt: true, payment: { select: { status: true } } },
    orderBy: { createdAt: "asc" },
  });
}
type Payments = Awaited<ReturnType<typeof payments>>;
const paidOf = (rows: Payments) => rows.filter((row) => row.payment?.status === "SUCCEEDED");
const paidSum = (rows: Payments) => paidOf(rows).reduce((sum, row) => sum + row.totalAmount, 0);
const openPayment = (rows: Payments) => rows.find((row) => row.status === "PENDING") ?? null;

/** Requests and quotes run out on their own; nobody has to press anything. */
async function refresh(booking: Booking, now = new Date()): Promise<Booking> {
  let status = booking.status;
  const quote = liveQuote(booking);
  if (status === "REQUESTED" && booking.replyBy < now) status = "EXPIRED";
  if (status === "QUOTED" && quote && quote.expiresAt < now) {
    const rows = await payments(booking.id);
    if (paidOf(rows).length > 0) await bookingsService.onPaid(paidOf(rows)[0].id);
    else if (!openPayment(rows)) status = "EXPIRED";
  }
  if (status === booking.status) return booking;
  const changed = await prisma.serviceBooking.updateMany({ where: { id: booking.id, status: booking.status }, data: { status } });
  if (changed.count === 1 && status === "EXPIRED") {
    await tellBookingBuyer(booking, { title: `${booking.vendor.storeName} can't take this one`, body: "Your request ran out before it was booked. You can change the date or guests and ask again.", button: "See my request" });
  }
  return { ...booking, status };
}

export async function tellBookingBuyer(booking: Pick<ServiceBooking, "id" | "reference" | "buyerId"> & { vendor: { storeName: string } }, message: { title: string; body: string; button: string; dedupeKey?: string }): Promise<void> {
  try {
    const buyer = await prisma.user.findUnique({ where: { id: booking.buyerId }, select: { email: true } });
    await notificationsService.enqueue({ userId: booking.buyerId, type: "ORDER_PAID", title: message.title, body: message.body, dedupeKey: message.dedupeKey, data: { type: "booking", bookingUrl: bookingUrl(booking.id) } });
    if (message.dedupeKey && (await prisma.notification.count({ where: { userId: booking.buyerId, dedupeKey: message.dedupeKey, createdAt: { lt: new Date(Date.now() - 60_000) } } })) > 0) return;
    if (!buyer?.email) return;
    const mail = emailTemplates.orderUpdate({ title: message.title, body: message.body, orderNumber: booking.reference, storeName: booking.vendor.storeName, url: bookingUrl(booking.id), button: message.button, what: "Booking" });
    await enqueueEmail({ to: buyer.email, subject: mail.subject, html: mail.html });
  } catch (error) {
    logger.error("Could not tell the buyer about their booking", { bookingId: booking.id, errorMessage: error instanceof Error ? error.message : String(error) });
  }
}

const tellSeller = (booking: Booking, title: string, body: string, dedupeKey?: string) =>
  tellCook(booking.vendorId, { title, body, data: { type: "booking", bookingId: booking.id }, dedupeKey });

async function longDay(vendorId: string, date: Date): Promise<string> {
  const kitchen = await loadKitchen(vendorId);
  return new Intl.DateTimeFormat(kitchen?.place.rules.dateLocale ?? "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(date);
}

async function timeZoneOf(vendorId: string): Promise<string> {
  return (await prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { timeZone: true } }))?.timeZone ?? "UTC";
}

/** Papers that ran out pause new bookings only. A guest who already booked can still pay the rest. */
const STOPS_NEW_BOOKINGS_ONLY: BlockerCode[] = ["CHECK_MISSING", "CHECK_EXPIRED", "METHOD_NOT_CHOSEN"];

/** The seller must still be allowed to take money for this kind of booking. Only the seller is told why not. */
async function assertSellerCanTakePayment(vendorId: string, kind: Kind, asker: "SELLER" | "BUYER", alreadyBooked = false) {
  const kitchen = await loadKitchen(vendorId);
  if (!kitchen) throw new AppError("This seller isn't taking bookings.", 409, undefined, "SELLER_CANT_TAKE_BOOKINGS");
  const blocker = blockersFor(kind, kitchen.eligibility).find((entry) => !alreadyBooked || !STOPS_NEW_BOOKINGS_ONLY.includes(entry.code));
  if (blocker) throw new AppError(asker === "SELLER" ? blocker.message : `${kitchen.vendor.storeName} isn't taking new bookings right now.`, 409, undefined, "SELLER_CANT_TAKE_BOOKINGS");
  return kitchen;
}

/** What the seller can check before sending a quote, and again before the buyer pays. */
async function roomFor(booking: Pick<ServiceBooking, "id" | "vendorId" | "kind">, quote: { date: string; fromTime: string; toTime: string; portions: number }): Promise<string | null> {
  return booking.kind === "PRIVATE_CHEF"
    ? chefCanTake(prisma, booking.vendorId, quote.date, quote.fromTime, quote.toTime, booking.id)
    : kitchenRoomFor(prisma, booking.vendorId, quote.date, quote.portions, booking.id);
}

/** A product row every booking line can point at, so orders, reviews and reports work as for any sale. */
async function serviceProduct(vendorId: string, currency: string, packageId: string | null): Promise<string> {
  if (packageId) return packageId;
  const found = await prisma.product.findFirst({ where: { vendorId, offerType: "SERVICE", chefPackage: null }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.product.create({ data: { vendorId, title: "Booking", priceInCents: 0, currency, offerType: "SERVICE", isActive: false, status: "DRAFT", category: "Home Cook", stock: 0 } });
  return created.id;
}

function readLines(value: unknown): QuoteLine[] {
  const lines = asList(value, "Quote lines", 20).map((entry) => {
    const line = asObject(entry, "Quote line");
    return { name: requiredText(line.name, "Line name", 120), detail: optionalText(line.detail, "Line details", 300), amountInCents: wholeNumber(line.amountInCents, "Line price", 0, 100_000_000) };
  });
  if (lines.length === 0) throw new AppError("Add at least one line to the quote", 400);
  return lines;
}

// ---------- What each side sees ----------

async function quoteView(quote: BookingQuote, vendorId: string) {
  return {
    dateWords: await longDay(vendorId, quote.date),
    balanceDueWords: quote.balanceDueOn ? await longDay(vendorId, quote.balanceDueOn) : null,
    id: quote.id, version: quote.version, status: quote.status, lines: linesOf(quote), totalInCents: quote.totalInCents,
    depositInCents: quote.depositInCents, balanceInCents: quote.totalInCents - quote.depositInCents,
    balanceDueOn: quote.balanceDueOn ? dateToDay(quote.balanceDueOn) : null, currency: quote.currency,
    terms: quote.terms, termsInWords: termsInWords(quote.terms as BookingTerms),
    date: dateToDay(quote.date), fromTime: quote.fromTime, toTime: quote.toTime, guests: quote.guests, handover: quote.handover,
    portions: quote.portions, note: quote.note, expiresAt: quote.expiresAt, acceptedAt: quote.acceptedAt,
  };
}

async function common(booking: Booking, now = new Date()) {
  const rows = await payments(booking.id);
  const quote = liveQuote(booking);
  const accepted = acceptedQuote(booking);
  const revision = openRevision(booking);
  const paid = paidSum(rows);
  const total = accepted?.totalInCents ?? quote?.totalInCents ?? 0;
  const balance = booking.status === "BOOKED" && accepted ? Math.max(0, accepted.totalInCents - paid) : 0;
  const start = momentOf(dateToDay(booking.date), booking.fromTime, await timeZoneOf(booking.vendorId));
  const terms = (accepted ?? quote)?.terms ?? "STANDARD";
  return {
    id: booking.id, reference: booking.reference, kind: booking.kind, status: booking.status,
    occasion: booking.occasion, date: dateToDay(booking.date), dateWords: await longDay(booking.vendorId, booking.date), fromTime: booking.fromTime,
    guests: booking.guests, area: booking.area, handover: booking.handover, budgetInCents: booking.budgetInCents, dietary: booking.dietary, details: booking.details,
    replyBy: booking.replyBy, currency: booking.vendor.currency, storeName: booking.vendor.storeName, storeSlug: booking.vendor.storeSlug,
    quote: quote ? await quoteView(quote, booking.vendorId) : null,
    revision: revision ? await quoteView(revision, booking.vendorId) : null,
    quotes: await Promise.all(booking.quotes.map((entry) => quoteView(entry, booking.vendorId))),
    paidInCents: paid, totalInCents: total, balanceInCents: balance,
    balanceDueOn: accepted?.balanceDueOn ? dateToDay(accepted.balanceDueOn) : null,
    balanceLate: balance > 0 && !!accepted?.balanceDueOn && dateToDay(accepted.balanceDueOn) < localDay(now, await timeZoneOf(booking.vendorId)),
    payingNow: openPayment(rows) !== null,
    payments: paidOf(rows).map((row) => ({ orderId: row.id, orderNumber: row.orderNumber, part: row.bookingPart, amountInCents: row.totalAmount, status: row.status })),
    buyerRefundPercentNow: booking.status === "BOOKED" ? buyerRefundPercent(terms, start, now) : null,
    started: start <= now, arrivedAt: booking.arrivedAt,
    completedAt: booking.completedAt, confirmedAt: booking.confirmedAt,
    cancelledBy: booking.cancelledBy, cancelReason: booking.cancelReason, refundPercent: booking.refundPercent,
    createdAt: booking.createdAt,
  };
}

async function messagesOf(bookingId: string) {
  return (await prisma.bookingMessage.findMany({ where: { bookingId }, orderBy: { createdAt: "asc" }, take: 200 })).map((row) => ({ id: row.id, from: row.sender, body: row.body, at: row.createdAt }));
}

const canArrive = async (booking: Booking) => booking.status === "BOOKED" && booking.handover !== "COLLECTION" && !booking.arrivedAt && dateToDay(booking.date) === localDay(new Date(), await timeZoneOf(booking.vendorId));

async function sellerView(booking: Booking) {
  const base = await common(booking);
  const buyer = await prisma.user.findUnique({ where: { id: booking.buyerId }, select: { name: true, email: true } });
  const booked = ["BOOKED", "COMPLETED"].includes(booking.status);
  return {
    ...base,
    // R03: a first name until the booking is paid; full contact details after that.
    buyer: booked ? { name: buyer?.name ?? "Buyer", email: buyer?.email ?? null, phone: booking.phone, address: booking.address } : { name: (buyer?.name ?? "Buyer").split(" ")[0], email: null, phone: null, address: null },
    messages: await messagesOf(booking.id),
    canQuote: ["REQUESTED", "QUOTED", "BOOKED"].includes(booking.status) && !base.started,
    canDecline: ["REQUESTED", "QUOTED"].includes(booking.status),
    canCancel: booking.status === "BOOKED",
    // C09: on the day, when the seller goes to the buyer.
    isToday: booking.status === "BOOKED" && base.date === localDay(new Date(), await timeZoneOf(booking.vendorId)),
    canArrive: await canArrive(booking),
    canComplete: booking.status === "BOOKED" && base.started && base.balanceInCents === 0,
  };
}

/** Round amounts near 10, 15 and 20 percent of what was paid, never less than one unit. */
export function tipChoices(paidInCents: number): number[] {
  const choices = [10, 15, 20].map((percent) => Math.min(TIP_MAX, Math.max(100, Math.round((paidInCents * percent) / 10_000) * 100)));
  return choices[0] === choices[2] ? [100, 200, 500] : [...new Set(choices)];
}

async function tipFor(booking: Booking, paidInCents: number, now = new Date()) {
  const rows = await prisma.order.findMany({ where: { bookingId: booking.id }, select: { bookingPart: true, status: true, totalAmount: true, payment: { select: { status: true } } } });
  const given = rows.find((row) => row.bookingPart === TIP && row.payment?.status === "SUCCEEDED");
  if (given) return { givenInCents: given.totalAmount, choices: [] as number[] };
  const trouble = rows.some((row) => row.status === "DISPUTED" || row.status === "REFUNDED");
  const open = booking.status === "COMPLETED" && booking.completedAt !== null && now.getTime() - booking.completedAt.getTime() < TIP_DAYS * 24 * HOUR;
  if (!open || trouble || paidInCents <= 0 || booking.vendor.isSuspended || !(await launchSettingsService.isOn("BOOKING_TIPS"))) return null;
  return { givenInCents: 0, choices: tipChoices(paidInCents) };
}

async function buyerView(booking: Booking) {
  const base = await common(booking);
  const quote = base.quote;
  const due = booking.status === "QUOTED" && quote && quote.status === "SENT" ? (quote.depositInCents > 0 ? { part: "DEPOSIT", amountInCents: quote.depositInCents } : { part: "FULL", amountInCents: quote.totalInCents }) : base.balanceInCents > 0 && !base.revision ? { part: "BALANCE", amountInCents: base.balanceInCents } : null;
  return {
    ...base,
    messages: await messagesOf(booking.id),
    due,
    tip: await tipFor(booking, base.paidInCents),
    askAddress: booking.handover !== "COLLECTION",
    canEdit: ["REQUESTED", "DECLINED", "EXPIRED"].includes(booking.status),
    canClose: ["REQUESTED", "QUOTED"].includes(booking.status),
    canCancel: booking.status === "BOOKED" && !base.started,
    canConfirm: booking.status === "COMPLETED" && !booking.confirmedAt,
    canReport: ["BOOKED", "COMPLETED"].includes(booking.status),
  };
}

// ---------- Requests ----------

async function readRequest(input: Input, kind: Kind, timeZone: string) {
  const date = dayText(input.date, "Date");
  const fromTime = clockText(input.fromTime, "Time");
  const today = localDay(new Date(), timeZone);
  if (date <= today) throw new AppError("Choose a date after today", 400);
  const latest = new Date(`${today}T00:00:00Z`);
  latest.setUTCFullYear(latest.getUTCFullYear() + 1);
  if (date > latest.toISOString().slice(0, 10)) throw new AppError("Choose a date within the next year", 400);
  const handover = kind === "PRIVATE_CHEF" ? ("AT_EVENT" as const) : oneOf(input.handover, "way to get the food", ["COLLECTION", "LOCAL_DELIVERY"] as const);
  return {
    occasion: requiredText(input.occasion, "Occasion", 120),
    date: dayToDate(date), day: date, fromTime,
    guests: wholeNumber(input.guests, "Guests", 1, 1000),
    area: requiredText(input.area, kind === "PRIVATE_CHEF" ? "Area" : "Area or postcode", 80),
    handover: handover as OrderFulfilment,
    budgetInCents: optionalWholeNumber(input.budgetInCents, "Budget", 0, 100_000_000),
    dietary: optionalText(input.dietary, "Dietary needs", 500),
    details: optionalText(input.details, "Details", 1500),
  };
}

export const bookingsService = {
  /** R01, P01, C06. Goes to this seller only; the seller sees no surname, email, phone or street. */
  async request(buyerId: string, vendorSlug: string, input: Input) {
    const vendor = await prisma.vendor.findUnique({ where: { storeSlug: vendorSlug }, select: { id: true, userId: true, isSuspended: true, isTest: true, storeName: true, currency: true } });
    if (!vendor || vendor.isSuspended) throw new AppError("Store not found", 404);
    if (vendor.userId === buyerId) throw new AppError("This is your own store.", 400);
    await assertNoBreak([vendor.id]);
    const buyer = await prisma.user.findUnique({ where: { id: buyerId }, select: { isTest: true } });
    if (!buyer || buyer.isTest !== vendor.isTest) throw new AppError("Demo and real accounts can't be mixed.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    const kind = oneOf(input.kind, "kind of booking", KINDS);
    const kitchen = await assertSellerCanTakePayment(vendor.id, kind, "BUYER");
    if (kind === "PRIVATE_CHEF" && !(await prisma.chefProfile.findUnique({ where: { vendorId: vendor.id }, select: { vendorId: true } }))) throw new AppError("This chef isn't taking bookings yet.", 409, undefined, "SELLER_CANT_TAKE_BOOKINGS");
    const request = await readRequest(input, kind, kitchen.profile.timeZone);
    const start = momentOf(request.day, request.fromTime, kitchen.profile.timeZone);
    if (start.getTime() - Date.now() < 48 * HOUR) throw new AppError("Ask at least 2 days before, so the seller has time to reply.", 400, undefined, "TOO_SOON");
    const [open, today] = await Promise.all([
      prisma.serviceBooking.count({ where: { buyerId, vendorId: vendor.id, status: { in: ["REQUESTED", "QUOTED"] } } }),
      prisma.serviceBooking.count({ where: { buyerId, createdAt: { gt: new Date(Date.now() - 24 * HOUR) } } }),
    ]);
    if (open >= 3) throw new AppError("You already have 3 open requests with this seller. Close one first.", 409, undefined, "TOO_MANY_OPEN");
    if (today >= 10) throw new AppError("You've sent a lot of requests today. Try again tomorrow.", 429, undefined, "TOO_MANY_TODAY");

    let packageRow: Awaited<ReturnType<typeof prisma.chefPackage.findFirst>> & { product: { title: string; priceInCents: number } } | null = null;
    if (kind === "PRIVATE_CHEF" && input.packageId) {
      packageRow = await prisma.chefPackage.findFirst({ where: { productId: requiredText(input.packageId, "Package", 60), vendorId: vendor.id, status: "LIVE" }, include: { product: { select: { title: true, priceInCents: true } } } });
      if (!packageRow) throw new AppError("This package isn't available any more", 404);
      if (request.guests < packageRow.minGuests || request.guests > packageRow.maxGuests) throw new AppError(`This package is for ${packageRow.minGuests} to ${packageRow.maxGuests} guests`, 400);
    }
    const replyBy = new Date(Math.min(Date.now() + 48 * HOUR, start.getTime() - 24 * HOUR));
    const booking = await prisma.serviceBooking.create({
      data: { ...request, day: undefined, reference: `B-${crypto.randomBytes(4).toString("hex").slice(0, 6).toUpperCase()}`, vendorId: vendor.id, kind, packageId: packageRow?.productId ?? null, buyerId, replyBy } as Prisma.ServiceBookingUncheckedCreateInput,
      include: INCLUDE,
    });

    // C04: a package the chef lets people book straight away gets its quote now, when the date is free.
    if (packageRow?.instantBook) {
      const toTime = clockAfter(request.fromTime, packageRow.durationMinutes);
      const clash = toTime ? await chefCanTake(prisma, vendor.id, request.day, request.fromTime, toTime) : "This package runs past midnight.";
      if (!clash) {
        const chef = await prisma.chefProfile.findUnique({ where: { vendorId: vendor.id } });
        const food = packageRow.perPerson ? packageRow.product.priceInCents * request.guests : packageRow.product.priceInCents;
        const lines: QuoteLine[] = [{ name: packageRow.product.title, detail: packageRow.perPerson ? `${request.guests} guests` : null, amountInCents: food }];
        if (chef?.travelFeeInCents) lines.push({ name: "Travel", detail: null, amountInCents: chef.travelFeeInCents });
        const total = lines.reduce((sum, line) => sum + line.amountInCents, 0);
        await this.saveQuote(booking, {
          lines, depositInCents: Math.round((total * packageRow.depositPercent) / 100), terms: packageRow.terms as BookingTerms,
          date: request.day, fromTime: request.fromTime, toTime: toTime!, guests: request.guests, handover: "AT_EVENT", portions: 0, note: null, expiresInDays: 2,
        }, { quiet: true });
        return { id: booking.id, link: bookingPath(booking.id), instant: true };
      }
    }
    await tellSeller(booking, `New ${KIND_WORDS[kind]} request`, `${request.occasion} for ${request.guests} on ${await longDay(vendor.id, request.date)}. Reply by ${new Intl.DateTimeFormat("en-GB", { weekday: "long", hour: "2-digit", minute: "2-digit", timeZone: kitchen.profile.timeZone }).format(replyBy)}.`);
    await tellBookingBuyer(booking, { title: `Your request has been sent to ${vendor.storeName}`, body: `We'll let you know when ${vendor.storeName} replies. Only they see your request.`, button: "See my request" });
    return { id: booking.id, link: bookingPath(booking.id), instant: false };
  },

  /** R02 / R06: the buyer changes the date or guests and asks again. */
  async editRequest(id: string, input: Input) {
    const booking = await load(id);
    if (!["REQUESTED", "DECLINED", "EXPIRED"].includes(booking.status)) throw new AppError("This request can't be changed now.", 409, undefined, "BOOKING_CHANGED");
    const kitchen = await assertSellerCanTakePayment(booking.vendorId, booking.kind as Kind, "BUYER");
    const request = await readRequest({ ...input, kind: booking.kind, handover: input.handover ?? booking.handover }, booking.kind as Kind, kitchen.profile.timeZone);
    const start = momentOf(request.day, request.fromTime, kitchen.profile.timeZone);
    if (start.getTime() - Date.now() < 48 * HOUR) throw new AppError("Ask at least 2 days before, so the seller has time to reply.", 400, undefined, "TOO_SOON");
    const { day: _day, ...data } = request;
    const changed = await prisma.serviceBooking.updateMany({ where: { id, status: booking.status }, data: { ...data, status: "REQUESTED", replyBy: new Date(Math.min(Date.now() + 48 * HOUR, start.getTime() - 24 * HOUR)), cancelReason: null, cancelledBy: null } });
    if (changed.count === 0) throw new AppError("This request just changed. Open it again.", 409, undefined, "BOOKING_CHANGED");
    await tellSeller(booking, "A buyer changed their request", `${request.occasion} for ${request.guests} on ${await longDay(booking.vendorId, request.date)}.`);
    return this.forBuyer(id);
  },

  // ---------- Quotes ----------

  /** P02, R04, C07. A new version replaces the open one, so an old payment link can't be paid. */
  async sendQuote(userId: string, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const booking = await load(id);
    if (booking.vendorId !== vendor.id) throw new AppError("Booking not found", 404);
    const kitchen = await assertSellerCanTakePayment(vendor.id, booking.kind as Kind, "SELLER");
    const date = input.date === undefined ? dateToDay(booking.date) : dayText(input.date, "Date");
    const fromTime = input.fromTime === undefined ? booking.fromTime : clockText(input.fromTime, "Start time");
    const toTime = clockText(input.toTime, "End time");
    if (toTime <= fromTime) throw new AppError("The end time must be after the start time", 400);
    const lines = readLines(input.lines);
    const total = lines.reduce((sum, line) => sum + line.amountInCents, 0);
    if (total <= 0) throw new AppError("The quote total must be more than zero", 400);
    const depositInCents = wholeNumber(input.depositInCents ?? 0, "Deposit", 0, total);
    const maxDeposit = Math.round((total * kitchen.place.rules.bookings.maxDepositPercent) / 100);
    if (depositInCents > 0 && depositInCents > maxDeposit) throw new AppError(`The deposit can be up to ${kitchen.place.rules.bookings.maxDepositPercent}% of the total where you sell`, 400, undefined, "DEPOSIT_TOO_HIGH");
    if (booking.status === "BOOKED") {
      const paid = paidSum(await payments(booking.id));
      if (total < paid) throw new AppError("The buyer has already paid more than this. To give money back, cancel the booking instead.", 409, undefined, "BELOW_PAID");
    }
    await this.saveQuote(booking, {
      lines, depositInCents, date, fromTime, toTime,
      terms: readTerms(input.terms, kitchen.place.rules.bookings.terms),
      guests: input.guests === undefined ? booking.guests : wholeNumber(input.guests, "Guests", 1, 1000),
      handover: booking.kind === "PRIVATE_CHEF" ? "AT_EVENT" : oneOf(input.handover ?? booking.handover, "way to get the food", ["COLLECTION", "LOCAL_DELIVERY"] as const),
      portions: booking.kind === "PARTY_ORDER" ? wholeNumber(input.portions ?? 0, "Portions", 0, 10_000) : 0,
      note: optionalText(input.note, "Note", 1000),
      expiresInDays: wholeNumber(input.expiresInDays ?? 3, "Days to accept", 1, 14),
      balanceDueOn: input.balanceDueOn === undefined || input.balanceDueOn === null || input.balanceDueOn === "" ? null : dayText(input.balanceDueOn, "Balance due date"),
    }, {});
    return this.forSeller(userId, id);
  },

  async saveQuote(
    booking: Booking,
    quote: { lines: QuoteLine[]; depositInCents: number; terms: BookingTerms; date: string; fromTime: string; toTime: string; guests: number; handover: OrderFulfilment; portions: number; note: string | null; expiresInDays: number; balanceDueOn?: string | null },
    options: { quiet?: boolean },
  ) {
    if (!["REQUESTED", "QUOTED", "BOOKED"].includes(booking.status)) throw new AppError("This request is closed.", 409, undefined, "BOOKING_CLOSED");
    const timeZone = await timeZoneOf(booking.vendorId);
    const today = localDay(new Date(), timeZone);
    const start = momentOf(quote.date, quote.fromTime, timeZone);
    if (quote.date <= today) throw new AppError("Choose a date after today", 400);
    const total = quote.lines.reduce((sum, line) => sum + line.amountInCents, 0);
    let balanceDueOn: string | null = null;
    if (quote.depositInCents > 0) {
      const fallback = new Date(`${quote.date}T00:00:00Z`);
      fallback.setUTCDate(fallback.getUTCDate() - 7);
      balanceDueOn = quote.balanceDueOn ?? (fallback.toISOString().slice(0, 10) > today ? fallback.toISOString().slice(0, 10) : quote.date);
      if (balanceDueOn < today || balanceDueOn > quote.date) throw new AppError("The balance must be due between today and the day itself", 400);
    }
    const clash = await roomFor(booking, { date: quote.date, fromTime: quote.fromTime, toTime: quote.toTime, portions: quote.portions });
    if (clash) throw new AppError(clash, 409, undefined, "NO_ROOM");

    // An open payment page belongs to the old quote. Close it first, or wait.
    const open = openPayment(await payments(booking.id));
    if (open) {
      const outcome = await refundBookingOrder(open.id, 0, booking.vendor.userId, "quote_replaced");
      if (outcome === "BUYER_PAYING") throw new AppError("The buyer is paying right now. Try again in 30 minutes.", 409, undefined, "BUYER_PAYING");
    }
    const expiresAt = new Date(Math.min(Date.now() + quote.expiresInDays * 24 * HOUR, start.getTime() - 12 * HOUR));
    if (expiresAt.getTime() <= Date.now()) throw new AppError("It's too close to the date to send a quote.", 409, undefined, "TOO_LATE");

    await prisma.$transaction(async (tx) => {
      const changed = await tx.serviceBooking.updateMany({ where: { id: booking.id, status: booking.status }, data: booking.status === "BOOKED" ? { updatedAt: new Date() } : { status: "QUOTED" } });
      if (changed.count === 0) throw new AppError("This request just changed. Open it again.", 409, undefined, "BOOKING_CHANGED");
      await tx.bookingQuote.updateMany({ where: { bookingId: booking.id, status: "SENT" }, data: { status: "REPLACED" } });
      const latest = await tx.bookingQuote.aggregate({ where: { bookingId: booking.id }, _max: { version: true } });
      await tx.bookingQuote.create({
        data: {
          bookingId: booking.id, version: (latest._max.version ?? 0) + 1, lines: quote.lines as unknown as Prisma.InputJsonValue, totalInCents: total, depositInCents: quote.depositInCents,
          balanceDueOn: balanceDueOn ? dayToDate(balanceDueOn) : null, currency: booking.vendor.currency, terms: quote.terms, date: dayToDate(quote.date), fromTime: quote.fromTime, toTime: quote.toTime,
          guests: quote.guests, handover: quote.handover, portions: quote.portions, note: quote.note, expiresAt,
        },
      });
    });
    if (options.quiet) return;
    const words = booking.status === "BOOKED" ? { title: `${booking.vendor.storeName} suggests a change to your booking`, body: "Look at the new details. Nothing changes until you accept them.", button: "See the change" } : { title: `Your quote from ${booking.vendor.storeName}`, body: `Total ${money(total, booking.vendor.currency)}. Accept it before ${new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone }).format(expiresAt)}.`, button: "See my quote" };
    await tellBookingBuyer(booking, words);
  },

  // ---------- Paying ----------

  /** P03, P04, C07, R05: pays the deposit, the whole amount or the balance, whichever is due now. */
  async pay(id: string, buyer: AgreedBuyer & { deliveryAddress: string }) {
    const booking = await load(id);
    if (booking.vendor.isSuspended) throw new AppError("This seller isn't taking bookings right now.", 409, undefined, "SELLER_CANT_TAKE_BOOKINGS");
    const view = await buyerView(booking);
    if (!view.due) throw new AppError(booking.status === "QUOTED" || booking.status === "BOOKED" ? "There's nothing to pay right now." : "This quote can't be paid any more.", 409, undefined, "NOTHING_DUE");
    const quote = (view.due.part === "BALANCE" ? acceptedQuote(booking) : liveQuote(booking))!;
    await assertSellerCanTakePayment(booking.vendorId, booking.kind as Kind, "BUYER", view.due.part === "BALANCE");
    if (view.due.part !== "BALANCE") {
      const clash = await roomFor(booking, { date: dateToDay(quote.date), fromTime: quote.fromTime, toTime: quote.toTime, portions: quote.portions });
      if (clash) throw new AppError(`${booking.vendor.storeName} can't take this date any more. Send them a message.`, 409, undefined, "NO_ROOM");
    }
    const address = buyer.deliveryAddress || booking.address || "";
    if (quote.handover !== "COLLECTION" && !address) throw new AppError(booking.kind === "PRIVATE_CHEF" ? "Add the address where the chef will cook" : "Add your delivery address", 400);
    await prisma.serviceBooking.update({ where: { id }, data: { address: address || null, phone: buyer.phone || booking.phone } });

    const rows = await payments(booking.id);
    const open = openPayment(rows);
    const productId = await serviceProduct(booking.vendorId, booking.vendor.currency, booking.packageId);
    const amount = view.due.amountInCents;
    const part = view.due.part;
    const commission = await resolveVendorCommission(booking.vendorId, amount);
    const fee = calculatePlatformFee(amount, commission.platformFeeBps);
    const name = `${booking.occasion}: ${part === "DEPOSIT" ? "deposit" : part === "BALANCE" ? "balance" : "full payment"}`;
    const when = `${view.dateWords}, ${quote.fromTime}`;
    const open_ = open ? await prisma.order.findUnique({ where: { id: open.id }, select: { bookingPart: true, totalAmount: true, checkout: { select: { attemptKey: true } } } }) : null;
    const reuse = open_ && open_.bookingPart === part && open_.totalAmount === amount ? open_.checkout?.attemptKey : null;
    if (open && !reuse && (await refundBookingOrder(open.id, 0, booking.buyerId, "payment_restarted")) === "BUYER_PAYING") {
      throw new AppError("A payment for this booking is already open. Finish it, or try again in 30 minutes.", 409, undefined, "BUYER_PAYING");
    }

    return startAgreedPayment({
      vendor: booking.vendor, buyer, currency: booking.vendor.currency, source: "booking", deliveryAddress: address, returnPath: bookingPath(booking.id),
      attemptKey: reuse ?? agreedAttemptKey("booking", booking.id, `${quote.id}:${part}:${rows.length}`),
      lines: [{ name, description: when, amountInCents: amount }],
      place: async (tx, context) => {
        const terms = { sellerPlanId: commission.sellerPlanId, sellerPlanSlug: commission.sellerPlanSlug, commissionTierId: commission.commissionTierId, commissionBps: commission.platformFeeBps, withdrawalFeeBps: commission.withdrawalFeeBps };
        // The quote being paid must still be the one on offer.
        const still = await tx.bookingQuote.count({ where: { id: quote.id, bookingId: booking.id, status: part === "BALANCE" ? "ACCEPTED" : "SENT", booking: { status: booking.status } } });
        if (still === 0) throw new AppError("This booking just changed. Open it again.", 409, undefined, "BOOKING_CHANGED");
        const order = await tx.order.create({
          data: {
            ...terms, checkoutId: context.checkoutId, buyerId: context.buyer.id, vendorId: booking.vendorId,
            orderNumber: `Eki-${crypto.randomBytes(4).toString("hex").slice(0, 7).toUpperCase()}`, status: "PENDING",
            subtotalAmount: amount, platformFeeAmount: fee, vendorEarnings: amount - fee, totalAmount: amount, currency: booking.vendor.currency,
            deliveryAddress: quote.handover === "COLLECTION" ? null : address, guestLinkPending: context.buyer.guestLinkPending,
            mealMethod: booking.kind, fulfilment: quote.handover, fulfilOn: quote.date, fulfilFrom: quote.fromTime, fulfilTo: quote.toTime,
            bookingId: booking.id, bookingPart: part,
            items: { create: [{ productId, vendorId: booking.vendorId, quantity: 1, unitAmount: amount, totalAmount: amount, currency: booking.vendor.currency, productTitle: name, portions: part === "BALANCE" ? 0 : quote.portions }] },
            payment: { create: { ...terms, amount, platformFeeAmount: fee, vendorEarningsAmount: amount - fee, currency: booking.vendor.currency, status: "PENDING", provider: "stripe" } },
          },
          select: { id: true, orderNumber: true },
        });
        return [order];
      },
    });
  },

  /** C10: one tip per booking. It is its own payment, so it can be refunded without touching the booking. */
  async tip(id: string, amountInCents: unknown) {
    const booking = await load(id);
    const view = await buyerView(booking);
    if (!view.tip || view.tip.givenInCents > 0) throw new AppError(view.tip ? "You already added a tip. Thank you." : "You can't add a tip to this booking.", 409, undefined, "TIP_CLOSED");
    const currency = booking.vendor.currency;
    const amount = typeof amountInCents === "number" && Number.isInteger(amountInCents) ? amountInCents : 0;
    if (amount < TIP_MIN || amount > TIP_MAX) throw new AppError(`Choose a tip between ${money(TIP_MIN, currency)} and ${money(TIP_MAX, currency)}.`, 400, undefined, "TIP_AMOUNT");
    const tips = await prisma.order.findMany({ where: { bookingId: id, bookingPart: TIP }, select: { id: true, status: true, totalAmount: true, checkout: { select: { attemptKey: true } } } });
    const open = tips.find((row) => row.status === "PENDING");
    const reuse = open?.totalAmount === amount ? open.checkout?.attemptKey : null;
    if (open && !reuse && (await refundBookingOrder(open.id, 0, booking.buyerId, "payment_restarted")) === "BUYER_PAYING") {
      throw new AppError("A payment for your tip is already open. Finish it, or try again in 30 minutes.", 409, undefined, "BUYER_PAYING");
    }
    const [buyer, productId, commission, percent] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: booking.buyerId }, select: { name: true, email: true } }),
      serviceProduct(booking.vendorId, currency, booking.packageId),
      resolveVendorCommission(booking.vendorId, amount),
      launchSettingsService.get("TIP_FEE_PERCENT"),
    ]);
    const feeBps = percent * 100;
    const fee = calculatePlatformFee(amount, feeBps);
    const [firstName, ...rest] = (buyer.name ?? "").split(" ");
    const name = `${booking.occasion}: tip`;
    return startAgreedPayment({
      vendor: booking.vendor, buyer: { email: buyer.email, phone: booking.phone ?? "", firstName: firstName || "Guest", lastName: rest.join(" "), country: "" },
      currency, source: "booking", returnPath: bookingPath(id),
      // Two tabs with different amounts share one key, so only one tip can be open at a time.
      attemptKey: reuse ?? agreedAttemptKey("booking-tip", id, String(tips.length)),
      lines: [{ name: `Tip for ${booking.vendor.storeName}`, description: booking.occasion, amountInCents: amount }],
      place: async (tx, context) => {
        const terms = { sellerPlanId: commission.sellerPlanId, sellerPlanSlug: commission.sellerPlanSlug, commissionTierId: null, commissionBps: feeBps, withdrawalFeeBps: commission.withdrawalFeeBps };
        const order = await tx.order.create({
          data: {
            ...terms, checkoutId: context.checkoutId, buyerId: context.buyer.id, vendorId: booking.vendorId,
            orderNumber: `Eki-${crypto.randomBytes(4).toString("hex").slice(0, 7).toUpperCase()}`, status: "PENDING",
            subtotalAmount: amount, platformFeeAmount: fee, vendorEarnings: amount - fee, totalAmount: amount, currency,
            guestLinkPending: context.buyer.guestLinkPending, mealMethod: booking.kind, bookingId: id, bookingPart: TIP,
            items: { create: [{ productId, vendorId: booking.vendorId, quantity: 1, unitAmount: amount, totalAmount: amount, currency, productTitle: name, portions: 0 }] },
            payment: { create: { ...terms, amount, platformFeeAmount: fee, vendorEarningsAmount: amount - fee, currency, status: "PENDING", provider: "stripe" } },
          },
          select: { id: true, orderNumber: true },
        });
        return [order];
      },
    });
  },

  /** Called when Stripe confirms a booking payment, and again by the daily job in case that was missed. */
  async onPaid(orderId: string) {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { bookingId: true, bookingPart: true, totalAmount: true, payment: { select: { status: true } } } });
    if (!order?.bookingId || order.payment?.status !== "SUCCEEDED") return;
    const booking = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: order.bookingId }, include: INCLUDE });
    const money_ = (cents: number) => money(cents, booking.vendor.currency);
    if (order.bookingPart === TIP) {
      const now = new Date();
      const settled = await prisma.order.updateMany({ where: { id: orderId, status: { in: ["PAID", "PAYMENT_SECURED"] } }, data: { status: "DELIVERED", deliveredAt: now, earningsDueAt: new Date(now.getTime() + OBJECT_HOURS * HOUR) } });
      if (settled.count === 1) await tellSeller(booking, "You got a tip", `${money_(order.totalAmount)} from ${booking.reference}: ${booking.occasion}.`, `booking-tip:${orderId}`);
      return;
    }
    if (order.bookingPart === "BALANCE") {
      await tellSeller(booking, "Booking paid in full", `${booking.reference}: the buyer paid the balance of ${money_(order.totalAmount)}.`, `booking-balance:${orderId}`);
      return;
    }
    const sent = [...booking.quotes].reverse().find((quote) => quote.status === "SENT") ?? liveQuote(booking);
    const claimed = await prisma.$transaction(async (tx) => {
      const changed = await tx.serviceBooking.updateMany({ where: { id: booking.id, status: { in: ["QUOTED", "EXPIRED"] } }, data: { status: "BOOKED", date: sent?.date, fromTime: sent?.fromTime, guests: sent?.guests, handover: sent?.handover } });
      if (changed.count === 1 && sent) await tx.bookingQuote.update({ where: { id: sent.id }, data: { status: "ACCEPTED", acceptedAt: new Date() } });
      return changed.count === 1;
    });
    if (!claimed) return;
    const day = await longDay(booking.vendorId, sent?.date ?? booking.date);
    const balance = sent ? sent.totalInCents - order.totalAmount : 0;
    const due = balance > 0 && sent?.balanceDueOn ? ` Balance of ${money_(balance)} due ${await longDay(booking.vendorId, sent.balanceDueOn)}.` : "";
    await tellBookingBuyer(booking, { title: booking.kind === "PRIVATE_CHEF" ? "Your chef is booked" : "Your booking is confirmed", body: `${booking.occasion}, ${day} at ${sent?.fromTime ?? booking.fromTime}.${due}`, button: "View booking" });
    await tellSeller(booking, "New booking", `${booking.reference}: ${booking.occasion} on ${day}. ${money_(order.totalAmount)} paid.${due}`, `booking-booked:${booking.id}`);
  },

  /** A revision the seller sent after booking: the buyer agrees, and the balance follows the new total. */
  async acceptRevision(id: string) {
    const booking = await load(id);
    const revision = openRevision(booking);
    if (!revision) throw new AppError("There's no change to accept.", 409, undefined, "NOTHING_TO_ACCEPT");
    if (revision.expiresAt < new Date()) throw new AppError("This change has run out. Ask the seller to send it again.", 409, undefined, "QUOTE_EXPIRED");
    const clash = await roomFor(booking, { date: dateToDay(revision.date), fromTime: revision.fromTime, toTime: revision.toTime, portions: revision.portions });
    if (clash) throw new AppError(`${booking.vendor.storeName} can't take this date any more. Send them a message.`, 409, undefined, "NO_ROOM");
    await prisma.$transaction(async (tx) => {
      const claim = await tx.bookingQuote.updateMany({ where: { id: revision.id, status: "SENT" }, data: { status: "ACCEPTED", acceptedAt: new Date() } });
      if (claim.count === 0) throw new AppError("This change was already answered.", 409, undefined, "BOOKING_CHANGED");
      await tx.bookingQuote.updateMany({ where: { bookingId: id, status: "ACCEPTED", id: { not: revision.id } }, data: { status: "REPLACED" } });
      await tx.serviceBooking.update({ where: { id }, data: { date: revision.date, fromTime: revision.fromTime, guests: revision.guests, handover: revision.handover } });
      await tx.order.updateMany({ where: { bookingId: id, status: { notIn: ["CANCELLED", "REFUNDED", "FAILED"] } }, data: { fulfilOn: revision.date, fulfilFrom: revision.fromTime, fulfilTo: revision.toTime, fulfilment: revision.handover } });
    });
    await tellSeller(booking, "The buyer accepted your change", `${booking.reference} now runs on ${await longDay(booking.vendorId, revision.date)}.`);
    return this.forBuyer(id);
  },

  // ---------- Ending ----------

  /** For the buyer's own calendar, once booked. Without an agreed end time it is three hours. */
  async calendarEvent(id: string) {
    const booking = await load(id);
    if (booking.status !== "BOOKED") return null;
    const day = dateToDay(booking.date);
    const zone = await timeZoneOf(booking.vendorId);
    const start = momentOf(day, booking.fromTime, zone);
    const until = acceptedQuote(booking)?.toTime;
    return { start, end: until ? momentOf(day, until, zone) : new Date(start.getTime() + 3 * 3_600_000), title: `${booking.occasion} with ${booking.vendor.storeName}`, place: booking.address ?? booking.area ?? "" };
  },

  /** What a buyer would get back if they cancelled now. Nothing changes. */
  async cancelPreview(id: string) {
    const booking = await load(id);
    const view = await buyerView(booking);
    const percent = view.buyerRefundPercentNow ?? 100;
    return { percent, refundInCents: Math.round((view.paidInCents * percent) / 100), paidInCents: view.paidInCents, termsInWords: view.quote?.termsInWords ?? null };
  },

  /**
   * Cancels a booking and sends back what the rules say: everything when the
   * seller or Eki cancels, the cancellation terms when the buyer does.
   */
  async cancel(id: string, by: { who: "BUYER" | "SELLER" | "EKI"; actorId: string; reason: string; percent?: number }) {
    const booking = await load(id);
    if (["REQUESTED", "QUOTED"].includes(booking.status)) {
      const changed = await prisma.serviceBooking.updateMany({ where: { id, status: booking.status }, data: { status: by.who === "BUYER" ? "CLOSED" : "DECLINED", cancelledBy: by.who, cancelReason: by.reason } });
      if (changed.count === 0) throw new AppError("This request just changed. Open it again.", 409, undefined, "BOOKING_CHANGED");
      const open = openPayment(await payments(id));
      if (open) await refundBookingOrder(open.id, 0, by.actorId, "request_closed");
      if (by.who === "BUYER") await tellSeller(booking, "A buyer closed their request", `${booking.reference}: ${booking.occasion}.`);
      else await tellBookingBuyer(booking, { title: `${booking.vendor.storeName} can't take this one`, body: `${by.reason}\n\nYou can change the date or guests and ask again.`, button: "See my request" });
      return { status: by.who === "BUYER" ? "CLOSED" : "DECLINED" };
    }
    if (booking.status !== "BOOKED") throw new AppError("This booking can't be cancelled now.", 409, undefined, "BOOKING_CLOSED");
    const view = await common(booking);
    if (by.who === "BUYER" && view.started) throw new AppError("Your booking has started. Use “Report a problem” instead.", 409, undefined, "STARTED");
    const percent = by.who === "BUYER" ? view.buyerRefundPercentNow ?? 0 : by.percent ?? 100;
    const changed = await prisma.serviceBooking.updateMany({ where: { id, status: "BOOKED" }, data: { status: "CANCELLED", cancelledBy: by.who, cancelReason: by.reason, refundPercent: percent } });
    if (changed.count === 0) throw new AppError("This booking just changed. Open it again.", 409, undefined, "BOOKING_CHANGED");
    await prisma.bookingQuote.updateMany({ where: { bookingId: id, status: "SENT" }, data: { status: "WITHDRAWN" } });
    const problems = await this.finishRefunds(id, by.actorId);
    const back = Math.round((view.paidInCents * percent) / 100);
    const backWords = back > 0 ? `${money(back, booking.vendor.currency)} is on its way back to your card. Banks usually take 5 to 10 days.` : "Under the cancellation terms, nothing is refunded.";
    if (by.who !== "BUYER") await tellBookingBuyer(booking, { title: `${booking.vendor.storeName} cancelled your booking`, body: `${by.reason}\n\n${backWords}`, button: "View booking" });
    else await tellBookingBuyer(booking, { title: "Your booking is cancelled", body: backWords, button: "View booking" });
    if (by.who !== "SELLER") await tellSeller(booking, "A booking was cancelled", `${booking.reference}: ${booking.occasion}. ${by.who === "BUYER" ? `The buyer cancelled and gets ${percent}% back under your terms.` : `Eki cancelled it: ${by.reason}`}`);
    return { status: "CANCELLED", refundInCents: back, percent, problems };
  },

  /** Sends the refunds a cancelled booking owes. Safe to run again; the daily job does. */
  async finishRefunds(id: string, actorId: string): Promise<number> {
    const booking = await prisma.serviceBooking.findUniqueOrThrow({ where: { id }, include: INCLUDE });
    if (booking.status !== "CANCELLED") return 0;
    const rows = await payments(id);
    const shares = shareRefund(paidOf(rows).map((row) => ({ id: row.id, paidInCents: row.totalAmount })), booking.refundPercent ?? 100);
    let problems = 0;
    for (const share of shares) {
      const outcome = await refundBookingOrder(share.id, share.refundInCents, actorId, `booking_cancelled:${booking.cancelledBy}`);
      if (outcome === "FAILED") problems += 1;
    }
    for (const row of rows.filter((entry) => entry.status === "PENDING")) await refundBookingOrder(row.id, 0, actorId, "booking_cancelled");
    if (problems > 0) await tellAdmins("A booking refund needs you", `Booking ${booking.reference} was cancelled and a refund didn't go through.`, { bookingId: id });
    return problems;
  },

  /** C09: the seller is at the door, and the buyer is told once. */
  async arrive(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const booking = await load(id);
    if (booking.vendorId !== vendor.id) throw new AppError("Booking not found", 404);
    if (!booking.arrivedAt) {
      if (!(await canArrive(booking))) throw new AppError("You can say you've arrived on the day of the booking.", 409, undefined, "NOT_TODAY");
      const changed = await prisma.serviceBooking.updateMany({ where: { id, status: "BOOKED", arrivedAt: null }, data: { arrivedAt: new Date() } });
      if (changed.count === 1) await tellBookingBuyer(booking, { title: booking.kind === "PRIVATE_CHEF" ? "Your chef has arrived" : "Your food has arrived", body: `${booking.vendor.storeName} is at your address now.`, button: "View booking" });
    }
    return this.forSeller(userId, id);
  },

  /** C10, seller side: done. The buyer has a day to object before the seller is paid. */
  async complete(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const booking = await load(id);
    if (booking.vendorId !== vendor.id) throw new AppError("Booking not found", 404);
    const view = await common(booking);
    if (booking.status !== "BOOKED") throw new AppError("This booking isn't on.", 409, undefined, "BOOKING_CLOSED");
    if (!view.started) throw new AppError("You can mark it done once it has started.", 409, undefined, "TOO_EARLY");
    if (view.balanceInCents > 0) throw new AppError("The balance isn't paid yet. Message the buyer, or contact Eki.", 409, undefined, "BALANCE_DUE");
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      const changed = await tx.serviceBooking.updateMany({ where: { id, status: "BOOKED" }, data: { status: "COMPLETED", completedAt: now } });
      if (changed.count === 0) throw new AppError("This booking just changed. Open it again.", 409, undefined, "BOOKING_CHANGED");
      await tx.order.updateMany({ where: { bookingId: id, payment: { status: "SUCCEEDED" }, status: { notIn: ["CANCELLED", "REFUNDED", "DISPUTED"] } }, data: { status: "DELIVERED", deliveredAt: now, earningsDueAt: new Date(now.getTime() + OBJECT_HOURS * HOUR) } });
    });
    await tellBookingBuyer(booking, { title: booking.kind === "PRIVATE_CHEF" ? "How was your private chef experience?" : "How was your party food?", body: `Tell us it went well, or tell us within ${OBJECT_HOURS} hours if something was wrong.`, button: "Confirm or report" });
    return this.forSeller(userId, id);
  },

  /** C10, buyer side: all good, so the seller is paid now. */
  async confirm(id: string) {
    const booking = await load(id);
    if (booking.status !== "COMPLETED") throw new AppError("There's nothing to confirm yet.", 409, undefined, "TOO_EARLY");
    const changed = await prisma.serviceBooking.updateMany({ where: { id, confirmedAt: null }, data: { confirmedAt: new Date() } });
    if (changed.count === 1) {
      const orders = await prisma.order.findMany({ where: { bookingId: id, status: "DELIVERED" }, select: { id: true } });
      await prisma.order.updateMany({ where: { id: { in: orders.map((order) => order.id) } }, data: { earningsDueAt: new Date() } });
      for (const order of orders) await releaseVendorEarnings(order.id).catch((error) => logger.error("Couldn't pay a booking yet; the daily job tries again", { orderId: order.id, errorMessage: String(error) }));
      await tellSeller(booking, "The buyer confirmed your booking", `${booking.reference} is complete. Your earnings are in your balance.`);
    }
    return this.forBuyer(id);
  },

  /** R07 / C10: a problem with the service, the food or someone's safety. */
  async report(id: string, input: Input) {
    const booking = await load(id);
    if (!["BOOKED", "COMPLETED"].includes(booking.status)) throw new AppError("This booking isn't on.", 409, undefined, "BOOKING_CLOSED");
    const about = oneOf(input.about, "problem", ["NOT_AS_AGREED", "FOOD_SAFETY", "PERSONAL_SAFETY"] as const);
    const description = requiredText(input.description, "What happened", 2000);
    if (description.length < 5) throw new AppError("Tell us a little more about what happened", 400);
    const order = (await prisma.order.findFirst({ where: { bookingId: id, payment: { status: "SUCCEEDED" }, status: { notIn: ["CANCELLED", "REFUNDED"] } }, orderBy: { createdAt: "asc" } }));
    await prisma.bookingMessage.create({ data: { bookingId: id, sender: "EKI", body: "The buyer reported a problem to Eki. Eki will contact you both." } });
    if (about === "NOT_AS_AGREED") {
      if (!order) throw new AppError("There's no payment to dispute on this booking. Contact Eki support.", 409);
      await disputeService.openDispute(booking.buyerId, order.id, description, { type: "QUALITY", claim: description });
    } else {
      // One queue for every safety report, food or personal.
      await prisma.foodIncident.create({ data: { vendorId: booking.vendorId, reportedBy: "BUYER", reporterId: booking.buyerId, orderId: order?.id ?? null, productId: null, date: booking.date, kind: about === "PERSONAL_SAFETY" ? "PERSONAL_SAFETY" : oneOf(input.kind ?? "OTHER", "problem", ["ILLNESS", "ALLERGY", "FOREIGN_OBJECT", "UNDERCOOKED", "STORAGE", "OTHER"] as const), description: `${booking.reference}: ${description}` } });
      await tellAdmins(about === "PERSONAL_SAFETY" ? "Safety concern on a booking" : "Food safety report on a booking", `Booking ${booking.reference}. Open Home Cook, Safety reports.`, { bookingId: id });
    }
    // Money doesn't move on its own while Eki looks.
    await prisma.order.updateMany({ where: { bookingId: id, status: "DELIVERED" }, data: { earningsDueAt: null } });
    if (about !== "NOT_AS_AGREED") await tellSeller(booking, "A buyer reported a problem", `${booking.reference}. Eki will contact you.`);
    return { reported: true };
  },

  async message(id: string, from: "BUYER" | "SELLER", body: unknown) {
    const booking = await load(id);
    if (["CLOSED"].includes(booking.status)) throw new AppError("This request is closed.", 409, undefined, "BOOKING_CLOSED");
    const text = requiredText(body, "Message", 1000);
    const recent = await prisma.bookingMessage.count({ where: { bookingId: id, sender: from, createdAt: { gt: new Date(Date.now() - 24 * HOUR) } } });
    if (recent >= 30) throw new AppError("That's a lot of messages today. Try again tomorrow.", 429, undefined, "TOO_MANY_MESSAGES");
    await prisma.bookingMessage.create({ data: { bookingId: id, sender: from, body: text } });
    const hour = Math.floor(Date.now() / HOUR);
    if (from === "BUYER") await tellSeller(booking, `New message on ${booking.reference}`, text.slice(0, 140), `booking-message:${id}:${hour}`);
    else await tellBookingBuyer(booking, { title: `${booking.vendor.storeName} sent you a message`, body: text.slice(0, 500), button: "Reply", dedupeKey: `booking-message:${id}:${hour}` });
    return { sent: true };
  },

  // ---------- Lists and views ----------

  async forBuyer(id: string) {
    return buyerView(await load(id));
  },

  async forSeller(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const booking = await load(id);
    if (booking.vendorId !== vendor.id) throw new AppError("Booking not found", 404);
    const kitchen = await loadKitchen(vendor.id);
    const rules = kitchen?.place?.rules.bookings ?? { terms: [...BOOKING_TERMS], maxDepositPercent: 50 };
    // What the quote form may offer where this seller sells.
    const quoteRules = { terms: rules.terms.map((key) => ({ key, name: TERMS_NAME[key], words: termsInWords(key) })), maxDepositPercent: rules.maxDepositPercent };
    return { ...(await sellerView(booking)), quoteRules };
  },

  /** C08 and R03, with the tabs the handbook names. */
  async listForSeller(userId: string, tab: unknown) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = dayToDate(localDay(new Date(), profile.timeZone));
    const rows = await prisma.serviceBooking.findMany({ where: { vendorId: vendor.id }, include: INCLUDE, orderBy: [{ date: "asc" }, { createdAt: "desc" }], take: 300 });
    const fresh = await Promise.all(rows.map((row) => refresh(row)));
    const items = await Promise.all(fresh.map(async (booking) => {
      const rowsPaid = await payments(booking.id);
      const accepted = acceptedQuote(booking);
      const balance = booking.status === "BOOKED" && accepted ? accepted.totalInCents - paidSum(rowsPaid) : 0;
      const group = booking.status === "REQUESTED" ? "NEW" : booking.status === "QUOTED" ? "QUOTED"
        : booking.status === "BOOKED" ? (booking.date.getTime() === today.getTime() ? "IN_PROGRESS" : balance > 0 ? "BALANCE_DUE" : "CONFIRMED")
        : booking.status === "COMPLETED" ? "COMPLETED" : "CANCELLED";
      const buyer = await prisma.user.findUnique({ where: { id: booking.buyerId }, select: { name: true } });
      return {
        id: booking.id, reference: booking.reference, kind: booking.kind, status: booking.status, group, occasion: booking.occasion,
        date: dateToDay(booking.date), fromTime: booking.fromTime, guests: booking.guests, area: booking.area, budgetInCents: booking.budgetInCents,
        buyer: (buyer?.name ?? "Buyer").split(" ")[0], totalInCents: liveQuote(booking)?.totalInCents ?? null, balanceInCents: balance, replyBy: booking.replyBy, currency: booking.vendor.currency,
      };
    }));
    const wanted = typeof tab === "string" && tab ? tab : null;
    const counts = Object.fromEntries(["NEW", "QUOTED", "CONFIRMED", "BALANCE_DUE", "IN_PROGRESS", "COMPLETED", "CANCELLED"].map((key) => [key, items.filter((item) => item.group === key).length]));
    return { counts, items: wanted ? items.filter((item) => item.group === wanted) : items };
  },

  /** The buyer's own bookings, for the app. Each opens the private booking page. */
  async listForBuyer(buyerId: string) {
    const rows = await prisma.serviceBooking.findMany({ where: { buyerId }, include: INCLUDE, orderBy: { createdAt: "desc" }, take: 100 });
    return Promise.all(rows.map(async (row) => {
      const booking = await refresh(row);
      return { id: booking.id, reference: booking.reference, kind: booking.kind, status: booking.status, occasion: booking.occasion, date: dateToDay(booking.date), fromTime: booking.fromTime, storeName: booking.vendor.storeName, url: bookingUrl(booking.id) };
    }));
  },

  // ---------- Admin ----------

  async adminList(query: { status?: unknown; q?: unknown }) {
    const status = typeof query.status === "string" && query.status ? oneOf(query.status, "status", ["REQUESTED", "QUOTED", "BOOKED", "COMPLETED", "DECLINED", "EXPIRED", "CANCELLED", "CLOSED"] as const) : undefined;
    const q = typeof query.q === "string" ? query.q.trim().slice(0, 60) : "";
    const rows = await prisma.serviceBooking.findMany({
      where: { status, ...(q ? { OR: [{ reference: { contains: q, mode: "insensitive" } }, { vendor: { storeName: { contains: q, mode: "insensitive" } } }] } : {}) },
      include: INCLUDE, orderBy: { createdAt: "desc" }, take: 100,
    });
    const stuck = await prisma.serviceBooking.findMany({ where: { status: "CANCELLED", orders: { some: { payment: { status: "SUCCEEDED" }, status: { notIn: ["CANCELLED", "REFUNDED", "COMPLETED"] } } } }, select: { id: true, reference: true }, take: 50 });
    return {
      items: await Promise.all(rows.map(async (booking) => ({ id: booking.id, reference: booking.reference, kind: booking.kind, status: booking.status, storeName: booking.vendor.storeName, vendorId: booking.vendorId, occasion: booking.occasion, date: dateToDay(booking.date), guests: booking.guests, totalInCents: liveQuote(booking)?.totalInCents ?? null, paidInCents: paidSum(await payments(booking.id)), currency: booking.vendor.currency, createdAt: booking.createdAt }))),
      refundsToFinish: stuck,
    };
  },

  async adminDetail(id: string) {
    const booking = await load(id);
    const view = await sellerView(booking);
    const buyer = await prisma.user.findUnique({ where: { id: booking.buyerId }, select: { name: true, email: true } });
    return { ...view, vendorId: booking.vendorId, buyer: { name: buyer?.name ?? "", email: buyer?.email ?? "", phone: booking.phone, address: booking.address } };
  },

  async adminAct(id: string, input: Input, adminId: string, request: Parameters<typeof recordAudit>[0]["request"]) {
    const action = oneOf(input.action, "action", ["CANCEL", "RETRY_REFUNDS", "MESSAGE"] as const);
    const reason = requiredText(input.reason, "Reason", 1000);
    if (action === "CANCEL") {
      const percent = wholeNumber(input.percent ?? 100, "Refund percentage", 0, 100);
      await this.cancel(id, { who: "EKI", actorId: adminId, reason, percent });
    } else if (action === "RETRY_REFUNDS") {
      await this.finishRefunds(id, adminId);
    } else {
      await prisma.bookingMessage.create({ data: { bookingId: id, sender: "EKI", body: reason } });
      const booking = await load(id);
      await tellBookingBuyer(booking, { title: "A message from Eki about your booking", body: reason, button: "View booking" });
      await tellSeller(booking, "A message from Eki about a booking", `${booking.reference}: ${reason.slice(0, 140)}`);
    }
    await recordAudit({ actorId: adminId, action: `BOOKING_${action}`, entityType: "ServiceBooking", entityId: id, reason: reason.slice(0, 300), request, failClosed: true });
    return this.adminDetail(id);
  },

  // ---------- Daily job ----------

  /** Runs out old requests, reminds about balances, and finishes refunds that didn't go through. */
  async sweep(now = new Date()) {
    const open = await prisma.serviceBooking.findMany({ where: { status: { in: ["REQUESTED", "QUOTED"] } }, include: INCLUDE, take: 500 });
    for (const booking of open) await refresh(booking, now).catch((error) => logger.error("Booking refresh failed", { bookingId: booking.id, errorMessage: String(error) }));
    // A payment the webhook missed still confirms the booking.
    const missed = await prisma.order.findMany({ where: { bookingId: { not: null }, payment: { status: "SUCCEEDED" }, OR: [{ booking: { status: { in: ["QUOTED", "EXPIRED"] } } }, { bookingPart: TIP, status: { in: ["PAID", "PAYMENT_SECURED"] } }] }, select: { id: true }, take: 200 });
    for (const order of missed) await this.onPaid(order.id);

    const booked = await prisma.serviceBooking.findMany({ where: { status: "BOOKED" }, include: INCLUDE, take: 1000 });
    let reminded = 0;
    for (const booking of booked) {
      const accepted = acceptedQuote(booking);
      if (!accepted?.balanceDueOn) continue;
      const balance = accepted.totalInCents - paidSum(await payments(booking.id));
      if (balance <= 0) continue;
      const today = localDay(now, await timeZoneOf(booking.vendorId));
      const due = dateToDay(accepted.balanceDueOn);
      const daysLeft = Math.round((new Date(`${due}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86_400_000);
      if ([7, 3, 1, 0].includes(daysLeft)) {
        await tellBookingBuyer(booking, { title: daysLeft === 0 ? "Your balance is due today" : `Your balance is due in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`, body: `${money(balance, booking.vendor.currency)} for ${booking.occasion}.`, button: "Pay the balance", dedupeKey: `booking-balance-due:${booking.id}:${due}:${daysLeft}` });
        reminded += 1;
      }
      // Never cancelled or charged on its own: the seller and Eki decide what happens next.
      if (daysLeft === -1) {
        await tellSeller(booking, "A balance wasn't paid", `${booking.reference}: ${money(balance, booking.vendor.currency)} was due yesterday. Message the buyer. If you need to cancel, the buyer's cancellation terms apply.`, `booking-balance-late:${booking.id}`);
        await tellAdmins("A booking balance is late", `Booking ${booking.reference} with ${booking.vendor.storeName}.`, { bookingId: booking.id });
      }
    }
    const cancelled = await prisma.serviceBooking.findMany({ where: { status: "CANCELLED", orders: { some: { payment: { status: "SUCCEEDED" }, status: { notIn: ["CANCELLED", "REFUNDED", "COMPLETED"] } } } }, select: { id: true, vendor: { select: { userId: true } } }, take: 100 });
    for (const booking of cancelled) await this.finishRefunds(booking.id, booking.vendor.userId);
    return { checked: open.length, reminded, refundsRetried: cancelled.length };
  },
};

/** The seller cancels because the buyer didn't pay the balance: the buyer's own terms apply. */
export async function cancelForLateBalance(userId: string, id: string, reason: string) {
  const { vendor } = await requireKitchen(userId);
  const booking = await load(id);
  if (booking.vendorId !== vendor.id) throw new AppError("Booking not found", 404);
  const view = await common(booking);
  if (!view.balanceLate) throw new AppError("The balance isn't late.", 409, undefined, "BALANCE_NOT_LATE");
  return bookingsService.cancel(id, { who: "SELLER", actorId: userId, reason, percent: view.buyerRefundPercentNow ?? 0 });
}

export function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
}

function clockAfter(from: string, minutesLater: number): string | null {
  const total = Number(from.slice(0, 2)) * 60 + Number(from.slice(3, 5)) + minutesLater;
  if (total >= 24 * 60) return null;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
