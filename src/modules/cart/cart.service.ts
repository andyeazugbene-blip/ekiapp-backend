import { eventsService, EVENT_NAMES } from "../events/events.service";
import { Prisma, type Cart, type CartItem, type PrismaClient, type Product } from "@prisma/client";

import { retryLostRace } from "../../lib/lost-race";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { assertVendorsPurchasable } from "../products/seller-readiness";
import type { AddCartItemInput, UpdateCartItemInput } from "./cart.types";

type CartWithItems = Cart & { items: (CartItem & { product: Product })[] };

/** Two quick taps can both try to add the same basket or item. The second looks again and finds what the first saved. */
function save<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const attempt = () => retryLostRace(() => prisma.$transaction(work));
  return attempt().catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return attempt();
    throw error;
  });
}

function includeItems() {
  return {
    items: {
      // The shop's name, so a basket with several sellers says whose items are whose.
      include: { product: { include: { vendor: { select: { storeName: true } } } } },
      orderBy: { createdAt: "asc" as const },
    },
  };
}

async function getOrCreateCart(
  buyerId: string,
  tx: Prisma.TransactionClient | PrismaClient = prisma,
): Promise<CartWithItems> {
  // Use upsert to prevent race condition (unique on buyerId)
  const cart = await tx.cart.upsert({
    where: { buyerId },
    update: {},
    create: { buyerId },
    include: includeItems(),
  });
  return cart as CartWithItems;
}

function assertProductPurchasable(product: Product | null, requestedQty: number): asserts product is Product {
  if (!product) {
    throw new AppError("Product not found", 404);
  }
  if (!product.isActive) {
    throw new AppError("Product is not available", 400);
  }
  if (product.stock < requestedQty) {
    throw new AppError("Insufficient stock", 400);
  }
}

export const cartService = {
  async getCart(buyerId: string): Promise<CartWithItems> {
    return getOrCreateCart(buyerId);
  },

  // A buyer may add products in different native currencies to the same
  // cart — currency safety is enforced at checkout time (backend FX
  // normalization into one checkout currency), never by blocking the add.
  async addItem(buyerId: string, input: AddCartItemInput): Promise<CartWithItems> {
    const result = await this.addItemTx(buyerId, input);
    // One cart row lasts a buyer's lifetime, so a new basket is the first item in an empty one.
    if (result.items?.length === 1 && result.items[0].quantity === input.quantity) {
      eventsService.emit({ name: EVENT_NAMES.cart_created, actorType: "user", actorId: buyerId, entityType: "Cart", entityId: result.id, source: "api" });
    }
    eventsService.emit({
      name: EVENT_NAMES.item_added_to_cart, actorType: "user", actorId: buyerId, entityType: "Product", entityId: input.productId,
      source: "api", payload: { quantity: input.quantity },
    });
    return result;
  },

  async addItemTx(buyerId: string, input: AddCartItemInput): Promise<CartWithItems> {
    return save(async (tx) => {
      const cart = await getOrCreateCart(buyerId, tx);

      const product = await tx.product.findUnique({ where: { id: input.productId } });
      if (!product) throw new AppError("Product not found", 404);
      if (!product.isActive) throw new AppError("Product is not available", 400);
      // B15: seller must be able to receive payment (flag SELLER_PAYMENT_READINESS_GATE)
      await assertVendorsPurchasable([product.vendorId], tx);

      // Multi-vendor: no vendor restriction — items from any vendor allowed
      const existingItem = cart.items.find((item) => item.productId === product.id);
      const newQuantity = (existingItem?.quantity ?? 0) + input.quantity;

      if (product.stock < newQuantity) {
        throw new AppError("Insufficient stock", 400);
      }

      if (existingItem) {
        await tx.cartItem.update({
          where: { id: existingItem.id },
          data: { quantity: newQuantity },
        });
      } else {
        await tx.cartItem.create({
          data: {
            cartId: cart.id,
            productId: product.id,
            quantity: input.quantity,
          },
        });
      }

      const updated = await tx.cart.findUnique({
        where: { id: cart.id },
        include: includeItems(),
      });
      return updated as CartWithItems;
    });
  },

  async updateItem(
    buyerId: string,
    itemId: string,
    input: UpdateCartItemInput,
  ): Promise<CartWithItems> {
    return save(async (tx) => {
      const cart = await tx.cart.findUnique({ where: { buyerId } });
      if (!cart) throw new AppError("Cart not found", 404);

      const item = await tx.cartItem.findUnique({
        where: { id: itemId },
        include: { product: true },
      });
      if (!item || item.cartId !== cart.id) {
        throw new AppError("Cart item not found", 404);
      }

      assertProductPurchasable(item.product, input.quantity);
      await assertVendorsPurchasable([item.product.vendorId], tx);

      await tx.cartItem.update({
        where: { id: item.id },
        data: { quantity: input.quantity },
      });

      const updated = await tx.cart.findUnique({
        where: { id: cart.id },
        include: includeItems(),
      });
      return updated as CartWithItems;
    });
  },

  async removeItem(buyerId: string, itemId: string): Promise<CartWithItems> {
    return save(async (tx) => {
      const cart = await tx.cart.findUnique({
        where: { buyerId },
        include: { items: true },
      });
      if (!cart) throw new AppError("Cart not found", 404);

      const item = cart.items.find((candidate) => candidate.id === itemId);
      if (!item) throw new AppError("Cart item not found", 404);

      await tx.cartItem.delete({ where: { id: item.id } });

      const updated = await tx.cart.findUnique({
        where: { id: cart.id },
        include: includeItems(),
      });
      return updated as CartWithItems;
    });
  },

  async clearCart(buyerId: string): Promise<CartWithItems> {
    return save(async (tx) => {
      const cart = await getOrCreateCart(buyerId, tx);

      if (cart.items.length > 0) {
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      }

      const updated = await tx.cart.findUnique({
        where: { id: cart.id },
        include: includeItems(),
      });
      return updated as CartWithItems;
    });
  },
};
