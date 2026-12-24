/**
 * Handbook 6a: a buyer's home. What the kitchens they follow are doing next,
 * orders on the way and what they ordered before. Only stores the buyer
 * already follows or bought from: nothing is suggested or ranked.
 */
import type { OrderStatus } from "@prisma/client";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { earlyAccessService } from "../growth/early-access.service";
import { publicTogether } from "../home-cook/cook-together.service";
import { loadKitchen } from "../home-cook/home-cook-setup.service";
import { publicMenu } from "../home-cook/meal-basket.service";
import { publicStalls } from "../home-cook/stalls.service";

export interface Upcoming { key: string; kind: "COOKING_DAY" | "STALL" | "EVENT" | "TOGETHER"; storeName: string; image: string | null; title: string; date: string; note: string | null; path: string }
export interface AgainItem { mealId: string; title: string; image: string | null; storeName: string; path: string }
export interface FollowedKitchen { vendorId: string; storeName: string; image: string | null }
export interface YourKitchens { on: boolean; following: number; kitchens: FollowedKitchen[]; upcoming: Upcoming[]; again: AgainItem[] }

const KITCHENS = 20;
const DONE: OrderStatus[] = ["DELIVERED", "COMPLETED", "AUTO_RELEASED"];
const day = (date: Date): string => date.toISOString().slice(0, 10);

interface Store { id: string; storeName: string; storeSlug: string; avatar: string | null; coverImage: string | null }

async function comingUp(store: Store, userId: string, now: Date): Promise<Upcoming[]> {
  const kitchen = await loadKitchen(store.id);
  if (!kitchen) return [];
  const page = `/store/${encodeURIComponent(store.storeSlug)}`;
  const base = { storeName: store.storeName, image: store.avatar ?? store.coverImage };
  const [menu, stalls, together, sessions] = await Promise.all([
    publicMenu(kitchen, now, { early: () => earlyAccessService.isFollower(userId, store.id) }),
    publicStalls(store.id, now),
    publicTogether(store.id, now),
    prisma.experienceSession.findMany({ where: { vendorId: store.id, status: "OPEN", inviteOnly: false, bookBy: { gt: now } }, orderBy: { date: "asc" }, take: 3, select: { id: true, productId: true, date: true, fromTime: true } }),
  ]);
  const events = await prisma.product.findMany({ where: { id: { in: sessions.map((session) => session.productId) }, experience: { is: { status: "LIVE" } } }, select: { id: true, title: true } });
  const names = new Map(menu?.meals.map((meal) => [meal.id, meal.title]) ?? []);
  return [
    ...(menu?.cookingDays ?? []).map((cooking): Upcoming => {
      const dishes = cooking.meals.flatMap((meal) => names.get(meal.mealId) ?? []);
      return { ...base, key: cooking.id, kind: "COOKING_DAY", date: cooking.date, title: cooking.name?.trim() || dishes.slice(0, 2).join(" and ") || "Cooking day", note: cooking.portionsLeft === 0 ? "Sold out" : null, path: page };
    }),
    ...stalls.map((stall): Upcoming => ({ ...base, key: stall.id, kind: "STALL", date: stall.date, title: `At ${stall.name}`, note: [stall.area, `${stall.from} to ${stall.to}`].filter(Boolean).join(", "), path: `/stall/${encodeURIComponent(stall.id)}` })),
    ...together.map((pair): Upcoming => ({ ...base, key: `${store.id}:${pair.id}`, kind: "TOGETHER", date: pair.date, title: `Cooking with ${pair.with}`, note: null, path: `/together/${encodeURIComponent(pair.id)}` })),
    ...sessions.flatMap((session): Upcoming[] => {
      const event = events.find((entry) => entry.id === session.productId);
      return event ? [{ ...base, key: session.id, kind: "EVENT", date: day(session.date), title: event.title, note: `From ${session.fromTime}`, path: `${page}/experience/${encodeURIComponent(event.id)}` }] : [];
    }),
  ];
}

/** Meals from finished orders that are still sold, newest first. */
async function orderedBefore(userId: string): Promise<AgainItem[]> {
  const orders = await prisma.order.findMany({ where: { buyerId: userId, status: { in: DONE }, guestLinkPending: false }, orderBy: { createdAt: "desc" }, take: 15, select: { items: { select: { productId: true } } } });
  const ids = [...new Set(orders.flatMap((order) => order.items.map((item) => item.productId)))].slice(0, 30);
  if (ids.length === 0) return [];
  const meals = await prisma.product.findMany({
    where: { id: { in: ids }, meal: { is: { status: "LIVE" } }, vendor: { isSuspended: false } },
    select: { id: true, title: true, images: true, vendor: { select: { storeName: true, storeSlug: true } } },
  });
  return ids.flatMap((id) => {
    const meal = meals.find((entry) => entry.id === id);
    return meal ? [{ mealId: id, title: meal.title, image: meal.images[0] ?? null, storeName: meal.vendor.storeName, path: `/store/${encodeURIComponent(meal.vendor.storeSlug)}/meal/${encodeURIComponent(id)}` }] : [];
  }).slice(0, 6);
}

export async function yourKitchens(userId: string, now = new Date()): Promise<YourKitchens> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) return { on: false, following: 0, kitchens: [], upcoming: [], again: [] };
  const [follows, following, again] = await Promise.all([
    prisma.vendorFollow.findMany({ where: { userId, vendor: { isSuspended: false, homeCookProfile: { isNot: null } } }, orderBy: { createdAt: "desc" }, take: KITCHENS, select: { vendor: { select: { id: true, storeName: true, storeSlug: true, avatar: true, coverImage: true } } } }),
    prisma.vendorFollow.count({ where: { userId, vendor: { isSuspended: false, homeCookProfile: { isNot: null } } } }),
    orderedBefore(userId),
  ]);
  // One kitchen with a problem never hides the others.
  const found = await Promise.all(follows.map(({ vendor }) => comingUp(vendor, userId, now).catch((error: unknown) => { logger.error("Could not read a followed kitchen", { vendorId: vendor.id, error: String(error) }); return []; })));
  const kitchens = follows.map(({ vendor }): FollowedKitchen => ({ vendorId: vendor.id, storeName: vendor.storeName, image: vendor.avatar ?? vendor.coverImage }));
  return { on: true, following, kitchens, again, upcoming: found.flat().sort((a, b) => a.date.localeCompare(b.date) || a.storeName.localeCompare(b.storeName)).slice(0, 12) };
}
