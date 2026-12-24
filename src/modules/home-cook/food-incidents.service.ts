import type { FoodIncident, Order } from "@prisma/client";
import type { Request } from "express";

import { prisma } from "../../lib/prisma";
import { adminRolesService, permissionMatches } from "../admin/admin-roles.service";
import { notificationsService } from "../notifications/notifications.service";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { tellAdmins, tellBuyer, tellCook } from "./buyer-messages";
import { requireKitchen } from "./home-cook-setup.service";
import { dayText, oneOf, optionalText, requiredText, type Input } from "./input";
import { dateToDay, dayToDate } from "./kitchen-calendar";

export const INCIDENT_KINDS = ["ILLNESS", "ALLERGY", "FOREIGN_OBJECT", "UNDERCOOKED", "STORAGE", "OTHER"] as const;

/** Every paid order that got this meal on this day, including the ones already eaten. */
async function reached(incident: Pick<FoodIncident, "vendorId" | "productId" | "date" | "orderId">) {
  if (!incident.date) return incident.orderId ? prisma.order.findMany({ where: { id: incident.orderId }, select: { id: true, orderNumber: true, status: true, buyer: { select: { name: true, email: true, phone: true } } } }) : [];
  return prisma.order.findMany({
    where: { vendorId: incident.vendorId, fulfilOn: incident.date, status: { notIn: ["PENDING", "FAILED"] }, ...(incident.productId ? { items: { some: { productId: incident.productId } } } : {}) },
    select: { id: true, orderNumber: true, status: true, buyer: { select: { name: true, email: true, phone: true } } }, orderBy: { createdAt: "asc" }, take: 1000,
  });
}
/** What Eki told buyers about this order's food, for someone who got it as a gift. */
export async function warningsFor(order: { id: string; vendorId: string | null; fulfilOn: Date | null; items: { productId: string }[] }): Promise<string[]> {
  if (!order.vendorId) return [];
  const told = await prisma.foodIncident.findMany({
    where: { vendorId: order.vendorId, buyersToldAt: { not: null }, buyersMessage: { not: null }, OR: [{ date: null, orderId: order.id }, ...(order.fulfilOn ? [{ date: order.fulfilOn, OR: [{ productId: null }, { productId: { in: order.items.map((item) => item.productId) } }] }] : [])] },
    select: { buyersMessage: true }, orderBy: { createdAt: "asc" }, take: 5,
  });
  return told.map((incident) => incident.buyersMessage!);
}
const outside = (incident: Pick<FoodIncident, "vendorId" | "productId" | "date">) =>
  incident.date ? prisma.kitchenManualOrder.findMany({ where: { vendorId: incident.vendorId, date: incident.date, cancelledAt: null, payment: { notIn: ["LINK", "TAP"] } }, select: { reference: true, buyerName: true, buyerContact: true, lines: true } })
    .then((rows) => rows.filter((row) => !incident.productId || (row.lines as { productId?: string }[]).some((line) => line.productId === incident.productId))) : Promise.resolve([]);

async function open(data: { vendorId: string; reportedBy: "COOK" | "BUYER"; reporterId: string; orderId?: string; productId: string | null; date: string; kind: (typeof INCIDENT_KINDS)[number]; description: string }) {
  const incident = await prisma.foodIncident.create({ data: { ...data, date: dayToDate(data.date) } });
  // A meal that may have made someone ill stops selling until an admin has looked.
  if (data.productId && data.kind !== "OTHER") await prisma.meal.updateMany({ where: { productId: data.productId, vendorId: data.vendorId, status: "LIVE" }, data: { status: "PAUSED" } });
  await tellAdmins("Food safety report", `${data.reportedBy === "COOK" ? "A cook" : "A buyer"} reported a food safety problem. Open Home Cook, Food safety.`, { foodIncidentId: incident.id });
  return incident;
}

/** A meal can't go back on sale while a report about it is open. */
export const hasOpenIncident = async (productId: string): Promise<boolean> =>
  (await prisma.foodIncident.count({ where: { productId, kind: { not: "OTHER" }, status: { not: "RESOLVED" } } })) > 0;

