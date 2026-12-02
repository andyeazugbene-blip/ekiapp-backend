import type { OrderStatus } from "@prisma/client";

import { createDemoRandom, type DemoRandom } from "./demo-random";

/**
 * Plans a demo store's history as plain data: who bought what and when, what
 * state each order is in now, and the reviews left. Nothing here touches the
 * database, so the plan can be tested and is the same for the same seed.
 * Every figure the app shows later is computed from these orders.
 */

export const DEMO_CUSTOMER_NAMES = [
  "Adaeze Okafor", "Kwame Mensah", "Funmilayo Adeyemi", "Chidi Nwosu", "Amara Eze", "Tunde Bakare", "Efua Asante", "Ngozi Obi",
  "Segun Afolabi", "Abena Owusu", "Ifeoma Chukwu", "Kofi Boateng", "Yetunde Ogunleye", "Emeka Udeh", "Akosua Darko", "Bola Adebayo",
  "Nkechi Ibe", "Yaw Ofori", "Temitope Alabi", "Obinna Okeke", "Ama Serwaa", "Damilola Ojo", "Uche Anyanwu", "Esi Quaye",
  "Kemi Adewale", "Ikenna Onyeka", "Adwoa Mensah", "Rotimi Coker", "Chiamaka Nnaji", "Kojo Antwi", "Folake Bello", "Nnamdi Ezeh",
  "Zainab Lawal", "Gbenga Oyelaran", "Ebele Okonkwo", "Fiifi Annan",
] as const;

export const DEMO_REVIEW_COMMENTS = [
  "Arrived well packed and quicker than expected.", "Tastes just like home. Will order again.", "Good quality egusi, very fresh.",
  "Delivery was on time and the vendor kept me updated.", "Great price for the quality.", "Exactly as described.",
  "The garri is lovely and crisp.", "My go-to store now.", "Slightly late, but worth the wait.", "Lovely smoky crayfish.",
] as const;

export type DemoSegment = "loyal" | "regular" | "occasional" | "lapsed" | "new";

export interface PlanCustomer { key: string; segment: DemoSegment }
export interface PlanProduct { key: string; priceMinor: number; popularity: number }

export interface PlannedOrderItem { productKey: string; quantity: number; unitMinor: number }
export interface PlannedOrder {
  key: string;
  customerKey: string;
  createdAt: Date;
  status: OrderStatus;
  items: PlannedOrderItem[];
  subtotalMinor: number;
  deliveryFeeMinor: number;
  discountMinor: number;
  promoCode?: string;
  dispatchedAt?: Date;
  deliveredAt?: Date;
  review?: { rating: number; comment: string; createdAt: Date };
}

export interface HistoryPlan {
  customers: PlanCustomer[];
  orders: PlannedOrder[];
  /** Carts left with items: the abandoned carts automations act on. */
  abandonedCarts: Array<{ customerKey: string; updatedAt: Date; items: Array<{ productKey: string; quantity: number }> }>;
}

const DAY = 24 * 60 * 60 * 1000;

/** How many customers fall into each pattern. Loyal ones order every week or two. */
export function customerSegments(count: number): DemoSegment[] {
  const plan: DemoSegment[] = [];
  for (let i = 0; i < count; i++) {
    const share = i / count;
    plan.push(share < 0.2 ? "loyal" : share < 0.45 ? "regular" : share < 0.7 ? "occasional" : share < 0.85 ? "lapsed" : "new");
  }
  return plan;
}

function orderDates(segment: DemoSegment, days: number, now: number, random: DemoRandom): number[] {
  const dates: number[] = [];
  const start = now - days * DAY;
  if (segment === "loyal") {
    let at = start + random.int(0, 10) * DAY;
    while (at < now) {
      dates.push(at);
      at += random.int(7, 14) * DAY;
    }
  } else if (segment === "regular") {
    for (let i = 0, n = random.int(2, 4); i < n; i++) dates.push(start + random.next() * days * DAY);
  } else if (segment === "occasional") {
    dates.push(start + random.next() * days * DAY);
    if (random.chance(0.4)) dates.push(start + random.next() * days * DAY);
  } else if (segment === "lapsed") {
    // Bought early on and not since: the buyers a win-back message is for.
    for (let i = 0, n = random.int(1, 3); i < n; i++) dates.push(start + random.next() * (days * 0.35) * DAY);
  } else {
    dates.push(now - random.next() * 12 * DAY);
  }
  // Business hours, so timelines look real.
  return dates.map((at) => {
    const day = new Date(at);
    day.setUTCHours(random.int(8, 21), random.int(0, 59), random.int(0, 59), 0);
    return Math.min(day.getTime(), now - 20 * 60 * 1000);
  }).sort((a, b) => a - b);
}

function statusForAge(ageDays: number, random: DemoRandom): OrderStatus {
  if (ageDays < 0.5) return random.chance(0.6) ? "PAID" : "CONFIRMED";
  if (ageDays < 2) return random.pick(["CONFIRMED", "PROCESSING", "PROCESSING"] as const);
  if (ageDays < 4) return random.pick(["DISPATCHED", "IN_TRANSIT", "IN_TRANSIT"] as const);
  if (ageDays < 7) return random.chance(0.7) ? "DELIVERED" : "IN_TRANSIT";
  const roll = random.next();
  if (roll < 0.03) return "CANCELLED";
  if (roll < 0.05) return "REFUNDED";
  return "COMPLETED";
}

