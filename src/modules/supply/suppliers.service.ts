import crypto from "crypto";

import type { CookSupplier } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { viewerIsTest } from "../../shared/test-accounts";
import { assertHomeCookOn, requireKitchen, sellsFoodstuffs } from "../home-cook/home-cook-setup.service";
import { asList, asObject, oneOf, optionalWholeNumber, requiredText, wholeNumber, type Input } from "../home-cook/input";
import { notificationsService } from "../notifications/notifications.service";
import { publicOrigin } from "../public-stores/public-seo";
import { assertVendorsPurchasable } from "../products/seller-readiness";
import { tradePricesFor } from "./trade-prices";

/** Handbook CX03 to CX06 and CX08: suppliers a cook already knows. There is no directory, search or suggestion anywhere here. */
const ASK_AGAIN_DAYS = 30;
const CODE = /^[a-z0-9]{10}$/;
const newCode = () => Array.from(crypto.randomBytes(10), (byte) => "abcdefghjkmnpqrstuvwxyz23456789"[byte % 31]).join("");
const LISTED = { offerType: "FOODSTUFF" as const, isKit: false, isActive: true, status: "PUBLISHED" as const };
const linkFor = (code: string) => `${publicOrigin()}/supplier/${code}`;

async function requireSupplier(userId: string) {
  await assertHomeCookOn();
  const vendor = await prisma.vendor.findUnique({ where: { userId }, include: { sellingCategories: true } });
  if (!vendor) throw new AppError("Open your store first", 409);
  if (vendor.isSuspended || vendor.closedAt) throw new AppError("This store is paused. Contact Eki support.", 403);
  if (!sellsFoodstuffs(vendor.sellingCategories)) throw new AppError("Only sellers of foodstuffs can set trade prices", 403, undefined, "FOODSTUFFS_NEEDED");
  return vendor;
}

async function codeOf(vendorId: string): Promise<string> {
  const row = await prisma.supplierLink.upsert({ where: { vendorId }, create: { vendorId, code: newCode() }, update: {} });
  return row.code;
}

