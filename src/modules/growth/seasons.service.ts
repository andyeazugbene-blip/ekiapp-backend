/**
 * Handbook M08 and M16: one page for a season, over what the seller already
 * sells. It carries cooking days, foodstuffs and party orders together, with
 * one link and one share card. The page has no stock or prices of its own:
 * everything on it is read live, so it can't promise what isn't there.
 */
import type { SeasonalEvent } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { signId, readSignedId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { localDay } from "../home-cook/home-cook-eligibility";
import { asList, clockText, dayText, oneOf, requiredText, type Input } from "../home-cook/input";
import { addDays, dateToDay, dayToDate, momentOf } from "../home-cook/kitchen-calendar";
import { loadKitchen } from "../home-cook/home-cook-setup.service";
import { publicMenu } from "../home-cook/meal-basket.service";
import { loadStoreServices } from "../public-stores/booking-pages";
import { LINK_IN_TEXT } from "./link-in-text";
import { zoneOfStore } from "./new-buyer-offer.service";
import { OCCASIONS, occasionStarts } from "./occasions";

const VENDOR = { id: true, userId: true, storeName: true, storeSlug: true, country: true, currency: true, isTest: true, isSuspended: true, homeCookProfile: { select: { timeZone: true } } } as const;
const PREVIEW = "season_preview";
const MAX_LINKS = 30;
const MAX_AHEAD = 370;

const at = (value: string) => encodeURIComponent(value);
export const seasonPath = (slug: string, id: string) => `/store/${at(slug)}/season/${at(id)}`;
const momentText = (moment: Date, timeZone: string) => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(moment);
const dateText = (date: Date) => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(date);

async function seller(userId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: VENDOR });
  if (!vendor) throw new AppError("Only sellers can do this", 403);
  return vendor;
}
type Vendor = Awaited<ReturnType<typeof seller>>;

async function own(vendorId: string, id: string): Promise<SeasonalEvent> {
  const row = await prisma.seasonalEvent.findFirst({ where: { id, vendorId } });
  if (!row) throw new AppError("Seasonal page not found", 404);
  return row;
}

export type SeasonState = "DRAFT" | "OPEN" | "CLOSED";
export const seasonState = (row: Pick<SeasonalEvent, "status" | "orderBy">, now = new Date()): SeasonState => (row.status === "DRAFT" ? "DRAFT" : row.status === "PUBLISHED" && row.orderBy > now ? "OPEN" : "CLOSED");

export interface SeasonContent {
  days: { id: string; name: string | null; date: string; orderBy: string; left: number | null; meals: { id: string; title: string; image: string | null; soldOut: boolean }[] }[];
  products: { id: string; title: string; image: string | null; priceInCents: number; currency: string; inStock: boolean }[];
  party: boolean;
}

/** What is really on sale from the page right now. Closed days and hidden items drop out. */
async function contentOf(vendor: Pick<Vendor, "id">, row: Pick<SeasonalEvent, "cookingDayIds" | "productIds" | "partyOrders">, now = new Date()): Promise<SeasonContent> {
  const kitchen = row.cookingDayIds.length > 0 ? await loadKitchen(vendor.id) : null;
  const [menu, products, services] = await Promise.all([
    kitchen ? publicMenu(kitchen, now) : null,
    row.productIds.length ? prisma.product.findMany({ where: { vendorId: vendor.id, id: { in: row.productIds }, offerType: "FOODSTUFF", isActive: true, status: "PUBLISHED" }, select: { id: true, title: true, images: true, priceInCents: true, currency: true, stock: true }, orderBy: { title: "asc" } }) : [],
    row.partyOrders ? loadStoreServices(vendor.id) : null,
  ]);
  const days = (menu?.paused ? [] : menu?.cookingDays ?? []).filter((day) => row.cookingDayIds.includes(day.id)).map((day) => ({
    id: day.id, name: day.name, date: day.date, orderBy: momentText(day.orderBy, kitchen!.profile.timeZone), left: day.portionsLeft,
    meals: day.meals.flatMap((entry) => {
      const meal = menu!.meals.find((item) => item.id === entry.mealId);
      return meal ? [{ id: meal.id, title: meal.title, image: meal.images[0] ?? null, soldOut: entry.portionsLeft === 0 || day.portionsLeft === 0 }] : [];
    }),
  }));
  return {
    days,
    products: products.map((product) => ({ id: product.id, title: product.title, image: product.images[0] ?? null, priceInCents: product.priceInCents, currency: product.currency, inStock: product.stock > 0 })),
    party: Boolean(services?.party),
  };
}
export const isEmpty = (content: SeasonContent) => content.days.length === 0 && content.products.length === 0 && !content.party;

