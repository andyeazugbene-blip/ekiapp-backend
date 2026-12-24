import type { PublicMenu } from "../home-cook/meal-basket.service";
import { mealPath, menuMoney } from "./menu-widgets";
import { esc } from "./page-widgets";
import type { PublicProduct, PublicStore } from "./public-stores.types";
import { photoSrc } from "./small-photo";

const SHOWN = 4;

/**
 * Handbook 1b: a buyer looking at a meal can see the same seller's foodstuffs,
 * and the other way round. Only this seller's own offers are ever shown.
 */
export function renderSameKitchen(store: PublicStore, from: { menu: PublicMenu | null; foodstuffs: PublicProduct[]; except: string }): string {
  const menu = from.menu && !from.menu.paused ? from.menu : null;
  const locale = from.menu?.kitchen.dateLocale ?? "en-GB";
  const slug = encodeURIComponent(store.storeSlug);
  const meals = (menu?.meals ?? []).filter((meal) => meal.id !== from.except && !meal.soldOut).map((meal) => ({
    href: mealPath(store.storeSlug, meal.id), title: meal.title, image: meal.images[0],
    price: `${meal.sizes.length > 1 ? "From " : ""}${menuMoney(meal.fromPriceInCents, menu!.currency, locale)}`,
  }));
  const foodstuffs = from.foodstuffs.filter((product) => product.id !== from.except && product.stock > 0).map((product) => ({
    href: `/store/${slug}/product/${encodeURIComponent(product.id)}`, title: product.title, image: product.images[0],
    price: menuMoney(product.priceInCents, product.currency, locale),
  }));
  // Both sides get a place, so one long list can't hide the other.
  const items = [...meals.slice(0, foodstuffs.length ? SHOWN / 2 : SHOWN), ...foodstuffs.slice(0, meals.length ? SHOWN / 2 : SHOWN)];
  if (items.length === 0) return "";
  return `<section aria-labelledby="same-kitchen" style="margin:28px 0 8px">
        <h2 id="same-kitchen" style="margin:0 0 10px;font-size:18px">From the same kitchen</h2>
        <ul style="list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px">${items.map((item) => `
          <li><a href="${esc(item.href)}" style="display:block;height:100%;box-sizing:border-box;padding:10px;border:1px solid #dbe7dd;border-radius:14px;background:#fff;color:inherit;text-decoration:none">
            ${item.image ? `<img ${photoSrc(item.image, "list")} alt="" loading="lazy" style="display:block;width:100%;height:100px;border-radius:10px;object-fit:cover;background:#eef8ee" />` : ""}
            <strong style="display:block;margin-top:8px;font-size:14px;line-height:1.3;overflow-wrap:anywhere">${esc(item.title)}</strong>
            <span style="display:block;margin-top:4px;font-size:14px;font-weight:700;color:#134f3b">${esc(item.price)}</span></a></li>`).join("")}
        </ul>
      </section>`;
}
