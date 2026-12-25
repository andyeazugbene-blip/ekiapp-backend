import { retryLostRace } from "../../lib/lost-race";
import crypto from "crypto";
import type { HomeCookMethod, KitchenManualOrder, Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { agreedAttemptKey, startAgreedPayment, type AgreedBuyer } from "../public-stores/agreed-payment";
import { blockersFor, localDay } from "./home-cook-eligibility";
import { loadKitchen, requireKitchen } from "./home-cook-setup.service";
import { asList, asObject, clockText, dayText, oneOf, optionalText, optionalWholeNumber, requiredText, wholeNumber, type Input } from "./input";
import { dateToDay, dayLimit, dayToDate, left, momentOf } from "./kitchen-calendar";
import { loadDateRules, loadSchedule, loadUse, readLines } from "./kitchen-use";
import { marketFoodRulesService } from "./market-food-rules.service";
import { priceMealLine, takeReadyMade, type MealGroup, type PricedMealLine } from "./meal-basket.service";
import { costMealGroups, createMealOrders, mealLineTitle } from "./meal-orders";

const LINK = "manual-order-pay";
const LINK_HOURS = 48;
const PAYMENTS = ["PAID_OUTSIDE", "UNPAID", "LINK"] as const;

export const manualPayUrl = (id: string): string => `${env.frontendUrl}/pay/${signId(LINK, id)}`;
export const readManualPayToken = (token: string): string | null => readSignedId(LINK, token);

export function readChosen(value: unknown) {
  const chosen = asList(value, "Meals", 40).map((entry) => {
    const line = asObject(entry, "Meal");
    return { mealId: requiredText(line.mealId, "Meal", 60), sizeId: requiredText(line.sizeId, "Size", 40), optionIds: asList(line.optionIds, "Choices", 60).map((id) => requiredText(id, "Choice", 40)), quantity: wholeNumber(line.quantity, "Quantity", 1, 1000), note: optionalText(line.note, "Note", 300) };
  });
  if (chosen.length === 0) throw new AppError("Add at least one meal", 400);
  return chosen;
}
export type ChosenLine = ReturnType<typeof readChosen>[number];

/** Shares an agreed price over the lines, to the last penny. */
export function shareAgreedPrice(lines: PricedMealLine[], agreedInCents: number): PricedMealLine[] {
  const listed = lines.reduce((sum, line) => sum + line.totalInCents, 0);
  if (listed === agreedInCents) return lines;
  let rest = agreedInCents;
  return lines.map((line, index) => {
    const totalInCents = index === lines.length - 1 ? rest : Math.min(rest, Math.round((agreedInCents * line.totalInCents) / listed));
    rest -= totalInCents;
    return { ...line, totalInCents, unitInCents: Math.round(totalInCents / line.quantity) };
  });
}

type Row = KitchenManualOrder;
type State = "PAID_OUTSIDE" | "UNPAID" | "LINK_WAITING" | "LINK_EXPIRED" | "TAP_WAITING" | "PAID_ON_EKI" | "DONE" | "CANCELLED";

async function own(vendorId: string, id: string): Promise<Row> {
  // Sales at a market stall belong to the stall's own screen.
  const row = await prisma.kitchenManualOrder.findFirst({ where: { id, vendorId, stallId: null } });
  if (!row) throw new AppError("Order not found", 404);
  return row;
}

export async function orderStatuses(rows: Pick<Row, "orderId">[]): Promise<Map<string, string>> {
  const ids = rows.map((row) => row.orderId).filter((id): id is string => id !== null);
  return new Map((ids.length > 0 ? await prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } }) : []).map((order) => [order.id, order.status]));
}

export function stateOf(row: Row, orderStatus: string | undefined, now = new Date()): State {
  if (row.cancelledAt) return "CANCELLED";
  if (row.doneAt) return "DONE";
  if (row.payment !== "LINK" && row.payment !== "TAP") return row.payment;
  if (orderStatus && !["PENDING", "FAILED"].includes(orderStatus)) return ["CANCELLED", "REFUNDED"].includes(orderStatus) ? "CANCELLED" : "PAID_ON_EKI";
  if (row.payment === "TAP") return orderStatus === "PENDING" ? "TAP_WAITING" : "CANCELLED";
  return row.linkExpiresAt && row.linkExpiresAt > now ? "LINK_WAITING" : "LINK_EXPIRED";
}

