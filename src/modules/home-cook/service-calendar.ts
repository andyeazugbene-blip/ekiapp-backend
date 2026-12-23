import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { localDay } from "./home-cook-eligibility";
import { readWindows } from "./kitchen-schedule-rows";
import { dateToDay, dayLimit, dayToDate, left, momentOf } from "./kitchen-calendar";
import { loadDateRules, loadSchedule, loadUse, RELEASED } from "./kitchen-use";

type Client = Prisma.TransactionClient | typeof prisma;

const minutes = (clock: string): number => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
const clock = (total: number): string => `${String(Math.floor(Math.max(0, Math.min(total, 1439)) / 60)).padStart(2, "0")}:${String(Math.max(0, Math.min(total, 1439)) % 60).padStart(2, "0")}`;
const weekdayOf = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();

/** Bookings that hold the seller's time: paid, or with a payment page open. */
export const HOLDING_BOOKING = { status: { in: ["BOOKED", "COMPLETED"] as ("BOOKED" | "COMPLETED")[] } };

interface Busy { from: number; to: number; what: string }

/**
 * Everything already taking the seller's time on one day: chef bookings with
 * their travel and preparation either side, dining sessions and cooking days.
 */
async function busyOn(client: Client, vendorId: string, day: string, skip: { bookingId?: string; sessionId?: string; cookingDayId?: string }): Promise<{ busy: Busy[]; chefParties: number }> {
  const date = dayToDate(day);
  const [profile, bookings, pending, sessions, cookingDays] = await Promise.all([
    client.chefProfile.findUnique({ where: { vendorId } }),
    client.serviceBooking.findMany({ where: { vendorId, kind: "PRIVATE_CHEF", date, ...HOLDING_BOOKING, ...(skip.bookingId ? { id: { not: skip.bookingId } } : {}) }, include: { quotes: { where: { status: "ACCEPTED" }, orderBy: { version: "desc" }, take: 1 } } }),
    // A chef booking being paid for right now holds its time too.
    client.order.findMany({ where: { vendorId, status: "PENDING", fulfilOn: date, booking: { kind: "PRIVATE_CHEF", status: "QUOTED" }, ...(skip.bookingId ? { bookingId: { not: skip.bookingId } } : {}) }, select: { fulfilFrom: true, fulfilTo: true } }),
    client.experienceSession.findMany({ where: { vendorId, date, status: "OPEN", ...(skip.sessionId ? { id: { not: skip.sessionId } } : {}) }, select: { fromTime: true, toTime: true } }),
    client.cookingDay.findMany({ where: { vendorId, date, status: "OPEN", ...(skip.cookingDayId ? { id: { not: skip.cookingDayId } } : {}) }, select: { windows: true, name: true } }),
  ]);
  const before = profile?.bufferBeforeMinutes ?? 0;
  const after = profile?.bufferAfterMinutes ?? 0;
  const busy: Busy[] = [];
  for (const booking of bookings) {
    const quote = booking.quotes[0];
    if (quote) busy.push({ from: minutes(quote.fromTime) - before, to: minutes(quote.toTime) + after, what: "another chef booking" });
  }
  for (const order of pending) if (order.fulfilFrom && order.fulfilTo) busy.push({ from: minutes(order.fulfilFrom) - before, to: minutes(order.fulfilTo) + after, what: "a chef booking being paid for" });
  for (const session of sessions) busy.push({ from: minutes(session.fromTime), to: minutes(session.toTime), what: "a dining experience" });
  for (const day of cookingDays) for (const window of readWindows(day.windows)) busy.push({ from: minutes(window.from), to: minutes(window.to), what: day.name ? `your cooking day "${day.name}"` : "a cooking day" });
  return { busy, chefParties: bookings.length + pending.length };
}

/** Why the seller can't take this time, or null when they can. */
export async function timeClash(
  client: Client,
  vendorId: string,
  day: string,
  from: string,
  to: string,
  options: { chefBuffers?: boolean; skip?: { bookingId?: string; sessionId?: string; cookingDayId?: string } } = {},
): Promise<string | null> {
  const { busy } = await busyOn(client, vendorId, day, options.skip ?? {});
  const profile = options.chefBuffers ? await client.chefProfile.findUnique({ where: { vendorId } }) : null;
  const start = minutes(from) - (profile?.bufferBeforeMinutes ?? 0);
  const end = minutes(to) + (profile?.bufferAfterMinutes ?? 0);
  const clash = busy.find((entry) => entry.from < end && start < entry.to);
  return clash ? `This overlaps ${clash.what} from ${clock(clash.from)} to ${clock(clash.to)}, including travel and preparation time.` : null;
}

/** C03 and C04: can this chef take a party at this time? */
export async function chefCanTake(client: Client, vendorId: string, day: string, from: string, to: string, skipBookingId?: string): Promise<string | null> {
  const [profile, kitchen] = await Promise.all([
    client.chefProfile.findUnique({ where: { vendorId } }),
    client.homeCookProfile.findUnique({ where: { vendorId }, select: { timeZone: true } }),
  ]);
  if (!profile || !kitchen) return "This chef isn't taking bookings yet.";
  const today = localDay(new Date(), kitchen.timeZone);
  const earliest = new Date(`${today}T00:00:00Z`);
  earliest.setUTCDate(earliest.getUTCDate() + profile.leadDays);
  if (day < earliest.toISOString().slice(0, 10)) return `This chef needs ${profile.leadDays} days' notice.`;
  if (!profile.weekdays.includes(weekdayOf(day))) return "This chef doesn't cook for guests on this day of the week.";
  const rule = await client.kitchenDateRule.findUnique({ where: { vendorId_date: { vendorId, date: dayToDate(day) } } });
  if (rule?.closed) return "This chef isn't available on this date.";
  const { chefParties } = await busyOn(client, vendorId, day, { bookingId: skipBookingId });
  if (chefParties >= profile.maxPartiesPerDay) return "This chef is already booked on this date.";
  return timeClash(client, vendorId, day, from, to, { chefBuffers: true, skip: { bookingId: skipBookingId } });
}

/** P02: room in the kitchen for a party order's portions on its day. */
export async function kitchenRoomFor(client: Client, vendorId: string, day: string, portions: number, skipBookingId?: string): Promise<string | null> {
  const [schedule, rules, use] = await Promise.all([loadSchedule(client, vendorId), loadDateRules(client, vendorId, day, day), loadUse(client, vendorId, day, day)]);
  if (rules.get(day)?.closed) return "Your kitchen is closed on this date. Open it in your calendar first.";
  if (portions <= 0) return null;
  let used = use.get(day)?.portions ?? 0;
  if (skipBookingId) {
    const own = await client.orderItem.aggregate({ where: { order: { bookingId: skipBookingId, status: { notIn: RELEASED } } }, _sum: { portions: true } });
    used -= own._sum.portions ?? 0;
  }
  const room = left(dayLimit(schedule?.input ?? null, rules.get(day)), used);
  return room !== null && portions > room ? `You have room for ${room} more portions on this date.` : null;
}

/** When an event starts, in the seller's own time zone. */
export async function startsAt(vendorId: string, date: Date, from: string): Promise<Date> {
  const kitchen = await prisma.homeCookProfile.findUnique({ where: { vendorId }, select: { timeZone: true } });
  return momentOf(dateToDay(date), from, kitchen?.timeZone ?? "UTC");
}
