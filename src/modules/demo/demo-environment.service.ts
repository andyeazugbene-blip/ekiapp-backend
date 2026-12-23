import { randomBytes } from "crypto";

import bcrypt from "bcryptjs";
import { Prisma, type OrderStatus } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { calculatePlatformFee } from "../../shared/pricing";
import { marketCodeToCountryName, resolveMarketCode } from "../../shared/currency";
import { adminDemoShowcaseService } from "../admin/admin-demo-showcase.service";
import { nextProductCode } from "../products/products.service";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { resolveVendorCommission } from "../subscriptions/subscription-plan-utils";
import { DEFAULT_DEMO_CATALOGUE, validateDemoCatalogue, type DemoCatalogue, type DemoCatalogueProduct } from "./demo-catalogue";
import { DEMO_CUSTOMER_NAMES, planHistory, type PlannedOrder } from "./demo-history";
import { purgeDemoActivity, type PurgeResult } from "./demo-purge";
import { detectCartRecovery, detectReorderReminder } from "../automation/automation.detectors";
import { createDemoRandom } from "./demo-random";

/**
 * Reusable demo environments (client request, 2 December 2026).
 *
 * One demo login with a store, fictional customers and a generated history.
 * Every step can run again: a stable key per record (DemoRecord) means a
 * repeat updates what's there instead of adding a copy. Reset removes the
 * activity and keeps the login; restore puts the story back with dates moved
 * to today.
 *
 * Isolation: every account here is isTest, so platform analytics, background
 * jobs, payouts and reports leave it out. Fictional customers use the reserved
 * .invalid domain, which email never sends to. Seeded orders and payments are
 * isTest and carry no provider ids, so no real money is involved.
 */

const DAY = 24 * 60 * 60 * 1000;
const CUSTOMER_COUNT = DEMO_CUSTOMER_NAMES.length;
const DELIVERY_FEE_MINOR = 499;
const PROMO = { code: "WELCOME10", percent: 10 };
const PAID_STATUSES: OrderStatus[] = ["PAID", "CONFIRMED", "PROCESSING", "DISPATCHED", "IN_TRANSIT", "DELIVERED", "COMPLETED"];
const CITIES = ["London", "Manchester", "Birmingham", "Leeds", "Croydon", "Peckham", "Luton", "Leicester", "Bristol", "Nottingham"];

type Step = { label: string; ok: boolean; detail?: string };

interface EnvironmentContext {
  id: string;
  seed: number;
  historyDays: number;
  catalogue: DemoCatalogue;
  includeStatusGallery: boolean;
  owner: { id: string; name: string | null; country: string | null };
  vendor: { id: string; storeName: string; currency: string; country: string | null };
}

const stamp = (value: number) => new Date(value);

type Db = Prisma.TransactionClient | typeof prisma;

async function record(environmentId: string, key: string, db: Db = prisma) {
  return db.demoRecord.findUnique({ where: { environmentId_key: { environmentId, key } } });
}

async function remember(environmentId: string, key: string, model: string, recordId: string, db: Db = prisma) {
  await db.demoRecord.upsert({
    where: { environmentId_key: { environmentId, key } },
    create: { environmentId, key, model, recordId },
    update: { model, recordId },
  });
}

const rememberIn = (db: Db, environmentId: string, key: string, model: string, recordId: string) => remember(environmentId, key, model, recordId, db);

async function loadContext(environmentId: string): Promise<EnvironmentContext> {
  const environment = await prisma.demoEnvironment.findUnique({ where: { id: environmentId } });
  if (!environment) throw new AppError("Demo environment not found", 404);
  const owner = await prisma.user.findUnique({
    where: { id: environment.ownerUserId },
    select: { id: true, name: true, country: true, isTest: true, vendor: { select: { id: true, storeName: true, currency: true, country: true, isTest: true } } },
  });
  if (!owner || !owner.isTest) throw new AppError("This demo's login is missing or isn't a demo account.", 409, undefined, "DEMO_OWNER_INVALID");
  if (!owner.vendor || !owner.vendor.isTest) throw new AppError("This demo account has no demo store.", 409, undefined, "DEMO_STORE_MISSING");
  return {
    id: environment.id,
    seed: environment.seed,
    historyDays: environment.historyDays,
    catalogue: environment.catalogue as unknown as DemoCatalogue,
    includeStatusGallery: environment.includeStatusGallery,
    owner: { id: owner.id, name: owner.name, country: owner.country },
    vendor: owner.vendor,
  };
}

function countryCode(ctx: EnvironmentContext) {
  const raw = ctx.vendor.country ?? ctx.owner.country ?? "GB";
  return resolveMarketCode(raw) ?? raw.trim().toUpperCase();
}

// ── Steps ────────────────────────────────────────────────────────────────

const FULL_PLANS = new Set(["growth", "premium", "pro"]);

async function ensureStore(ctx: EnvironmentContext, actorId: string) {
  // Analytics and marketing tools are plan features, so the demo store needs a plan that has them.
  const plan = await prisma.vendorSubscription.findUnique({ where: { vendorId: ctx.vendor.id }, select: { status: true, sellerPlan: { select: { slug: true } } } });
  if (plan?.status !== "ACTIVE" || !FULL_PLANS.has(plan.sellerPlan?.slug ?? "")) {
    await subscriptionsService.assignVendorPlan(actorId, ctx.vendor.id, { plan: "GROWTH" } as never, "Demo environment");
  }
  await prisma.vendor.update({
    where: { id: ctx.vendor.id },
    data: {
      ...(ctx.catalogue.storeDescription ? { description: ctx.catalogue.storeDescription } : {}),
      ...(ctx.catalogue.city ? { city: ctx.catalogue.city } : {}),
      ...(ctx.catalogue.logo ? { avatar: ctx.catalogue.logo } : {}),
      ...(ctx.catalogue.coverImage ? { coverImage: ctx.catalogue.coverImage } : {}),
      verificationStatus: "VERIFIED",
      verifiedAt: new Date(Date.now() - (ctx.historyDays + 20) * DAY),
    },
  });
  const zones = await prisma.deliveryZone.count({ where: { vendorId: ctx.vendor.id } });
  if (zones === 0) {
    const country = marketCodeToCountryName(countryCode(ctx)) ?? "United Kingdom";
    await prisma.deliveryZone.create({ data: { vendorId: ctx.vendor.id, name: country, country, isActive: true, baseFeeAmount: DELIVERY_FEE_MINOR, feePerKgAmount: 0 } });
  }
}

