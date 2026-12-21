/**
 * Home Cook handbook, sections 7, 8 (M05) and 9: buyers waiting for a meal, and
 * polls on what to cook next.
 *
 * A waitlist entry or a poll alert is permission for one email only. It is kept
 * apart from the seller's ongoing offer permission and never turns into it.
 * Votes are interest, never reservations. Sellers see counts, never contacts.
 */
import { enqueueEmail } from "../../lib/email-queue";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { otpService } from "../auth/otp.service";
import { commsPauseService } from "../communications/comms-pause.service";
import { mealPath } from "../public-stores/menu-widgets";
import { publicOrigin, storeUrl } from "../public-stores/public-seo";
import { loadKitchen, requireKitchen } from "./home-cook-setup.service";
import { publicMenu } from "./meal-basket.service";

const WITHDRAW = "demand_alert_withdraw";
const WAITLIST_VERSION = "waitlist-v1";
const POLL_VERSION = "poll-v1";
const MAX_OPEN_POLLS = 3;
const SWEEP_LIMIT = 500;

export const waitlistWording = (storeName: string, title: string): string =>
  `Email me once when ${title} from ${storeName} is available again. Just this one email.`;
export const pollWording = (storeName: string): string =>
  `Email me once when ${storeName} cooks the winning dish. Just this one email.`;

type Target = { kind: "WAITLIST"; productId: string } | { kind: "POLL"; pollId: string };
type AlertRow = { id: string; email: string; productId: string | null };

async function assertOn(): Promise<void> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Not found", 404);
}

const cleanEmail = (value: string): string => value.trim().toLowerCase();
const scopeKey = (target: Target): string => (target.kind === "WAITLIST" ? `WAITLIST:${target.productId}` : `POLL:${target.pollId}`);

function day(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(date);
}

async function storeBySlug(slug: string) {
  const vendor = await prisma.vendor.findUnique({ where: { storeSlug: slug }, select: { id: true, userId: true, storeName: true, storeSlug: true, isTest: true, isSuspended: true } });
  if (!vendor || vendor.isSuspended) throw new AppError("Store not found", 404);
  return vendor;
}

/** What a buyer is asking to hear about, checked against the store it belongs to. */
async function resolveTarget(vendorId: string, storeName: string, target: Target): Promise<{ wording: string; version: string; productId: string | null; pollId: string | null }> {
  if (target.kind === "WAITLIST") {
    const meal = await prisma.meal.findFirst({ where: { productId: target.productId, vendorId, status: { in: ["LIVE", "PAUSED"] } }, select: { product: { select: { title: true } } } });
    if (!meal) throw new AppError("This meal isn't on the menu.", 404);
    return { wording: waitlistWording(storeName, meal.product.title), version: WAITLIST_VERSION, productId: target.productId, pollId: null };
  }
  const poll = await prisma.cookPoll.findFirst({ where: { id: target.pollId, vendorId }, select: { announcedAt: true } });
  if (!poll) throw new AppError("This poll isn't available.", 404);
  if (poll.announcedAt) throw new AppError("The winner has already been announced.", 409, undefined, "POLL_ANNOUNCED");
  return { wording: pollWording(storeName), version: POLL_VERSION, productId: null, pollId: target.pollId };
}

async function saveAlert(vendorId: string, target: Target, email: string, userId: string | null, source: "web" | "app", resolved: Awaited<ReturnType<typeof resolveTarget>>) {
  const key = scopeKey(target);
  const now = new Date();
  const row = await prisma.demandAlert.upsert({
    where: { scopeKey_email: { scopeKey: key, email } },
    create: { vendorId, kind: target.kind, scopeKey: key, productId: resolved.productId, pollId: resolved.pollId, userId, email, status: "WAITING", wording: resolved.wording, wordingVersion: resolved.version, source },
    update: { status: "WAITING", wording: resolved.wording, wordingVersion: resolved.version, source, userId: userId ?? undefined, sentAt: null, withdrawnAt: null, createdAt: now },
    select: { id: true },
  });
  return { waiting: true as const, withdrawToken: signId(WITHDRAW, row.id) };
}

function withdrawUrl(alertId: string): string {
  return `${publicOrigin()}/api/unsubscribe/alert?token=${encodeURIComponent(signId(WITHDRAW, alertId))}`;
}

