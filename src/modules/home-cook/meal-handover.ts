import type { Order } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { RELEASED } from "./kitchen-use";
import { dateToDay } from "./kitchen-calendar";
import { marketFoodRulesService } from "./market-food-rules.service";

export interface Handover {
  kind: "COLLECTION" | "LOCAL_DELIVERY";
  /** Heading in the kitchen's own words, such as Collection or Pickup. */
  label: string;
  date: string;
  /** Ready to show, such as "Thursday 24 December, 12:00 to 14:00". */
  when: string;
  address: string | null;
  note: string | null;
}

type HandoverOrder = Pick<Order, "vendorId" | "status" | "fulfilment" | "fulfilOn" | "fulfilFrom" | "fulfilTo" | "deliveryAddress">;

/** When and where a meal changes hands, or null for foodstuffs. The kitchen's address is given only for an order that is paid and still on. */
export async function handoverOf(order: HandoverOrder): Promise<Handover | null> {
  if (!order.vendorId || !order.fulfilment || !order.fulfilOn) return null;
  const [profile, schedule] = await Promise.all([
    prisma.homeCookProfile.findUnique({ where: { vendorId: order.vendorId }, select: { countryCode: true, regionCode: true } }),
    prisma.kitchenSchedule.findUnique({ where: { vendorId: order.vendorId }, select: { collectionAddress: true, collectionNote: true } }),
  ]);
  const rules = profile ? (await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode)).rules : null;
  const day = new Intl.DateTimeFormat(rules?.dateLocale ?? "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(order.fulfilOn);
  const collecting = order.fulfilment === "COLLECTION";
  const settled = order.status !== "PENDING" && !RELEASED.includes(order.status);
  return {
    kind: order.fulfilment,
    label: collecting ? rules?.words.collection ?? "Collection" : "Delivery",
    date: dateToDay(order.fulfilOn),
    when: `${day}, ${order.fulfilFrom} to ${order.fulfilTo}`,
    address: collecting ? (settled ? schedule?.collectionAddress ?? null : null) : order.deliveryAddress,
    note: collecting && settled ? schedule?.collectionNote ?? null : null,
  };
}