async function ensureCustomers(ctx: EnvironmentContext): Promise<Map<string, { userId: string; addressId: string; name: string }>> {
  const customers = new Map<string, { userId: string; addressId: string; name: string }>();
  const random = createDemoRandom(ctx.seed + 7);
  const country = marketCodeToCountryName(countryCode(ctx)) ?? "United Kingdom";
  let password: string | null = null;
  for (let i = 0; i < CUSTOMER_COUNT; i++) {
    const key = `customer:${i}`;
    const name = DEMO_CUSTOMER_NAMES[i];
    const city = random.pick(CITIES);
    const existing = await record(ctx.id, key);
    const user = existing ? await prisma.user.findUnique({ where: { id: existing.recordId }, select: { id: true } }) : null;
    let userId = user?.id;
    if (!userId) {
      // Nobody signs in as a fictional customer, so the password is random and never kept.
      password ??= await bcrypt.hash(randomBytes(24).toString("hex"), 10);
      const local = name.toLowerCase().replace(/[^a-z]+/g, ".");
      const created = await prisma.user.create({
        data: {
          email: `${local}.${ctx.id.slice(-6)}${i}@customers.demo.eki.invalid`,
          name, password, role: "BUYER", isTest: true, country, emailVerifiedAt: new Date(),
          marketingConsentAt: i % 3 === 0 ? null : new Date(Date.now() - (ctx.historyDays + 30) * DAY),
          createdAt: new Date(Date.now() - (ctx.historyDays + random.int(5, 120)) * DAY),
        },
        select: { id: true },
      });
      userId = created.id;
      await remember(ctx.id, key, "User", userId);
    }
    let address = await prisma.buyerAddress.findFirst({ where: { buyerId: userId, removedAt: null }, select: { id: true } });
    if (!address) {
      address = await prisma.buyerAddress.create({
        data: { buyerId: userId, recipientName: name, line1: `${random.int(2, 220)} ${random.pick(["High Street", "Church Road", "Park Avenue", "Station Road", "Victoria Road"])}`, city, postalCode: random.pick(["SE15 4QF", "M14 5RQ", "B11 1AA", "LS8 2BQ", "CR0 1NX"]), country, isDefault: true },
        select: { id: true },
      });
    }
    customers.set(key, { userId, addressId: address.id, name });
  }
  return customers;
}

/** Adds or updates each catalogue product by its key. Products no longer in the catalogue are unpublished, not deleted. */
async function upsertCatalogue(ctx: EnvironmentContext): Promise<Map<string, { id: string; product: DemoCatalogueProduct }>> {
  const products = new Map<string, { id: string; product: DemoCatalogueProduct }>();
  const createdAt = new Date(Date.now() - (ctx.historyDays + 10) * DAY);
  for (const product of ctx.catalogue.products) {
    const key = `product:${product.key}`;
    const data = {
      title: product.title,
      description: product.description,
      priceInCents: product.priceMinor,
      costAmount: product.costMinor ?? null,
      costCurrency: product.costMinor !== undefined ? ctx.vendor.currency : null,
      currency: ctx.vendor.currency,
      images: product.images,
      category: product.category,
      stock: product.stock,
      weightGrams: product.weightGrams,
      isActive: true,
      status: "PUBLISHED" as const,
    };
    const existing = await record(ctx.id, key);
    const row = existing ? await prisma.product.findFirst({ where: { id: existing.recordId, vendorId: ctx.vendor.id }, select: { id: true } }) : null;
    if (row) {
      await prisma.product.update({ where: { id: row.id }, data });
      products.set(product.key, { id: row.id, product });
    } else {
      const created = await prisma.product.create({
        data: { ...data, vendorId: ctx.vendor.id, productCode: await nextProductCode(), publishedAt: createdAt, createdAt },
        select: { id: true },
      });
      await remember(ctx.id, key, "Product", created.id);
      products.set(product.key, { id: created.id, product });
    }
  }
  const keep = new Set(ctx.catalogue.products.map((product) => `product:${product.key}`));
  const stale = await prisma.demoRecord.findMany({ where: { environmentId: ctx.id, model: "Product" } });
  const retired = stale.filter((row) => !keep.has(row.key)).map((row) => row.recordId);
  if (retired.length) await prisma.product.updateMany({ where: { id: { in: retired }, vendorId: ctx.vendor.id }, data: { isActive: false, status: "DRAFT" } });
  return products;
}

/**
 * The promo code a bundle or flash sale is bought through, made the same way
 * bundlesService/flashSalesService make one: the saving as a fixed amount,
 * scoped to the deal's products. Without it the deal shows but can't be bought.
 */
async function ensureDealPromo(
  ctx: EnvironmentContext,
  code: string,
  data: { value: number; productIds: string[]; validFrom?: Date; validUntil?: Date | null },
) {
  const fields = { type: "FIXED_AMOUNT" as const, value: data.value, productIds: data.productIds, isActive: true, validFrom: data.validFrom ?? stamp(Date.now() - DAY), validUntil: data.validUntil ?? null };
  return prisma.promoCode.upsert({
    where: { vendorId_code: { vendorId: ctx.vendor.id, code } },
    create: { vendorId: ctx.vendor.id, code, ...fields },
    update: fields,
    select: { id: true },
  });
}

async function ensurePromotions(ctx: EnvironmentContext, products: Map<string, { id: string; product: DemoCatalogueProduct }>) {
  const list = [...products.values()];
  if (list.length === 0) return;
  const now = Date.now();
  const currency = ctx.vendor.currency;
  const promo = await prisma.promoCode.upsert({
    where: { vendorId_code: { vendorId: ctx.vendor.id, code: PROMO.code } },
    create: { vendorId: ctx.vendor.id, code: PROMO.code, type: "PERCENTAGE", value: PROMO.percent, minOrderAmount: 1500, validFrom: stamp(now - ctx.historyDays * DAY), isActive: true, createdAt: stamp(now - ctx.historyDays * DAY) },
    update: { isActive: true, type: "PERCENTAGE", value: PROMO.percent },
  });
  await remember(ctx.id, "promo:welcome", "PromoCode", promo.id);

  const bundleProducts = list.slice(0, Math.min(4, list.length));
  const bundlePrice = Math.round(bundleProducts.reduce((sum, row) => sum + row.product.priceMinor, 0) * 0.85);
  const bundleRecord = await record(ctx.id, "bundle:soup-night");
  const bundleRegular = bundleProducts.reduce((sum, row) => sum + row.product.priceMinor, 0);
  const bundlePromo = await ensureDealPromo(ctx, "BUNDLESOUPNIGHT", { value: bundleRegular - bundlePrice, productIds: bundleProducts.map((row) => row.id) });
  const bundleData = { name: "Soup Night Bundle", bundlePriceMinor: bundlePrice, currency, isActive: true, promoCodeId: bundlePromo.id };
  let bundleId = bundleRecord ? (await prisma.bundle.findUnique({ where: { id: bundleRecord.recordId }, select: { id: true } }))?.id : undefined;
  if (bundleId) {
    await prisma.bundle.update({ where: { id: bundleId }, data: bundleData });
    await prisma.bundleItem.deleteMany({ where: { bundleId } });
  } else {
    bundleId = (await prisma.bundle.create({ data: { ...bundleData, vendorId: ctx.vendor.id }, select: { id: true } })).id;
    await remember(ctx.id, "bundle:soup-night", "Bundle", bundleId);
  }
  await prisma.bundleItem.createMany({ data: bundleProducts.map((row) => ({ bundleId: bundleId!, productId: row.id })) });

  // One flash sale running now and one starting soon, so both states can be shown.
  const sales = [
    { key: "flash:now", code: "FLASHNOW", row: list[1] ?? list[0], startsAt: now - DAY, endsAt: now + 2 * DAY, percent: 20 },
    { key: "flash:soon", code: "FLASHSOON", row: list[3] ?? list[0], startsAt: now + 3 * DAY, endsAt: now + 5 * DAY, percent: 15 },
  ];
  for (const sale of sales) {
    const salePriceMinor = Math.round(sale.row.product.priceMinor * (1 - sale.percent / 100));
    const salePromo = await ensureDealPromo(ctx, sale.code, { value: sale.row.product.priceMinor - salePriceMinor, productIds: [sale.row.id], validFrom: stamp(sale.startsAt), validUntil: stamp(sale.endsAt) });
    const data = { productId: sale.row.id, salePriceMinor, currency, startsAt: stamp(sale.startsAt), endsAt: stamp(sale.endsAt), isActive: true, promoCodeId: salePromo.id };
    const existing = await record(ctx.id, sale.key);
    const found = existing ? await prisma.flashSale.findUnique({ where: { id: existing.recordId }, select: { id: true } }) : null;
    if (found) await prisma.flashSale.update({ where: { id: found.id }, data });
    else await remember(ctx.id, sale.key, "FlashSale", (await prisma.flashSale.create({ data: { ...data, vendorId: ctx.vendor.id }, select: { id: true } })).id);
  }
  return promo.id;
}