/** Admins who can work on a report, so it can be given to someone who is able to act on it. */
async function reviewers() {
  const admins = await prisma.user.findMany({ where: { role: "ADMIN", isSuspended: false }, select: { id: true, name: true, email: true } });
  const able = await Promise.all(admins.map(async (admin) => permissionMatches(await adminRolesService.userPermissions(admin.id), "verification.mutate")));
  return admins.filter((_, index) => able[index]).map((admin) => ({ id: admin.id, name: admin.name || admin.email }));
}

export const foodIncidentsService = {
  async report(userId: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const productId = optionalText(input.mealId, "Meal", 60);
    if (productId && (await prisma.meal.count({ where: { productId, vendorId: vendor.id } })) === 0) throw new AppError("Meal not found", 404);
    const incident = await open({ vendorId: vendor.id, reportedBy: "COOK", reporterId: userId, productId, date: dayText(input.date, "Date"), kind: oneOf(input.kind, "problem", INCIDENT_KINDS), description: requiredText(input.description, "What happened", 2000) });
    return { id: incident.id, buyers: (await reached(incident)).length, outsideBuyers: (await outside(incident)).length };
  },

  /** From the buyer's own order page. */
  async reportByBuyer(order: Order, input: Input) {
    if (!order.vendorId || !order.fulfilOn || ["PENDING", "FAILED"].includes(order.status)) throw new AppError("Order not found", 404);
    const earlier = await prisma.foodIncident.count({ where: { orderId: order.id, reportedBy: "BUYER", createdAt: { gt: new Date(Date.now() - 86_400_000) } } });
    if (earlier > 0) throw new AppError("We already have your report and are looking at it.", 409, undefined, "ALREADY_REPORTED");
    const items = await prisma.orderItem.findMany({ where: { orderId: order.id }, select: { productId: true } });
    const wanted = optionalText(input.mealId, "Meal", 60);
    const productId = wanted && items.some((item) => item.productId === wanted) ? wanted : items.length === 1 ? items[0].productId : null;
    await open({ vendorId: order.vendorId, reportedBy: "BUYER", reporterId: order.buyerId, orderId: order.id, productId, date: dateToDay(order.fulfilOn), kind: oneOf(input.kind, "problem", INCIDENT_KINDS), description: requiredText(input.description, "What happened", 2000) });
    await tellCook(order.vendorId, { title: "A buyer reported a food safety problem", body: `Order ${order.orderNumber}. Keep what is left of this food and don't serve it. Eki will contact you.`, orderId: order.id });
    return { reported: true };
  },

  async adminList(query: { status?: unknown }) {
    const status = query.status === undefined || query.status === "" ? undefined : oneOf(query.status, "status", ["OPEN", "CONTACTED", "RESOLVED"] as const);
    const rows = await prisma.foodIncident.findMany({ where: { status }, include: { vendor: { select: { id: true, storeName: true } } }, orderBy: [{ status: "asc" }, { createdAt: "desc" }], take: 100 });
    const meals = new Map((await prisma.product.findMany({ where: { id: { in: rows.map((row) => row.productId).filter((id): id is string => id !== null) } }, select: { id: true, title: true } })).map((row) => [row.id, row.title]));
    const names = new Map((await prisma.user.findMany({ where: { id: { in: rows.map((row) => row.assignedToId).filter((id): id is string => id !== null) } }, select: { id: true, name: true, email: true } })).map((user) => [user.id, user.name || user.email]));
    return { items: rows.map((row) => ({ id: row.id, assignedTo: row.assignedToId ? names.get(row.assignedToId) ?? "Former admin" : null, kind: row.kind, status: row.status, reportedBy: row.reportedBy, storeName: row.vendor.storeName, vendorId: row.vendorId, meal: row.productId ? meals.get(row.productId) ?? null : null, date: row.date ? dateToDay(row.date) : null, createdAt: row.createdAt })) };
  },

  async adminDetail(id: string) {
    const incident = await prisma.foodIncident.findUnique({ where: { id }, include: { vendor: { select: { storeName: true } } } });
    if (!incident) throw new AppError("Report not found", 404);
    const [orders, manual, batch, meal, team] = await Promise.all([
      reached(incident), outside(incident),
      incident.productId && incident.date ? prisma.mealBatch.findUnique({ where: { vendorId_productId_date: { vendorId: incident.vendorId, productId: incident.productId, date: incident.date } } }) : null,
      incident.productId ? prisma.meal.findUnique({ where: { productId: incident.productId }, select: { status: true, allergens: true, product: { select: { title: true } } } }) : null,
      reviewers(),
    ]);
    return {
      id: incident.id, kind: incident.kind, status: incident.status, reportedBy: incident.reportedBy, description: incident.description, createdAt: incident.createdAt, buyersToldAt: incident.buyersToldAt, adminNote: incident.adminNote, assignedToId: incident.assignedToId, team, resolvedAt: incident.resolvedAt,
      vendorId: incident.vendorId, storeName: incident.vendor.storeName, date: incident.date ? dateToDay(incident.date) : null, orderId: incident.orderId,
      meal: meal ? { title: meal.product.title, status: meal.status, allergens: meal.allergens } : null,
      batch: batch ? { code: batch.code, madeOn: dateToDay(batch.madeOn), useBy: batch.useBy ? dateToDay(batch.useBy) : null } : null,
      orders: orders.map((order) => ({ id: order.id, orderNumber: order.orderNumber, status: order.status, buyer: order.buyer.name, email: order.buyer.email, phone: order.buyer.phone })),
      outsideBuyers: manual.map((row) => ({ reference: row.reference, buyer: row.buyerName, contact: row.buyerContact })),
    };
  },

  async adminAct(id: string, input: Input, adminId: string, request: Request) {
    const incident = await prisma.foodIncident.findUnique({ where: { id } });
    if (!incident) throw new AppError("Report not found", 404);
    const action = oneOf(input.action, "action", ["TELL_BUYERS", "RESOLVE", "NOTE", "ASSIGN"] as const);
    if (action === "ASSIGN") {
      if (incident.status === "RESOLVED") throw new AppError("This report is already closed", 409);
      const assignee = input.assignedToId === null ? null : (await reviewers()).find((admin) => admin.id === input.assignedToId);
      if (assignee === undefined) throw new AppError("Choose an admin who can review kitchens", 400);
      await prisma.foodIncident.update({ where: { id }, data: { assignedToId: assignee?.id ?? null } });
      await recordAudit({ actorId: adminId, action: "FOOD_INCIDENT_ASSIGN", entityType: "FoodIncident", entityId: id, metadata: { assignedToId: assignee?.id ?? null }, request, failClosed: true });
      if (assignee && assignee.id !== adminId) await notificationsService.enqueue({ userId: assignee.id, type: "ADMIN_BROADCAST", title: "A food safety report is yours", body: "Open Home Cook, Food safety.", data: { type: "admin_alert", foodIncidentId: id } }).catch(() => undefined);
      return this.adminDetail(id);
    }
    const note = action === "TELL_BUYERS" ? requiredText(input.message, "Message to buyers", 1000) : requiredText(input.note, "Note", 2000);
    if (action !== "NOTE" && incident.status === "RESOLVED") throw new AppError("This report is already closed", 409);
    let told = 0;
    if (action === "TELL_BUYERS") {
      const claimed = await prisma.foodIncident.updateMany({ where: { id, buyersToldAt: null }, data: { buyersToldAt: new Date(), buyersMessage: note, status: "CONTACTED" } });
      if (claimed.count === 0) throw new AppError("These buyers were already told", 409);
      const orders = await reached(incident);
      for (const order of orders) await tellBuyer(order.id, { title: "Important: please don't eat this food", body: note, dedupeKey: `food-incident:${id}:${order.id}` });
      told = orders.length;
    } else {
      await prisma.foodIncident.update({ where: { id }, data: { adminNote: note, ...(action === "RESOLVE" ? { status: "RESOLVED" as const, resolvedAt: new Date(), resolvedById: adminId } : {}) } });
      if (action === "RESOLVE" && incident.productId && !(await hasOpenIncident(incident.productId))) await tellCook(incident.vendorId, { title: "Your food safety report is closed", body: "You can put this meal back on your menu." });
    }
    await recordAudit({ actorId: adminId, action: `FOOD_INCIDENT_${action}`, entityType: "FoodIncident", entityId: id, reason: note.slice(0, 300), metadata: { told }, request, failClosed: true });
    return this.adminDetail(id);
  },
};