const OPEN_SUPPLIER = { isSuspended: false, closedAt: null };
/** The supplier behind a link or a typed code: this supplier's own invitation, or their store link. */
async function supplierFrom(raw: unknown): Promise<{ vendor: { id: string; userId: string; storeName: string; storeSlug: string; city: string | null; avatar: string | null; isTest: boolean }; invited: boolean }> {
  const text = requiredText(raw, "Link or code", 500);
  const path = text.replace(/^[a-z]+:\/\/[^/]*\/?/i, "/").split(/[?#]/)[0];
  const code = /supplier\/([a-z0-9]{10})\/?$/i.exec(path)?.[1]?.toLowerCase() ?? (CODE.test(text.toLowerCase()) ? text.toLowerCase() : null);
  let slug: string | null = null;
  try { slug = /(?:^|\/)store\/([^/]{1,120})/.exec(path)?.[1] ?? null; slug = slug && decodeURIComponent(slug); } catch { slug = null; }
  const select = { id: true, userId: true, storeName: true, storeSlug: true, city: true, avatar: true, isTest: true, sellingCategories: true };
  const row = code
    ? (await prisma.supplierLink.findFirst({ where: { code, vendor: OPEN_SUPPLIER }, select: { vendor: { select } } }))?.vendor
    : slug ? await prisma.vendor.findFirst({ where: { storeSlug: slug, ...OPEN_SUPPLIER }, select }) : null;
  if (!row || !sellsFoodstuffs(row.sellingCategories)) throw new AppError("That link doesn't open a supplier. Ask them to send it again.", 404, undefined, "SUPPLIER_NOT_FOUND");
  return { vendor: row, invited: Boolean(code) };
}

async function ownLink(cookId: string, supplierId: string) {
  const link = await prisma.cookSupplier.findFirst({ where: { cookId, supplierId, saved: true }, include: { supplier: { select: { id: true, userId: true, storeName: true, storeSlug: true, city: true, avatar: true, currency: true, isSuspended: true, closedAt: true } } } });
  if (!link) throw new AppError("Supplier not found", 404);
  return link;
}

/** When a cook who was turned down may ask again. Null when they can ask now. */
const askAgainOn = (link: Pick<CookSupplier, "status" | "decidedAt">, now = new Date()): Date | null => {
  if (!["DECLINED", "ENDED"].includes(link.status) || !link.decidedAt) return null;
  const again = new Date(link.decidedAt.getTime() + ASK_AGAIN_DAYS * 86_400_000);
  return again > now ? again : null;
};

const statusFor = (link: Pick<CookSupplier, "status" | "decidedAt">, name: string) => ({
  status: link.status,
  // CX06, the words a declined cook reads.
  message: link.status === "DECLINED" ? `${name} can't offer trade prices right now. You can still order at the usual prices.`
    : link.status === "ENDED" ? `Trade prices with ${name} have ended. You can still order at the usual prices.` : null,
  canAsk: ["SAVED", "INVITED", "DECLINED", "ENDED"].includes(link.status) && askAgainOn(link) === null,
  askAgainOn: askAgainOn(link)?.toISOString().slice(0, 10) ?? null,
});

const tell = (userId: string, title: string, body: string, dedupeKey: string, side: "supplier" | "cook", supplierId: string) =>
  notificationsService.enqueue({ userId, type: "AUTOMATION_MESSAGE", title, body, dedupeKey, data: { type: "trade_prices", side, supplierId } });

/**
 * What an Eki offer took off this order. The offer comes off the whole payment, so a payment to several
 * suppliers shares it by size, and the shares always add up to it. Returned in the order's own currency.
 */
export function ekiDiscountOn(metadata: unknown, vendorId: string | null, orderTotalMinor: number): number {
  const saved = (metadata ?? {}) as { campaignDiscount?: number; vendorGroups?: { vendorId: string; normalizedTotalAmount: number }[] };
  const off = Number(saved.campaignDiscount) || 0, groups = saved.vendorGroups ?? [];
  const at = groups.findIndex((group) => group.vendorId === vendorId), all = groups.reduce((sum, group) => sum + group.normalizedTotalAmount, 0);
  if (off <= 0 || at < 0 || all <= 0) return 0;
  const before = groups.slice(0, at).reduce((sum, group) => sum + group.normalizedTotalAmount, 0), own = groups[at].normalizedTotalAmount;
  const share = Math.round((off * (before + own)) / all) - Math.round((off * before) / all);
  return own > 0 ? Math.min(orderTotalMinor, Math.round((share * orderTotalMinor) / own)) : 0;
}

export const suppliersService = {
  // ── The supplier's side ──
  async supplierHome(userId: string) {
    const vendor = await requireSupplier(userId);
    const [code, prices, links] = await Promise.all([
      codeOf(vendor.id),
      prisma.tradePrice.count({ where: { vendorId: vendor.id } }),
      // A cook who only saved the store privately is not shown.
      prisma.cookSupplier.findMany({ where: { supplierId: vendor.id, saved: true, status: { in: ["INVITED", "REQUESTED", "ACTIVE"] } }, include: { cook: { select: { id: true, userId: true, storeName: true, city: true } } }, orderBy: { updatedAt: "desc" }, take: 300 }),
    ]);
    const orders = links.length === 0 ? [] : await prisma.order.groupBy({ by: ["buyerId"], where: { vendorId: vendor.id, buyerId: { in: links.map((link) => link.cook.userId) }, status: { notIn: ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] } }, _count: { _all: true } });
    const rows = links.map((link) => ({
      id: link.id, kitchen: link.cook.storeName, city: link.cook.city, status: link.status,
      since: (link.requestedAt ?? link.createdAt).toISOString(), orders: orders.find((row) => row.buyerId === link.cook.userId)?._count._all ?? 0,
    }));
    return { link: linkFor(code), code, prices, requests: rows.filter((row) => row.status === "REQUESTED"), cooks: rows.filter((row) => row.status === "ACTIVE"), joined: rows.filter((row) => row.status === "INVITED") };
  },

  async newLink(userId: string) {
    const vendor = await requireSupplier(userId);
    const code = newCode();
    await prisma.supplierLink.upsert({ where: { vendorId: vendor.id }, create: { vendorId: vendor.id, code }, update: { code } });
    return { link: linkFor(code), code };
  },

  async prices(userId: string) {
    const vendor = await requireSupplier(userId);
    const rows = await prisma.product.findMany({ where: { vendorId: vendor.id, ...LISTED }, select: { id: true, title: true, priceInCents: true, currency: true, images: true, tradePrice: { select: { priceMinor: true, minQuantity: true } } }, orderBy: { title: "asc" }, take: 500 });
    return { items: rows.map((row) => ({ productId: row.id, title: row.title, image: row.images[0] ?? null, currency: row.currency, shopMinor: row.priceInCents, tradeMinor: row.tradePrice?.priceMinor ?? null, minQuantity: row.tradePrice?.minQuantity ?? 1 })) };
  },

  async savePrices(userId: string, input: Input) {
    const vendor = await requireSupplier(userId);
    const items = asList(input.items, "Prices", 500).map((entry) => {
      const row = asObject(entry, "Price");
      return { productId: requiredText(row.productId, "Listing", 60), priceMinor: optionalWholeNumber(row.tradeMinor, "Trade price", 1, 100_000_000), minQuantity: optionalWholeNumber(row.minQuantity, "Smallest order", 1, 10_000) ?? 1 };
    });
    if (new Set(items.map((item) => item.productId)).size !== items.length) throw new AppError("The same listing is there twice", 400);
    const own = await prisma.product.findMany({ where: { id: { in: items.map((item) => item.productId) }, vendorId: vendor.id, offerType: "FOODSTUFF", isKit: false }, select: { id: true, title: true, priceInCents: true } });
    for (const item of items) {
      const product = own.find((entry) => entry.id === item.productId);
      if (!product) throw new AppError("Choose one of your own foodstuffs", 400);
      if (item.priceMinor !== null && item.priceMinor >= product.priceInCents) throw new AppError(`The trade price of ${product.title} must be lower than its shop price`, 400);
    }
    await prisma.$transaction(items.map((item) => item.priceMinor === null
      ? prisma.tradePrice.deleteMany({ where: { productId: item.productId, vendorId: vendor.id } })
      : prisma.tradePrice.upsert({ where: { productId: item.productId }, create: { productId: item.productId, vendorId: vendor.id, priceMinor: item.priceMinor, minQuantity: item.minQuantity }, update: { priceMinor: item.priceMinor, minQuantity: item.minQuantity } })));
    return this.prices(userId);
  },

  /** CX06. Ending removes trade prices from new orders; orders already placed keep theirs. */
  async decide(userId: string, linkId: string, input: Input) {
    const vendor = await requireSupplier(userId);
    const action = oneOf(input.action, "answer", ["APPROVE", "DECLINE", "END"] as const);
    const link = await prisma.cookSupplier.findFirst({ where: { id: linkId, supplierId: vendor.id, saved: true }, include: { cook: { select: { userId: true } } } });
    if (!link) throw new AppError("Kitchen not found", 404);
    const from = action === "END" ? ["ACTIVE"] : action === "APPROVE" ? ["REQUESTED", "INVITED"] : ["REQUESTED"];
    const status = { APPROVE: "ACTIVE", DECLINE: "DECLINED", END: "ENDED" }[action];
    const decidedAt = new Date();
    const { count } = await prisma.cookSupplier.updateMany({ where: { id: link.id, status: { in: from }, saved: true }, data: { status, decidedAt } });
    if (count === 0) {
      if (link.status !== status) throw new AppError("This changed on another phone. Open it again.", 409);
      return this.supplierHome(userId);
    }
    const name = vendor.storeName;
    const words = { APPROVE: [`Trade prices from ${name}`, `${name} approved you. Your trade prices are on.`], DECLINE: ["Trade prices", `${name} can't offer trade prices right now. You can still order at the usual prices.`], END: ["Trade prices", `Trade prices with ${name} have ended. You can still order at the usual prices.`] }[action];
    await tell(link.cook.userId, words[0], words[1], `trade:${link.id}:${status}:${decidedAt.getTime()}`, "cook", vendor.id);
    return this.supplierHome(userId);
  },

  // ── The cook's side ──
  /** CX05. What an invited cook sees before joining. Names the one supplier who sent the link, nobody else. */
  async invitation(raw: unknown, userId: string | null) {
    await assertHomeCookOn();
    const { vendor, invited } = await supplierFrom(raw);
    const cook = userId ? await prisma.vendor.findUnique({ where: { userId }, select: { id: true, homeCookProfile: { select: { id: true } } } }) : null;
    const link = cook ? await prisma.cookSupplier.findFirst({ where: { cookId: cook.id, supplierId: vendor.id, saved: true }, select: { id: true } }) : null;
    return { supplierId: vendor.id, name: vendor.storeName, city: vendor.city, avatar: vendor.avatar, invited, isTest: vendor.isTest, own: vendor.userId === userId, hasKitchen: Boolean(cook?.homeCookProfile), saved: Boolean(link) };
  },

  async save(userId: string, input: Input) {
    const { vendor: cook } = await requireKitchen(userId);
    const { vendor: supplier, invited } = await supplierFrom(input.link);
    if (supplier.id === cook.id) throw new AppError("That's your own store. Your own foodstuffs are already in your recipes.", 400, undefined, "OWN_STORE");
    if (supplier.isTest !== (await viewerIsTest(userId))) throw new AppError("That link doesn't open a supplier. Ask them to send it again.", 404, undefined, "SUPPLIER_NOT_FOUND");
    const start = invited ? "INVITED" : "SAVED";
    await prisma.cookSupplier.upsert({ where: { supplierId_cookId: { supplierId: supplier.id, cookId: cook.id } }, create: { supplierId: supplier.id, cookId: cook.id, status: start }, update: { saved: true } });
    if (invited) await prisma.cookSupplier.updateMany({ where: { supplierId: supplier.id, cookId: cook.id, status: "SAVED" }, data: { status: "INVITED" } });
    return this.supplier(userId, supplier.id);
  },

  async mine(userId: string) {
    const { vendor: cook } = await requireKitchen(userId);
    const links = await prisma.cookSupplier.findMany({ where: { cookId: cook.id, saved: true }, include: { supplier: { select: { id: true, storeName: true, city: true, avatar: true, isSuspended: true, closedAt: true } } }, orderBy: { createdAt: "asc" }, take: 200 });
    return { items: links.map((link) => ({ supplierId: link.supplierId, name: link.supplier.storeName, city: link.supplier.city, avatar: link.supplier.avatar, open: !link.supplier.isSuspended && !link.supplier.closedAt, ...statusFor(link, link.supplier.storeName) })) };
  },

  async supplier(userId: string, supplierId: string) {
    const { vendor: cook } = await requireKitchen(userId);
    const link = await ownLink(cook.id, supplierId);
    const open = !link.supplier.isSuspended && !link.supplier.closedAt;
    const [products, orders] = await Promise.all([
      open ? prisma.product.findMany({ where: { vendorId: supplierId, ...LISTED }, select: { id: true, title: true, images: true, priceInCents: true, currency: true, stock: true }, orderBy: { title: "asc" }, take: 300 }) : [],
      prisma.order.findMany({ where: { buyerId: userId, vendorId: supplierId, status: { notIn: ["PENDING", "FAILED", "CANCELLED"] } }, select: { id: true, orderNumber: true, createdAt: true, status: true, totalAmount: true, currency: true, businessBuyerName: true, items: { select: { productId: true, quantity: true } } }, orderBy: { createdAt: "desc" }, take: 10 }),
    ]);
    const trade = await tradePricesFor(userId, products.map((product) => product.id));
    const last = orders[0]?.items ?? [];
    return {
      supplierId, name: link.supplier.storeName, slug: link.supplier.storeSlug, city: link.supplier.city, avatar: link.supplier.avatar, open, ...statusFor(link, link.supplier.storeName),
      items: products.map((product) => {
        const price = trade.get(product.id);
        const lower = price && price.priceMinor < product.priceInCents ? price : null;
        return { productId: product.id, title: product.title, image: product.images[0] ?? null, currency: product.currency, shopMinor: product.priceInCents, tradeMinor: lower?.priceMinor ?? null, minQuantity: lower?.minQuantity ?? null, stock: product.stock, lastQuantity: last.find((item) => item.productId === product.id)?.quantity ?? null };
      }),
      orders: orders.map((order) => ({ id: order.id, number: order.orderNumber, on: order.createdAt.toISOString(), status: order.status, totalMinor: order.totalAmount, currency: order.currency, receipt: order.businessBuyerName !== null })),
    };
  },

  /** One request at a time, and not again for a month after a no. */
  async ask(userId: string, supplierId: string) {
    const { vendor: cook } = await requireKitchen(userId);
    const link = await ownLink(cook.id, supplierId);
    if (link.status === "ACTIVE" || link.status === "REQUESTED") return this.supplier(userId, supplierId);
    const wait = askAgainOn(link);
    if (wait) throw new AppError(`You can ask ${link.supplier.storeName} again from ${wait.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}.`, 409, undefined, "ASKED_RECENTLY");
    const requestedAt = new Date();
    const { count } = await prisma.cookSupplier.updateMany({ where: { id: link.id, status: link.status, saved: true }, data: { status: "REQUESTED", requestedAt } });
    if (count > 0) await tell(link.supplier.userId, "Trade price request", `${cook.storeName} asked for trade prices`, `trade:${link.id}:REQUESTED:${requestedAt.getTime()}`, "supplier", supplierId);
    return this.supplier(userId, supplierId);
  },

  async remove(userId: string, supplierId: string) {
    const { vendor: cook } = await requireKitchen(userId);
    const link = await ownLink(cook.id, supplierId);
    // A no from the supplier still counts if the cook saves them again.
    await prisma.cookSupplier.update({ where: { id: link.id }, data: { saved: false, ...(["DECLINED", "ENDED"].includes(link.status) ? {} : { status: "SAVED" }) } });
  },

  /** Puts chosen foodstuffs in the ordinary basket. A second tap never doubles them. */
  async addToBasket(userId: string, supplierId: string, wanted: { productId: string; quantity: number }[], shoppingListId: string | null = null) {
    const { vendor: cook } = await requireKitchen(userId);
    await ownLink(cook.id, supplierId);
    if (wanted.length === 0) throw new AppError("Choose something to add", 400);
    await assertVendorsPurchasable([supplierId]);
    return prisma.$transaction(async (tx) => {
      const products = await tx.product.findMany({ where: { id: { in: wanted.map((item) => item.productId) }, vendorId: supplierId, ...LISTED }, select: { id: true, title: true, stock: true } });
      const cart = await tx.cart.upsert({ where: { buyerId: userId }, update: {}, create: { buyerId: userId }, include: { items: true } });
      const added: string[] = [];
      const problems: string[] = [];
      for (const { productId, quantity } of wanted) {
        const product = products.find((entry) => entry.id === productId);
        if (!product) { problems.push("One item isn't for sale any more."); continue; }
        const inBasket = cart.items.find((item) => item.productId === productId);
        if (shoppingListId && inBasket?.shoppingListId && inBasket.shoppingListId !== shoppingListId) { problems.push(`${product.title} is already in your basket for another shopping list. Pay for that first.`); continue; }
        const before = inBasket?.quantity ?? 0;
        const target = Math.max(before, quantity);
        if (product.stock < target) { problems.push(product.stock > 0 ? `${product.title}: only ${product.stock} left.` : `${product.title} is sold out.`); continue; }
        await tx.cartItem.upsert({ where: { cartId_productId: { cartId: cart.id, productId } }, create: { cartId: cart.id, productId, quantity: target, shoppingListId }, update: { quantity: target, ...(shoppingListId ? { shoppingListId } : {}) } });
        added.push(product.title);
      }
      return { added, problems };
    });
  },

  parseWanted: (input: Input) => {
    const items = asList(input.items, "Items", 100).map((entry) => { const row = asObject(entry, "Item"); return { productId: requiredText(row.productId, "Listing", 60), quantity: wholeNumber(row.quantity, "Quantity", 1, 10_000) }; });
    if (new Set(items.map((item) => item.productId)).size !== items.length) throw new AppError("The same item is there twice", 400);
    return items;
  },

  /** The business receipt for the cook's own trade order. Shown only to them, inside the app. */
  async receipt(userId: string, orderId: string) {
    await assertHomeCookOn();
    const order = await prisma.order.findFirst({ where: { id: orderId, buyerId: userId, businessBuyerName: { not: null } }, include: { items: true, checkout: { select: { metadata: true } } } });
    if (!order || ["PENDING", "FAILED"].includes(order.status)) throw new AppError("Receipt not found", 404);
    const [refunds, seller] = await Promise.all([
      prisma.refund.aggregate({ where: { orderId, status: "COMPLETED" }, _sum: { amountMinor: true } }),
      order.vendorId ? prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeName: true, city: true, country: true } }) : null,
    ]);
    const ekiDiscountMinor = ekiDiscountOn(order.checkout?.metadata, order.vendorId, order.totalAmount);
    return {
      orderId, number: order.orderNumber, on: order.createdAt.toISOString(), status: order.status, currency: order.currency,
      seller: { name: seller?.storeName ?? "Closed store", place: [seller?.city, seller?.country].filter(Boolean).join(", ") || null }, buyer: order.businessBuyerName!,
      lines: order.items.map((item) => ({ title: item.productTitle, quantity: item.quantity, unitMinor: item.unitAmount, totalMinor: item.totalAmount, atTrade: item.atTradePrice })),
      subtotalMinor: order.subtotalAmount, deliveryMinor: order.deliveryFeeAmount, discountMinor: Math.max(0, order.subtotalAmount + order.deliveryFeeAmount - order.totalAmount), ekiDiscountMinor, totalMinor: order.totalAmount - ekiDiscountMinor,
      refundedMinor: refunds._sum.amountMinor ?? 0,
    };
  },
};
