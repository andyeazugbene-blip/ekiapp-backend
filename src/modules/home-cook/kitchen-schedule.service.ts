import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, dayText, optionalText, optionalWholeNumber, requiredText, wholeNumber, type Input } from "./input";
import { addDays, dateToDay, dayLimit, dayToDate, parseWindows } from "./kitchen-calendar";
import { loadDateRules, loadSchedule, loadUse } from "./kitchen-use";

const DEFAULTS = { weekdays: [] as number[], windows: [] as unknown[], noticeHours: 48, horizonDays: 30, dailyPortions: null, collectionOn: false, collectionArea: null, collectionAddress: null, collectionNote: null, deliveryOn: false };

export const kitchenScheduleService = {
  async get(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const [schedule, areas, rules] = await Promise.all([
      loadSchedule(prisma, vendor.id),
      prisma.kitchenDeliveryArea.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "asc" } }),
      loadDateRules(prisma, vendor.id, today, addDays(today, 400)),
    ]);
    const row = schedule?.row;
    return {
      saved: Boolean(row),
      ...DEFAULTS,
      ...(row
        ? {
            weekdays: row.weekdays, windows: schedule.input.windows, noticeHours: row.noticeHours, horizonDays: row.horizonDays, dailyPortions: row.dailyPortions,
            collectionOn: row.collectionOn, collectionArea: row.collectionArea, collectionAddress: row.collectionAddress, collectionNote: row.collectionNote, deliveryOn: row.deliveryOn,
          }
        : {}),
      paused: Boolean(row?.pausedAt),
      areas: areas.map(({ id, name, postcodes, feeInCents, minOrderInCents, weekdays, orderByTime }) => ({ id, name, postcodes, feeInCents, minOrderInCents, weekdays, orderByTime })),
      dates: [...rules].map(([date, rule]) => ({ date, ...rule })).sort((a, b) => a.date.localeCompare(b.date)),
      currency: vendor.currency,
      today,
    };
  },

  /** O06: how buyers get their food, and when. */
  async save(userId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const weekdays = [...new Set(asList(input.weekdays, "Days", 7).map((entry) => wholeNumber(entry, "Day", 0, 6)))].sort();
    const windows = parseWindows(input.windows);
    const collectionOn = input.collectionOn === true;
    const deliveryOn = input.deliveryOn === true;
    const collectionArea = optionalText(input.collectionArea, "Collection area", 80);
    const collectionAddress = optionalText(input.collectionAddress, "Collection address", 300);
    const areas = asList(input.areas, "Delivery areas", 40).map((entry) => {
      const area = asObject(entry, "Delivery area");
      const postcodes = [...new Set(asList(area.postcodes, "Postcodes", 60).map((code) => requiredText(code, "Postcode", 12).toUpperCase()))];
      if (postcodes.length === 0) throw new AppError("Add at least one postcode to each delivery area", 400);
      return { vendorId: vendor.id, name: requiredText(area.name, "Area name", 60), postcodes, feeInCents: wholeNumber(area.feeInCents, "Delivery fee", 0, 10_000_000), minOrderInCents: optionalWholeNumber(area.minOrderInCents, "Smallest order", 0, 100_000_000) ?? 0, weekdays: [...new Set(asList(area.weekdays, "Delivery days", 7).map((day) => wholeNumber(day, "Day", 0, 6)))].sort(), orderByTime: area.orderByTime ? clockText(area.orderByTime, "Order-by time") : null };
    });
    if (!collectionOn && !deliveryOn) throw new AppError("Choose collection, delivery or both", 400);
    if (collectionOn && !collectionArea) throw new AppError("Add the area buyers collect from", 400);
    if (collectionOn && !collectionAddress) throw new AppError("Add the collection address. Buyers see it only after they pay.", 400);
    if (deliveryOn && areas.length === 0) throw new AppError("Add at least one delivery area", 400);
    if (profile.methods.some((method) => method === "MADE_TO_ORDER" || method === "READY_MADE")) {
      if (weekdays.length === 0) throw new AppError("Choose the days you hand food over", 400);
      if (windows.length === 0) throw new AppError("Add at least one time", 400);
    }
    const data = {
      weekdays,
      windows: windows as unknown as Prisma.InputJsonValue,
      noticeHours: wholeNumber(input.noticeHours ?? DEFAULTS.noticeHours, "Notice", 0, 720),
      horizonDays: wholeNumber(input.horizonDays ?? DEFAULTS.horizonDays, "Days ahead", 1, 180),
      dailyPortions: optionalWholeNumber(input.dailyPortions, "Daily limit", 1, 100_000),
      collectionOn,
      collectionArea,
      collectionAddress,
      collectionNote: optionalText(input.collectionNote, "Collection note", 300),
      deliveryOn,
    };
    await prisma.$transaction([
      prisma.kitchenSchedule.upsert({ where: { vendorId: vendor.id }, create: { vendorId: vendor.id, ...data }, update: data }),
      prisma.kitchenDeliveryArea.deleteMany({ where: { vendorId: vendor.id } }),
      prisma.kitchenDeliveryArea.createMany({ data: areas }),
    ]);
    return this.get(userId);
  },

  /** S05: stops new orders everywhere. Orders already placed are not touched. */
  async setPaused(userId: string, value: unknown) {
    const { vendor } = await requireKitchen(userId);
    if (typeof value !== "boolean") throw new AppError("Choose pause or resume", 400);
    const changed = await prisma.kitchenSchedule.updateMany({ where: { vendorId: vendor.id }, data: { pausedAt: value ? new Date() : null } });
    if (changed.count === 0) throw new AppError("Set up collection or delivery first", 409, undefined, "SCHEDULE_NEEDED");
    return this.get(userId);
  },

  /** A day off, or a day with its own limit. Clearing both removes the exception. */
  async setDate(userId: string, value: unknown, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const date = dayText(value, "Date");
    if (date < localDay(new Date(), profile.timeZone)) throw new AppError("Choose today or a later date", 400);
    const closed = input.closed === true;
    const dailyPortions = closed ? null : optionalWholeNumber(input.dailyPortions, "Limit for this day", 1, 100_000);
    const where = { vendorId_date: { vendorId: vendor.id, date: dayToDate(date) } };
    if (!closed && dailyPortions === null) await prisma.kitchenDateRule.deleteMany({ where: { vendorId: vendor.id, date: dayToDate(date) } });
    else await prisma.kitchenDateRule.upsert({ where, create: { vendorId: vendor.id, date: dayToDate(date), closed, dailyPortions }, update: { closed, dailyPortions } });
    return this.calendar(userId, date.slice(0, 7));
  },

  /** S05: one month with cooking days, days off, and how full each day is. */
  async calendar(userId: string, month: unknown) {
    const { vendor, profile } = await requireKitchen(userId);
    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError("Choose a month", 400);
    const from = `${month}-01`;
    const to = dateToDay(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)));
    const between = { gte: dayToDate(from), lte: dayToDate(to) };
    const [schedule, rules, use, days, orders, booked, sessions] = await Promise.all([
      loadSchedule(prisma, vendor.id),
      loadDateRules(prisma, vendor.id, from, to),
      loadUse(prisma, vendor.id, from, to),
      prisma.cookingDay.findMany({ where: { vendorId: vendor.id, date: { gte: dayToDate(from), lte: dayToDate(to) } }, select: { id: true, date: true, name: true, status: true, points: { where: { status: { not: "CANCELLED" } }, select: { name: true, fromTime: true, toTime: true }, orderBy: { fromTime: "asc" } } }, orderBy: { date: "asc" } }),
      prisma.order.groupBy({ by: ["fulfilOn"], where: { vendorId: vendor.id, fulfilOn: { gte: dayToDate(from), lte: dayToDate(to) }, status: { notIn: ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] } }, _count: { _all: true } }),
      prisma.serviceBooking.findMany({ where: { vendorId: vendor.id, status: { in: ["BOOKED", "COMPLETED"] }, date: between }, orderBy: { fromTime: "asc" }, select: { id: true, kind: true, occasion: true, date: true, fromTime: true, guests: true } }),
      prisma.experienceSession.findMany({ where: { vendorId: vendor.id, status: "OPEN", date: between }, orderBy: { fromTime: "asc" }, select: { id: true, date: true, fromTime: true, capacity: true, experience: { select: { product: { select: { title: true } } } } } }),
    ]);
    const paid = new Map(orders.map((row) => [row.fulfilOn ? dateToDay(row.fulfilOn) : "", row._count._all]));
    const dates = Array.from({ length: Number(to.slice(8)) }, (_, index) => {
      const date = addDays(from, index);
      const rule = rules.get(date);
      return {
        date,
        closed: rule?.closed ?? false,
        ownLimit: rule?.dailyPortions ?? null,
        limit: dayLimit(schedule?.input ?? null, rule),
        portions: use.get(date)?.portions ?? 0,
        orders: paid.get(date) ?? 0,
        cookingDays: days.filter((day) => dateToDay(day.date) === date).map((day) => ({ id: day.id, name: day.name, status: day.status, points: day.points.map((point) => ({ name: point.name, from: point.fromTime, to: point.toTime })) })),
        bookings: booked.filter((entry) => dateToDay(entry.date) === date).map((entry) => ({ id: entry.id, kind: entry.kind, title: entry.occasion, from: entry.fromTime, guests: entry.guests })),
        events: sessions.filter((entry) => dateToDay(entry.date) === date).map((entry) => ({ id: entry.id, title: entry.experience.product.title, from: entry.fromTime, seats: entry.capacity })),
      };
    });
    return { month, today: localDay(new Date(), profile.timeZone), paused: schedule?.input.paused ?? false, dates };
  },
};
