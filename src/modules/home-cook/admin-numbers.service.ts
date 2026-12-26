/** Admin: how kitchens get started, how each kind of selling is doing, and who is on which membership (handbook 11 Measurement, 11b, A07 and A08). */
import type { Request } from "express";
import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { notTest, notTestOf } from "../../shared/utils/test-records";
import { launchSettingsService } from "../admin/launch-settings.service";
import { notifyUserInAppAndEmail } from "../community-buy/community-buy-notices";
import { sharePlaceLabel } from "../public-stores/share-results";
import { LIVE_LISTING } from "../subscriptions/membership-rules";
import { BUYER_COUNTED_ORDER_STATUSES } from "../vendors/vendor-offer-audience.service";
import { homeCookCountry } from "./food-rules";
import { type Input, requiredText } from "./input";
import { offerText } from "../subscriptions/membership-offer-rules";

const DAY = 86_400_000;
const PAGE = 25;
const STUCK_SHOWN = 50;
/** One reminder per kitchen in this many days, whichever admin sends it. */
const REMINDER_GAP_DAYS = 3;
const REMINDER_ACTION = "KITCHEN_REMINDER_SENT";
const RANGES = [7, 30, 90, 365];

const counted = { status: { in: [...BUYER_COUNTED_ORDER_STATUSES] } } satisfies Prisma.OrderWhereInput;
const cooked = { OR: [{ mealMethod: { not: null } }, { bookingId: { not: null } }, { sessionId: { not: null } }] } satisfies Prisma.OrderWhereInput;

function sinceFor(raw: unknown): { days: number; since: Date } {
  const days = RANGES.includes(Number(raw)) ? Number(raw) : 30;
  return { days, since: new Date(Date.now() - days * DAY) };
}
const percent = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 100));
const earliest = (dates: (Date | null | undefined)[]): Date | null => dates.reduce<Date | null>((first, date) => (date && (!first || date < first) ? date : first), null);

export const STAGES = ["ACCOUNT", "OFFERING", "CHECKS", "APPROVED", "FIRST_ORDER", "SECOND_DAY"] as const;
type Stage = (typeof STAGES)[number];
const STAGE_TEXT: Record<Stage, { label: string; means: string; nudge: string }> = {
  ACCOUNT: { label: "Account", means: "Chose to sell cooked food.", nudge: "" },
  OFFERING: { label: "First offering", means: "Added a meal, a chef package or an event.", nudge: "Your kitchen is ready for its first meal. Open Eki, tap Menu and add one dish. A photo, a price and its allergens are enough to start." },
  CHECKS: { label: "Checks sent", means: "Sent the kitchen to Eki for review.", nudge: "Your menu is started. The next step is sending your kitchen checks to Eki. Open Eki and tap Finish setup to see what is left." },
  APPROVED: { label: "Approved", means: "Eki approved the kitchen.", nudge: "" },
  FIRST_ORDER: { label: "First order", means: "Got a first paid order, booking or ticket.", nudge: "Your kitchen is approved. Open a cooking day and share its link with people who already know your food. Most first orders come from a shared link." },
  SECOND_DAY: { label: "Second cooking day", means: "Published cooking days on two dates.", nudge: "Well done on your first orders. Pick the next date you will cook and share it, so your buyers can order again." },
};

type Cohort = { vendorId: string; createdAt: Date; submittedAt: Date | null; decidedAt: Date | null; status: string; vendor: { storeName: string } };