/** Writes the planned history. Runs once per reset: a second populate leaves it as it is. */
async function writeHistory(
  db: Db,
  ctx: EnvironmentContext,
  customers: Map<string, { userId: string; addressId: string; name: string }>,
  products: Map<string, { id: string; product: DemoCatalogueProduct }>,
  promoId: string | undefined,
) {
  if (await record(ctx.id, "history", db)) return { orders: 0, skipped: true };
  const plan = planHistory({
    seed: ctx.seed,
    now: new Date(),
    days: ctx.historyDays,
    customerKeys: [...customers.keys()],
    products: [...products.values()].map(({ product }) => ({ key: product.key, priceMinor: product.priceMinor, popularity: product.popularity ?? 5 })),
    deliveryFeeMinor: DELIVERY_FEE_MINOR,
    promo: PROMO,
  });
  const commission = await resolveVendorCommission(ctx.vendor.id).catch(() => null);
  const feeBps = commission?.platformFeeBps ?? 800;
  const currency = ctx.vendor.currency;
  const zone = await db.deliveryZone.findFirst({ where: { vendorId: ctx.vendor.id }, select: { id: true } });

  // Ids are made here, so each planned order is matched to its row without relying on insert order.
  const ids = plan.orders.map(() => `c${Date.now().toString(36)}${randomBytes(8).toString("hex")}`);
  // Same "Eki-" shape a real checkout gives, so the vendor's Orders list never shows a raw row id.
  // Two characters longer than checkout's, because the whole batch is inserted at once.
  const orderNumbers = plan.orders.map(() => `Eki-${randomBytes(4).toString("hex").slice(0, 7).toUpperCase()}`);
  const orders = await db.order.createManyAndReturn({
    data: plan.orders.map((order, index) => {
      const customer = customers.get(order.customerKey)!;
      const subtotal = order.subtotalMinor - order.discountMinor;
      const platformFee = calculatePlatformFee(subtotal, feeBps);
      const total = subtotal + order.deliveryFeeMinor;
      return {
        id: ids[index], orderNumber: orderNumbers[index], isTest: true, buyerId: customer.userId, vendorId: ctx.vendor.id, status: order.status,
        subtotalAmount: subtotal, deliveryFeeAmount: order.deliveryFeeMinor, platformFeeAmount: platformFee, vendorEarnings: total - platformFee,
        commissionBps: feeBps, totalAmount: total, currency, checkoutCurrency: currency, deliveryZoneId: zone?.id ?? null,
        deliveryAddress: customer.name, deliveredAt: order.deliveredAt ?? null,
        vendorConfirmedAt: order.status === "PAID" ? null : stamp(order.createdAt.getTime() + 2 * 60 * 60 * 1000),
        createdAt: order.createdAt, updatedAt: order.deliveredAt ?? order.dispatchedAt ?? order.createdAt,
      };
    }),
    select: { id: true, createdAt: true, buyerId: true, status: true, subtotalAmount: true, totalAmount: true, platformFeeAmount: true, vendorEarnings: true },
  });
  const byId = new Map(orders.map((row) => [row.id, row]));
  const pairs = plan.orders.map((planned, i) => ({ planned, row: byId.get(ids[i])! }));

  await db.orderItem.createMany({
    data: pairs.flatMap(({ planned, row }) => planned.items.map((item) => {
      const product = products.get(item.productKey)!;
      return {
        orderId: row.id, productId: product.id, vendorId: ctx.vendor.id, quantity: item.quantity, unitAmount: item.unitMinor, totalAmount: item.unitMinor * item.quantity,
        // Unit cost: analytics multiplies by quantity.
        costAmount: product.product.costMinor ?? null, costCurrency: product.product.costMinor !== undefined ? currency : null,
        currency, productTitle: product.product.title, createdAt: planned.createdAt,
      };
    })),
  });
  await db.payment.createMany({
    data: pairs.filter(({ planned }) => planned.status !== "CANCELLED").map(({ planned, row }) => ({
      orderId: row.id, amount: row.totalAmount, platformFeeAmount: row.platformFeeAmount, vendorEarningsAmount: row.vendorEarnings, commissionBps: feeBps,
      currency, status: "SUCCEEDED" as const, provider: "demo", providerStatus: "succeeded", paymentMethodType: "card", isTest: true,
      processedAt: stamp(planned.createdAt.getTime() + 60 * 1000), createdAt: planned.createdAt,
    })),
  });
  await db.shipment.createMany({
    data: pairs.filter(({ planned }) => planned.dispatchedAt).map(({ planned, row }) => ({
      orderId: row.id, vendorId: ctx.vendor.id, carrier: "Royal Mail", trackingNumber: `DM${row.id.slice(-9).toUpperCase()}GB`,
      status: planned.deliveredAt ? ("DELIVERED" as const) : ("IN_TRANSIT" as const), dispatchedAt: planned.dispatchedAt!, deliveredAt: planned.deliveredAt ?? null,
      estimatedDeliveryAt: stamp(planned.dispatchedAt!.getTime() + 2 * DAY), createdAt: planned.dispatchedAt!,
    })),
  });
  await db.review.createMany({
    data: pairs.filter(({ planned }) => planned.review).map(({ planned, row }) => ({
      buyerId: row.buyerId, vendorId: ctx.vendor.id, productId: products.get(planned.items[0].productKey)!.id, orderId: row.id,
      rating: planned.review!.rating, comment: planned.review!.comment, status: "APPROVED" as const, createdAt: planned.review!.createdAt,
    })),
  });
  if (promoId) {
    const redeemed = pairs.filter(({ planned }) => planned.promoCode);
    await db.promoRedemption.createMany({ data: redeemed.map(({ planned, row }) => ({ promoCodeId: promoId, buyerId: row.buyerId, orderId: row.id, discountAmount: planned.discountMinor, createdAt: planned.createdAt })) });
    await db.promoCode.update({ where: { id: promoId }, data: { usedCount: redeemed.length } });
  }

  // The vendor's balance comes from the same orders: completed ones are available, the rest pending.
  const paid = pairs.filter(({ planned }) => PAID_STATUSES.includes(planned.status));
  const available = paid.filter(({ planned }) => planned.status === "COMPLETED").reduce((sum, { row }) => sum + row.vendorEarnings, 0);
  const pending = paid.filter(({ planned }) => planned.status !== "COMPLETED").reduce((sum, { row }) => sum + row.vendorEarnings, 0);
  const wallet = await db.wallet.upsert({
    where: { vendorId: ctx.vendor.id },
    create: { vendorId: ctx.vendor.id, currency, availableBalance: available, pendingBalance: pending },
    update: { currency, availableBalance: available, pendingBalance: pending },
  });
  await db.walletTransaction.createMany({
    data: paid.map(({ planned, row }) => ({
      walletId: wallet.id, vendorId: ctx.vendor.id, orderId: row.id, currency, amount: row.vendorEarnings,
      type: planned.status === "COMPLETED" ? ("PENDING_TO_AVAILABLE" as const) : ("PAYMENT_PENDING_CREDIT" as const),
      description: `Order ${row.id.slice(-6).toUpperCase()}`, createdAt: planned.deliveredAt ?? planned.createdAt,
    })),
  });

  await rememberIn(db, ctx.id, "history", "Order", String(orders.length));
  return { orders: orders.length, skipped: false, plan, rows: pairs };
}

