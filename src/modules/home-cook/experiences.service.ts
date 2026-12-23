import crypto from "crypto";
import type { DiningVenue, Experience, ExperienceSession, Prisma, Product } from "@prisma/client";

import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { generatePresignedRead } from "../../lib/storage";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { calculatePlatformFee } from "../../shared/pricing";
import { recordAudit } from "../../shared/utils/audit";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { disputeService } from "../paystack/dispute.service";
import { agreedAttemptKey, startAgreedPayment, type AgreedBuyer } from "../public-stores/agreed-payment";
import { orderTrackPath } from "../public-stores/order-track-link";
import { storeUrl } from "../public-stores/public-seo";
import { nextProductCode } from "../products/products.service";
import { resolveVendorCommission } from "../subscriptions/subscription-plan-utils";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { refundBookingOrder } from "./booking-money";
import { buyerRefundPercent, readTerms, termsInWords, type BookingTerms } from "./booking-terms";
import { tellAdmins, tellBuyer, tellCook } from "./buyer-messages";
import { readPhotos, DIETARY } from "./chef.service";
import { hasOpenIncident } from "./food-incidents.service";
import { ALLERGEN_LISTS } from "./food-rules";
import { blockersFor, localDay } from "./home-cook-eligibility";
import { loadKitchen, requireKitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, dayText, oneOf, optionalText, requiredText, someOf, wholeNumber, type Input } from "./input";
import { addDays, dateToDay, dayToDate, momentOf } from "./kitchen-calendar";
import { RELEASED } from "./kitchen-use";
import { marketFoodRulesService } from "./market-food-rules.service";
import { monthlyDate } from "./meal-box-dates";
import { AWAITING_HANDOVER } from "./meal-handover";
import { timeClash } from "./service-calendar";
import { ticketCodeOf } from "./ticket-code";

const HOUR = 3_600_000;
const INVITE = "session-invite";
const GUEST_LIST = "guest-list";
const MESSAGES_A_DAY = 3;
const KINDS = ["SUPPER_CLUB", "TASTING", "CHEFS_TABLE", "CLASS", "CULTURAL"] as const;
const VENUE_KINDS = ["HOME", "VENUE", "OUTDOOR"] as const;
/** After the event, guests have a day to report a problem before the host is paid. */
const REPORT_HOURS = 24;
// No 0/O or 1/I/L, so a code read out at the door can't be mistaken.
const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export const inviteToken = (sessionId: string): string => signId(INVITE, sessionId);
export const readInviteToken = (token: string): string | null => readSignedId(INVITE, token);

function ticketCode(): string {
  const bytes = crypto.randomBytes(6);
  return Array.from(bytes, (byte) => CODE_LETTERS[byte % CODE_LETTERS.length]).join("");
}

type ExperienceRow = Experience & { product: Product };
type SessionRow = ExperienceSession & { experience: ExperienceRow; venue: DiningVenue };

// ---------- Seats ----------

/** Seats held by paid tickets and by payment pages still open. */
export async function seatsTaken(client: Prisma.TransactionClient | typeof prisma, sessionId: string): Promise<number> {
  return client.ticket.count({ where: { sessionId, order: { status: { notIn: RELEASED } } } });
}

async function paidSeats(sessionId: string): Promise<number> {
  return prisma.ticket.count({ where: { sessionId, order: { status: { notIn: [...RELEASED, "PENDING"] }, payment: { status: "SUCCEEDED" } } } });
}

async function timeZoneOf(vendorId: string): Promise<string> {
  return (await prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { timeZone: true } }))?.timeZone ?? "UTC";
}

const sessionStart = async (session: Pick<ExperienceSession, "vendorId" | "date" | "fromTime">) => momentOf(dateToDay(session.date), session.fromTime, await timeZoneOf(session.vendorId));
const sessionEnd = async (session: Pick<ExperienceSession, "vendorId" | "date" | "toTime">) => momentOf(dateToDay(session.date), session.toTime, await timeZoneOf(session.vendorId));

