import type { Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";

/** Y01: what each order earned, and where that money is now. */

const PAGE = 30;
const MOST_PAGES = 200;
const STATEMENT_LINK = "earnings-statement";
const HOUR = 3_600_000;

export const EARNING_TYPES = { FOODSTUFF: "Foodstuff", MEALS: "Meal", PARTY: "Party", CHEF: "Chef", EXPERIENCES: "Experience", MEAL_BOXES: "Meal box" } as const;
export type EarningType = keyof typeof EARNING_TYPES;
export type EarningState = "PENDING" | "RELEASED" | "ON_HOLD" | "REFUNDED";

const INCLUDE = { payment: true, walletTransactions: { select: { type: true, amount: true, currency: true } } } satisfies Prisma.OrderInclude;
type EarnedOrder = Prisma.OrderGetPayload<{ include: typeof INCLUDE }>;

async function vendorOf(userId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { id: true, storeName: true, currency: true } });
  if (!vendor) throw new AppError("Vendor profile required", 403);
  return vendor;
}

/** Orders that put money in this seller's balance. */
const ofVendor = (vendorId: string): Prisma.OrderWhereInput => ({ walletTransactions: { some: { vendorId, type: { in: ["PAYMENT_PENDING_CREDIT", "PENDING_TO_AVAILABLE"] } } } });

async function boxOrderIds(vendorId: string, among?: string[]): Promise<string[]> {
  const boxes = await prisma.mealPlanBox.findMany({ where: { plan: { vendorId }, orderId: among ? { in: among } : { not: null } }, select: { orderId: true } });
  return boxes.map((box) => box.orderId!);
}

async function typeFilter(vendorId: string, type: EarningType | null): Promise<Prisma.OrderWhereInput> {
  switch (type) {
    case "FOODSTUFF": return { mealMethod: null, id: { notIn: await boxOrderIds(vendorId) } };
    case "MEALS": return { mealMethod: { in: ["COOKING_DAY", "MADE_TO_ORDER", "READY_MADE"] }, id: { notIn: await boxOrderIds(vendorId) } };
    case "PARTY": return { mealMethod: "PARTY_ORDER" };
    case "CHEF": return { mealMethod: "PRIVATE_CHEF" };
    case "EXPERIENCES": return { mealMethod: "DINING_EXPERIENCE" };
    case "MEAL_BOXES": return { id: { in: await boxOrderIds(vendorId) } };
    default: return {};
  }
}

function typeOf(order: EarnedOrder, boxes: Set<string>): EarningType {
  if (boxes.has(order.id)) return "MEAL_BOXES";
  if (order.mealMethod === null) return "FOODSTUFF";
  if (order.mealMethod === "PARTY_ORDER") return "PARTY";
  if (order.mealMethod === "PRIVATE_CHEF") return "CHEF";
  return order.mealMethod === "DINING_EXPERIENCE" ? "EXPERIENCES" : "MEALS";
}

/** The seller's share comes from the balance entries themselves, so this list always agrees with the balance. */
export function earningOf(order: Pick<EarnedOrder, "status" | "walletTransactions">): { earnedInCents: number; state: EarningState } {
  const sum = (types: string[]) => order.walletTransactions.filter((entry) => types.includes(entry.type)).reduce((total, entry) => total + entry.amount, 0);
  const released = order.walletTransactions.some((entry) => entry.type === "PENDING_TO_AVAILABLE");
  const credited = sum(["PAYMENT_PENDING_CREDIT"]) || sum(["PENDING_TO_AVAILABLE"]);
  const adjusted = sum(["ADJUSTMENT_CREDIT", "ADJUSTMENT_DEBIT"]);
  const earnedInCents = Math.max(0, credited + adjusted);
  if (earnedInCents === 0 && adjusted < 0) return { earnedInCents, state: "REFUNDED" };
  if (order.status === "DISPUTED" && !released) return { earnedInCents, state: "ON_HOLD" };
  return { earnedInCents, state: released ? "RELEASED" : "PENDING" };
}