/** Carts, automations, notifications and vendor offers, all derived from the history. */
async function writeEngagement(
  db: Db,
  ctx: EnvironmentContext,
  customers: Map<string, { userId: string; addressId: string; name: string }>,
  products: Map<string, { id: string; product: DemoCatalogueProduct }>,
  history: Awaited<ReturnType<typeof writeHistory>>,
) {
  if (await record(ctx.id, "engagement", db)) return;
  if (!("plan" in history) || !history.plan) return;
  const now = Date.now();
  const { plan, rows } = history;
  const runs: Prisma.AutomationRunCreateManyInput[] = [];
  const key = (suffix: string) => `demo:${ctx.id}:${suffix}`;

  for (const [index, cart] of plan.abandonedCarts.entries()) {
    const customer = customers.get(cart.customerKey)!;
    const created = await db.cart.upsert({ where: { buyerId: customer.userId }, create: { buyerId: customer.userId, updatedAt: cart.updatedAt }, update: { updatedAt: cart.updatedAt } });
    await db.cartItem.deleteMany({ where: { cartId: created.id } });
    await db.cartItem.createMany({ data: cart.items.map((item) => ({ cartId: created.id, productId: products.get(item.productKey)!.id, quantity: item.quantity, createdAt: cart.updatedAt })) });
    const hours = (now - cart.updatedAt.getTime()) / (60 * 60 * 1000);
    runs.push({
      type: "CART_RECOVERY", vendorId: ctx.vendor.id, recipientUserId: customer.userId, dedupeKey: key(`cart:${index}`), isTest: true,
      status: hours >= 4 ? "SENT" : "SCHEDULED", eligibleAt: cart.updatedAt,
      scheduledFor: stamp(cart.updatedAt.getTime() + 3 * 60 * 60 * 1000), sentAt: hours >= 4 ? stamp(cart.updatedAt.getTime() + 3 * 60 * 60 * 1000) : null,
      data: { cartItems: cart.items.length }, createdAt: cart.updatedAt,
    });
  }

  // Reminders go to buyers who bought before; some of those buyers then ordered again.
  const lastOrderBy = new Map<string, { at: Date; id: string }>();
  for (const { planned, row } of rows) lastOrderBy.set(planned.customerKey, { at: planned.createdAt, id: row.id });
  const segments = new Map(plan.customers.map((customer) => [customer.key, customer.segment]));
  let reminder = 0;
  for (const { planned } of rows) {
    if (segments.get(planned.customerKey) !== "loyal" || reminder >= 14) continue;
    const at = planned.createdAt.getTime() - 2 * DAY;
    if (at < now - ctx.historyDays * DAY) continue;
    runs.push({
      type: "REORDER_REMINDER", vendorId: ctx.vendor.id, recipientUserId: customers.get(planned.customerKey)!.userId, dedupeKey: key(`reorder:${reminder++}`), isTest: true,
      status: "SENT", eligibleAt: stamp(at), scheduledFor: stamp(at), sentAt: stamp(at), createdAt: stamp(at),
    });
  }
  rows.filter(({ planned }) => planned.status === "COMPLETED").slice(-10).forEach(({ planned }, i) => {
    const at = (planned.deliveredAt ?? planned.createdAt).getTime() + DAY;
    runs.push({ type: "REVIEW_REQUEST", vendorId: ctx.vendor.id, recipientUserId: customers.get(planned.customerKey)!.userId, dedupeKey: key(`review:${i}`), isTest: true, status: at < now ? "SENT" : "SCHEDULED", eligibleAt: stamp(at), scheduledFor: stamp(at), sentAt: at < now ? stamp(at) : null, createdAt: stamp(at) });
  });
  plan.customers.filter((customer) => customer.segment === "lapsed").slice(0, 4).forEach((customer, i) => {
    runs.push({ type: "BUYER_WIN_BACK", vendorId: ctx.vendor.id, recipientUserId: customers.get(customer.key)!.userId, dedupeKey: key(`winback:${i}`), isTest: true, status: "SCHEDULED", eligibleAt: stamp(now - DAY), scheduledFor: stamp(now + (i + 1) * DAY), createdAt: stamp(now - DAY) });
  });
  const lowStock = [...products.values()].filter(({ product }) => product.stock < 10);
  lowStock.forEach(({ product }, i) => {
    runs.push({ type: "LOW_STOCK_ALERT", vendorId: ctx.vendor.id, recipientUserId: ctx.owner.id, dedupeKey: key(`lowstock:${i}`), isTest: true, status: "SENT", eligibleAt: stamp(now - 6 * 60 * 60 * 1000), sentAt: stamp(now - 6 * 60 * 60 * 1000), data: { productTitle: product.title, stock: product.stock }, createdAt: stamp(now - 6 * 60 * 60 * 1000) });
  });
  await db.automationRun.createMany({ data: runs });

  // In-app notifications for the vendor. No delivery rows, so nothing is pushed or emailed.
  const recent = rows.filter(({ planned }) => planned.status === "PAID" || planned.status === "CONFIRMED").slice(-6);
  await db.notification.createMany({
    data: [
      ...recent.map(({ planned, row }, i) => ({
        userId: ctx.owner.id, type: "ORDER_PAID" as const, title: "New order",
        body: `${customers.get(planned.customerKey)!.name.split(" ")[0]} placed an order: ${planned.items.length} item${planned.items.length > 1 ? "s" : ""}.`,
        data: { orderId: row.id }, entityType: "Order", entityId: row.id, readAt: i < recent.length - 3 ? planned.createdAt : null, createdAt: planned.createdAt,
      })),
      ...lowStock.map(({ product }) => ({ userId: ctx.owner.id, type: "INVENTORY_ALERT" as const, title: "Low stock", body: `${product.title}: ${product.stock} left.`, createdAt: stamp(now - 6 * 60 * 60 * 1000) })),
    ],
  });

  // Personalised offers to three loyal buyers, sent from the vendor's chat, with one reply.
  const loyal = plan.customers.filter((customer) => customer.segment === "loyal").slice(0, 3);
  for (const [i, customer] of loyal.entries()) {
    const buyer = customers.get(customer.key)!;
    const last = lastOrderBy.get(customer.key);
    if (!last) continue;
    const sentAt = stamp(now - (i + 2) * DAY);
    const conversation = await db.conversation.create({
      data: { participantA: buyer.userId, participantB: ctx.owner.id, orderId: last.id, lastMessageAt: i === 0 ? stamp(sentAt.getTime() + 3 * 60 * 60 * 1000) : sentAt, createdAt: last.at },
    });
    await db.message.createMany({
      data: [
        { conversationId: conversation.id, senderId: ctx.owner.id, text: `Hi ${buyer.name.split(" ")[0]}, thanks for being a regular. Here's 10% off your next order with code ${PROMO.code}.`, createdAt: sentAt, readAt: sentAt },
        ...(i === 0 ? [{ conversationId: conversation.id, senderId: buyer.userId, text: "Thank you! Ordering this weekend.", createdAt: stamp(sentAt.getTime() + 3 * 60 * 60 * 1000) }] : []),
      ],
    });
  }
  await rememberIn(db, ctx.id, "engagement", "AutomationRun", String(runs.length));
}