async function stagesOf(rows: Cohort[]): Promise<Map<string, Record<Stage, Date | null>>> {
  const ids = rows.map((row) => row.vendorId);
  const mine = { vendorId: { in: ids } };
  const [meals, packages, experiences, orders, days] = await Promise.all([
    prisma.product.groupBy({ by: ["vendorId"], where: { ...mine, meal: { isNot: null } }, _min: { createdAt: true } }),
    prisma.product.groupBy({ by: ["vendorId"], where: { ...mine, chefPackage: { isNot: null } }, _min: { createdAt: true } }),
    prisma.product.groupBy({ by: ["vendorId"], where: { ...mine, experience: { isNot: null } }, _min: { createdAt: true } }),
    prisma.order.groupBy({ by: ["vendorId"], where: { ...mine, ...counted, ...cooked, ...notTest() }, _min: { createdAt: true } }),
    prisma.cookingDay.findMany({ where: { ...mine, status: { in: ["OPEN", "CLOSED"] } }, select: { vendorId: true, date: true, publishedAt: true, createdAt: true }, orderBy: { date: "asc" } }),
  ]);
  const first = (list: { vendorId: string | null; _min: { createdAt: Date | null } }[]) => new Map(list.map((row) => [row.vendorId, row._min.createdAt]));
  const [mealAt, packageAt, eventAt, orderAt] = [first(meals), first(packages), first(experiences), first(orders)];
  const daysOf = new Map<string, Map<number, Date>>();
  for (const day of days) {
    const dates = daysOf.get(day.vendorId) ?? new Map<number, Date>();
    dates.set(day.date.getTime(), earliest([dates.get(day.date.getTime()), day.publishedAt ?? day.createdAt])!);
    daysOf.set(day.vendorId, dates);
  }
  return new Map(rows.map((row) => {
    const published = [...(daysOf.get(row.vendorId)?.values() ?? [])].sort((a, b) => a.getTime() - b.getTime());
    return [row.vendorId, {
      ACCOUNT: row.createdAt,
      OFFERING: earliest([mealAt.get(row.vendorId), packageAt.get(row.vendorId), eventAt.get(row.vendorId)]),
      CHECKS: row.submittedAt ?? row.decidedAt,
      APPROVED: ["APPROVED", "PAUSED"].includes(row.status) ? row.decidedAt : null,
      FIRST_ORDER: orderAt.get(row.vendorId) ?? null,
      SECOND_DAY: published[1] ?? null,
    }];
  }));
}

/** Where each kitchen stopped: the first stage it has not reached. */
const stoppedAt = (stages: Record<Stage, Date | null>): Stage | null => STAGES.find((stage) => !stages[stage]) ?? null;

const SALE_TYPES: { key: string; label: string; where: Prisma.OrderWhereInput }[] = [
  { key: "EVENTS", label: "Dining events", where: { sessionId: { not: null } } },
  { key: "CHEF", label: "Private chefs", where: { booking: { kind: "PRIVATE_CHEF" } } },
  { key: "PARTY", label: "Party orders", where: { OR: [{ booking: { kind: "PARTY_ORDER" } }, { bookingId: null, stallId: null, mealMethod: "PARTY_ORDER" }] } },
  { key: "STALLS", label: "Market stalls", where: { stallId: { not: null } } },
];
/** Older orders hold "gbp" and newer ones "GBP". They are the same money. */
function addUp(rows: { currency: string; amountMinor: number }[]): { currency: string; amountMinor: number }[] {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.currency.toUpperCase(), (totals.get(row.currency.toUpperCase()) ?? 0) + row.amountMinor);
  return [...totals].filter(([, amountMinor]) => amountMinor !== 0).map(([currency, amountMinor]) => ({ currency, amountMinor }));
}
const plainMeal = { bookingId: null, sessionId: null, stallId: null } satisfies Prisma.OrderWhereInput;