async function longDay(vendorId: string, date: Date): Promise<string> {
  const kitchen = await loadKitchen(vendorId);
  return new Intl.DateTimeFormat(kitchen?.place.rules.dateLocale ?? "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(date);
}

// ---------- Views ----------

function venueView(row: DiningVenue) {
  return {
    id: row.id, name: row.name, kind: row.kind, area: row.area, address: row.address, capacity: row.capacity, accessNotes: row.accessNotes,
    hasEvidence: row.evidenceKey !== null, status: row.status, sellerNote: row.sellerNote, submittedAt: row.submittedAt, reviewedAt: row.reviewedAt,
    expiresOn: row.expiresOn ? dateToDay(row.expiresOn) : null,
  };
}

export function experienceMissing(row: Pick<Experience, "menu" | "allergensCheckedAt">, images: string[]): string[] {
  const missing: string[] = [];
  if (images.length === 0) missing.push("Add a photo");
  if (!row.menu.trim()) missing.push("Write the menu");
  if (!row.allergensCheckedAt) missing.push("Check the allergens");
  return missing;
}

function experienceView(row: ExperienceRow) {
  return {
    id: row.productId, title: row.product.title, description: row.product.description, images: row.product.images, currency: row.product.currency,
    status: row.status, kind: row.kind, menu: row.menu, durationMinutes: row.durationMinutes, language: row.language, ageRule: row.ageRule,
    accessibility: row.accessibility, arrivalNote: row.arrivalNote, dietary: row.dietary, allergens: row.allergens, mayContain: row.mayContain,
    allergensChecked: row.allergensCheckedAt !== null, missing: experienceMissing(row, row.product.images),
  };
}

const guestListLink = (vendorId: string, sessionId: string): string => `${env.frontendUrl}/kitchen-sheets/${signId(GUEST_LIST, `${vendorId}|${sessionId}|${Date.now() + HOUR}`)}`;

/** The link to print a guest list lasts an hour, like the kitchen's other sheets. */
export function readGuestListToken(token: string): { vendorId: string; sessionId: string } | null {
  const [vendorId, sessionId, until] = (readSignedId(GUEST_LIST, token) ?? "").split("|");
  return vendorId && sessionId && Number(until) > Date.now() ? { vendorId, sessionId } : null;
}

async function sessionView(row: SessionRow) {
  const [taken, paid] = await Promise.all([seatsTaken(prisma, row.id), paidSeats(row.id)]);
  return {
    id: row.id, experienceId: row.productId, title: row.experience.product.title, venueId: row.venueId, venueName: row.venue.name,
    date: dateToDay(row.date), fromTime: row.fromTime, toTime: row.toTime, capacity: row.capacity, minGuests: row.minGuests,
    priceInCents: row.priceInCents, currency: row.experience.product.currency, maxPerOrder: row.maxPerOrder, bookBy: row.bookBy,
    terms: row.terms, termsInWords: termsInWords(row.terms as BookingTerms), inviteOnly: row.inviteOnly, status: row.status,
    movedFrom: row.movedFrom ? dateToDay(row.movedFrom) : null, goAhead: row.goAheadAt !== null, cancelReason: row.cancelReason,
    seatsTaken: taken, seatsPaid: paid, seatsLeft: Math.max(0, row.capacity - taken),
    inviteLink: row.inviteOnly ? `${env.frontendUrl}/invite/${inviteToken(row.id)}` : null,
  };
}

const SESSION_INCLUDE = { experience: { include: { product: true } }, venue: true } satisfies Prisma.ExperienceSessionInclude;

async function ownSession(vendorId: string, id: string): Promise<SessionRow> {
  const row = await prisma.experienceSession.findFirst({ where: { id, vendorId }, include: SESSION_INCLUDE });
  if (!row) throw new AppError("Event date not found", 404);
  return row;
}

async function ownExperience(vendorId: string, productId: string): Promise<ExperienceRow> {
  const row = await prisma.experience.findFirst({ where: { productId, vendorId }, include: { product: true } });
  if (!row) throw new AppError("Experience not found", 404);
  return row;
}

const nameTaken = (error: unknown): boolean => (error as { code?: string })?.code === "P2002" && String((error as { meta?: { target?: unknown } }).meta?.target ?? "").includes("title");

/** Every paid ticket order of a session, refunded in full. Used when the host or Eki cancels, or too few booked. */
async function refundSession(sessionId: string, actorId: string, reason: string): Promise<number> {
  const orders = await prisma.order.findMany({ where: { sessionId, status: { notIn: RELEASED } }, select: { id: true, totalAmount: true } });
  let problems = 0;
  for (const order of orders) {
    const outcome = await refundBookingOrder(order.id, order.totalAmount, actorId, reason);
    if (outcome === "FAILED") problems += 1;
  }
  return problems;
}

export const experiencesService = {
  // ---------- Venues (E04) ----------

  async venues(userId: string) {
    const { vendor } = await requireKitchen(userId);
    const rows = await prisma.diningVenue.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "asc" }, take: 20 });
    return { items: rows.map(venueView) };
  },

  /** Changing the address or size sends the venue back to Eki for a fresh look. */
  async saveVenue(userId: string, id: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    if (!profile.methods.includes("DINING_EXPERIENCE")) throw new AppError("Add dining experiences to your kitchen first", 409, undefined, "METHOD_NOT_CHOSEN");
    const existing = id ? await prisma.diningVenue.findFirst({ where: { id, vendorId: vendor.id } }) : null;
    if (id && !existing) throw new AppError("Venue not found", 404);
    const data = {
      name: requiredText(input.name, "Venue name", 80),
      kind: oneOf(input.kind, "kind of venue", VENUE_KINDS),
      area: requiredText(input.area, "Area", 80),
      address: requiredText(input.address, "Address", 300),
      capacity: wholeNumber(input.capacity, "Most guests", 1, 500),
      accessNotes: optionalText(input.accessNotes, "Access", 500),
    };
    const reviewAgain = existing && existing.status === "APPROVED" && (existing.address !== data.address || data.capacity > existing.capacity);
    if (existing) {
      await prisma.diningVenue.update({ where: { id: existing.id }, data: { ...data, ...(reviewAgain ? { status: "SUBMITTED", submittedAt: new Date(), reviewedAt: null } : {}) } });
      if (reviewAgain) await tellAdmins("A dining venue changed", `${vendor.storeName} changed an approved venue. Open Home Cook, Venues.`, { venueId: existing.id });
    } else {
      await prisma.diningVenue.create({ data: { ...data, vendorId: vendor.id } });
    }
    return this.venues(userId);
  },

  /** The document is looked up from the seller's own finished upload, never from a key the app sends. */
  async attachVenueEvidence(userId: string, id: string, documentId: unknown) {
    const { vendor } = await requireKitchen(userId);
    const venue = await prisma.diningVenue.findFirst({ where: { id, vendorId: vendor.id } });
    if (!venue) throw new AppError("Venue not found", 404);
    const asset = await prisma.uploadAsset.findFirst({ where: { id: requiredText(documentId, "Document", 60), ownerId: userId, category: "verification", status: "COMPLETED" }, select: { key: true } });
    if (!asset) throw new AppError("Your document didn't finish uploading. Add it again.", 400);
    await prisma.diningVenue.update({ where: { id }, data: { evidenceKey: asset.key, ...(venue.status === "APPROVED" ? { status: "SUBMITTED", submittedAt: new Date() } : {}) } });
    return this.venues(userId);
  },

  async submitVenue(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const venue = await prisma.diningVenue.findFirst({ where: { id, vendorId: vendor.id } });
    if (!venue) throw new AppError("Venue not found", 404);
    if (venue.status === "SUBMITTED" || venue.status === "APPROVED") throw new AppError("This venue is already with Eki.", 409);
    await prisma.diningVenue.update({ where: { id }, data: { status: "SUBMITTED", submittedAt: new Date() } });
    await tellAdmins("A dining venue to check", `${vendor.storeName} sent a venue for checking. Open Home Cook, Venues.`, { venueId: id });
    return this.venues(userId);
  },

  // ---------- Experiences (E02) ----------

  async list(userId: string) {
    const { vendor } = await requireKitchen(userId);
    const today = dayToDate(localDay(new Date(), (await timeZoneOf(vendor.id))));
    const [rows, sessions] = await Promise.all([
      prisma.experience.findMany({ where: { vendorId: vendor.id }, include: { product: true }, orderBy: [{ status: "asc" }, { updatedAt: "desc" }], take: 50 }),
      prisma.experienceSession.findMany({ where: { vendorId: vendor.id, date: { gte: today } }, include: SESSION_INCLUDE, orderBy: [{ date: "asc" }, { fromTime: "asc" }], take: 100 }),
    ]);
    await this.decideSessions({ vendorId: vendor.id });
    return { items: rows.map(experienceView), sessions: await Promise.all(sessions.map(sessionView)) };
  },

  async get(userId: string, productId: string) {
    const { vendor } = await requireKitchen(userId);
    const row = await ownExperience(vendor.id, productId);
    const sessions = await prisma.experienceSession.findMany({ where: { productId }, include: SESSION_INCLUDE, orderBy: [{ date: "desc" }], take: 50 });
    const bookingUrl = row.status === "LIVE" ? `${storeUrl(vendor.storeSlug)}/experience/${encodeURIComponent(productId)}` : null;
    return { ...experienceView(row), bookingUrl, sessions: await Promise.all(sessions.map(sessionView)) };
  },

  async save(userId: string, productId: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    if (!profile.methods.includes("DINING_EXPERIENCE")) throw new AppError("Add dining experiences to your kitchen first", 409, undefined, "METHOD_NOT_CHOSEN");
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const allergenKeys: readonly string[] = ALLERGEN_LISTS[rules.allergenList].items;
    const existing = productId ? await ownExperience(vendor.id, productId) : null;
    const title = requiredText(input.title, "Name", 80);
    const images = readPhotos(input.images);
    const allergens = someOf(input.allergens ?? [], "allergen", allergenKeys);
    const data = {
      kind: oneOf(input.kind ?? "SUPPER_CLUB", "kind of experience", KINDS),
      menu: optionalText(input.menu, "Menu", 3000) ?? "",
      durationMinutes: wholeNumber(input.durationMinutes ?? 180, "How long", 30, 720),
      language: optionalText(input.language, "Language", 40) ?? "English",
      ageRule: optionalText(input.ageRule, "Age rule", 120),
      accessibility: optionalText(input.accessibility, "Access", 500),
      arrivalNote: optionalText(input.arrivalNote, "Arrival", 500),
      dietary: someOf(input.dietary ?? [], "dietary option", DIETARY),
      allergens,
      mayContain: someOf(input.mayContain ?? [], "allergen", allergenKeys).filter((entry) => !allergens.includes(entry)),
      allergensCheckedAt: input.allergensChecked === true ? existing?.allergensCheckedAt ?? new Date() : null,
    };
    const product = { title, description: optionalText(input.description, "The story", 2000), images, currency: vendor.currency };
    if (existing?.status === "LIVE") {
      const missing = experienceMissing(data, images);
      if (missing.length > 0) throw new AppError(`This experience is live. ${missing[0]}, or pause it first.`, 409, { missing }, "EXPERIENCE_NOT_READY");
    }
    try {
      if (existing) {
        await prisma.$transaction([prisma.product.update({ where: { id: existing.productId }, data: product }), prisma.experience.update({ where: { productId: existing.productId }, data })]);
        return this.get(userId, existing.productId);
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const created = await prisma.product.create({
            data: { ...product, priceInCents: 0, vendorId: vendor.id, productCode: await nextProductCode(), offerType: "EXPERIENCE", isActive: false, status: "DRAFT", stock: 0, category: "Home Cook", experience: { create: { ...data, vendorId: vendor.id } } },
          });
          return this.get(userId, created.id);
        } catch (error) {
          if ((error as { code?: string })?.code !== "P2002" || nameTaken(error)) throw error;
        }
      }
      throw new AppError("We couldn't save this experience. Try again.", 409);
    } catch (error) {
      if (nameTaken(error)) throw new AppError(`You already have an item called "${title}"`, 409, undefined, "NAME_TAKEN");
      throw error;
    }
  },

  async setStatus(userId: string, productId: string, value: unknown) {
    const { vendor } = await requireKitchen(userId);
    const row = await ownExperience(vendor.id, productId);
    const status = oneOf(value, "status", ["LIVE", "PAUSED"] as const);
    if (status === "LIVE") {
      if (await hasOpenIncident(productId)) throw new AppError("Eki is looking into a safety report about this experience. You can put it back once that's closed.", 409, undefined, "MEAL_UNDER_REVIEW");
      const missing = experienceMissing(row, row.product.images);
      if (missing.length > 0) throw new AppError(`Finish these first: ${missing.join(", ")}`, 409, { missing }, "EXPERIENCE_NOT_READY");
      if (row.status !== "LIVE") await subscriptionsService.enforceProductLimit(vendor.id);
    }
    if (status === "PAUSED" && row.status === "DRAFT") throw new AppError("This experience isn't live yet", 409);
    await prisma.experience.update({ where: { productId }, data: { status } });
    return this.get(userId, productId);
  },

  // ---------- Sessions (E03) ----------

  async saveSession(userId: string, id: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const existing = id ? await ownSession(vendor.id, id) : null;
    const productId = existing?.productId ?? requiredText(input.experienceId, "Experience", 60);
    await ownExperience(vendor.id, productId);
    const venue = await prisma.diningVenue.findFirst({ where: { id: requiredText(input.venueId ?? existing?.venueId, "Venue", 60), vendorId: vendor.id } });
    if (!venue) throw new AppError("Venue not found", 404);
    const date = dayText(input.date, "Date");
    const fromTime = clockText(input.fromTime, "Start time");
    const toTime = clockText(input.toTime, "End time");
    if (toTime <= fromTime) throw new AppError("The end time must be after the start time", 400);
    const capacity = wholeNumber(input.capacity, "Seats", 1, venue.capacity);
    const minGuests = wholeNumber(input.minGuests ?? 1, "Fewest guests", 1, capacity);
    const start = momentOf(date, fromTime, profile.timeZone);
    if (start.getTime() < Date.now() + 24 * HOUR) throw new AppError("Choose a date at least a day from now", 400);
    const bookByHours = wholeNumber(input.bookByHours ?? 24, "Booking closes", 1, 24 * 14);
    const bookBy = new Date(start.getTime() - bookByHours * HOUR);
    const data = {
      venueId: venue.id, date: dayToDate(date), fromTime, toTime, capacity, minGuests,
      priceInCents: wholeNumber(input.priceInCents, "Price a seat", 1, 10_000_000),
      maxPerOrder: wholeNumber(input.maxPerOrder ?? 6, "Most seats per booking", 1, capacity),
      bookBy, terms: readTerms(input.terms ?? "STANDARD", rules.bookings.terms), inviteOnly: input.inviteOnly === true,
    };
    const clash = await timeClash(prisma, vendor.id, date, fromTime, toTime, { skip: { sessionId: existing?.id } });
    if (clash) throw new AppError(clash, 409, undefined, "TIME_CLASH");
    if (existing) {
      if (existing.status === "CANCELLED") throw new AppError("This date was cancelled.", 409);
      const taken = await seatsTaken(prisma, existing.id);
      if (taken > 0) {
        // Guests have paid for what they saw: the date, place and price stay; use "Move the date" instead.
        if (dateToDay(existing.date) !== date || existing.fromTime !== fromTime || existing.venueId !== venue.id || existing.priceInCents !== data.priceInCents || existing.terms !== data.terms) {
          throw new AppError("Guests have booked, so the date, time, place, price and terms can't change here. Use “Move the date” or cancel instead.", 409, undefined, "SESSION_HAS_GUESTS");
        }
        if (capacity < taken) throw new AppError(`${taken} seats are already booked. Choose ${taken} or more.`, 409);
      }
      await prisma.experienceSession.update({ where: { id: existing.id }, data });
      return sessionView(await ownSession(vendor.id, existing.id));
    }
    const created = await prisma.experienceSession.create({ data: { ...data, productId, vendorId: vendor.id } });
    return sessionView(await ownSession(vendor.id, created.id));
  },

  /** Opens a session for booking once the host, venue and experience are all ready. */
  async openSession(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const session = await ownSession(vendor.id, id);
    const kitchen = await loadKitchen(vendor.id);
    const blockers = kitchen ? blockersFor("DINING_EXPERIENCE", kitchen.eligibility) : [];
    const missing = [
      ...blockers.map((entry) => entry.message),
      ...(session.experience.status !== "LIVE" ? ["Put the experience live first."] : []),
      ...(session.venue.status !== "APPROVED" ? ["Eki needs to check your venue first."] : []),
      ...(session.venue.expiresOn && dateToDay(session.venue.expiresOn) < dateToDay(session.date) ? ["Your venue check runs out before this date. Send it again."] : []),
      ...(session.bookBy <= new Date() ? ["Booking for this date has closed."] : []),
    ];
    if (missing.length > 0) throw new AppError(missing[0], 409, { missing }, "SESSION_NOT_READY");
    await prisma.experienceSession.update({ where: { id }, data: { status: "OPEN" } });
    return sessionView(await ownSession(vendor.id, id));
  },

  /** E03: the same evening on later dates. Seats, price and terms are copied; guests never are. */
  async repeatSession(userId: string, id: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const session = await ownSession(vendor.id, id);
    if (session.status === "CANCELLED") throw new AppError("This date was cancelled.", 409);
    const every = oneOf(input.every, "how often", ["WEEKLY", "MONTHLY"] as const);
    const times = wholeNumber(input.times, "Number of dates", 1, 12);
    const bookByHours = Math.max(1, Math.round(((await sessionStart(session)).getTime() - session.bookBy.getTime()) / HOUR));
    const first = dateToDay(session.date);
    const added: string[] = [];
    const skipped: { date: string; reason: string }[] = [];
    for (let step = 1; step <= times; step++) {
      const date = every === "WEEKLY" ? addDays(first, step * 7) : monthlyDate(first, step);
      try {
        const next = await this.saveSession(userId, null, {
          experienceId: session.productId, venueId: session.venueId, date, fromTime: session.fromTime, toTime: session.toTime, capacity: session.capacity, minGuests: session.minGuests,
          priceInCents: session.priceInCents, maxPerOrder: session.maxPerOrder, bookByHours, terms: session.terms, inviteOnly: session.inviteOnly,
        });
        if (session.status === "OPEN") await this.openSession(userId, next.id);
        added.push(date);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        skipped.push({ date, reason: error.message });
      }
    }
    return { added, skipped };
  },

  /** E07: guests can keep their seat at the new time, or take all their money back. */
  async moveSession(userId: string, id: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const session = await ownSession(vendor.id, id);
    if (session.status !== "OPEN") throw new AppError("Only an open date can be moved.", 409);
    const date = dayText(input.date, "New date");
    const fromTime = clockText(input.fromTime, "Start time");
    const toTime = clockText(input.toTime, "End time");
    if (toTime <= fromTime) throw new AppError("The end time must be after the start time", 400);
    const start = momentOf(date, fromTime, profile.timeZone);
    if (start.getTime() < Date.now() + 48 * HOUR) throw new AppError("Choose a new date at least 2 days away, so guests can decide.", 400);
    const clash = await timeClash(prisma, vendor.id, date, fromTime, toTime, { skip: { sessionId: id } });
    if (clash) throw new AppError(clash, 409, undefined, "TIME_CLASH");
    const reason = requiredText(input.reason, "Reason", 500);
    const hoursBefore = Math.max(1, Math.round((await sessionStart(session)).getTime() - session.bookBy.getTime()) / HOUR);
    await prisma.experienceSession.update({ where: { id }, data: { date: dayToDate(date), fromTime, toTime, movedFrom: session.movedFrom ?? session.date, bookBy: new Date(start.getTime() - hoursBefore * HOUR), goAheadAt: null } });
    await prisma.order.updateMany({ where: { sessionId: id, status: { notIn: RELEASED } }, data: { fulfilOn: dayToDate(date), fulfilFrom: fromTime, fulfilTo: toTime } });
    const orders = await prisma.order.findMany({ where: { sessionId: id, status: { in: AWAITING_HANDOVER } }, select: { id: true } });
    const when = `${await longDay(vendor.id, dayToDate(date))}, ${fromTime}`;
    await Promise.all(orders.map((order) => tellBuyer(order.id, { title: `${session.experience.product.title} has a new date`, body: `New date: ${when}.\n\nFrom the host: ${reason}\n\nKeep your seat, or get all your money back from your ticket page before the new date.`, button: "See my ticket", dedupeKey: `session-moved:${id}:${date}:${order.id}` })));
    return sessionView(await ownSession(vendor.id, id));
  },

  /** E07: the host or Eki cancels. Every guest gets everything back. */
  async cancelSession(actor: { userId: string; vendorId?: string; isAdmin?: boolean }, id: string, reasonInput: unknown) {
    const session = await prisma.experienceSession.findUnique({ where: { id }, include: SESSION_INCLUDE });
    if (!session || (!actor.isAdmin && session.vendorId !== actor.vendorId)) throw new AppError("Event date not found", 404);
    const reason = requiredText(reasonInput, "Reason", 500);
    const claimed = await prisma.experienceSession.updateMany({ where: { id, status: { not: "CANCELLED" } }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason } });
    if (claimed.count === 0) throw new AppError("This date is already cancelled.", 409);
    const orders = await prisma.order.findMany({ where: { sessionId: id, status: { in: AWAITING_HANDOVER } }, select: { id: true } });
    const problems = await refundSession(id, actor.userId, actor.isAdmin ? "session_cancelled_by_eki" : "session_cancelled_by_host");
    await Promise.all(orders.map((order) => tellBuyer(order.id, { title: `${session.experience.product.title} is cancelled`, body: `${reason}\n\nWe're sending all your money back to the card you paid with. Banks usually take 5 to 10 days.`, status: "CANCELLED", dedupeKey: `session-cancelled:${order.id}` })));
    if (actor.isAdmin) await tellCook(session.vendorId, { title: "Eki cancelled one of your event dates", body: `${session.experience.product.title} on ${await longDay(session.vendorId, session.date)}: ${reason}` });
    if (problems > 0) await tellAdmins("An event refund needs you", `A refund for ${session.experience.product.title} didn't go through.`, { sessionId: id });
    return { cancelled: true, problems };
  },

  async cancelSessionAsHost(userId: string, id: string, reason: unknown) {
    const { vendor } = await requireKitchen(userId);
    return this.cancelSession({ userId, vendorId: vendor.id }, id, reason);
  },

  // ---------- Guests (E06, E08) ----------

  async guests(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    return this.guestList(vendor.id, id);
  },

  async guestList(vendorId: string, id: string) {
    const session = await ownSession(vendorId, id);
    const tickets = await prisma.ticket.findMany({
      where: { sessionId: id, order: { status: { notIn: [...RELEASED, "PENDING"] }, payment: { status: "SUCCEEDED" } } },
      include: { order: { select: { orderNumber: true, buyer: { select: { name: true } } } } },
      orderBy: [{ order: { createdAt: "asc" } }, { createdAt: "asc" }],
    });
    return {
      session: await sessionView(session),
      listUrl: guestListLink(vendorId, id),
      checkedIn: tickets.filter((ticket) => ticket.checkedInAt).length,
      guests: tickets.map((ticket) => ({
        id: ticket.id, name: ticket.guestName ?? `Guest of ${ticket.order.buyer.name.split(" ")[0] || "a buyer"}`, dietary: ticket.dietary,
        orderNumber: ticket.order.orderNumber, checkedIn: ticket.checkedInAt !== null,
        // The code is shown only once the guest is in, so the list can't be used to let people in.
        code: ticket.checkedInAt ? ticket.code : null,
      })),
    };
  },

  /** E08: a note about this date to everyone with a paid seat. Not for advertising, so it is limited each day. */
  async messageGuests(userId: string, id: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const session = await ownSession(vendor.id, id);
    const text = requiredText(input.message, "Message", 1000);
    if (session.status !== "OPEN") throw new AppError("This date isn't on.", 409);
    const orders = await prisma.order.findMany({ where: { sessionId: id, status: { in: AWAITING_HANDOVER }, payment: { status: "SUCCEEDED" } }, select: { id: true } });
    if (orders.length === 0) throw new AppError("Nobody has a paid seat for this date yet.", 409, undefined, "NO_GUESTS");
    const today = `guests:${id}:${localDay(new Date(), profile.timeZone)}`;
    const sent = new Set((await prisma.notification.findMany({ where: { dedupeKey: { startsWith: `${today}:` } }, select: { dedupeKey: true } })).map((row) => row.dedupeKey!.split(":")[3])).size;
    if (sent >= MESSAGES_A_DAY) throw new AppError(`You can write to all guests ${MESSAGES_A_DAY} times a day. Try again tomorrow.`, 429, undefined, "TOO_MANY_MESSAGES");
    await Promise.all(orders.map((order) => tellBuyer(order.id, { title: `A message about ${session.experience.product.title}`, body: `${text}\n\nFrom ${vendor.storeName}, about ${session.fromTime} on ${dateToDay(session.date)}.`, button: "See my ticket", dedupeKey: `${today}:${sent + 1}:${order.id}` })));
    return { sent: orders.length };
  },

  /** By the code on the guest's ticket, or by tapping their name on the list. */
  async checkIn(userId: string, id: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const session = await ownSession(vendor.id, id);
    if (session.status !== "OPEN") throw new AppError("This date isn't on.", 409);
    if (dateToDay(session.date) !== localDay(new Date(), profile.timeZone)) throw new AppError("Check-in opens on the day of the event.", 409, undefined, "NOT_TODAY");
    const code = typeof input.code === "string" ? ticketCodeOf(input.code) : "";
    const ticket = await prisma.ticket.findFirst({
      where: { sessionId: id, ...(code ? { code } : { id: requiredText(input.ticketId, "Guest", 60) }), order: { status: { in: AWAITING_HANDOVER }, payment: { status: "SUCCEEDED" } } },
    });
    // A real ticket for one of this seller's other dates gets its own answer, so the door knows what to say.
    if (!ticket && code && (await prisma.ticket.findFirst({ where: { code, session: { vendorId: vendor.id } }, select: { id: true } }))) {
      throw new AppError("This ticket is for another date.", 404, undefined, "TICKET_OTHER_DATE");
    }
    if (!ticket) throw new AppError(code ? "No ticket with this code for this date." : "Guest not found", 404, undefined, "TICKET_NOT_FOUND");
    if (input.undo === true) {
      await prisma.ticket.update({ where: { id: ticket.id }, data: { checkedInAt: null } });
      return this.guests(userId, id);
    }
    // Only one of two phones at the door can let the same ticket in.
    const letIn = (await prisma.ticket.updateMany({ where: { id: ticket.id, checkedInAt: null }, data: { checkedInAt: new Date() } })).count === 1;
    const list = await this.guests(userId, id);
    const guest = list.guests.find((entry) => entry.id === ticket.id);
    const { checkedInAt } = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id }, select: { checkedInAt: true } });
    const at = new Intl.DateTimeFormat("en-GB", { timeZone: profile.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(checkedInAt ?? new Date());
    return { ...list, ...(letIn ? {} : { already: true }), scanned: { id: ticket.id, name: guest?.name ?? "Guest", dietary: guest?.dietary ?? null, at } };
  },

  // ---------- Buying seats (E05) ----------

  /** What a buyer sees: open sessions with seats, never the address. */
  async publicExperience(vendorId: string, productId: string, inviteSessionId: string | null = null) {
    const row = await prisma.experience.findFirst({ where: { productId, vendorId, status: "LIVE" }, include: { product: true } });
    if (!row) return null;
    const now = new Date();
    const sessions = await prisma.experienceSession.findMany({
      where: { productId, status: "OPEN", bookBy: { gt: now }, OR: [{ inviteOnly: false }, ...(inviteSessionId ? [{ id: inviteSessionId }] : [])] },
      include: { venue: { select: { area: true, kind: true, accessNotes: true } } }, orderBy: [{ date: "asc" }, { fromTime: "asc" }], take: 30,
    });
    return {
      id: row.productId, title: row.product.title, description: row.product.description, images: row.product.images, currency: row.product.currency,
      kind: row.kind, menu: row.menu, durationMinutes: row.durationMinutes, language: row.language, ageRule: row.ageRule, accessibility: row.accessibility,
      dietary: row.dietary, allergens: row.allergens, mayContain: row.mayContain,
      sessions: await Promise.all(sessions.map(async (session) => ({
        id: session.id, date: dateToDay(session.date), dateWords: await longDay(vendorId, session.date), fromTime: session.fromTime, toTime: session.toTime,
        area: session.venue.area, venueKind: session.venue.kind, priceInCents: session.priceInCents, maxPerOrder: session.maxPerOrder,
        seatsLeft: Math.max(0, session.capacity - (await seatsTaken(prisma, session.id))), minGuests: session.minGuests,
        termsInWords: termsInWords(session.terms as BookingTerms), movedFrom: session.movedFrom ? dateToDay(session.movedFrom) : null,
      }))),
    };
  },

  async buy(sessionId: string, input: Input, buyer: AgreedBuyer, inviteToken_: string | null) {
    const session = await prisma.experienceSession.findUnique({ where: { id: sessionId }, include: { ...SESSION_INCLUDE, vendor: { select: { id: true, storeName: true, storeSlug: true, userId: true, currency: true, isSuspended: true } } } });
    if (!session || session.status !== "OPEN" || session.experience.status !== "LIVE" || session.vendor.isSuspended) throw new AppError("This date isn't taking bookings.", 409, undefined, "SESSION_CLOSED");
    if (session.inviteOnly && (!inviteToken_ || readInviteToken(inviteToken_) !== session.id)) throw new AppError("This date is by invitation only.", 403, undefined, "INVITE_ONLY");
    if (session.bookBy <= new Date()) throw new AppError("Booking for this date has closed.", 409, undefined, "SESSION_CLOSED");
    const kitchen = await loadKitchen(session.vendorId);
    // The guest isn't told which of the host's papers is missing.
    if (!kitchen || blockersFor("DINING_EXPERIENCE", kitchen.eligibility).length > 0) throw new AppError("This host isn't taking bookings right now.", 409, undefined, "SELLER_CANT_TAKE_BOOKINGS");
    const seats = wholeNumber(input.seats, "Seats", 1, session.maxPerOrder);
    const guests = asList(input.guests ?? [], "Guests", seats).map((entry) => {
      const guest = asObject(entry, "Guest");
      return { name: optionalText(guest.name, "Guest name", 80), dietary: optionalText(guest.dietary, "Dietary needs", 300) };
    });
    const amount = session.priceInCents * seats;
    const commission = await resolveVendorCommission(session.vendorId, amount);
    const fee = calculatePlatformFee(amount, commission.platformFeeBps);
    const title = session.experience.product.title;
    const when = `${await longDay(session.vendorId, session.date)}, ${session.fromTime} to ${session.toTime}`;
    const attemptKey = agreedAttemptKey("tickets", session.id, `${buyer.email.toLowerCase()}:${seats}:${crypto.createHash("sha256").update(JSON.stringify(guests)).digest("hex").slice(0, 12)}:${Math.floor(Date.now() / (30 * 60_000))}`);

    let orderId = "";
    const result = await startAgreedPayment({
      vendor: session.vendor, buyer, currency: session.experience.product.currency, source: "tickets", returnPath: `/store/${session.vendor.storeSlug}/experience/${session.productId}`, attemptKey,
      lines: [{ name: `${title}: ${seats} ${seats === 1 ? "seat" : "seats"}`, description: when, amountInCents: amount }],
      place: async (tx, context) => {
        const fresh = await tx.experienceSession.findUniqueOrThrow({ where: { id: session.id } });
        if (fresh.status !== "OPEN" || fresh.bookBy <= new Date()) throw new AppError("This date isn't taking bookings.", 409, undefined, "SESSION_CLOSED");
        const left = fresh.capacity - (await seatsTaken(tx, session.id));
        if (seats > left) throw new AppError(left > 0 ? `Only ${left} ${left === 1 ? "seat is" : "seats are"} left.` : "This date is full.", 409, { seatsLeft: left }, "NOT_ENOUGH_SEATS");
        const terms = { sellerPlanId: commission.sellerPlanId, sellerPlanSlug: commission.sellerPlanSlug, commissionTierId: commission.commissionTierId, commissionBps: commission.platformFeeBps, withdrawalFeeBps: commission.withdrawalFeeBps };
        const order = await tx.order.create({
          data: {
            ...terms, checkoutId: context.checkoutId, buyerId: context.buyer.id, vendorId: session.vendorId,
            orderNumber: `Eki-${crypto.randomBytes(4).toString("hex").slice(0, 7).toUpperCase()}`, status: "PENDING",
            subtotalAmount: amount, platformFeeAmount: fee, vendorEarnings: amount - fee, totalAmount: amount, currency: session.experience.product.currency,
            guestLinkPending: context.buyer.guestLinkPending, mealMethod: "DINING_EXPERIENCE", fulfilment: "AT_EVENT",
            fulfilOn: fresh.date, fulfilFrom: fresh.fromTime, fulfilTo: fresh.toTime, sessionId: session.id,
            items: { create: [{ productId: session.productId, vendorId: session.vendorId, quantity: seats, unitAmount: session.priceInCents, totalAmount: amount, currency: session.experience.product.currency, productTitle: title, portions: 0 }] },
            payment: { create: { ...terms, amount, platformFeeAmount: fee, vendorEarningsAmount: amount - fee, currency: session.experience.product.currency, status: "PENDING", provider: "stripe" } },
          },
          select: { id: true, orderNumber: true },
        });
        const codes = new Set<string>();
        while (codes.size < seats) codes.add(ticketCode());
        // One millisecond apart, so the lists keep the order the buyer typed the names in.
        const bookedAt = Date.now();
        await tx.ticket.createMany({ data: [...codes].map((code, index) => ({ createdAt: new Date(bookedAt + index), sessionId: session.id, orderId: order.id, code, guestName: guests[index]?.name ?? null, dietary: guests[index]?.dietary ?? null })) });
        orderId = order.id;
        return [order];
      },
    });
    return { ...result, trackPath: orderId ? orderTrackPath(orderId) : null };
  },

  /** Tickets for the private order page. The address shows only once paid. */
  async ticketsFor(orderId: string) {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, status: true, totalAmount: true, sessionId: true, payment: { select: { status: true } } } });
    if (!order?.sessionId) return null;
    const session = await prisma.experienceSession.findUniqueOrThrow({ where: { id: order.sessionId }, include: SESSION_INCLUDE });
    const tickets = await prisma.ticket.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
    const paid = order.payment?.status === "SUCCEEDED" && !RELEASED.includes(order.status);
    const start = await sessionStart(session);
    const end = await sessionEnd(session);
    const now = new Date();
    return {
      experienceId: session.productId, inviteOnly: session.inviteOnly,
      title: session.experience.product.title, date: dateToDay(session.date), dateWords: await longDay(session.vendorId, session.date), fromTime: session.fromTime, toTime: session.toTime,
      start, end, sessionStatus: session.status, cancelReason: session.cancelReason, movedFrom: session.movedFrom ? dateToDay(session.movedFrom) : null,
      address: paid && session.status === "OPEN" ? session.venue.address : null, area: session.venue.area, arrivalNote: session.experience.arrivalNote, accessNotes: session.venue.accessNotes,
      tickets: paid ? tickets.map((ticket) => ({ code: ticket.code, guestName: ticket.guestName, checkedIn: ticket.checkedInAt !== null })) : [],
      paid, refundPercentNow: paid && start > now ? (session.movedFrom ? 100 : buyerRefundPercent(session.terms, start, now)) : null,
      termsInWords: termsInWords(session.terms as BookingTerms),
      canReport: paid && now >= start && now.getTime() <= end.getTime() + REPORT_HOURS * HOUR,
    };
  },

  /** The guest gives back their seats: the terms apply, or everything back after the date moved. */
  async cancelTickets(orderId: string) {
    const view = await this.ticketsFor(orderId);
    if (!view?.paid || view.refundPercentNow === null) throw new AppError("These tickets can't be cancelled now.", 409, undefined, "TICKETS_CLOSED");
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { totalAmount: true, buyerId: true, vendorId: true, orderNumber: true } });
    const refund = Math.round((order.totalAmount * view.refundPercentNow) / 100);
    const outcome = await refundBookingOrder(orderId, refund, order.buyerId, `tickets_cancelled:${view.refundPercentNow}`);
    if (outcome === "FAILED") throw new AppError("The refund didn't go through. Eki has been told and will sort it out.", 502, undefined, "REFUND_FAILED");
    if (outcome === "KEPT") await prisma.order.updateMany({ where: { id: orderId }, data: { status: "CANCELLED" } }).catch(() => undefined);
    if (order.vendorId) await tellCook(order.vendorId, { title: "A guest cancelled", body: `${view.title} on ${view.dateWords}: order ${order.orderNumber} gave back their seats.` });
    return { refundInCents: refund, percent: view.refundPercentNow };
  },

  async reportTickets(orderId: string, input: Input) {
    const view = await this.ticketsFor(orderId);
    if (!view?.canReport) throw new AppError("You can report a problem from the start of the event until a day after.", 409, undefined, "TOO_EARLY");
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { buyerId: true, vendorId: true, fulfilOn: true, items: { select: { productId: true } } } });
    const about = oneOf(input.about, "problem", ["NOT_AS_AGREED", "FOOD_SAFETY", "PERSONAL_SAFETY"] as const);
    const description = requiredText(input.description, "What happened", 2000);
    if (description.length < 5) throw new AppError("Tell us a little more about what happened", 400);
    await prisma.order.updateMany({ where: { id: orderId, status: "DELIVERED" }, data: { earningsDueAt: null } });
    if (about === "NOT_AS_AGREED") {
      await disputeService.openDispute(order.buyerId, orderId, description, { type: "QUALITY", claim: description });
    } else {
      await prisma.foodIncident.create({ data: { vendorId: order.vendorId!, reportedBy: "BUYER", reporterId: order.buyerId, orderId, productId: order.items[0]?.productId ?? null, date: order.fulfilOn ?? new Date(), kind: about === "PERSONAL_SAFETY" ? "PERSONAL_SAFETY" : "OTHER", description } });
      await tellAdmins(about === "PERSONAL_SAFETY" ? "Safety concern at an event" : "Food safety report at an event", `${view.title} on ${view.dateWords}. Open Home Cook, Food safety.`, { orderId });
    }
    return { reported: true };
  },

  // ---------- Admin ----------

  async adminVenues(status: unknown) {
    const filter = typeof status === "string" && status ? oneOf(status, "status", ["SUBMITTED", "APPROVED", "CHANGES_NEEDED", "DECLINED", "NOT_STARTED"] as const) : "SUBMITTED";
    const rows = await prisma.diningVenue.findMany({ where: { status: filter }, include: { vendor: { select: { storeName: true } } }, orderBy: { submittedAt: "asc" }, take: 100 });
    return { items: await Promise.all(rows.map(async (row) => ({ ...venueView(row), storeName: row.vendor.storeName, vendorId: row.vendorId, documentUrl: row.evidenceKey ? await generatePresignedRead(row.evidenceKey) : null }))) };
  },

  /** Event dates from yesterday on, so the team can step in before or on the night. */
  async adminSessions() {
    const rows = await prisma.experienceSession.findMany({
      where: { date: { gte: new Date(Date.now() - 864e5) }, status: { in: ["OPEN", "CANCELLED"] } },
      include: { ...SESSION_INCLUDE, vendor: { select: { storeName: true } } }, orderBy: [{ date: "asc" }, { fromTime: "asc" }], take: 200,
    });
    return { items: await Promise.all(rows.map(async (row) => ({ ...(await sessionView(row)), storeName: row.vendor.storeName, vendorId: row.vendorId }))) };
  },

  async adminCancelSession(id: string, reason: string, adminId: string, request: Parameters<typeof recordAudit>[0]["request"]) {
    await this.cancelSession({ userId: adminId, isAdmin: true }, id, reason);
    await recordAudit({ actorId: adminId, action: "EVENT_DATE_CANCELLED", entityType: "ExperienceSession", entityId: id, reason: reason.slice(0, 300), request, failClosed: true });
    return this.adminSessions();
  },

  async reviewVenue(id: string, input: Input, adminId: string, request: Parameters<typeof recordAudit>[0]["request"]) {
    const decision = oneOf(input.decision, "decision", ["APPROVED", "CHANGES_NEEDED", "DECLINED"] as const);
    const note = optionalText(input.note, "Note to the host", 1000);
    if (decision !== "APPROVED" && !note) throw new AppError("Tell the host what to change", 400);
    const venue = await prisma.diningVenue.findUnique({ where: { id } });
    if (!venue) throw new AppError("Venue not found", 404);
    const expiresOn = decision === "APPROVED" && input.expiresOn ? dayToDate(dayText(input.expiresOn, "Check valid until")) : null;
    await prisma.diningVenue.update({ where: { id }, data: { status: decision, sellerNote: note, reviewedAt: new Date(), reviewedById: adminId, expiryNotice: null, expiresOn } });
    await recordAudit({ actorId: adminId, action: `VENUE_${decision}`, entityType: "DiningVenue", entityId: id, reason: note?.slice(0, 300), request, failClosed: true });
    await tellCook(venue.vendorId, {
      title: decision === "APPROVED" ? "Your venue is approved" : decision === "CHANGES_NEEDED" ? "Your venue needs a change" : "Your venue wasn't approved",
      body: decision === "APPROVED" ? `${venue.name} is ready. You can open dates there now.` : note ?? "",
    });
    return this.adminVenues("SUBMITTED");
  },

  // ---------- Daily job ----------

  /** At booking close, too few guests means everyone gets their money back. */
  async decideSessions(where: { vendorId?: string } = {}, now = new Date()) {
    const due = await prisma.experienceSession.findMany({ where: { ...where, status: "OPEN", goAheadAt: null, bookBy: { lte: now } }, include: SESSION_INCLUDE, take: 200 });
    for (const session of due) {
      try {
        const paid = await paidSeats(session.id);
        if (paid >= session.minGuests) {
          const claimed = await prisma.experienceSession.updateMany({ where: { id: session.id, goAheadAt: null }, data: { goAheadAt: now } });
          if (claimed.count === 1) await tellCook(session.vendorId, { title: "Your event is going ahead", body: `${paid} ${paid === 1 ? "guest has" : "guests have"} booked ${session.experience.product.title} on ${await longDay(session.vendorId, session.date)}.`, dedupeKey: `session-go:${session.id}` });
          continue;
        }
        const reason = `Fewer than ${session.minGuests} guests booked, so this date won't go ahead.`;
        await this.cancelSession({ userId: (await prisma.vendor.findUniqueOrThrow({ where: { id: session.vendorId }, select: { userId: true } })).userId, vendorId: session.vendorId }, session.id, reason);
      } catch (error) {
        logger.error("Couldn't decide an event date", { sessionId: session.id, errorMessage: error instanceof Error ? error.message : String(error) });
      }
    }
  },

  /** After the event, the order is done; the host is paid a day later unless a guest reports a problem. */
  async finishSessions(now = new Date()) {
    const sessions = await prisma.experienceSession.findMany({ where: { status: "OPEN", date: { lte: now } }, select: { id: true, vendorId: true, date: true, toTime: true }, take: 300 });
    let finished = 0;
    for (const session of sessions) {
      const end = await sessionEnd(session);
      if (end > now) continue;
      const done = await prisma.order.updateMany({ where: { sessionId: session.id, status: { in: AWAITING_HANDOVER }, payment: { status: "SUCCEEDED" } }, data: { status: "DELIVERED", deliveredAt: end, earningsDueAt: new Date(end.getTime() + REPORT_HOURS * HOUR) } });
      finished += done.count;
    }
    return { finished };
  },

  async sweep(now = new Date()) {
    await this.decideSessions({}, now);
    return this.finishSessions(now);
  },
};