/**
 * How often a demo buyer can choose to receive the Weekly Pantry Box. Before
 * 9 Dec 2026 the offer was created with none, so no demo buyer could
 * subscribe: the server answered "Frequency not offered".
 */
const DEMO_OFFER_FREQUENCIES = ["WEEKLY", "BIWEEKLY", "MONTHLY"] as const;

async function writeSubscriptions(
  db: Db,
  ctx: EnvironmentContext,
  customers: Map<string, { userId: string; addressId: string; name: string }>,
  products: Map<string, { id: string; product: DemoCatalogueProduct }>,
  history: Awaited<ReturnType<typeof writeHistory>>,
) {
  if (await record(ctx.id, "subscriptions", db)) {
    // Repair offers made before the frequencies were set; running Populate again fixes them.
    const offerRecord = await record(ctx.id, "offer:pantry", db);
    if (offerRecord) {
      await db.subscriptionOffer.updateMany({ where: { id: offerRecord.recordId, frequencies: { isEmpty: true } }, data: { frequencies: [...DEMO_OFFER_FREQUENCIES] } });
    }
    return;
  }
  const list = [...products.values()].slice(0, 4);
  if (list.length === 0) return;
  const now = Date.now();
  const offer = await db.subscriptionOffer.create({
    data: { vendorId: ctx.vendor.id, title: "Weekly Pantry Box", description: "Your essentials, delivered on a schedule. Skip or pause any time.", discountPercent: 5, fulfilmentMethod: "DELIVERY", frequencies: [...DEMO_OFFER_FREQUENCIES], createdAt: stamp(now - ctx.historyDays * DAY) },
  });
  await db.subscriptionOfferProduct.createMany({ data: list.map((row) => ({ offerId: offer.id, productId: row.id })) });
  await rememberIn(db, ctx.id, "offer:pantry", "SubscriptionOffer", offer.id);

  const rows = "rows" in history && history.rows ? history.rows : [];
  const states = ["ACTIVE", "ACTIVE", "ACTIVE", "ACTIVE", "ACTIVE", "ACTIVE", "PAUSED", "CANCELLED"] as const;
  const subscribers = [...customers.entries()].slice(0, states.length);
  for (const [i, [customerKey, customer]] of subscribers.entries()) {
    const status = states[i];
    const frequency = i % 3 === 0 ? ("MONTHLY" as const) : ("WEEKLY" as const);
    const sub = await db.buyerSubscription.create({
      data: {
        buyerId: customer.userId, offerId: offer.id, status, frequency, deliveryAddressId: customer.addressId,
        nextRenewalAt: status === "ACTIVE" ? stamp(now + (i + 1) * DAY) : null, recurringConsentAt: stamp(now - 60 * DAY),
        pausedAt: status === "PAUSED" ? stamp(now - 5 * DAY) : null, pausedReason: status === "PAUSED" ? "buyer" : null, pausedUntil: status === "PAUSED" ? stamp(now + 14 * DAY) : null,
        cancelledAt: status === "CANCELLED" ? stamp(now - 10 * DAY) : null, cancelReason: status === "CANCELLED" ? "Moving house" : null,
        createdAt: stamp(now - 60 * DAY),
        items: { create: list.slice(0, 2 + (i % 3)).map((row) => ({ productId: row.id, quantity: 1 })) },
      },
    });
    const basket = list.slice(0, 2 + (i % 3));
    const renewalItems = basket.map((row) => ({ productId: row.id, quantity: 1, previousUnitPrice: row.product.priceMinor, currentUnitPrice: row.product.priceMinor, currency: ctx.vendor.currency, stockAvailable: true }));
    const subtotal = basket.reduce((sum, row) => sum + row.product.priceMinor, 0);
    // A past renewal that became one of this buyer's real history orders.
    const pastOrder = [...rows].reverse().find(({ planned }) => planned.customerKey === customerKey && planned.status === "COMPLETED");
    if (pastOrder) {
      await db.renewal.create({ data: { subscriptionId: sub.id, cycleDate: pastOrder.planned.createdAt, status: "ORDER_CREATED", orderId: pastOrder.row.id, subtotalAmount: pastOrder.row.subtotalAmount, currency: ctx.vendor.currency, stockConfirmedAt: pastOrder.planned.createdAt, items: { create: renewalItems } } });
    }
    if (status === "ACTIVE") {
      await db.renewal.create({ data: { subscriptionId: sub.id, cycleDate: stamp(now + (i + 1) * DAY), status: i === 1 ? "AWAITING_STOCK" : "SCHEDULED", awaitingStockSince: i === 1 ? new Date() : null, subtotalAmount: subtotal, currency: ctx.vendor.currency, items: { create: renewalItems } } });
    }
  }
  await rememberIn(db, ctx.id, "subscriptions", "BuyerSubscription", String(subscribers.length));
}