const view = (row: Row, state: State) => ({
  id: row.id,
  reference: row.reference,
  buyerName: row.buyerName,
  buyerContact: row.buyerContact,
  date: dateToDay(row.date),
  from: row.fromTime,
  to: row.toTime,
  fulfilment: row.fulfilment,
  deliveryAddress: row.deliveryAddress,
  items: readLines(row.lines).map((line) => ({ title: mealLineTitle(line), quantity: line.quantity, totalInCents: line.totalInCents, note: line.note })),
  portions: row.portions,
  subtotalInCents: row.subtotalInCents,
  deliveryFeeInCents: row.deliveryFeeInCents,
  totalInCents: row.subtotalInCents + row.deliveryFeeInCents,
  currency: row.currency,
  state,
  paidHow: row.paidHow,
  notes: row.notes,
  orderId: state === "PAID_ON_EKI" ? row.orderId : null,
  payUrl: state === "LINK_WAITING" ? manualPayUrl(row.id) : null,
  linkExpiresAt: state === "LINK_WAITING" ? row.linkExpiresAt : null,
});

const newLinkExpiry = (row: { date: Date; fromTime: string }, timeZone: string, now = new Date()): Date => {
  const start = momentOf(dateToDay(row.date), row.fromTime, timeZone);
  if (start <= now) throw new AppError("This time has passed, so a payment link can't be sent.", 409, undefined, "TOO_LATE");
  return new Date(Math.min(start.getTime(), now.getTime() + LINK_HOURS * 3_600_000));
};

async function assertCanTakePayment(vendorId: string, method: HomeCookMethod) {
  const kitchen = await loadKitchen(vendorId);
  if (!kitchen || blockersFor(method, kitchen.eligibility).length > 0) throw new AppError("Your kitchen can't take payments on Eki yet. Record it as paid or unpaid instead.", 409, undefined, "KITCHEN_CLOSED");
  return kitchen;
}

/** Cash and unpaid orders take ready-made food off the shelf at once. A payment link takes it when the buyer pays. */
const holdsStock = (row: Pick<Row, "payment">) => row.payment !== "LINK";
async function putBack(tx: Prisma.TransactionClient, lines: PricedMealLine[]): Promise<void> {
  for (const line of lines) if (line.stock) await tx.product.updateMany({ where: { id: line.productId }, data: { stock: { increment: line.quantity }, stockVersion: { increment: 1 } } });
}

