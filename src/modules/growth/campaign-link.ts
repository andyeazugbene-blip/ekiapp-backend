/**
 * What a campaign points at, checked against live stock. The same check runs
 * for the preview and right before sending, so nobody is sent to something that
 * has sold out or closed.
 */
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { loadKitchen } from "../home-cook/home-cook-setup.service";
import { publicMenu } from "../home-cook/meal-basket.service";
import { seasonsService } from "./seasons.service";

export const CAMPAIGN_LINKS = ["STORE", "ITEM", "COOKING_DAY", "SEASON"] as const;
export type CampaignLinkKind = (typeof CAMPAIGN_LINKS)[number];

export interface LinkState {
  /** Why it can't be sent now, in words for the seller. */
  problem: string | null;
  label: string;
  path: string;
  /** True today, such as the order deadline. Added to the message by Eki. */
  fact: string | null;
}

const at = (value: string) => encodeURIComponent(value);

export async function campaignLinkState(
  vendor: { id: string; storeName: string; storeSlug: string; isSuspended: boolean },
  link: { linkKind: string; linkId: string | null },
): Promise<LinkState> {
  const store = `/store/${at(vendor.storeSlug)}`;
  const state = (label: string, path: string, problem: string | null = null, fact: string | null = null): LinkState => ({ label, path, problem: vendor.isSuspended ? "Your store is not open to buyers right now." : problem, fact });

  if (link.linkKind === "STORE") return state(vendor.storeName, store);
  if (!link.linkId) return state(vendor.storeName, store, "Choose what the message links to.");

  if (link.linkKind === "SEASON") {
    const season = await seasonsService.linkState(vendor, link.linkId);
    return season ? state(season.title, season.problem ? store : season.path, season.problem, season.fact) : state(vendor.storeName, store, "That seasonal page no longer exists.");
  }

  const kitchen = await loadKitchen(vendor.id);
  const menu = kitchen ? await publicMenu(kitchen) : null;

  if (link.linkKind === "COOKING_DAY") {
    const row = await prisma.cookingDay.findFirst({ where: { id: link.linkId, vendorId: vendor.id }, select: { name: true, date: true, publicFrom: true } });
    if (!row) return state(vendor.storeName, store, "That cooking day no longer exists.");
    const when = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(row.date);
    const label = row.name ? `${row.name}, ${when}` : when;
    if (row.publicFrom && row.publicFrom > new Date()) return state(label, store, "This cooking day is still in early access. Send after it opens to everyone.");
    const day = menu && !menu.paused ? menu.cookingDays.find((entry) => entry.id === link.linkId) : undefined;
    if (!day) return state(label, store, "Orders for that cooking day are closed.");
    if (day.portionsLeft === 0 || day.meals.every((meal) => meal.portionsLeft === 0)) return state(label, store, "That cooking day is sold out.");
    const deadline = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: kitchen!.profile.timeZone }).format(day.orderBy);
    return state(label, store, null, `Order by ${deadline}.`);
  }

  const product = await prisma.product.findFirst({ where: { id: link.linkId, vendorId: vendor.id }, select: { id: true, title: true, isActive: true, status: true, stock: true, meal: { select: { status: true } } } });
  if (!product) return state(vendor.storeName, store, "That item is no longer in your store.");
  if (product.meal) {
    const path = `${store}/meal/${at(product.id)}`;
    const meal = menu && !menu.paused ? menu.meals.find((entry) => entry.id === product.id) : undefined;
    return state(product.title, path, !meal ? `${product.title} is not on your menu right now.` : meal.soldOut ? `${product.title} is sold out.` : null);
  }
  const onSale = product.isActive && product.status === "PUBLISHED";
  return state(product.title, `${store}/product/${at(product.id)}`, !onSale ? `${product.title} is not on sale right now.` : product.stock <= 0 ? `${product.title} is out of stock.` : null);
}

/** The code a campaign carries, or why it can't be used now. */
export async function campaignCode(vendorId: string, promoCodeId: string | null, now = new Date()): Promise<{ code: string | null; problem: string | null; until: Date | null }> {
  if (!promoCodeId) return { code: null, problem: null, until: null };
  const promo = await prisma.promoCode.findFirst({ where: { id: promoCodeId, vendorId } });
  if (!promo) throw new AppError("Choose one of your own discount codes.", 400);
  const problem = !promo.isActive ? "is switched off"
    : promo.validFrom > now ? "hasn't started yet"
      : promo.validUntil && promo.validUntil <= now ? "has ended"
        : promo.maxUses !== null && promo.usedCount >= promo.maxUses ? "is used up" : null;
  return { code: promo.code, problem: problem ? `The code ${promo.code} ${problem}.` : null, until: promo.validUntil };
}