async function writeCommunityBuys(db: Db, ctx: EnvironmentContext, customers: Map<string, { userId: string; addressId: string; name: string }>, products: Map<string, { id: string; product: DemoCatalogueProduct }>) {
  const now = Date.now();
  const code = countryCode(ctx);
  const organiser = (await db.organiserProfile.findUnique({ where: { userId: ctx.owner.id }, select: { id: true } }))
    ?? (await db.organiserProfile.create({ data: { userId: ctx.owner.id, country: code }, select: { id: true } }));
  const list = [...products.values()];
  const people = [...customers.values()];
  const specs = [
    { title: "Bulk Garri for the Community", product: list[1] ?? list[0], shares: 16, joined: 12, status: "LIVE" as const, deadline: now + 4 * DAY },
    { title: "Stockfish Share, Family Size", product: list[4] ?? list[0], shares: 4, joined: 4, status: "LIVE" as const, deadline: now + 12 * DAY },
    { title: "Egusi Bulk Buy, December", product: list[0], shares: 22, joined: 15, status: "COMPLETED" as const, deadline: now - 20 * DAY },
    // One cow, butchered and split into 40 equal shares of about 5 kg each.
    // Goal and maximum are both 40: a cow can't be split into more shares.
    {
      title: "Cow Meat Share", product: list[0], shares: 26, joined: 18, status: "LIVE" as const, deadline: now + 6 * DAY,
      override: {
        description: "We're buying one whole grass-fed cow from a farm we know and splitting it into 40 equal shares of about 5 kg — mixed cuts, bone-in, butchered and bagged. Collection from the organiser on the day the meat arrives. Up to 4 shares each.",
        pricePerShareMinor: 4500, minimumShares: 30, goalShares: 40, maximumShares: 40, perBuyerMaxShares: 4, unit: "share (about 5 kg)", quantityPerOrder: 1, images: [] as string[],
      },
    },
  ];
  for (const [i, spec] of specs.entries()) {
    // Each campaign is remembered on its own, so populating again adds a new one without repeating the rest.
    const existing = await record(ctx.id, `campaign:${i}`, db);
    if (existing) {
      // Demo campaigns are never closed by the scheduler, so a live one just stops taking pledges at its
      // deadline. Populating again reopens it when that has passed or is less than two days away.
      if (spec.status === "LIVE") {
        await db.communityCampaign.updateMany({ where: { id: existing.recordId, status: "LIVE", deadline: { lt: stamp(now + 2 * DAY) } }, data: { deadline: stamp(spec.deadline) } });
      }
      continue;
    }
    const override = "override" in spec ? spec.override : undefined;
    const price = override?.pricePerShareMinor ?? Math.round(spec.product.product.priceMinor * 4 * 0.8);
    const completed = spec.status === "COMPLETED";
    const campaign = await db.communityCampaign.create({
      data: {
        organiserId: organiser.id, title: spec.title, description: override?.description ?? `Join neighbours to buy ${spec.product.product.title} in bulk at a lower price. Collection from the organiser.`,
        country: code, currency: ctx.vendor.currency.toUpperCase(), targetAmount: (override?.minimumShares ?? 10) * price, status: spec.status, pricePerShareMinor: price,
        minimumShares: override?.minimumShares ?? 10, goalShares: override?.goalShares ?? 20, maximumShares: override?.maximumShares ?? 30,
        perBuyerMaxShares: override?.perBuyerMaxShares ?? null, unit: override?.unit ?? "share", quantityPerOrder: override?.quantityPerOrder ?? 4,
        images: override?.images ?? spec.product.product.images,
        deadline: stamp(spec.deadline), deliveryPreference: "COLLECTION", fulfilmentOwner: "SELF",
        collectionAddressLine1: "14 Rye Lane", collectionCity: ctx.catalogue.city ?? "London", collectionPostcode: "SE15 5BY",
        confirmedShares: spec.shares, paidTotal: completed ? spec.shares * price : 0, publishedAt: stamp(spec.deadline - 21 * DAY),
        termsLockedAt: stamp(spec.deadline - 20 * DAY), fundingOutcome: completed ? "GOAL_REACHED" : "PENDING", closedAt: completed ? stamp(spec.deadline) : null,
        createdAt: stamp(spec.deadline - 22 * DAY),
      },
      select: { id: true },
    });
    await rememberIn(db, ctx.id, `campaign:${i}`, "CommunityCampaign", campaign.id);
    let remaining = spec.shares;
    for (let p = 0; p < spec.joined; p++) {
      // Stepping by 7 through 36 people never repeats, so nobody joins the same campaign twice.
      const person = people[(p * 7 + i * 11) % people.length];
      const perBuyerMax = override?.perBuyerMaxShares ?? Infinity;
      const quantity = Math.min(perBuyerMax, p === spec.joined - 1 ? remaining : Math.max(1, Math.min(remaining - (spec.joined - p - 1), p % 3 === 0 ? 2 : 1)));
      if (quantity <= 0) break;
      remaining -= quantity;
      const joinedAt = stamp(spec.deadline - (20 - p) * DAY);
      const participant = await db.campaignParticipant.create({ data: { campaignId: campaign.id, userId: person.userId, joinedAt }, select: { id: true } });
      await db.campaignContribution.create({ data: { campaignId: campaign.id, participantId: participant.id, amount: quantity * price, currency: ctx.vendor.currency.toUpperCase(), quantity, status: completed ? "PAID" : "PLEDGED", createdAt: joinedAt } });
    }
    // The share counter always equals what the participants actually hold.
    const allocated = spec.shares - remaining;
    await db.communityCampaign.update({ where: { id: campaign.id }, data: { confirmedShares: allocated, paidTotal: completed ? allocated * price : 0 } });
    if (completed) {
      await db.campaignFulfilment.create({ data: { campaignId: campaign.id, status: "COMPLETED", method: "COLLECTION", notes: "Collected by every participant." } });
    }
  }
  await rememberIn(db, ctx.id, "community", "CommunityCampaign", String(specs.length));
}

/**
 * Copies listing edits made in the app back into the catalogue, so a reset,
 * restore or populate keeps them. A vendor naturally adds photos and fixes
 * details in the app itself. Stock isn't copied, because filming changes it.
 *
 * Listings added in the app join the catalogue under a new key only with
 * `includeNew`. Reset removes the store's listings first, so they come back
 * once. Populate leaves them in place, so adding them would duplicate them.
 */