async function read(vendor: Vendor, input: Input, now: Date) {
  const timeZone = zoneOfStore(vendor);
  const today = localDay(now, timeZone);
  const title = requiredText(input.title, "Title", 60).replace(/\s+/g, " ");
  const intro = requiredText(input.intro, "Message to buyers", 400);
  if (LINK_IN_TEXT.test(`${title} ${intro}`)) throw new AppError("Leave web addresses out. Buyers order from this page.", 400, undefined, "LINK_IN_MESSAGE");
  const eventOn = dayText(input.eventOn, "The date");
  if (eventOn < today || eventOn > addDays(today, MAX_AHEAD)) throw new AppError("Choose a date in the next 12 months.", 400);
  const orderBy = momentOf(dayText(input.orderByDate, "The closing date"), clockText(input.orderByTime, "The closing time"), timeZone);
  if (orderBy <= now) throw new AppError("The closing time has already passed. Choose a later one.", 400);
  if (localDay(orderBy, timeZone) > eventOn) throw new AppError("Orders must close on or before the day itself.", 400);
  const ids = (value: unknown, label: string) => [...new Set(asList(value, label, MAX_LINKS).map(String))];
  const cookingDayIds = ids(input.cookingDayIds, "Cooking days");
  const productIds = ids(input.productIds, "Foodstuffs");
  const [days, products] = await Promise.all([
    cookingDayIds.length ? prisma.cookingDay.count({ where: { vendorId: vendor.id, id: { in: cookingDayIds } } }) : 0,
    productIds.length ? prisma.product.count({ where: { vendorId: vendor.id, id: { in: productIds }, offerType: "FOODSTUFF" } }) : 0,
  ]);
  if (days !== cookingDayIds.length || products !== productIds.length) throw new AppError("Choose your own cooking days and foodstuffs.", 400);
  return { occasion: oneOf(input.occasion, "occasion", OCCASIONS), title, intro, eventOn: dayToDate(eventOn), orderBy, cookingDayIds, productIds, partyOrders: input.partyOrders === true };
}

async function assertSomethingOnSale(vendor: Vendor, row: Pick<SeasonalEvent, "cookingDayIds" | "productIds" | "partyOrders">, now: Date) {
  if (isEmpty(await contentOf(vendor, row, now))) throw new AppError("Add at least one cooking day that is taking orders, a foodstuff on sale, or party orders.", 400, undefined, "NOTHING_ON_SALE");
}

function view(vendor: Vendor, row: SeasonalEvent, now: Date) {
  const timeZone = zoneOfStore(vendor);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(row.orderBy);
  const path = seasonPath(vendor.storeSlug, row.id);
  return {
    id: row.id, occasion: row.occasion, title: row.title, intro: row.intro, eventOn: dateToDay(row.eventOn), eventText: dateText(row.eventOn),
    orderByDate: localDay(row.orderBy, timeZone), orderByTime: parts, orderByText: momentText(row.orderBy, timeZone),
    cookingDayIds: row.cookingDayIds, productIds: row.productIds, partyOrders: row.partyOrders,
    state: seasonState(row, now),
    path: row.status === "DRAFT" ? `${path}?preview=${at(signId(PREVIEW, row.id))}` : path,
    cardPath: seasonState(row, now) === "OPEN" ? `/store/${at(vendor.storeSlug)}/card/season/${at(row.id)}` : null,
  };
}