/** Claims a row before sending, so two runs never send the same email. Never throws. */
async function sendOnce(row: AlertRow, store: { storeName: string }, message: { title: string; body: string; url: string; button: string }): Promise<boolean> {
  const claimed = await prisma.demandAlert.updateMany({ where: { id: row.id, status: "WAITING" }, data: { status: "SENT", sentAt: new Date() } });
  if (claimed.count === 0) return false;
  try {
    const template = emailTemplates.oneTimeAlert({ storeName: store.storeName, ...message, withdrawUrl: withdrawUrl(row.id) });
    const result = await enqueueEmail({ to: row.email, subject: template.subject, html: template.html });
    if (!result.ok) logger.warn("One-time alert email not accepted", { alertId: row.id, error: result.error });
    return result.ok;
  } catch (error) {
    logger.warn("One-time alert email failed", { alertId: row.id, error: String(error) });
    return false;
  }
}

export const demandService = {
  // ── Buyers on the web: an emailed code proves the address is theirs ──
  async requestAlertCode(slug: string, emailInput: string, target: Target): Promise<void> {
    await assertOn();
    const store = await storeBySlug(slug);
    if (store.isTest) throw new AppError("This is a demo store.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    await resolveTarget(store.id, store.storeName, target);
    if (target.kind === "WAITLIST" && (await this.availableNow(store.id, target.productId))) throw new AppError("Good news: you can order this now.", 409, undefined, "AVAILABLE_NOW");
    await otpService.sendOtp(cleanEmail(emailInput), "demand_alert");
  },

  async confirmAlert(slug: string, emailInput: string, code: string, target: Target) {
    await assertOn();
    const store = await storeBySlug(slug);
    if (store.isTest) throw new AppError("This is a demo store.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    const email = cleanEmail(emailInput);
    const resolved = await resolveTarget(store.id, store.storeName, target);
    await otpService.verifyOtp(email, code, "demand_alert");
    const account = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    return saveAlert(store.id, target, email, account?.id ?? null, "web", resolved);
  },

  async withdrawByToken(token: string): Promise<{ storeName: string } | null> {
    const id = readSignedId(WITHDRAW, token);
    if (!id) return null;
    const row = await prisma.demandAlert.findUnique({ where: { id }, select: { vendor: { select: { storeName: true } } } });
    if (!row) return null;
    await prisma.demandAlert.updateMany({ where: { id, status: "WAITING" }, data: { status: "WITHDRAWN", withdrawnAt: new Date() } });
    return { storeName: row.vendor.storeName };
  },

  // ── Signed-in buyers in the app: the account email is used ──
  async joinWaitlist(userId: string, productId: string) {
    await assertOn();
    const [user, meal] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true, isTest: true } }),
      prisma.meal.findUnique({ where: { productId }, select: { vendorId: true, vendor: { select: { storeName: true, userId: true, isTest: true, isSuspended: true } } } }),
    ]);
    if (!meal || meal.vendor.isSuspended) throw new AppError("This meal isn't on the menu.", 404);
    if (!user?.email || !user.emailVerifiedAt) throw new AppError("Confirm your email address first.", 400, undefined, "EMAIL_NOT_VERIFIED");
    if (meal.vendor.userId === userId) throw new AppError("This is your own meal.", 400);
    if (user.isTest !== meal.vendor.isTest) throw new AppError("Demo and real accounts can't be mixed.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    const target = { kind: "WAITLIST" as const, productId };
    const resolved = await resolveTarget(meal.vendorId, meal.vendor.storeName, target);
    if (await this.availableNow(meal.vendorId, productId)) throw new AppError("Good news: you can order this now.", 409, undefined, "AVAILABLE_NOW");
    const saved = await saveAlert(meal.vendorId, target, cleanEmail(user.email), userId, "app", resolved);
    return { waiting: saved.waiting };
  },

  async leaveWaitlist(userId: string, productId: string) {
    await prisma.demandAlert.updateMany({ where: { userId, scopeKey: `WAITLIST:${productId}`, status: "WAITING" }, data: { status: "WITHDRAWN", withdrawnAt: new Date() } });
    return { waiting: false };
  },

  async waitlistStatus(userId: string, productId: string) {
    const row = await prisma.demandAlert.findFirst({ where: { userId, scopeKey: `WAITLIST:${productId}`, status: "WAITING" }, select: { id: true } });
    return { waiting: !!row };
  },

  /** True when the meal can be ordered from the public menu right now. */
  async availableNow(vendorId: string, productId: string): Promise<boolean> {
    const kitchen = await loadKitchen(vendorId);
    const menu = kitchen ? await publicMenu(kitchen) : null;
    const meal = menu?.meals.find((entry) => entry.id === productId);
    return !!menu && !menu.paused && !!meal && !meal.soldOut;
  },

  /** Sends each waiting buyer one email once their meal can be ordered again. */
  async sweepVendor(vendorId: string): Promise<number> {
    if (!(await launchSettingsService.isOn("HOME_COOK")) || (await commsPauseService.isCommsPaused())) return 0;
    const rows = await prisma.demandAlert.findMany({ where: { vendorId, kind: "WAITLIST", status: "WAITING" }, select: { id: true, email: true, productId: true }, take: SWEEP_LIMIT });
    if (rows.length === 0) return 0;
    const [kitchen, vendor] = await Promise.all([loadKitchen(vendorId), prisma.vendor.findUnique({ where: { id: vendorId }, select: { storeName: true, storeSlug: true, isSuspended: true } })]);
    if (!kitchen || !vendor || vendor.isSuspended) return 0;
    const menu = await publicMenu(kitchen);
    if (!menu || menu.paused) return 0;
    let sent = 0;
    for (const row of rows) {
      const meal = menu.meals.find((entry) => entry.id === row.productId);
      if (!meal || meal.soldOut) continue;
      const ok = await sendOnce(row, vendor, {
        title: `${meal.title} is available again`,
        body: `${vendor.storeName} has ${meal.title} back on the menu. Order while it lasts.`,
        url: `${publicOrigin()}${mealPath(vendor.storeSlug, meal.id)}`,
        button: "Order now",
      });
      if (ok) sent += 1;
    }
    return sent;
  },

  async sweep(): Promise<{ vendors: number; sent: number }> {
    const vendors = await prisma.demandAlert.findMany({ where: { kind: "WAITLIST", status: "WAITING" }, distinct: ["vendorId"], select: { vendorId: true }, take: 200 });
    let sent = 0;
    for (const { vendorId } of vendors) {
      try { sent += await this.sweepVendor(vendorId); }
      catch (error) { logger.warn("Waitlist sweep failed for a store", { vendorId, error: String(error) }); }
    }
    return { vendors: vendors.length, sent };
  },

  /** Best effort after a seller publishes something. The scheduled run catches anything missed. */
  nudge(userId: string): void {
    void prisma.vendor.findUnique({ where: { userId }, select: { id: true } })
      .then((vendor) => (vendor ? this.sweepVendor(vendor.id) : 0))
      .catch((error) => logger.warn("Waitlist nudge failed", { userId, error: String(error) }));
  },

  // ── Polls ──
  async publicPoll(slug: string, pollId: string, voterKey: string | null) {
    await assertOn();
    const store = await storeBySlug(slug);
    const poll = await prisma.cookPoll.findFirst({
      where: { id: pollId, vendorId: store.id },
      include: { options: { orderBy: { position: "asc" }, include: { _count: { select: { votes: true } } } } },
    });
    if (!poll) throw new AppError("This poll isn't available.", 404);
    const products = await prisma.product.findMany({ where: { id: { in: poll.options.map((option) => option.productId) } }, select: { id: true, title: true, images: true } });
    const mine = voterKey ? await prisma.cookPollVote.findUnique({ where: { pollId_voterKey: { pollId, voterKey } }, select: { optionId: true } }) : null;
    const open = poll.status === "OPEN" && poll.closesAt > new Date();
    let cookingDay: { date: string; url: string } | null = null;
    if (poll.announcedAt && poll.cookingDayId && poll.chosenOptionId) {
      const chosen = poll.options.find((option) => option.id === poll.chosenOptionId);
      const dayRow = await prisma.cookingDay.findUnique({ where: { id: poll.cookingDayId }, select: { date: true } });
      if (chosen && dayRow) cookingDay = { date: day(dayRow.date), url: `${publicOrigin()}${mealPath(store.storeSlug, chosen.productId)}` };
    }
    return {
      id: poll.id,
      storeName: store.storeName,
      storeSlug: store.storeSlug,
      question: poll.question,
      open,
      closesAt: poll.closesAt,
      totalVotes: poll.options.reduce((sum, option) => sum + option._count.votes, 0),
      options: poll.options.map((option) => {
        const product = products.find((entry) => entry.id === option.productId);
        return { id: option.id, title: product?.title ?? "", image: product?.images[0] ?? null, votes: option._count.votes };
      }),
      myVote: mine?.optionId ?? null,
      chosenOptionId: poll.announcedAt ? poll.chosenOptionId : null,
      cookingDay,
      alertWording: pollWording(store.storeName),
    };
  },

  async vote(slug: string, pollId: string, optionId: string, voterKey: string) {
    await assertOn();
    const store = await storeBySlug(slug);
    const poll = await prisma.cookPoll.findFirst({ where: { id: pollId, vendorId: store.id }, select: { status: true, closesAt: true, options: { select: { id: true } } } });
    if (!poll) throw new AppError("This poll isn't available.", 404);
    if (poll.status !== "OPEN" || poll.closesAt <= new Date()) throw new AppError("This poll has closed.", 409, undefined, "POLL_CLOSED");
    if (!poll.options.some((option) => option.id === optionId)) throw new AppError("Choose one of the dishes.", 400);
    await prisma.cookPollVote.upsert({
      where: { pollId_voterKey: { pollId, voterKey } },
      create: { pollId, optionId, voterKey },
      update: { optionId },
    });
    return this.publicPoll(slug, pollId, voterKey);
  },

  // ── Sellers ──
  async sellerDemand(userId: string) {
    const { vendor } = await requireKitchen(userId);
    const [waiting, polls] = await Promise.all([
      prisma.demandAlert.groupBy({ by: ["productId"], where: { vendorId: vendor.id, kind: "WAITLIST", status: "WAITING" }, _count: { _all: true } }),
      prisma.cookPoll.findMany({
        where: { vendorId: vendor.id },
        orderBy: { createdAt: "desc" },
        take: 20,
        include: { options: { orderBy: { position: "asc" }, include: { _count: { select: { votes: true } } } }, _count: { select: { alerts: { where: { status: "WAITING" } } } } },
      }),
    ]);
    const ids = [...new Set([...waiting.map((row) => row.productId!), ...polls.flatMap((poll) => poll.options.map((option) => option.productId))])];
    const products = await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } });
    const title = (id: string) => products.find((product) => product.id === id)?.title ?? "Removed meal";
    const now = new Date();
    return {
      waitlist: waiting.map((row) => ({ productId: row.productId!, title: title(row.productId!), waiting: row._count._all })).sort((a, b) => b.waiting - a.waiting),
      polls: polls.map((poll) => ({
        id: poll.id,
        question: poll.question,
        open: poll.status === "OPEN" && poll.closesAt > now,
        closesAt: poll.closesAt,
        totalVotes: poll.options.reduce((sum, option) => sum + option._count.votes, 0),
        waitingForResult: poll._count.alerts,
        options: poll.options.map((option) => ({ id: option.id, productId: option.productId, title: title(option.productId), votes: option._count.votes })),
        chosenOptionId: poll.chosenOptionId,
        cookingDayId: poll.cookingDayId,
        announcedAt: poll.announcedAt,
        url: `${storeUrl(vendor.storeSlug)}/poll/${encodeURIComponent(poll.id)}`,
      })),
    };
  },

  async createPoll(userId: string, input: Record<string, unknown>) {
    await assertOn();
    const { vendor } = await requireKitchen(userId);
    const productIds = Array.isArray(input.productIds) ? [...new Set(input.productIds.filter((id): id is string => typeof id === "string"))] : [];
    if (productIds.length < 2 || productIds.length > 5) throw new AppError("Choose two to five dishes.", 400, undefined, "POLL_OPTIONS");
    const closesAt = new Date(typeof input.closesAt === "string" ? input.closesAt : "");
    const now = Date.now();
    if (Number.isNaN(closesAt.getTime()) || closesAt.getTime() < now + 3_600_000 || closesAt.getTime() > now + 30 * 86_400_000) {
      throw new AppError("Choose a closing time between one hour and 30 days from now.", 400, undefined, "POLL_DEADLINE");
    }
    const question = typeof input.question === "string" && input.question.trim() ? input.question.trim().slice(0, 120) : "What should I cook next?";
    const meals = await prisma.meal.findMany({ where: { vendorId: vendor.id, productId: { in: productIds } }, select: { productId: true } });
    if (meals.length !== productIds.length) throw new AppError("Choose dishes from your own menu.", 400, undefined, "POLL_OPTIONS");
    const openCount = await prisma.cookPoll.count({ where: { vendorId: vendor.id, status: "OPEN", closesAt: { gt: new Date() } } });
    if (openCount >= MAX_OPEN_POLLS) throw new AppError(`You can run ${MAX_OPEN_POLLS} polls at a time. Close one first.`, 409, undefined, "TOO_MANY_POLLS");
    const poll = await prisma.cookPoll.create({
      data: { vendorId: vendor.id, question, status: "OPEN", closesAt, options: { create: productIds.map((productId, position) => ({ productId, position })) } },
      select: { id: true },
    });
    return { id: poll.id, url: `${storeUrl(vendor.storeSlug)}/poll/${encodeURIComponent(poll.id)}` };
  },

  async closePoll(userId: string, pollId: string) {
    const { vendor } = await requireKitchen(userId);
    const done = await prisma.cookPoll.updateMany({ where: { id: pollId, vendorId: vendor.id }, data: { status: "CLOSED" } });
    if (done.count === 0) throw new AppError("Poll not found", 404);
    return { closed: true };
  },

  /** The seller picks the dish (not always the top vote) and an open cooking day for it; voters who asked get one email. */
  async announcePoll(userId: string, pollId: string, input: Record<string, unknown>) {
    await assertOn();
    const { vendor } = await requireKitchen(userId);
    const optionId = typeof input.optionId === "string" ? input.optionId : "";
    const cookingDayId = typeof input.cookingDayId === "string" ? input.cookingDayId : "";
    const poll = await prisma.cookPoll.findFirst({ where: { id: pollId, vendorId: vendor.id }, include: { options: true } });
    if (!poll) throw new AppError("Poll not found", 404);
    if (poll.announcedAt) throw new AppError("You've already announced this poll's dish.", 409, undefined, "POLL_ANNOUNCED");
    const option = poll.options.find((entry) => entry.id === optionId);
    if (!option) throw new AppError("Choose one of the poll's dishes.", 400);
    const dayRow = await prisma.cookingDay.findFirst({ where: { id: cookingDayId, vendorId: vendor.id, status: "OPEN", orderBy: { gt: new Date() } }, select: { id: true, date: true, meals: { select: { productId: true } } } });
    if (!dayRow) throw new AppError("Choose a cooking day that is open for orders.", 400, undefined, "COOKING_DAY_NOT_OPEN");
    if (!dayRow.meals.some((meal) => meal.productId === option.productId)) throw new AppError("That cooking day doesn't include this dish.", 400, undefined, "DISH_NOT_ON_DAY");
    const claimed = await prisma.cookPoll.updateMany({ where: { id: pollId, announcedAt: null }, data: { announcedAt: new Date(), chosenOptionId: optionId, cookingDayId: dayRow.id, status: "CLOSED" } });
    if (claimed.count === 0) throw new AppError("You've already announced this poll's dish.", 409, undefined, "POLL_ANNOUNCED");
    const product = await prisma.product.findUnique({ where: { id: option.productId }, select: { title: true } });
    const rows = await prisma.demandAlert.findMany({ where: { pollId, status: "WAITING" }, select: { id: true, email: true, productId: true }, take: 5000 });
    let sent = 0;
    if (!(await commsPauseService.isCommsPaused())) {
      for (const row of rows) {
        const ok = await sendOnce(row, vendor, {
          title: `${vendor.storeName} is cooking ${product?.title ?? "the winning dish"}`,
          body: `The poll is in. ${vendor.storeName} is cooking ${product?.title ?? "it"} on ${day(dayRow.date)}. Orders are open now.`,
          url: `${publicOrigin()}${mealPath(vendor.storeSlug, option.productId)}`,
          button: "Order now",
        });
        if (ok) sent += 1;
      }
    }
    return { announced: true, told: sent };
  },
};