async function captureStoreIntoCatalogue(ctx: EnvironmentContext, { includeNew }: { includeNew: boolean }): Promise<number> {
  const rows = await prisma.product.findMany({
    where: { vendorId: ctx.vendor.id },
    select: { id: true, title: true, description: true, priceInCents: true, costAmount: true, weightGrams: true, category: true, stock: true, images: true, isActive: true },
  });
  if (rows.length === 0) return 0;
  const keyById = new Map((await prisma.demoRecord.findMany({ where: { environmentId: ctx.id, model: "Product" } })).map((r) => [r.recordId, r.key.replace(/^product:/, "")]));
  const products = [...ctx.catalogue.products];
  const byKey = new Map(products.map((p, i) => [p.key, i]));
  const used = new Set(products.map((p) => p.key));
  let changed = 0;
  for (const row of rows) {
    const key = keyById.get(row.id);
    const fromApp = {
      title: row.title,
      description: row.description ?? "",
      priceMinor: row.priceInCents,
      ...(row.costAmount !== null ? { costMinor: row.costAmount } : {}),
      weightGrams: row.weightGrams && row.weightGrams > 0 ? row.weightGrams : 500,
      category: row.category?.trim() || "Other",
      images: row.images.filter((url) => /^https:\/\//.test(url)),
    };
    if (key && byKey.has(key)) {
      const index = byKey.get(key)!;
      const before = JSON.stringify(products[index]);
      products[index] = { ...products[index], ...fromApp };
      if (JSON.stringify(products[index]) !== before) changed++;
    } else if (includeNew && !key && row.isActive && fromApp.priceMinor > 0) {
      const base = row.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "product";
      let candidate = base;
      for (let n = 2; used.has(candidate); n++) candidate = `${base}-${n}`;
      used.add(candidate);
      products.push({ key: candidate, ...fromApp, stock: Math.max(row.stock, 1), popularity: 5 });
      changed++;
    }
  }
  if (changed) {
    const catalogue = validateDemoCatalogue({ ...ctx.catalogue, products });
    await prisma.demoEnvironment.update({ where: { id: ctx.id }, data: { catalogue: catalogue as unknown as Prisma.InputJsonValue } });
    ctx.catalogue = catalogue;
  }
  return changed;
}

/** Live figures, counted from the seeded records, never stored. */
async function summarise(ctx: EnvironmentContext) {
  const since30 = new Date(Date.now() - 30 * DAY);
  const since90 = new Date(Date.now() - 90 * DAY);
  const [orders, revenue30, revenue90, buyers, products, carts, subscriptions, campaigns] = await Promise.all([
    prisma.order.count({ where: { vendorId: ctx.vendor.id } }),
    prisma.order.aggregate({ where: { vendorId: ctx.vendor.id, status: { in: PAID_STATUSES }, createdAt: { gte: since30 } }, _sum: { totalAmount: true } }),
    prisma.order.aggregate({ where: { vendorId: ctx.vendor.id, status: { in: PAID_STATUSES }, createdAt: { gte: since90 } }, _sum: { totalAmount: true } }),
    prisma.order.groupBy({ by: ["buyerId"], where: { vendorId: ctx.vendor.id } }),
    prisma.product.count({ where: { vendorId: ctx.vendor.id, isActive: true } }),
    prisma.cart.count({ where: { items: { some: { product: { vendorId: ctx.vendor.id } } } } }),
    prisma.buyerSubscription.count({ where: { offer: { vendorId: ctx.vendor.id }, status: "ACTIVE" } }),
    prisma.communityCampaign.count({ where: { organiser: { userId: ctx.owner.id } } }),
  ]);
  return {
    orders, buyers: buyers.length, products, abandonedCarts: carts, activeSubscriptions: subscriptions, communityBuys: campaigns,
    revenueLast30Days: revenue30._sum.totalAmount ?? 0, revenueLast90Days: revenue90._sum.totalAmount ?? 0, currency: ctx.vendor.currency,
  };
}

async function finish(environmentId: string, action: string, steps: Step[], extra: Record<string, unknown> = {}) {
  const ctx = await loadContext(environmentId);
  const summary = await summarise(ctx);
  const result = { steps, summary, ...extra } as Prisma.InputJsonValue;
  await prisma.demoEnvironment.update({ where: { id: environmentId }, data: { lastAction: action, lastActionAt: new Date(), lastResult: result } });
  return { steps, summary, ...extra };
}

async function demoRoots(ctx: EnvironmentContext) {
  const customerIds = (await prisma.demoRecord.findMany({ where: { environmentId: ctx.id, model: "User" }, select: { recordId: true } })).map((row) => row.recordId);
  // The status gallery's companion store, if one was made for this login.
  const companions = await prisma.communityCampaign.findMany({
    where: { adminIssueNotes: { startsWith: `demo_gallery:${ctx.owner.id}:` } },
    select: { organiser: { select: { userId: true } } },
  });
  const userIds = [...new Set([ctx.owner.id, ...customerIds, ...companions.map((row) => row.organiser.userId)])];
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, isTest: true, vendor: { select: { id: true, isTest: true } }, supplierAccount: { select: { id: true } }, organiserProfile: { select: { id: true } } } });
  // Safety: a reset only ever reaches demo records.
  const real = users.filter((user) => !user.isTest || (user.vendor && !user.vendor.isTest));
  if (real.length) throw new AppError("This demo is linked to a real account, so it can't be reset.", 409, undefined, "DEMO_RESET_REAL_ACCOUNT");
  return {
    User: users.map((user) => user.id),
    Vendor: users.flatMap((user) => (user.vendor ? [user.vendor.id] : [])),
    SupplierAccount: users.flatMap((user) => (user.supplierAccount ? [user.supplierAccount.id] : [])),
    OrganiserProfile: users.flatMap((user) => (user.organiserProfile ? [user.organiserProfile.id] : [])),
  };
}

export const DEMO_REMINDER_TYPES = ["CART_RECOVERY", "REORDER_REMINDER"] as const;
export type DemoReminderType = (typeof DEMO_REMINDER_TYPES)[number];