export const seasonsService = {
  async list(userId: string, now = new Date()) {
    const vendor = await seller(userId);
    const [platformOn, rows] = await Promise.all([launchSettingsService.isOn("HOME_COOK"), prisma.seasonalEvent.findMany({ where: { vendorId: vendor.id }, orderBy: { eventOn: "desc" }, take: 50 })]);
    return { platformOn, items: rows.map((row) => view(vendor, row, now)) };
  },

  async options(userId: string, now = new Date()) {
    const vendor = await seller(userId);
    const today = localDay(now, zoneOfStore(vendor));
    const [days, products, services] = await Promise.all([
      prisma.cookingDay.findMany({ where: { vendorId: vendor.id, status: "OPEN", orderBy: { gt: now } }, select: { id: true, name: true, date: true, orderBy: true }, orderBy: { date: "asc" }, take: 60 }),
      prisma.product.findMany({ where: { vendorId: vendor.id, offerType: "FOODSTUFF", isActive: true, status: "PUBLISHED" }, select: { id: true, title: true }, orderBy: { title: "asc" }, take: 200 }),
      loadStoreServices(vendor.id),
    ]);
    return {
      today,
      lastDay: addDays(today, MAX_AHEAD),
      starts: occasionStarts(today),
      cookingDays: days.map((day) => ({ id: day.id, title: day.name ? `${day.name}, ${dateText(day.date)}` : dateText(day.date), orderBy: momentText(day.orderBy, zoneOfStore(vendor)) })),
      items: products,
      party: Boolean(services?.party),
    };
  },

  async detail(userId: string, id: string, now = new Date()) {
    const vendor = await seller(userId);
    return view(vendor, await own(vendor.id, id), now);
  },

  async save(userId: string, input: Input, id?: string, now = new Date()) {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Seasonal pages aren't switched on yet.", 409, undefined, "NOT_SWITCHED_ON");
    const vendor = await seller(userId);
    const earlier = id ? await own(vendor.id, id) : null;
    if (earlier?.status === "ENDED") throw new AppError("This page has closed. Start a new one.", 409);
    const data = await read(vendor, input, now);
    if (earlier?.status === "PUBLISHED") await assertSomethingOnSale(vendor, data, now);
    const row = earlier ? await prisma.seasonalEvent.update({ where: { id: earlier.id }, data }) : await prisma.seasonalEvent.create({ data: { ...data, vendorId: vendor.id } });
    return view(vendor, row, now);
  },

  async publish(userId: string, id: string, now = new Date()) {
    if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Seasonal pages aren't switched on yet.", 409, undefined, "NOT_SWITCHED_ON");
    const vendor = await seller(userId);
    const row = await own(vendor.id, id);
    if (row.status === "ENDED") throw new AppError("This page has closed. Start a new one.", 409);
    if (row.orderBy <= now) throw new AppError("The closing time has already passed. Choose a later one.", 400);
    await assertSomethingOnSale(vendor, row, now);
    await prisma.seasonalEvent.updateMany({ where: { id: row.id, status: "DRAFT" }, data: { status: "PUBLISHED", publishedAt: now } });
    return this.detail(userId, id, now);
  },

  /** Closes the page. Cooking days and items stay on sale in the store. */
  async end(userId: string, id: string, now = new Date()) {
    const vendor = await seller(userId);
    const row = await own(vendor.id, id);
    await prisma.seasonalEvent.updateMany({ where: { id: row.id, status: { in: ["DRAFT", "PUBLISHED"] } }, data: { status: "ENDED" } });
    return this.detail(userId, id, now);
  },

  /** The public page. A draft opens only with the seller's preview link. */
  async publicPage(slug: string, id: string, preview: unknown, now = new Date()) {
    const vendor = await prisma.vendor.findUnique({ where: { storeSlug: slug }, select: VENDOR });
    const row = vendor && !vendor.isSuspended && (await launchSettingsService.isOn("HOME_COOK")) ? await prisma.seasonalEvent.findFirst({ where: { id, vendorId: vendor.id } }) : null;
    const state = row ? seasonState(row, now) : null;
    if (!vendor || !row || !state || (state === "DRAFT" && !(typeof preview === "string" && readSignedId(PREVIEW, preview) === row.id))) throw new AppError("This page isn't available.", 404);
    const shown = state !== "CLOSED";
    return {
      storeName: vendor.storeName, storeSlug: vendor.storeSlug, isTest: vendor.isTest,
      id: row.id, title: row.title, intro: row.intro, state,
      eventText: dateText(row.eventOn), orderByText: momentText(row.orderBy, zoneOfStore(vendor)),
      content: shown ? await contentOf(vendor, row, now) : { days: [], products: [], party: false },
    };
  },

  /** For campaigns: can this page be sent to buyers right now, and what is true about it today. */
  async linkState(vendor: { id: string; storeSlug: string }, id: string, now = new Date()): Promise<{ title: string; path: string; problem: string | null; fact: string | null } | null> {
    const row = await prisma.seasonalEvent.findFirst({ where: { id, vendorId: vendor.id }, include: { vendor: { select: { country: true, homeCookProfile: { select: { timeZone: true } } } } } });
    if (!row) return null;
    const state = seasonState(row, now);
    const problem = state === "DRAFT" ? `Publish “${row.title}” first.` : state === "CLOSED" ? `“${row.title}” has closed.` : isEmpty(await contentOf(vendor, row, now)) ? `Nothing on “${row.title}” is on sale right now.` : null;
    return { title: row.title, path: seasonPath(vendor.storeSlug, row.id), problem, fact: problem ? null : `Order by ${momentText(row.orderBy, zoneOfStore(row.vendor))}.` };
  },
};