export function planHistory(input: {
  seed: number;
  now: Date;
  days: number;
  customerKeys: string[];
  products: PlanProduct[];
  deliveryFeeMinor: number;
  promo?: { code: string; percent: number };
}): HistoryPlan {
  const random = createDemoRandom(input.seed);
  const now = input.now.getTime();
  const segments = customerSegments(input.customerKeys.length);
  const customers = input.customerKeys.map((key, i) => ({ key, segment: segments[i] }));
  const weighted = input.products.flatMap((product) => Array.from({ length: Math.max(1, product.popularity) }, () => product));
  const orders: PlannedOrder[] = [];

  for (const customer of customers) {
    // Each buyer has favourites, so repeat orders look like real reorders.
    const favourites = random.shuffle(weighted).slice(0, 4);
    orderDates(customer.segment, input.days, now, random).forEach((at, index) => {
      const lines = new Map<string, PlannedOrderItem>();
      for (let i = 0, n = random.int(1, 4); i < n; i++) {
        const product = random.chance(0.65) ? random.pick(favourites) : random.pick(weighted);
        const line = lines.get(product.key) ?? { productKey: product.key, quantity: 0, unitMinor: product.priceMinor };
        line.quantity += random.chance(0.75) ? 1 : 2;
        lines.set(product.key, line);
      }
      const items = [...lines.values()];
      const subtotalMinor = items.reduce((sum, line) => sum + line.quantity * line.unitMinor, 0);
      const usePromo = input.promo && index === 0 && random.chance(0.35);
      const discountMinor = usePromo ? Math.round((subtotalMinor * input.promo!.percent) / 100) : 0;
      const ageDays = (now - at) / DAY;
      const status = statusForAge(ageDays, random);
      const shipped = ["DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED"].includes(status);
      const delivered = status === "DELIVERED" || status === "COMPLETED";
      const order: PlannedOrder = {
        key: `${customer.key}:${index}`,
        customerKey: customer.key,
        createdAt: new Date(at),
        status,
        items,
        subtotalMinor,
        deliveryFeeMinor: input.deliveryFeeMinor,
        discountMinor,
        ...(usePromo ? { promoCode: input.promo!.code } : {}),
        ...(shipped ? { dispatchedAt: new Date(at + random.int(18, 40) * 60 * 60 * 1000) } : {}),
        ...(delivered ? { deliveredAt: new Date(at + random.int(2, 4) * DAY) } : {}),
      };
      if (status === "COMPLETED" && random.chance(0.45)) {
        const rating = random.chance(0.7) ? 5 : random.chance(0.75) ? 4 : 3;
        order.review = { rating, comment: random.pick(DEMO_REVIEW_COMMENTS), createdAt: new Date(at + random.int(4, 8) * DAY) };
      }
      orders.push(order);
    });
  }

  // A guaranteed pipeline in the last few days, so every fulfilment stage is on screen
  // whatever the seed: new orders to accept, packing, on the way, just delivered.
  const pipeline: Array<[number, OrderStatus]> = [[0.04, "PAID"], [0.15, "PAID"], [0.35, "CONFIRMED"], [0.9, "PROCESSING"], [1.4, "PROCESSING"], [2.3, "DISPATCHED"], [3.1, "IN_TRANSIT"], [4.5, "DELIVERED"]];
  const active = customers.filter((customer) => customer.segment === "loyal" || customer.segment === "regular");
  pipeline.forEach(([ageDays, status], i) => {
    const customer = active[(i * 5) % active.length];
    const at = now - ageDays * DAY;
    const items = random.shuffle(input.products).slice(0, random.int(1, 3)).map((product) => ({ productKey: product.key, quantity: random.chance(0.7) ? 1 : 2, unitMinor: product.priceMinor }));
    const shipped = status === "DISPATCHED" || status === "IN_TRANSIT" || status === "DELIVERED";
    orders.push({
      key: `${customer.key}:recent:${i}`, customerKey: customer.key, createdAt: new Date(at), status, items,
      subtotalMinor: items.reduce((sum, line) => sum + line.quantity * line.unitMinor, 0), deliveryFeeMinor: input.deliveryFeeMinor, discountMinor: 0,
      ...(shipped ? { dispatchedAt: new Date(at + 20 * 60 * 60 * 1000) } : {}),
      ...(status === "DELIVERED" ? { deliveredAt: new Date(at + 3 * DAY) } : {}),
    });
  });

  const abandonedCarts = customers
    .filter((customer) => customer.segment === "regular" || customer.segment === "new")
    .slice(0, 5)
    .map((customer, i) => ({
      customerKey: customer.key,
      updatedAt: new Date(now - [2, 5, 20, 30, 50][i] * 60 * 60 * 1000),
      items: random.shuffle(input.products).slice(0, random.int(1, 3)).map((product) => ({ productKey: product.key, quantity: random.int(1, 2) })),
    }));

  orders.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return { customers, orders, abandonedCarts };
}
