/** Group collection points (handbook 5a, F03 and F04): one place away from the kitchen where a cooking day's orders are handed over. */
import type { CollectionPoint, CookingDay, Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { retryLostRace } from "../../lib/lost-race";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { LINK_IN_TEXT } from "../growth/link-in-text";
import { tellBuyer, tellCook } from "./buyer-messages";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { clockText, dayText, oneOf, optionalText, optionalWholeNumber, requiredText, wholeNumber, type Input } from "./input";
import { clockAt, dateToDay, left, momentOf } from "./kitchen-calendar";
import { kitchenChangesService } from "./kitchen-changes.service";
import { RELEASED } from "./kitchen-use";
import { AWAITING_HANDOVER } from "./meal-handover";

type Client = Prisma.TransactionClient | typeof prisma;

/** Kept apart from the reasons a cook can pick, like the cooking day's own minimum. */
export const NOT_ENOUGH_AT_POINT = "NOT_ENOUGH_AT_POINT";
const MOST_POINTS = 10;

export const pointUrl = (slug: string, pointId: string): string => `${env.frontendUrl}/store/${encodeURIComponent(slug)}/collect/${encodeURIComponent(pointId)}`;

/** Both the point and its cooking day still take orders. */
export const isPointOpen = (point: Pick<CollectionPoint, "status" | "orderBy">, day: Pick<CookingDay, "status" | "orderBy">, now = new Date()): boolean =>
  point.status === "OPEN" && point.orderBy > now && day.status === "OPEN" && day.orderBy > now;

/** Orders holding a place, including ones still being paid. */
export async function pointUse(client: Client, pointIds: string[]): Promise<Map<string, number>> {
  if (pointIds.length === 0) return new Map();
  const rows = await client.order.groupBy({ by: ["collectionPointId"], where: { collectionPointId: { in: pointIds }, status: { notIn: RELEASED } }, _count: { _all: true } });
  return new Map(rows.map((row) => [row.collectionPointId ?? "", row._count._all]));
}
async function paidAt(pointIds: string[]): Promise<Map<string, number>> {
  const rows = await prisma.order.groupBy({ by: ["collectionPointId"], where: { collectionPointId: { in: pointIds }, status: { notIn: [...RELEASED, "PENDING"] } }, _count: { _all: true } });
  return new Map(rows.map((row) => [row.collectionPointId ?? "", row._count._all]));
}

export interface PublicPoint { id: string; name: string; area: string | null; from: string; to: string; orderBy: Date; feeInCents: number; minOrders: number | null; orders: number; left: number | null }

/** What buyers may see before paying: never the address, the instructions or the host. */
export async function publicPoints(days: CookingDay[], timeZone: string, now = new Date()): Promise<Map<string, PublicPoint[]>> {
  const found = new Map<string, PublicPoint[]>();
  if (days.length === 0) return found;
  const points = await prisma.collectionPoint.findMany({ where: { cookingDayId: { in: days.map((day) => day.id) }, status: "OPEN", orderBy: { gt: now } }, orderBy: [{ fromTime: "asc" }, { createdAt: "asc" }] });
  if (points.length === 0) return found;
  const ids = points.map((point) => point.id);
  const [use, paid] = await Promise.all([pointUse(prisma, ids), paidAt(ids)]);
  for (const point of points) {
    const day = days.find((entry) => entry.id === point.cookingDayId);
    const room = left(point.maxOrders, use.get(point.id));
    if (!day || !isPointOpen(point, day, now) || room === 0 || momentOf(dateToDay(day.date), point.fromTime, timeZone) <= now) continue;
    const shown: PublicPoint = { id: point.id, name: point.name, area: point.area, from: point.fromTime, to: point.toTime, orderBy: point.orderBy, feeInCents: point.feeInCents, minOrders: point.minOrders, orders: paid.get(point.id) ?? 0, left: room };
    found.set(day.id, [...(found.get(day.id) ?? []), shown]);
  }
  return found;
}

type PointRow = CollectionPoint & { cookingDay: CookingDay };

async function own(vendorId: string, id: string): Promise<PointRow> {
  const row = await prisma.collectionPoint.findFirst({ where: { id, vendorId }, include: { cookingDay: true } });
  if (!row) throw new AppError("Collection point not found", 404);
  return row;
}

async function views(rows: PointRow[], slug: string, timeZone: string) {
  const ids = rows.map((row) => row.id);
  const [use, paid] = await Promise.all([pointUse(prisma, ids), paidAt(ids)]);
  return rows.map((row) => ({
    id: row.id, cookingDayId: row.cookingDayId, cookingDayName: row.cookingDay.name, date: dateToDay(row.cookingDay.date),
    name: row.name, area: row.area, address: row.address, note: row.note, hostName: row.hostName, hostContact: row.hostContact,
    from: row.fromTime, to: row.toTime, orderByDate: localDay(row.orderBy, timeZone), orderByTime: clockAt(row.orderBy, timeZone),
    maxOrders: row.maxOrders, minOrders: row.minOrders, feeInCents: row.feeInCents, goAhead: row.goAhead,
    status: row.status === "OPEN" && row.cookingDay.status !== "DRAFT" && !isPointOpen(row, row.cookingDay) ? ("CLOSED" as const) : row.status,
    dayIsDraft: row.cookingDay.status === "DRAFT",
    /** Places held, and the ones already paid for. */
    orders: use.get(row.id) ?? 0, paidOrders: paid.get(row.id) ?? 0,
    shareUrl: pointUrl(slug, row.id),
  }));
}

export const collectionPointsService = {
  /** The points of one cooking day, and past places to pick from so nobody types an address twice. */
  async forDay(userId: string, cookingDayId: unknown) {
    const { vendor, profile } = await requireKitchen(userId);
    const day = await prisma.cookingDay.findFirst({ where: { id: String(cookingDayId ?? ""), vendorId: vendor.id } });
    if (!day) throw new AppError("Cooking day not found", 404);
    const [rows, earlier] = await Promise.all([
      prisma.collectionPoint.findMany({ where: { cookingDayId: day.id }, include: { cookingDay: true }, orderBy: [{ fromTime: "asc" }, { createdAt: "asc" }] }),
      prisma.collectionPoint.findMany({ where: { vendorId: vendor.id, cookingDayId: { not: day.id } }, orderBy: { createdAt: "desc" }, take: 60 }),
    ]);
    const places = new Map<string, Record<string, unknown>>();
    for (const row of earlier) {
      const key = row.address.toLowerCase();
      if (!places.has(key)) places.set(key, { name: row.name, area: row.area, address: row.address, note: row.note, hostName: row.hostName, hostContact: row.hostContact, from: row.fromTime, to: row.toTime, feeInCents: row.feeInCents, maxOrders: row.maxOrders, minOrders: row.minOrders });
    }
    return {
      currency: vendor.currency,
      day: { id: day.id, date: dateToDay(day.date), name: day.name, orderByDate: localDay(day.orderBy, profile.timeZone), orderByTime: clockAt(day.orderBy, profile.timeZone), status: day.status },
      points: await views(rows, vendor.storeSlug, profile.timeZone),
      places: [...places.values()].slice(0, 10),
    };
  },

  async get(userId: string, id: string) {
    const { vendor, profile } = await requireKitchen(userId);
    return (await views([await own(vendor.id, id)], vendor.storeSlug, profile.timeZone))[0];
  },

  /** F03. Buyers see it as soon as its cooking day is open. */
  async save(userId: string, id: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const existing = id ? await own(vendor.id, id) : null;
    if (existing && (existing.status === "CANCELLED" || existing.decidedAt)) throw new AppError("This collection point is finished, so it can't change now.", 409, undefined, "POINT_FINISHED");
    const day = existing?.cookingDay ?? (await prisma.cookingDay.findFirst({ where: { id: requiredText(input.cookingDayId, "Cooking day", 60), vendorId: vendor.id } }));
    if (!day) throw new AppError("Cooking day not found", 404);
    if (day.status === "CANCELLED") throw new AppError("This cooking day was cancelled", 409);

    const name = requiredText(input.name, "Place name", 80);
    const area = optionalText(input.area, "Area", 80);
    // Shown on Eki's own pages, so it can't send buyers anywhere else.
    if ([name, area ?? ""].some((text) => LINK_IN_TEXT.test(text))) throw new AppError("Take the web link out of the place name and area.", 400);
    const fromTime = clockText(input.from, "Start time");
    const toTime = clockText(input.to, "End time");
    if (toTime <= fromTime) throw new AppError("The end time must be after the start time", 400);
    const orderBy = momentOf(dayText(input.orderByDate, "Order deadline"), clockText(input.orderByTime, "Order deadline"), profile.timeZone);
    if (orderBy > day.orderBy) throw new AppError("The deadline here can't be later than the cooking day's own deadline.", 400, undefined, "AFTER_DAY_DEADLINE");
    if (orderBy >= momentOf(dateToDay(day.date), fromTime, profile.timeZone)) throw new AppError("The order deadline must be before collection starts", 400);
    const maxOrders = optionalWholeNumber(input.maxOrders, "Most orders", 1, 1000);
    const minOrders = optionalWholeNumber(input.minOrders, "Fewest orders", 2, 1000);
    if (minOrders !== null && maxOrders !== null && minOrders > maxOrders) throw new AppError("The fewest orders can't be more than the most orders", 400);
    if (input.permission !== true) throw new AppError("Confirm that you have permission to hand out food here.", 400, undefined, "PERMISSION_NEEDED");
    const data = {
      name, area, fromTime, toTime, orderBy, maxOrders, minOrders,
      address: requiredText(input.address, "Address", 300),
      note: optionalText(input.note, "Collection instructions", 500),
      hostName: requiredText(input.hostName, "Who gave permission", 100),
      hostContact: optionalText(input.hostContact, "Their phone or email", 120),
      feeInCents: wholeNumber(input.feeInCents ?? 0, "Fee", 0, 1_000_000),
    };

    const saved = await retryLostRace(() => prisma.$transaction(async (tx) => {
      if (!existing) {
        if ((await tx.collectionPoint.count({ where: { cookingDayId: day.id, status: { not: "CANCELLED" } } })) >= MOST_POINTS) throw new AppError(`A cooking day can have up to ${MOST_POINTS} collection points`, 409);
        return tx.collectionPoint.create({ data: { ...data, vendorId: vendor.id, cookingDayId: day.id } });
      }
      const held = (await pointUse(tx, [existing.id])).get(existing.id) ?? 0;
      if (held > 0) {
        // People paid for this place, time and promise. The fee may change, because each order keeps its own.
        const same = existing.name === data.name && existing.address === data.address && existing.fromTime === fromTime && existing.toTime === toTime && existing.minOrders === minOrders && existing.orderBy.getTime() === orderBy.getTime();
        if (!same) throw new AppError("People have ordered for this place, so its name, address, time, deadline and fewest orders can't change here.", 409, undefined, "POINT_HAS_ORDERS");
        if (maxOrders !== null && maxOrders < held) throw new AppError(`${held} orders already have a place here. Choose ${held} or more.`, 409);
      }
      return tx.collectionPoint.update({ where: { id: existing.id }, data });
    }, { isolationLevel: "Serializable" }));
    return this.get(userId, saved.id);
  },

  async setStatus(userId: string, id: string, value: unknown) {
    const { vendor } = await requireKitchen(userId);
    const point = await own(vendor.id, id);
    const status = oneOf(value, "status", ["OPEN", "CLOSED"] as const);
    if (point.status === "CANCELLED" || (status === "OPEN" && point.decidedAt)) throw new AppError("This collection point is finished, so it can't change now.", 409, undefined, "POINT_FINISHED");
    if (status === "OPEN" && point.orderBy <= new Date()) throw new AppError("The deadline here has passed. Choose a later one first.", 409);
    await prisma.collectionPoint.update({ where: { id }, data: { status } });
    return this.get(userId, id);
  },

  async remove(userId: string, id: string): Promise<void> {
    const { vendor } = await requireKitchen(userId);
    await own(vendor.id, id);
    if ((await prisma.order.count({ where: { collectionPointId: id } })) > 0) throw new AppError("People have ordered for this place. Stop new orders instead.", 409, undefined, "POINT_HAS_ORDERS");
    await prisma.collectionPoint.delete({ where: { id } });
  },
};

/**
 * Once ordering closes at a point with a minimum, it goes ahead or everyone
 * collecting there is refunded in full. The first to claim it decides it once.
 */
export async function decideCollectionPoints(where: { vendorId?: string } = {}, now = new Date()): Promise<{ wentAhead: number; cancelled: number }> {
  const due = await prisma.collectionPoint.findMany({
    where: { ...where, minOrders: { not: null }, decidedAt: null, orderBy: { lte: now }, status: { not: "CANCELLED" }, cookingDay: { status: { in: ["OPEN", "CLOSED"] } } },
    include: { cookingDay: true, vendor: { select: { userId: true } } },
    take: 200,
  });
  let wentAhead = 0;
  let cancelled = 0;
  for (const point of due) {
    try {
      const orders = await prisma.order.findMany({ where: { collectionPointId: point.id, status: { notIn: RELEASED } }, select: { id: true, status: true, payment: { select: { status: true } } } });
      const paid = orders.filter((order) => order.status !== "PENDING" && order.payment?.status === "SUCCEEDED").length;
      const goAhead = paid >= (point.minOrders ?? 0);
      const claimed = await prisma.collectionPoint.updateMany({ where: { id: point.id, decidedAt: null }, data: { decidedAt: now, goAhead, ...(goAhead ? {} : { status: "CANCELLED" as const }) } });
      if (claimed.count === 0) continue;
      const waiting = orders.filter((order) => order.status === "PENDING" || AWAITING_HANDOVER.includes(order.status));
      if (goAhead) {
        wentAhead += 1;
        await tellCook(point.vendorId, { title: `${point.name} is going ahead`, body: `${paid} orders are paid for ${point.name}.`, dedupeKey: `point-go:${point.id}` });
        await Promise.all(waiting.filter((order) => order.status !== "PENDING").map((order) => tellBuyer(order.id, { title: `Collection at ${point.name} is going ahead`, body: "Enough people ordered. See you there!", dedupeKey: `point-go:${order.id}` })));
        continue;
      }
      cancelled += 1;
      if (waiting.length > 0) {
        const change = await prisma.kitchenChange.create({
          data: {
            vendorId: point.vendorId, kind: "CANCEL", date: point.cookingDay.date, reason: NOT_ENOUGH_AT_POINT,
            message: `Not enough orders came in for ${point.name}, so there is no collection there this time.`,
            orders: { create: waiting.map((order) => ({ orderId: order.id, outcome: "REFUNDING" as const })) },
          },
        });
        await kitchenChangesService.runRefunds(change.id, point.vendor.userId);
      }
      await tellCook(point.vendorId, { title: `${point.name} didn't reach its minimum`, body: `${paid} of ${point.minOrders} orders were paid by the deadline. ${paid > 0 ? "Everyone collecting there is getting all their money back. " : ""}You don't need to do anything.`, dedupeKey: `point-off:${point.id}` });
    } catch (error) {
      logger.error("Couldn't decide a collection point with a minimum", { pointId: point.id, errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }
  return { wentAhead, cancelled };
}
