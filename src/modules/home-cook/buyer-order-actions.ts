import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { disputeService } from "../paystack/dispute.service";
import { foodIncidentsService } from "./food-incidents.service";
import { handoverService } from "./handover.service";
import { asObject, oneOf, requiredText, type Input } from "./input";
import { kitchenChangesService } from "./kitchen-changes.service";
import { AWAITING_HANDOVER } from "./meal-handover";

export const BUYER_ACTIONS = ["ARRIVED", "RECEIVED", "ACCEPT_DATE", "REFUND_ME", "PROBLEM"] as const;

/**
 * Everything a buyer can do on a food order, for the app and for the private
 * web link alike. The caller has already proved which order is theirs.
 */
export async function buyerOrderAction(orderId: string, input: Input) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order?.fulfilment) throw new AppError("Order not found", 404);
  if (order.bookingId || order.sessionId) throw new AppError(order.bookingId ? "Manage this from your booking page." : "Manage this from your ticket.", 409, undefined, "MANAGED_ELSEWHERE");
  const action = oneOf(input.action, "action", BUYER_ACTIONS);
  if (action === "ARRIVED") return handoverService.buyerArrived(order);
  if (action === "RECEIVED") return handoverService.buyerReceived(order, order.buyerId);
  if (action === "ACCEPT_DATE" || action === "REFUND_ME") return kitchenChangesService.answer(order, action === "ACCEPT_DATE");

  const problem = asObject(input.problem, "Problem");
  const about = oneOf(problem.about, "problem", ["NOT_RECEIVED", "WRONG_ITEM", "FOOD_SAFETY"] as const);
  if (about === "FOOD_SAFETY") return foodIncidentsService.reportByBuyer(order, problem);
  const description = requiredText(problem.description, "What happened", 2000);
  if (description.length < 5) throw new AppError("Tell us a little more about what happened", 400);
  if (about === "NOT_RECEIVED" && order.fulfilment === "COURIER" && order.arriveOn && order.arriveOn > new Date()) throw new AppError("Wait until the day your parcel should arrive. Until then, message the cook.", 409, undefined, "TOO_EARLY");
  // A buyer who was never served can say so even when the cook hasn't marked anything.
  if (about === "NOT_RECEIVED" && AWAITING_HANDOVER.includes(order.status) && order.status !== "DISPATCHED") {
    if (!order.fulfilOn || order.fulfilOn > new Date()) throw new AppError("Wait until your collection or delivery day. Until then, message the cook.", 409, undefined, "TOO_EARLY");
    await prisma.order.updateMany({ where: { id: order.id, status: order.status }, data: { status: "DISPATCHED" } });
  }
  await disputeService.openDispute(order.buyerId, order.id, description, { type: about, claim: description });
  return { reported: true };
}
