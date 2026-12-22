import crypto from "crypto";
import type { Prisma } from "@prisma/client";

import { calculatePlatformFee as calcPlatformFee } from "../../shared/pricing";
import { resolveVendorCommission } from "../subscriptions/subscription-plan-utils";
import type { Kitchen } from "./home-cook-setup.service";
import { dayToDate } from "./kitchen-calendar";
import { reserveMeals, takeReadyMade, type MealGroup, type PricedMealLine } from "./meal-basket.service";

/** What every screen, email and list shows, so the cook never sees a meal without its choices. */
export function mealLineTitle(line: Pick<PricedMealLine, "title" | "snapshot">): string {
  const snapshot = line.snapshot as unknown as { size: { label: string }; choices: { label: string }[] };
  return `${line.title} (${[snapshot.size.label, ...snapshot.choices.map((choice) => choice.label)].join(", ")})`;
}

/** The dish on its own again: order lines carry the size and choices after the name. */
export function dishTitle(item: { productTitle: string; mealSnapshot: unknown }): string {
  const snapshot = item.mealSnapshot as { size?: { label?: string }; choices?: { label: string }[] } | null;
  const tail = snapshot ? ` (${[snapshot.size?.label, ...(snapshot.choices ?? []).map((choice) => choice.label)].filter(Boolean).join(", ")})` : "";
  return tail && item.productTitle.endsWith(tail) ? item.productTitle.slice(0, -tail.length) : item.productTitle;
}

export interface CostedMealGroup extends MealGroup {
  commission: Awaited<ReturnType<typeof resolveVendorCommission>>;
  platformFeeInCents: number;
  totalInCents: number;
  /** Already taken off subtotalInCents; the seller pays it, as with the app welcome offer. */
  sellerDiscountInCents?: number;
  sellerDiscountLabel?: string;
}

/** What each line charges once a seller-paid discount on the group is spread across it. Adds up to the group subtotal. */
export function mealLineCharges(group: CostedMealGroup): number[] {
  const off = group.sellerDiscountInCents ?? 0;
  const original = group.lines.reduce((sum, line) => sum + line.totalInCents, 0);
  const cut = group.lines.map((line) => (off > 0 ? Math.floor((off * line.totalInCents) / Math.max(1, original)) : 0));
  let left = off - cut.reduce((sum, value) => sum + value, 0);
  for (let index = 0; left > 0 && index < cut.length; index += 1) {
    const take = Math.min(group.lines[index].totalInCents - cut[index], left);
    cut[index] += take;
    left -= take;
  }
  return group.lines.map((line, index) => line.totalInCents - cut[index]);
}

export async function costMealGroups(vendorId: string, groups: MealGroup[]): Promise<CostedMealGroup[]> {
  const costed: CostedMealGroup[] = [];
  for (const group of groups) {
    const commission = await resolveVendorCommission(vendorId, group.subtotalInCents);
    costed.push({ ...group, commission, platformFeeInCents: calcPlatformFee(group.subtotalInCents, commission.platformFeeBps), totalInCents: group.subtotalInCents + group.deliveryFeeInCents });
  }
  return costed;
}

/** One order and payment per handover. Runs inside the checkout's saving transaction. */
export async function createMealOrders(
  tx: Prisma.TransactionClient,
  input: { kitchen: Kitchen; groups: CostedMealGroup[]; checkoutId: string; buyer: { id: string; guestLinkPending: boolean }; currency: string; deliveryAddress: string; placesHeld?: boolean },
): Promise<{ id: string; orderNumber: string }[]> {
  const { kitchen, groups, checkoutId, buyer, currency } = input;
  if (input.placesHeld) await takeReadyMade(tx, groups.flatMap((group) => group.lines));
  else await reserveMeals(tx, kitchen, groups);
  const orders: { id: string; orderNumber: string }[] = [];
  for (const group of groups) {
    const { commission } = group;
    const terms = {
      sellerPlanId: commission.sellerPlanId,
      sellerPlanSlug: commission.sellerPlanSlug,
      commissionTierId: commission.commissionTierId,
      commissionBps: commission.platformFeeBps,
      withdrawalFeeBps: commission.withdrawalFeeBps,
    };
    const earnings = group.totalInCents - group.platformFeeInCents;
    const order = await tx.order.create({
      data: {
        ...terms,
        checkoutId,
        buyerId: buyer.id,
        vendorId: kitchen.vendor.id,
        orderNumber: `Eki-${crypto.randomBytes(4).toString("hex").slice(0, 7).toUpperCase()}`,
        status: "PENDING",
        subtotalAmount: group.subtotalInCents,
        deliveryFeeAmount: group.deliveryFeeInCents,
        platformFeeAmount: group.platformFeeInCents,
        vendorEarnings: earnings,
        totalAmount: group.totalInCents,
        sellerDiscountAmount: group.sellerDiscountInCents ?? 0,
        sellerDiscountLabel: group.sellerDiscountLabel ?? null,
        currency,
        // A group's address stays on the group, so it can't be read from an order nobody paid for.
        deliveryAddress: (group.fulfilment === "LOCAL_DELIVERY" || group.fulfilment === "COURIER") && !group.groupOrder ? input.deliveryAddress : null,
        guestLinkPending: buyer.guestLinkPending,
        mealMethod: group.method,
        fulfilment: group.fulfilment,
        fulfilOn: dayToDate(group.date),
        fulfilFrom: group.from || null,
        fulfilTo: group.to || null,
        arriveOn: group.arriveOn ? dayToDate(group.arriveOn) : null,
        cookingDayId: group.cookingDayId,
        collectionPointId: group.point?.id ?? null,
        groupOrderId: group.groupOrder?.id ?? null,
        stallId: group.stallId ?? null,
        togetherId: group.togetherId ?? null,
        items: {
          create: group.lines.map((line) => ({
            productId: line.productId,
            vendorId: kitchen.vendor.id,
            quantity: line.quantity,
            unitAmount: line.unitInCents,
            totalAmount: line.totalInCents,
            currency,
            productTitle: mealLineTitle(line),
            mealSnapshot: line.snapshot,
            buyerNote: line.note,
            portions: line.portions,
          })),
        },
        payment: { create: { ...terms, amount: group.totalInCents, platformFeeAmount: group.platformFeeInCents, vendorEarningsAmount: earnings, currency, status: "PENDING", provider: "stripe" } },
      },
      select: { id: true, orderNumber: true },
    });
    orders.push(order);
  }
  return orders;
}