async function salesByType(since: Date) {
  const inRange = { createdAt: { gte: since }, ...counted, ...notTest() } satisfies Prisma.OrderWhereInput;
  const boxes = (await prisma.mealPlanBox.findMany({ where: { orderId: { not: null }, createdAt: { gte: new Date(since.getTime() - 14 * DAY) } }, select: { orderId: true } })).map((box) => box.orderId!);
  const types = [
    ...SALE_TYPES,
    { key: "BOXES", label: "Meal boxes", where: { ...plainMeal, id: { in: boxes } } },
    { key: "COOKING_DAYS", label: "Cooking days", where: { ...plainMeal, mealMethod: "COOKING_DAY" as const, id: { notIn: boxes } } },
    { key: "TO_ORDER", label: "Made to order and ready-made", where: { ...plainMeal, mealMethod: { in: ["MADE_TO_ORDER" as const, "READY_MADE" as const] }, id: { notIn: boxes } } },
    { key: "INGREDIENTS", label: "Ingredients bought by cooks", where: { ...plainMeal, mealMethod: null, businessBuyerId: { not: null } } },
    { key: "FOODSTUFF", label: "Foodstuffs", where: { ...plainMeal, mealMethod: null, businessBuyerId: null } },
  ];
  // Refunds made in this time, whenever the order was placed.
  const refunded = await prisma.refund.findMany({ where: { status: "COMPLETED", createdAt: { gte: since } }, select: { orderId: true, amountMinor: true, currency: true } });
  const refundedIds = [...new Set(refunded.map((refund) => refund.orderId))];
  return Promise.all(types.map(async ({ key, label, where }) => {
    const [groups, returned] = await Promise.all([
      prisma.order.groupBy({ by: ["currency"], where: { AND: [inRange, where] }, _count: { _all: true }, _sum: { totalAmount: true, platformFeeAmount: true } }),
      refundedIds.length === 0 ? [] : prisma.order.findMany({ where: { AND: [{ id: { in: refundedIds }, ...notTest() }, where] }, select: { id: true } }),
    ]);
    const ids = new Set(returned.map((order) => order.id));
    return {
      key, label, orders: groups.reduce((sum, group) => sum + group._count._all, 0),
      sales: addUp(groups.map((group) => ({ currency: group.currency, amountMinor: group._sum.totalAmount ?? 0 }))),
      fees: addUp(groups.map((group) => ({ currency: group.currency, amountMinor: group._sum.platformFeeAmount ?? 0 }))),
      refunds: addUp(refunded.filter((refund) => ids.has(refund.orderId))),
    };
  }));
}

async function placesUsed(since: Date) {
  const now = new Date();
  const [days, sessions] = await Promise.all([
    prisma.cookingDay.findMany({ where: { date: { gte: since, lt: now }, status: { in: ["OPEN", "CLOSED"] }, maxPortions: { not: null }, vendor: notTest() }, select: { id: true, maxPortions: true } }),
    prisma.experienceSession.findMany({ where: { date: { gte: since, lt: now }, status: "OPEN", experience: { product: { vendor: notTest() } } }, select: { id: true, capacity: true } }),
  ]);
  const [portions, seats] = await Promise.all([
    prisma.orderItem.aggregate({ where: { order: { ...counted, cookingDayId: { in: days.map((day) => day.id) } } }, _sum: { portions: true } }),
    prisma.ticket.count({ where: { sessionId: { in: sessions.map((session) => session.id) }, order: counted } }),
  ]);
  const room = days.reduce((sum, day) => sum + (day.maxPortions ?? 0), 0);
  const chairs = sessions.reduce((sum, session) => sum + session.capacity, 0);
  return {
    portions: { used: portions._sum.portions ?? 0, of: room, percent: percent(portions._sum.portions ?? 0, room) },
    seats: { used: seats, of: chairs, percent: percent(seats, chairs) },
  };
}

