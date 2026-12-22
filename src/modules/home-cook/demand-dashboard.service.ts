/**
 * M10 "What buyers want near you" (handbook 9a). Every number says where it
 * comes from and over how long. Interest is never shown as an order, and
 * nothing here can point at one person.
 */
import { prisma } from "../../lib/prisma";
import { BUYER_COUNTED_ORDER_STATUSES } from "../vendors/vendor-offer-audience.service";
import { cleanTerm, demandSearches, MIN_SEARCHERS } from "./demand-searches";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen } from "./home-cook-setup.service";
import { addDays, dateToDay, weekdayOf } from "./kitchen-calendar";

const DAY = 86_400_000;
const PERIODS = [7, 30, 90];
const ENDED_EMPTY = ["DECLINED", "EXPIRED", "CLOSED"] as const;
/** Days a buyer needs to see and order from a new cooking day. */
const LEAD_DAYS = 4;

export interface Suggestion { mealId: string; title: string; date: string; minPortions: number; why: string[] }

export async function demandDashboard(userId: string, daysInput: unknown, now = new Date()) {
  const { vendor, profile } = await requireKitchen(userId);
  const days = PERIODS.includes(Number(daysInput)) ? Number(daysInput) : 30;
  const since = new Date(now.getTime() - days * DAY);
  const paid = { vendorId: vendor.id, status: { in: BUYER_COUNTED_ORDER_STATUSES } };

  const [searches, meals, waiting, polls, lines, buyers, followers, newFollowers, requests, unpaid, cookingDays] = await Promise.all([
    demandSearches.top(profile.countryCode, vendor.city, days, now),
    prisma.meal.findMany({ where: { vendorId: vendor.id }, select: { productId: true, status: true, product: { select: { title: true } } } }),
    prisma.demandAlert.groupBy({ by: ["productId"], where: { vendorId: vendor.id, kind: "WAITLIST", status: "WAITING" }, _count: { _all: true } }),
    prisma.cookPoll.findMany({ where: { vendorId: vendor.id, createdAt: { gte: since } }, select: { options: { select: { productId: true, _count: { select: { votes: true } } } } } }),
    prisma.orderItem.findMany({ where: { order: { ...paid, createdAt: { gte: since } }, product: { meal: { isNot: null } } }, select: { productId: true, quantity: true, portions: true, orderId: true } }),
    prisma.order.groupBy({ by: ["buyerId"], where: { ...paid }, _count: { _all: true }, _max: { createdAt: true } }),
    prisma.vendorFollow.count({ where: { vendorId: vendor.id } }),
    prisma.vendorFollow.count({ where: { vendorId: vendor.id, createdAt: { gte: since } } }),
    prisma.serviceBooking.groupBy({ by: ["status"], where: { vendorId: vendor.id, createdAt: { gte: since } }, _count: { _all: true } }),
    prisma.order.findMany({ where: { vendorId: vendor.id, status: { in: ["PENDING", "FAILED"] }, createdAt: { gte: since, lt: new Date(now.getTime() - 60 * 60_000) } }, select: { buyerId: true, createdAt: true } }),
    prisma.cookingDay.findMany({ where: { vendorId: vendor.id, date: { gte: new Date(now.getTime() - 90 * DAY) }, status: { not: "DRAFT" } }, select: { date: true, orders: { where: { status: { in: BUYER_COUNTED_ORDER_STATUSES } }, select: { items: { select: { portions: true, quantity: true } } } } } }),
  ]);

  const name = new Map(meals.map((meal) => [meal.productId, meal.product.title]));
  const portionsOf = (line: { portions: number; quantity: number }) => (line.portions > 0 ? line.portions : line.quantity);
  const total = (rows: { id: string; count: number }[]) => {
    const sums = new Map<string, number>();
    for (const row of rows) if (name.has(row.id)) sums.set(row.id, (sums.get(row.id) ?? 0) + row.count);
    return [...sums].filter(([, count]) => count > 0).map(([mealId, count]) => ({ mealId, title: name.get(mealId)!, count })).sort((a, b) => b.count - a.count).slice(0, 8);
  };
  const waitlist = total(waiting.map((row) => ({ id: row.productId ?? "", count: row._count._all })));
  const votes = total(polls.flatMap((poll) => poll.options.map((option) => ({ id: option.productId, count: option._count.votes }))));
  const sold = total(lines.map((line) => ({ id: line.productId, count: portionsOf(line) })));

  // A basket counts as left behind only if that buyer didn't order from this kitchen afterwards.
  const lastPaid = new Map(buyers.map((row) => [row.buyerId, row._max.createdAt?.getTime() ?? 0]));
  const leftBaskets = new Set(unpaid.filter((row) => (lastPaid.get(row.buyerId) ?? 0) < row.createdAt.getTime()).map((row) => row.buyerId)).size;

  const titles = meals.map((meal) => cleanTerm(meal.product.title) ?? meal.product.title.toLowerCase());
  const searchItems = searches.items.map((item) => ({ ...item, onYourMenu: titles.some((title) => title.includes(item.term) || item.term.includes(title)) }));
  const requestCount = (statuses: readonly string[]) => requests.filter((row) => statuses.includes(row.status)).reduce((sum, row) => sum + row._count._all, 0);

  // ── One suggestion, from real demand only ──
  let suggestion: Suggestion | null = null;
  const count = (rows: { mealId: string; count: number }[], id: string) => rows.find((row) => row.mealId === id)?.count ?? 0;
  const searched = (id: string) => searchItems.find((item) => cleanTerm(name.get(id)!)?.includes(item.term))?.people ?? 0;
  const best = meals.filter((meal) => meal.status === "LIVE")
    .map((meal) => ({ id: meal.productId, score: count(waitlist, meal.productId) * 3 + count(votes, meal.productId) * 2 + count(sold, meal.productId) + searched(meal.productId) }))
    .filter((meal) => meal.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0];
  if (best) {
    const byWeekday = new Map<number, number>();
    const perDay: number[] = [];
    for (const day of cookingDays) {
      const portions = day.orders.reduce((sum, order) => sum + order.items.reduce((all, line) => all + portionsOf(line), 0), 0);
      if (portions === 0) continue;
      perDay.push(portions);
      const weekday = weekdayOf(dateToDay(day.date));
      byWeekday.set(weekday, (byWeekday.get(weekday) ?? 0) + portions);
    }
    const busiest = [...byWeekday].sort((a, b) => b[1] - a[1])[0];
    const weekday = busiest?.[0] ?? 6;
    const taken = new Set(cookingDays.map((day) => dateToDay(day.date)));
    let date = addDays(localDay(now, profile.timeZone), LEAD_DAYS);
    while (weekdayOf(date) !== weekday) date = addDays(date, 1);
    for (let tries = 0; taken.has(date) && tries < 8; tries += 1) date = addDays(date, 7);
    const usual = perDay.length > 0 ? perDay.reduce((sum, value) => sum + value, 0) / perDay.length : 0;
    // Half of what usually sells, or half of those waiting. Advice only: the cook sets the real minimum.
    const minPortions = Math.min(50, Math.max(3, Math.round(Math.max(usual, count(waitlist, best.id)) / 2)));
    const plural = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;
    const why = [
      count(waitlist, best.id) > 0 ? `${plural(count(waitlist, best.id), "buyer is", "buyers are")} waiting for it` : null,
      count(votes, best.id) > 0 ? `${plural(count(votes, best.id), "poll vote", "poll votes")}` : null,
      count(sold, best.id) > 0 ? `${plural(count(sold, best.id), "portion", "portions")} sold in ${days} days` : null,
      searched(best.id) > 0 ? `${searched(best.id)} people searched for it` : null,
      busiest ? `${new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`))} is your best-selling day` : null,
    ].filter((line): line is string => line !== null);
    suggestion = { mealId: best.id, title: name.get(best.id)!, date, minPortions, why };
  }

  return {
    days,
    from: since,
    to: now,
    area: searches.area === "TOWN" ? vendor.city : null,
    searches: searchItems,
    minSearchers: MIN_SEARCHERS,
    waitlist,
    votes,
    sold,
    orders: new Set(lines.map((line) => line.orderId)).size,
    buyers: { total: buyers.length, repeat: buyers.filter((row) => row._count._all >= 2).length },
    followers: { total: followers, recent: newFollowers },
    requests: { open: requestCount(["REQUESTED", "QUOTED"]), unmet: requestCount(ENDED_EMPTY) },
    leftBaskets,
    suggestion,
  };
}