export const demoEnvironmentService = {
  /**
   * Runs the real abandoned-cart and reorder detectors for this demo store
   * now, instead of waiting for the store's reminder delay. Only demo
   * (isTest) buyers are reached. Consent, dedupe, frequency caps and every
   * delivery channel work exactly as in the scheduled sweep, and the result
   * lists each reminder with what happened to it.
   */
  async sendRemindersNow(id: string, types: DemoReminderType[] = [...DEMO_REMINDER_TYPES]) {
    const ctx = await loadContext(id);
    await demoRoots(ctx); // refuses if this demo is tied to a real account
    const startedAt = new Date();
    const scope = { vendorId: ctx.vendor.id, ignoreWait: true, bypassQuietHours: true, testRecipientsOnly: true };
    const scheduled: Partial<Record<DemoReminderType, number>> = {};
    if (types.includes("CART_RECOVERY")) scheduled.CART_RECOVERY = await detectCartRecovery(scope);
    if (types.includes("REORDER_REMINDER")) scheduled.REORDER_REMINDER = await detectReorderReminder(scope);
    const runs = await prisma.automationRun.findMany({
      where: { vendorId: ctx.vendor.id, type: { in: types }, updatedAt: { gte: startedAt } },
      select: { id: true, type: true, status: true, suppressedReason: true, failureReason: true, channelResults: true, recipient: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    });
    return {
      scheduled,
      runs: runs.map((run) => ({
        id: run.id,
        type: run.type,
        status: run.status,
        recipientName: run.recipient.name,
        reason: run.suppressedReason ?? run.failureReason ?? null,
        channels: run.channelResults,
      })),
    };
  },

  async list() {
    const environments = await prisma.demoEnvironment.findMany({ orderBy: { createdAt: "desc" } });
    const owners = await prisma.user.findMany({ where: { id: { in: environments.map((row) => row.ownerUserId) } }, select: { id: true, email: true, name: true, vendor: { select: { storeName: true } } } });
    const byId = new Map(owners.map((owner) => [owner.id, owner]));
    return environments.map((row) => ({
      id: row.id, name: row.name, ownerUserId: row.ownerUserId, ownerEmail: byId.get(row.ownerUserId)?.email ?? null, storeName: byId.get(row.ownerUserId)?.vendor?.storeName ?? null,
      historyDays: row.historyDays, includeStatusGallery: row.includeStatusGallery, productCount: (row.catalogue as unknown as DemoCatalogue).products?.length ?? 0,
      lastAction: row.lastAction, lastActionAt: row.lastActionAt, lastResult: row.lastResult, createdAt: row.createdAt,
    }));
  },

  async get(id: string) {
    const environment = await prisma.demoEnvironment.findUnique({ where: { id } });
    if (!environment) throw new AppError("Demo environment not found", 404);
    const ctx = await loadContext(id);
    return { ...environment, summary: await summarise(ctx) };
  },

  /** Turns an existing demo account into a demo environment. */
  async adopt(actorId: string, input: { ownerUserId: string; name?: string; catalogue?: unknown }) {
    const owner = await prisma.user.findUnique({ where: { id: input.ownerUserId }, select: { id: true, isTest: true, name: true, vendor: { select: { id: true, isTest: true, storeName: true } } } });
    if (!owner) throw new AppError("User not found", 404);
    if (!owner.isTest || !owner.vendor?.isTest) {
      throw new AppError("Only a demo account with a demo store can become a demo environment. Create one in Users first.", 409, undefined, "NOT_A_DEMO_ACCOUNT");
    }
    if (await prisma.demoEnvironment.findUnique({ where: { ownerUserId: owner.id } })) {
      throw new AppError("This account is already a demo environment.", 409, undefined, "DEMO_ENVIRONMENT_EXISTS");
    }
    const catalogue = input.catalogue === undefined ? DEFAULT_DEMO_CATALOGUE : validateDemoCatalogue(input.catalogue);
    return prisma.demoEnvironment.create({
      data: {
        name: input.name?.trim() || owner.vendor.storeName, ownerUserId: owner.id, createdById: actorId,
        seed: randomBytes(4).readUInt32BE(0) & 0x7fffffff, catalogue: catalogue as unknown as Prisma.InputJsonValue,
      },
    });
  },

  async update(id: string, input: { name?: string; includeStatusGallery?: boolean; historyDays?: number }) {
    if (input.historyDays !== undefined && (!Number.isInteger(input.historyDays) || input.historyDays < 14 || input.historyDays > 365)) {
      throw new AppError("History must be 14 to 365 days.", 400);
    }
    return prisma.demoEnvironment.update({
      where: { id },
      data: {
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(typeof input.includeStatusGallery === "boolean" ? { includeStatusGallery: input.includeStatusGallery } : {}),
        ...(input.historyDays !== undefined ? { historyDays: input.historyDays } : {}),
      },
    });
  },

  /** Adds whatever is missing. Safe to run again: nothing is duplicated. */
  async populate(id: string, actorId: string) {
    const ctx = await loadContext(id);
    const steps: Step[] = [];
    // The catalogue step below writes every listing, so save edits made in the
    // app first. If this fails, stop before anything is overwritten.
    const kept = await captureStoreIntoCatalogue(ctx, { includeNew: false });
    if (kept) steps.push({ label: `Kept ${kept} listing change${kept > 1 ? "s" : ""} made in the app`, ok: true });
    const step = async <T>(label: string, run: () => Promise<T>): Promise<T | null> => {
      try {
        const value = await run();
        steps.push({ label, ok: true });
        return value;
      } catch (error) {
        logger.warn("Demo environment step failed", { environmentId: id, step: label, error: String(error) });
        steps.push({ label, ok: false, detail: error instanceof Error ? error.message : "failed" });
        return null;
      }
    };
    await step("Store profile, plan and delivery", () => ensureStore(ctx, actorId));
    const customers = await step("Fictional customers", () => ensureCustomers(ctx));
    const products = await step("Catalogue", () => upsertCatalogue(ctx));
    if (customers && products) {
      const promoId = await step("Discount code, bundle and flash sales", () => ensurePromotions(ctx, products));
      const history = await step(`${ctx.historyDays} days of orders`, () => prisma.$transaction((db) => writeHistory(db, ctx, customers, products, promoId ?? undefined), { timeout: 180_000, maxWait: 15_000 }));
      if (history) {
        await step("Abandoned carts, automations, notifications and offers", () => prisma.$transaction((db) => writeEngagement(db, ctx, customers, products, history), { timeout: 180_000, maxWait: 15_000 }));
        await step("Foodstuff Subscriptions", () => prisma.$transaction((db) => writeSubscriptions(db, ctx, customers, products, history), { timeout: 180_000, maxWait: 15_000 }));
      }
      await step("Community Buys with participants", () => prisma.$transaction((db) => writeCommunityBuys(db, ctx, customers, products), { timeout: 180_000, maxWait: 15_000 }));
    }
    if (ctx.includeStatusGallery) {
      await step("Status gallery", () => adminDemoShowcaseService.fillExisting(ctx.owner.id, "Demo environment status gallery"));
    }
    return finish(id, "populate", steps);
  },

  /** Removes the demo's activity and keeps the login, store settings and fictional customers. */
  async reset(id: string) {
    const ctx = await loadContext(id);
    const roots = await demoRoots(ctx);
    const kept = await captureStoreIntoCatalogue(ctx, { includeNew: true });
    // Store visits are recorded in the audit log, which is append-only, so a demo never
    // invents them: visit and traffic figures come from real visits to the demo store's link.
    const purged: PurgeResult = await prisma.$transaction((tx) => purgeDemoActivity(tx, roots), { timeout: 240_000, maxWait: 15_000 });
    await prisma.demoRecord.deleteMany({ where: { environmentId: id, model: { not: "User" } } });
    return finish(id, "reset", [
      ...(kept ? [{ label: `Kept ${kept} listing change${kept > 1 ? "s" : ""} made in the app`, ok: true }] : []),
      { label: "Removed demo activity", ok: true },
    ], { purged });
  },

  /** Reset, then populate: the same story, with dates moved to today. */
  async restore(id: string, actorId: string) {
    const reset = await this.reset(id);
    const populated = await this.populate(id, actorId);
    return finish(id, "restore", populated.steps, { purged: (reset as { purged?: PurgeResult }).purged });
  },

  /**
   * Sets the demo login's password. A demo address can't receive a reset
   * email, so this is the only way back in. Also clears any lockout and signs
   * out existing sessions. Demo accounts only.
   */
  async setPassword(id: string, password: string) {
    if (typeof password !== "string" || password.length < 8) throw new AppError("Password must be at least 8 characters", 400);
    const ctx = await loadContext(id);
    await prisma.user.update({
      where: { id: ctx.owner.id },
      data: { password: await bcrypt.hash(password, 12), failedLoginAttempts: 0, lockedUntil: null, tokenVersion: { increment: 1 } },
    });
    return { ok: true };
  },

  /** Saves a new catalogue and applies it: changed products update in place, removed ones are unpublished. */
  async updateCatalogue(id: string, actorId: string, catalogue: unknown) {
    const valid = validateDemoCatalogue(catalogue);
    await prisma.demoEnvironment.update({ where: { id }, data: { catalogue: valid as unknown as Prisma.InputJsonValue } });
    const ctx = await loadContext(id);
    await ensureStore(ctx, actorId);
    const products = await upsertCatalogue(ctx);
    await ensurePromotions(ctx, products);
    return finish(id, "update_catalogue", [{ label: `Catalogue applied: ${products.size} products`, ok: true }]);
  },
};

export type { PlannedOrder };