export const adminNumbersService = {
  async activation(rawDays: unknown, rawCountry?: unknown) {
    const { days, since } = sinceFor(rawDays);
    const inUse = await prisma.homeCookProfile.groupBy({ by: ["countryCode"], where: { vendor: notTest() } });
    const countries = inUse.map((row) => ({ code: row.countryCode, name: homeCookCountry(row.countryCode)?.name ?? row.countryCode })).sort((a, b) => a.name.localeCompare(b.name));
    const country = countries.find((entry) => entry.code === rawCountry)?.code ?? null;
    const there = country ? { homeCookProfile: { countryCode: country } } : {};
    const rows = await prisma.vendorSellingCategory.findMany({
      where: { category: "HOME_COOK", createdAt: { gte: since }, vendor: { closedAt: null, ...there, ...notTest() } },
      select: { vendorId: true, createdAt: true, submittedAt: true, decidedAt: true, status: true, vendor: { select: { storeName: true, isSuspended: true } } }, orderBy: { createdAt: "asc" },
    });
    const stages = await stagesOf(rows);
    const reminders = await prisma.auditLog.groupBy({ by: ["entityId"], where: { action: REMINDER_ACTION, entityId: { in: rows.map((row) => row.vendorId) } }, _max: { createdAt: true } });
    const reminded = new Map(reminders.map((row) => [row.entityId, row._max.createdAt]));
    const steps = STAGES.map((stage) => {
      const reached = rows.filter((row) => stages.get(row.vendorId)![stage]).length;
      const waiting = rows.filter((row) => stoppedAt(stages.get(row.vendorId)!) === stage && !row.vendor.isSuspended);
      return {
        key: stage, label: STAGE_TEXT[stage].label, means: STAGE_TEXT[stage].means, reached, ofAll: percent(reached, rows.length),
        nudge: STAGE_TEXT[stage].nudge || null, waitingCount: waiting.length,
        waiting: waiting.slice(0, STUCK_SHOWN).map((row) => ({ vendorId: row.vendorId, storeName: row.vendor.storeName, startedAt: row.createdAt, days: Math.floor((Date.now() - row.createdAt.getTime()) / DAY), remindedAt: reminded.get(row.vendorId) ?? null })),
      };
    });

    // Handbook 11 Measurement: free selling at day 60, and still paying at day 90. Always over every kitchen old enough, not only this range.
    const old = await prisma.vendorSellingCategory.findMany({ where: { category: "HOME_COOK", createdAt: { lte: new Date(Date.now() - 60 * DAY) }, vendor: { ...there, ...notTest() } }, select: { vendorId: true, createdAt: true } });
    const later = await prisma.order.groupBy({ by: ["vendorId"], where: { vendorId: { in: old.map((row) => row.vendorId) }, ...counted, ...cooked, ...notTest() }, _max: { createdAt: true } });
    const lastOrder = new Map(later.map((row) => [row.vendorId, row._max.createdAt]));
    const day90 = old.filter((row) => row.createdAt.getTime() <= Date.now() - 90 * DAY).map((row) => row.vendorId);
    const paying = await prisma.vendorSubscription.count({ where: { vendorId: { in: day90 }, status: "ACTIVE", sellerPlan: { monthlyPriceCents: { gt: 0 } } } });
    const selling = old.filter((row) => (lastOrder.get(row.vendorId)?.getTime() ?? 0) >= row.createdAt.getTime() + 60 * DAY).length;
    return { days, country, countries, total: rows.length, steps, day60: { of: old.length, selling }, day90: { of: day90.length, paying } };
  },

  async remind(vendorId: string, input: Input, adminId: string, request: Request) {
    const message = requiredText(input.message, "Message", 600);
    const row = await prisma.vendorSellingCategory.findFirst({ where: { vendorId, category: "HOME_COOK" }, select: { vendor: { select: { userId: true, isSuspended: true, closedAt: true } } } });
    if (!row) throw new AppError("Kitchen not found", 404);
    if (row.vendor.isSuspended || row.vendor.closedAt) throw new AppError("This kitchen is suspended or closed, so it can't be reminded.", 409);
    const recent = await prisma.auditLog.count({ where: { action: REMINDER_ACTION, entityId: vendorId, createdAt: { gt: new Date(Date.now() - REMINDER_GAP_DAYS * DAY) } } });
    if (recent > 0) throw new AppError(`This kitchen already got a reminder in the last ${REMINDER_GAP_DAYS} days.`, 409, undefined, "REMINDED_RECENTLY");
    await recordAudit({ actorId: adminId, action: REMINDER_ACTION, entityType: "Vendor", entityId: vendorId, reason: message.slice(0, 300), request, failClosed: true });
    await notifyUserInAppAndEmail({ userId: row.vendor.userId, title: "Need a hand with your kitchen?", body: message, event: "home_cook_setup_reminder", data: { type: "home_cook", screen: "setup" } });
    return { sent: true };
  },

  async sales(rawDays: unknown) {
    const { days, since } = sinceFor(rawDays);
    const inRange = { gte: since };
    const [types, places, buyers, web, webPaid, shares, follows, permissions, stopped, asked, told, plans, campaigns, opened] = await Promise.all([
      salesByType(since), placesUsed(since),
      prisma.order.groupBy({ by: ["buyerId"], where: { createdAt: inRange, ...counted, ...notTest() }, _count: { _all: true } }),
      prisma.checkout.count({ where: { createdAt: inRange, attemptKey: { not: null }, orders: { some: notTest() } } }),
      prisma.checkout.count({ where: { createdAt: inRange, attemptKey: { not: null }, orders: { some: { ...counted, ...notTest() } } } }),
      prisma.shareVisitCount.groupBy({ by: ["place"], where: { day: inRange }, _sum: { visits: true } }),
      prisma.vendorFollow.groupBy({ by: ["source"], where: { createdAt: inRange, vendor: notTest() }, _count: { _all: true } }),
      prisma.sellerPermission.groupBy({ by: ["source"], where: { grantedAt: inRange }, _count: { _all: true } }),
      prisma.sellerPermission.count({ where: { withdrawnAt: inRange } }),
      prisma.demandAlert.groupBy({ by: ["kind"], where: { createdAt: inRange }, _count: { _all: true } }),
      prisma.demandAlert.findMany({ where: { sentAt: inRange, userId: { not: null } }, select: { kind: true, vendorId: true, userId: true, sentAt: true }, take: 5000 }),
      prisma.mealPlan.groupBy({ by: ["status"], where: { status: { in: ["ACTIVE", "PAUSED"] } }, _count: { _all: true } }),
      prisma.sellerCampaignRecipient.groupBy({ by: ["channel"], where: { status: "SENT", sentAt: inRange }, _count: { _all: true } }),
      prisma.sellerCampaignRecipient.count({ where: { openedAt: inRange } }),
    ]);
    const orders = told.length === 0 ? [] : await prisma.order.findMany({ where: { createdAt: inRange, ...counted, buyerId: { in: [...new Set(told.map((row) => row.userId!))] }, vendorId: { in: [...new Set(told.map((row) => row.vendorId))] } }, select: { buyerId: true, vendorId: true, createdAt: true } });
    const bought = (kind: string) => told.filter((row) => row.kind === kind && orders.some((order) => order.buyerId === row.userId && order.vendorId === row.vendorId && order.createdAt > row.sentAt!)).length;
    const demand = (kind: string) => ({ joined: asked.find((row) => row.kind === kind)?._count._all ?? 0, told: told.filter((row) => row.kind === kind).length, bought: bought(kind) });
    const repeat = buyers.filter((buyer) => buyer._count._all > 1).length;
    return {
      days, types, places,
      buyers: { total: buyers.length, repeat, percent: percent(repeat, buyers.length) },
      web: { started: web, paid: webPaid, percent: percent(webPaid, web) },
      shares: shares.map((row) => ({ place: sharePlaceLabel(row.place), visits: row._sum.visits ?? 0 })).sort((a, b) => b.visits - a.visits),
      follows: follows.map((row) => ({ source: row.source, count: row._count._all })),
      permissions: { given: permissions.map((row) => ({ source: row.source, count: row._count._all })), stopped },
      demand: { waitlists: demand("WAITLIST"), polls: demand("POLL") },
      plans: { active: plans.find((row) => row.status === "ACTIVE")?._count._all ?? 0, paused: plans.find((row) => row.status === "PAUSED")?._count._all ?? 0 },
      campaigns: { app: campaigns.filter((row) => row.channel !== "EMAIL").reduce((sum, row) => sum + row._count._all, 0), email: campaigns.find((row) => row.channel === "EMAIL")?._count._all ?? 0, opened },
    };
  },

  async memberships(query: Input) {
    const now = new Date();
    const [subs, trials, rewards, credits, limit, sent, open] = await Promise.all([
      prisma.vendorSubscription.findMany({ where: { OR: [{ sellerPlan: { monthlyPriceCents: { gt: 0 } } }, { stripeSubscriptionId: { not: null } }, { cancelledAt: { not: null } }] }, select: { vendorId: true, status: true, trialEndsAt: true, currentPeriodEnd: true, cancelledAt: true, sellerPlan: { select: { name: true, monthlyPriceCents: true } } } }),
      prisma.membershipTrial.findMany({ select: { vendorId: true, endsAt: true, endedAt: true } }),
      prisma.cookInviteReward.findMany({ where: { status: { in: ["ADDED", "CREDITED"] } }, select: { vendorId: true } }),
      prisma.vendorReferralCredit.findMany({ where: { status: "RELEASED" }, select: { referrerId: true } }),
      launchSettingsService.get("CAMPAIGNS_PER_30_DAYS"),
      prisma.sellerCampaign.groupBy({ by: ["vendorId"], where: { OR: [{ status: "SCHEDULED" }, { startedAt: { gte: new Date(now.getTime() - 30 * DAY) }, status: { in: ["SENDING", "SENT", "CANCELLED"] } }] }, _count: { _all: true } }),
      prisma.membershipOffer.findMany({ where: { OR: [{ status: "UNSURE" }, { status: "PENDING", claimBy: { gt: now } }, { status: "ACTIVE", OR: [{ endsAt: null }, { endsAt: { gt: now } }] }] }, orderBy: { createdAt: "asc" }, select: { vendorId: true, kind: true, value: true, months: true, currency: true, status: true, claimBy: true, endsAt: true } }),
    ]);
    type State = "ACTIVE" | "PAST_DUE" | "TRIAL" | "CANCELLED" | "ENDED";
    const rank: State[] = ["ACTIVE", "PAST_DUE", "TRIAL", "CANCELLED", "ENDED"];
    const members = new Map<string, { state: State; plan: string; until: Date | null }>();
    const put = (vendorId: string, state: State, plan: string, until: Date | null) => {
      const known = members.get(vendorId);
      if (!known || rank.indexOf(state) < rank.indexOf(known.state)) members.set(vendorId, { state, plan, until });
    };
    for (const sub of subs) {
      const plan = sub.sellerPlan?.name ?? "Free";
      if (sub.status === "ACTIVE" && sub.trialEndsAt && sub.trialEndsAt > now) put(sub.vendorId, "TRIAL", plan, sub.trialEndsAt);
      else if (sub.status === "ACTIVE" && (sub.sellerPlan?.monthlyPriceCents ?? 0) > 0) put(sub.vendorId, "ACTIVE", plan, sub.currentPeriodEnd);
      else if (sub.status === "PAST_DUE") put(sub.vendorId, "PAST_DUE", plan, sub.currentPeriodEnd);
      else if (sub.status === "CANCELLED" || sub.status === "EXPIRED") put(sub.vendorId, "CANCELLED", plan, sub.cancelledAt ?? sub.currentPeriodEnd);
    }
    for (const trial of trials) put(trial.vendorId, !trial.endedAt && trial.endsAt > now ? "TRIAL" : "ENDED", "Free trial", trial.endsAt);
    const months = new Map<string, number>();
    for (const id of [...rewards.map((row) => row.vendorId), ...credits.map((row) => row.referrerId)]) months.set(id, (months.get(id) ?? 0) + 1);
    const used = new Map(sent.map((row) => [row.vendorId, row._count._all]));
    const flagged = new Set([...used].filter(([, count]) => count >= limit).map(([id]) => id));

    const offers = new Map(open.map((offer) => [offer.vendorId, { text: offerText(offer), waiting: offer.status === "PENDING", unsure: offer.status === "UNSURE", until: offer.status === "PENDING" ? offer.claimBy : offer.endsAt }]));

    const all = new Set([...members.keys(), ...months.keys(), ...flagged, ...offers.keys()]);
    const search = typeof query.q === "string" ? query.q.trim().slice(0, 100) : "";
    const vendors = await prisma.vendor.findMany({ where: { id: { in: [...all] }, ...notTest(), ...(search ? { OR: [{ storeName: { contains: search, mode: "insensitive" as const } }, { user: { email: { contains: search, mode: "insensitive" as const } } }] } : {}) }, select: { id: true, storeName: true }, orderBy: { storeName: "asc" } });
    const stateOf = (id: string) => members.get(id)?.state;
    const views: Record<string, (id: string) => boolean> = {
      TRIAL: (id) => stateOf(id) === "TRIAL", ACTIVE: (id) => stateOf(id) === "ACTIVE", PAST_DUE: (id) => stateOf(id) === "PAST_DUE",
      CANCELLED: (id) => stateOf(id) === "CANCELLED" || stateOf(id) === "ENDED", OFFER: (id) => offers.has(id), PROMO: (id) => months.has(id), FAIR_USE: (id) => flagged.has(id),
    };
    const show = typeof query.show === "string" && query.show in views ? query.show : "ALL";
    const page = Math.max(1, Math.trunc(Number(query.page)) || 1);
    const picked = show === "ALL" ? vendors : vendors.filter((vendor) => views[show](vendor.id));
    const slice = picked.slice((page - 1) * PAGE, page * PAGE);
    const live = new Map((await prisma.product.groupBy({ by: ["vendorId"], where: { vendorId: { in: slice.map((vendor) => vendor.id) }, ...LIVE_LISTING }, _count: { _all: true } })).map((row) => [row.vendorId, row._count._all]));
    return {
      tiles: Object.fromEntries(Object.entries(views).map(([key, matches]) => [key, vendors.filter((vendor) => matches(vendor.id)).length])),
      show, page, total: picked.length, pageSize: PAGE, campaignLimit: limit,
      rows: slice.map((vendor) => ({ vendorId: vendor.id, storeName: vendor.storeName, state: stateOf(vendor.id) ?? "FREE", plan: members.get(vendor.id)?.plan ?? "Free", until: members.get(vendor.id)?.until ?? null, liveListings: live.get(vendor.id) ?? 0, campaigns: used.get(vendor.id) ?? 0, promoMonths: months.get(vendor.id) ?? 0, offer: offers.get(vendor.id) ?? null, overFairUse: flagged.has(vendor.id) })),
    };
  },
};