function rowOf(order: EarnedOrder, boxes: Set<string>) {
  const { earnedInCents, state } = earningOf(order);
  const type = typeOf(order, boxes);
  return {
    orderId: order.id, orderNumber: order.orderNumber, type, typeName: EARNING_TYPES[type],
    part: order.bookingPart === "DEPOSIT" || order.bookingPart === "BALANCE" || order.bookingPart === "TIP" ? order.bookingPart : null,
    paidAt: order.payment?.processedAt ?? order.createdAt, totalInCents: order.totalAmount, feeInCents: state === "REFUNDED" ? 0 : order.payment?.platformFeeAmount ?? order.platformFeeAmount,
    earnedInCents, currency: order.walletTransactions[0]?.currency ?? order.currency, state,
  };
}
export type EarningRow = ReturnType<typeof rowOf>;

async function rowsOf(vendorId: string, orders: EarnedOrder[]): Promise<EarningRow[]> {
  const boxes = new Set(await boxOrderIds(vendorId, orders.map((order) => order.id)));
  return orders.map((order) => rowOf(order, boxes));
}

const monthStart = (month: string, later = 0): Date => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + later, 1));
const isMonth = (value: unknown): value is string => typeof value === "string" && /^20\d\d-(0[1-9]|1[0-2])$/.test(value);

export function readStatementToken(token: string): string | null {
  const [vendorId, until] = (readSignedId(STATEMENT_LINK, token) ?? "").split("|");
  return vendorId && Number(until) > Date.now() ? vendorId : null;
}

export const vendorEarningsService = {
  async list(userId: string, query: Record<string, unknown>) {
    const vendor = await vendorOf(userId);
    const type = typeof query.type === "string" && query.type in EARNING_TYPES ? (query.type as EarningType) : null;
    const page = Math.min(MOST_PAGES, Math.max(1, Math.floor(Number(query.page)) || 1));
    const [orders, onItsWay, paid] = await Promise.all([
      prisma.order.findMany({ where: { AND: [ofVendor(vendor.id), await typeFilter(vendor.id, type)] }, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * PAGE, take: PAGE + 1 }),
      prisma.payoutRequest.aggregate({ where: { vendorId: vendor.id, status: { in: ["PENDING", "APPROVED", "PROCESSING", "ON_HOLD"] } }, _sum: { amount: true } }),
      prisma.payoutRequest.aggregate({ where: { vendorId: vendor.id, status: "PAID" }, _sum: { netAmount: true } }),
    ]);
    return {
      items: await rowsOf(vendor.id, orders.slice(0, PAGE)), nextPage: orders.length > PAGE ? page + 1 : null,
      onItsWayInCents: onItsWay._sum.amount ?? 0, paidInCents: paid._sum.netAmount ?? 0,
      statementUrl: `${env.frontendUrl}/statement/${signId(STATEMENT_LINK, `${vendor.id}|${Date.now() + HOUR}`)}`,
    };
  },

  /** One calendar month, for the seller's own books. */
  async statement(vendorId: string, value: unknown) {
    const month = isMonth(value) ? value : new Date().toISOString().slice(0, 7);
    const range = { gte: monthStart(month), lt: monthStart(month, 1) };
    const [vendor, orders, payouts] = await Promise.all([
      prisma.vendor.findUnique({ where: { id: vendorId }, select: { storeName: true, createdAt: true } }),
      prisma.order.findMany({ where: { AND: [ofVendor(vendorId), { createdAt: range }] }, include: INCLUDE, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 5000 }),
      prisma.payoutRequest.findMany({ where: { vendorId, status: "PAID", paidAt: range }, orderBy: { paidAt: "asc" }, select: { id: true, amount: true, withdrawalFeeAmount: true, netAmount: true, currency: true, paidAt: true } }),
    ]);
    if (!vendor) throw new AppError("Store not found", 404);
    return { month, storeName: vendor.storeName, rows: await rowsOf(vendorId, orders), payouts, hasEarlier: monthStart(month) > vendor.createdAt, hasLater: monthStart(month, 1) <= new Date() };
  },
};