export const manualOrdersService = {
  async list(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const today = localDay(new Date(), profile.timeZone);
    const rows = await prisma.kitchenManualOrder.findMany({ where: { vendorId: vendor.id, stallId: null }, orderBy: [{ date: "desc" }, { fromTime: "asc" }], take: 200 });
    const statuses = await orderStatuses(rows);
    const items = rows.map((row) => view(row, stateOf(row, statuses.get(row.orderId ?? ""))));
    // Money taken outside Eki is shown for the cook's own records and is never part of a balance.
    const month = today.slice(0, 7);
    const outside = await prisma.kitchenManualOrder.aggregate({ where: { vendorId: vendor.id, stallId: null, payment: "PAID_OUTSIDE", cancelledAt: null, date: { gte: dayToDate(`${month}-01`), lte: new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)) } }, _sum: { subtotalInCents: true, deliveryFeeInCents: true }, _count: true });
    return { items, outsideThisMonth: { orders: outside._count, totalInCents: (outside._sum.subtotalInCents ?? 0) + (outside._sum.deliveryFeeInCents ?? 0), currency: vendor.currency } };
  },

  async get(userId: string, id: string) {
    const { vendor } = await requireKitchen(userId);
    const row = await own(vendor.id, id);
    return view(row, stateOf(row, (await orderStatuses([row])).get(row.orderId ?? "")));
  },

  /** P06. The cook's own agreement with a buyer, so notice times and open days don't apply. Going over a limit needs a second yes. */
  async create(userId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const payment = oneOf(input.payment, "payment", PAYMENTS);
    const date = dayText(input.date, "Date");
    const from = clockText(input.from, "Start time");
    const to = clockText(input.to, "End time");
    if (to <= from) throw new AppError("The end time must be after the start time", 400);
    const today = localDay(new Date(), profile.timeZone);
    if (date < today) throw new AppError("Choose today or a later date", 400);
    const fulfilment = oneOf(input.fulfilment, "way to hand over", ["COLLECTION", "LOCAL_DELIVERY"] as const);

    const chosen = readChosen(input.items);
    const [meals, place, day] = await Promise.all([
      prisma.meal.findMany({ where: { vendorId: vendor.id, productId: { in: chosen.map((line) => line.mealId) } }, include: { product: { select: { title: true } } } }),
      marketFoodRulesService.resolve(profile.countryCode, profile.regionCode),
      prisma.cookingDay.findFirst({ where: { vendorId: vendor.id, date: dayToDate(date), status: { in: ["OPEN", "CLOSED"] } }, include: { meals: true } }),
    ]);
    const priced = chosen.map((line) => {
      const meal = meals.find((entry) => entry.productId === line.mealId);
      if (!meal) throw new AppError("One of these meals no longer exists", 400);
      if (!meal.allergensCheckedAt) throw new AppError(`Check the allergens of ${meal.product.title} first`, 409, undefined, "MEAL_NOT_READY");
      return priceMealLine(meal, meal.soldBy.includes("READY_MADE") ? "READY_MADE" : day?.meals.some((entry) => entry.productId === meal.productId) ? "COOKING_DAY" : "MADE_TO_ORDER", place.rules.allergenList, line);
    });
    const agreed = optionalWholeNumber(input.agreedPriceInCents, "Price", payment === "LINK" ? 1 : 0, 100_000_000);
    const lines = agreed === null ? priced : shareAgreedPrice(priced, agreed);
    const onDay = day !== null && priced.some((line) => (line.snapshot as { method?: string }).method === "COOKING_DAY");
    const method: HomeCookMethod = onDay ? "COOKING_DAY" : priced.every((line) => line.stock) ? "READY_MADE" : "MADE_TO_ORDER";
    if (payment === "LINK") await assertCanTakePayment(vendor.id, method);
    const portions = lines.reduce((sum, line) => sum + line.portions, 0);

    const data = {
      vendorId: vendor.id,
      buyerName: requiredText(input.buyerName, "Buyer's name", 80),
      buyerContact: optionalText(input.buyerContact, "Phone or email", 120),
      method, cookingDayId: onDay ? day!.id : null, date: dayToDate(date), fromTime: from, toTime: to, fulfilment,
      deliveryAddress: fulfilment === "LOCAL_DELIVERY" ? optionalText(input.deliveryAddress, "Delivery address", 300) : null,
      lines: lines as unknown as Prisma.InputJsonValue, portions,
      subtotalInCents: lines.reduce((sum, line) => sum + line.totalInCents, 0),
      deliveryFeeInCents: fulfilment === "LOCAL_DELIVERY" ? optionalWholeNumber(input.deliveryFeeInCents, "Delivery fee", 0, 10_000_000) ?? 0 : 0,
      currency: vendor.currency, payment,
      paidHow: payment === "PAID_OUTSIDE" ? optionalText(input.paidHow, "How they paid", 60) : null,
      notes: optionalText(input.notes, "Notes", 500),
      linkExpiresAt: payment === "LINK" ? newLinkExpiry({ date: dayToDate(date), fromTime: from }, profile.timeZone) : null,
    };
    if (fulfilment === "LOCAL_DELIVERY" && payment !== "LINK" && !data.deliveryAddress) throw new AppError("Add the delivery address", 400);

    const row = await retryLostRace(() => prisma.$transaction(async (tx) => {
      if (input.goOver !== true && portions > 0) {
        const [use, schedule, rules] = await Promise.all([loadUse(tx, vendor.id, date, date), loadSchedule(tx, vendor.id), loadDateRules(tx, vendor.id, date, date)]);
        const used = use.get(date);
        const room = [left(dayLimit(schedule?.input ?? null, rules.get(date)), used?.portions), ...(onDay ? [left(day!.maxPortions, used?.byCookingDay[day!.id])] : [])].filter((entry): entry is number => entry !== null);
        const least = room.length > 0 ? Math.min(...room) : null;
        if (least !== null && portions > least) throw new AppError(`This is ${portions} portions and you have ${least} left that day.`, 409, { portionsLeft: least, portions }, "OVER_LIMIT");
      }
      if (payment !== "LINK") await takeReadyMade(tx, lines);
      return tx.kitchenManualOrder.create({ data: { ...data, reference: `M-${crypto.randomBytes(4).toString("hex").slice(0, 6).toUpperCase()}` } });
    }, { isolationLevel: "Serializable" }));
    return this.get(userId, row.id);
  },

  async update(userId: string, id: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const row = await own(vendor.id, id);
    const state = stateOf(row, (await orderStatuses([row])).get(row.orderId ?? ""));
    if (state === "CANCELLED" || state === "DONE") throw new AppError("This order is finished", 409);
    if (state === "PAID_ON_EKI") throw new AppError("This order was paid on Eki. Manage it from your orders.", 409, undefined, "PAID_ON_EKI");
    if (row.orderId && (await prisma.order.count({ where: { id: row.orderId, status: "PENDING" } })) > 0) throw new AppError("The buyer has the payment page open right now. Try again in 30 minutes.", 409, undefined, "BUYER_PAYING");
    const action = oneOf(input.action, "action", ["PAID", "NEW_LINK", "DONE", "CANCEL"] as const);
    if (action === "NEW_LINK") await assertCanTakePayment(vendor.id, row.method);
    if (action === "NEW_LINK" && row.subtotalInCents + row.deliveryFeeInCents <= 0) throw new AppError("Add a price first", 409);
    const lines = readLines(row.lines);
    await prisma.$transaction(async (tx) => {
      const next: Prisma.KitchenManualOrderUpdateManyMutationInput & { orderId?: null } =
        action === "PAID" ? { payment: "PAID_OUTSIDE", paidHow: optionalText(input.paidHow, "How they paid", 60), linkExpiresAt: null, orderId: null }
        : action === "NEW_LINK" ? { payment: "LINK", linkExpiresAt: newLinkExpiry(row, profile.timeZone), paidHow: null }
        : action === "DONE" ? { doneAt: new Date() }
        : { cancelledAt: new Date() };
      const changed = await tx.kitchenManualOrder.updateMany({ where: { id: row.id, updatedAt: row.updatedAt }, data: next });
      if (changed.count !== 1) throw new AppError("This order changed. Open it again.", 409, undefined, "ORDER_CHANGED");
      const held = holdsStock(row);
      const holds = action === "PAID" || (action === "DONE" && held);
      if (held && !holds) await putBack(tx, lines);
      if (!held && holds) await takeReadyMade(tx, lines);
    });
    return this.get(userId, id);
  },

  /** What the buyer sees behind the payment link. */
  async forBuyer(id: string) {
    const row = await prisma.kitchenManualOrder.findUnique({ where: { id }, include: { stall: { select: { name: true } }, vendor: { select: { id: true, storeSlug: true, storeName: true, isSuspended: true } } } });
    if (!row || row.vendor.isSuspended) throw new AppError("This link doesn't work", 404);
    const status = (await orderStatuses([row])).get(row.orderId ?? "");
    return { row, vendor: row.vendor, lines: readLines(row.lines), state: stateOf(row, status), orderStatus: status };
  },

  async pay(id: string, buyer: AgreedBuyer & { deliveryAddress: string }) {
    const { row, vendor, lines, state, orderStatus } = await this.forBuyer(id);
    if (state === "PAID_ON_EKI" || state === "DONE" || state === "PAID_OUTSIDE") throw new AppError("This order is already paid.", 409, undefined, "ALREADY_PAID");
    if (state !== "LINK_WAITING" && orderStatus !== "PENDING") throw new AppError("This payment link has ended. Ask the cook for a new one.", 409, undefined, "LINK_ENDED");
    const kitchen = await assertCanTakePayment(vendor.id, row.method);
    const open = orderStatus === "PENDING" ? await prisma.order.findUnique({ where: { id: row.orderId! }, select: { checkout: { select: { attemptKey: true } } } }) : null;
    const address = row.deliveryAddress ?? buyer.deliveryAddress;
    if (row.fulfilment === "LOCAL_DELIVERY" && !address) throw new AppError("Add your delivery address", 400);
    const group: MealGroup = {
      key: row.id, method: row.method, cookingDayId: row.cookingDayId, cookingDayName: null, date: dateToDay(row.date), from: row.fromTime, to: row.toTime,
      stallId: row.stallId, fulfilment: row.fulfilment, lines, subtotalInCents: row.subtotalInCents, deliveryFeeInCents: row.deliveryFeeInCents,
    };
    const when = `${group.date}, ${group.from} to ${group.to}`;
    return startAgreedPayment({
      vendor, buyer, currency: row.currency, source: "manual_order", deliveryAddress: address, returnPath: `/pay/${signId(LINK, row.id)}`,
      // An open payment page is used again. One that ran out frees its order, and the next needs its own key.
      attemptKey: open?.checkout?.attemptKey ?? agreedAttemptKey("manual", row.id, `${row.linkExpiresAt?.getTime()}:${row.orderId ?? ""}`),
      lines: [...lines.map((line) => ({ name: `${mealLineTitle(line)} x ${line.quantity}`, description: when, amountInCents: line.totalInCents })), ...(group.deliveryFeeInCents > 0 ? [{ name: "Local delivery", description: when, amountInCents: group.deliveryFeeInCents }] : [])],
      place: async (tx, context) => {
        const orders = await createMealOrders(tx, { kitchen, groups: await costMealGroups(vendor.id, [group]), checkoutId: context.checkoutId, buyer: context.buyer, currency: row.currency, deliveryAddress: address, placesHeld: true });
        const linked = await tx.kitchenManualOrder.updateMany({ where: { id: row.id, updatedAt: row.updatedAt, cancelledAt: null }, data: { orderId: orders[0].id } });
        if (linked.count !== 1) throw new AppError("This order changed. Open the link again.", 409, undefined, "ORDER_CHANGED");
        return orders;
      },
    });
  },
};