/** For the Overview: kitchens and papers waiting, open food reports, and documents about to run out. */
export async function homeCookQueues(now = new Date()) {
  const real = notTestOf("vendor");
  const soon = new Date(now.getTime() + 30 * DAY);
  const [kitchens, oldest, renewals, venues, reports, urgent, oldestReport, papers, places] = await Promise.all([
    prisma.vendorSellingCategory.count({ where: { category: "HOME_COOK", status: "IN_REVIEW", ...real } }),
    prisma.vendorSellingCategory.aggregate({ where: { category: "HOME_COOK", status: "IN_REVIEW", ...real }, _min: { submittedAt: true } }),
    prisma.homeCookCheck.count({ where: { status: "SUBMITTED", vendor: { sellingCategories: { some: { category: "HOME_COOK", status: "APPROVED" } }, ...notTest() } } }),
    prisma.diningVenue.count({ where: { status: "SUBMITTED", ...real } }),
    prisma.foodIncident.count({ where: { status: { not: "RESOLVED" }, ...real } }),
    prisma.foodIncident.count({ where: { status: { not: "RESOLVED" }, kind: { in: ["ILLNESS", "ALLERGY"] }, ...real } }),
    prisma.foodIncident.aggregate({ where: { status: { not: "RESOLVED" }, ...real }, _min: { createdAt: true } }),
    prisma.homeCookCheck.count({ where: { status: "APPROVED", expiresOn: { lte: soon }, ...real } }),
    prisma.diningVenue.count({ where: { status: "APPROVED", expiresOn: { lte: soon }, ...real } }),
  ]);
  return { kitchens, oldestKitchen: oldest._min.submittedAt, renewals, venues, reports, urgent, oldestReport: oldestReport._min.createdAt, papers, places };
}
