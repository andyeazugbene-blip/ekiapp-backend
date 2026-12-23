/**
 * B07, "Order again", from the private page of an earlier order. Nothing is
 * copied on trust: prices, choices, allergens and dates all come from today's
 * menu, and the basket checks them once more before anyone pays.
 */
import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import type { PublicMenu } from "../home-cook/meal-basket.service";
import { dishTitle } from "../home-cook/meal-orders";
import { orderData } from "./meal-page";
import { deadline, longDay, MENU_STYLES, menuMoney, mealPath, renderMealBasketScript, type MenuMeal } from "./menu-widgets";
import { readOrderTrackToken } from "./order-track-link";
import { esc } from "./page-widgets";
import { NO_INDEX, scriptJson } from "./public-seo";
import { baseStyles, renderTopbar } from "./public-stores.page";
import { publicStoresService } from "./public-stores.service";
import type { PublicProduct } from "./public-stores.types";

type Snapshot = { size?: { id?: string; label?: string }; choices?: { optionId?: string; label: string }[]; allergens?: string[] };
type Dates = ReturnType<typeof orderData>["dates"];

interface AgainLine {
  title: string;
  choices: string;
  quantity: number;
  wasInCents: number;
  /** Null when it can't be ordered now. */
  nowInCents: number | null;
  notes: string[];
  href: string | null;
  meal?: { mealId: string; sizeId: string; optionIds: string[]; portions: number; dates: Dates };
  productId?: string;
}

const extraFor = (option: MenuMeal["groups"][number]["options"][number], sizeId: string): number => option.priceBySize[sizeId] ?? option.priceInCents;

/** Today's version of one dish, or why it can't be had. */
function mealAgain(menu: PublicMenu | null, slug: string, item: { productId: string; productTitle: string; quantity: number; unitAmount: number; mealSnapshot: unknown }): AgainLine {
  const was = item.mealSnapshot as Snapshot;
  const line: AgainLine = { title: dishTitle(item), choices: [was.size?.label, ...(was.choices ?? []).map((choice) => choice.label)].filter(Boolean).join(", "), quantity: item.quantity, wasInCents: item.unitAmount, nowInCents: null, notes: [], href: null };
  const meal = menu?.meals.find((entry) => entry.id === item.productId);
  if (!menu || !meal) return { ...line, notes: [`${line.title} isn't on the menu any more.`] };
  const href = mealPath(slug, meal.id);
  const dates = menu.paused || meal.soldOut ? [] : orderData(menu, meal, null).dates;
  const size = meal.sizes.find((entry) => entry.id === was.size?.id) ?? (meal.sizes.length === 1 ? meal.sizes[0] : undefined);
  const wanted = (was.choices ?? []).map((choice) => choice.optionId);
  const options = meal.groups.flatMap((group) => group.options).filter((option) => wanted.includes(option.id));
  if (dates.length === 0) return { ...line, title: meal.title, href, notes: [`${meal.title} isn't available right now. Open it to be told when it's back.`] };
  const fits = size?.available && options.length === wanted.length && options.every((option) => option.available)
    && meal.groups.every((group) => { const count = group.options.filter((option) => wanted.includes(option.id)).length; return count >= group.min && count <= group.max; });
  if (!size || !fits) return { ...line, title: meal.title, href, notes: [`Your choices for ${meal.title} have changed. Open it and choose again.`] };
  const portions = size.portions + options.reduce((sum, option) => sum + option.portions, 0);
  const open = dates.filter((date) => date.left === null || date.left >= portions * item.quantity);
  const allergens = [...new Set([...meal.allergens, ...options.flatMap((option) => option.allergens)])];
  const added = allergens.filter((name) => !(was.allergens ?? []).includes(name));
  const nowInCents = options.reduce((sum, option) => sum + extraFor(option, size.id), size.priceInCents);
  if (open.length === 0) return { ...line, title: meal.title, href, notes: [`There isn't enough ${meal.title} left for ${item.quantity}. Open it to order fewer.`] };
  if (meal.stock !== null && meal.stock < item.quantity) return { ...line, title: meal.title, href, notes: [`Only ${meal.stock} of ${meal.title} left. Open it to order fewer.`] };
  return {
    ...line, title: meal.title, nowInCents, href,
    notes: [allergens.length > 0 ? `Contains ${allergens.join(", ")}` : "No listed allergens", ...(added.length > 0 ? [`Changed since last time: now contains ${added.join(", ")}.`] : [])],
    meal: { mealId: meal.id, sizeId: size.id, optionIds: options.map((option) => option.id), portions, dates: open },
  };
}

function productAgain(products: PublicProduct[], slug: string, item: { productId: string; productTitle: string; quantity: number; unitAmount: number }): AgainLine {
  const product = products.find((entry) => entry.id === item.productId);
  const line: AgainLine = { title: product?.title ?? item.productTitle, choices: "", quantity: item.quantity, wasInCents: item.unitAmount, nowInCents: null, notes: [], href: product ? `/store/${encodeURIComponent(slug)}/product/${encodeURIComponent(product.id)}` : null };
  if (!product) return { ...line, notes: [`${item.productTitle} isn't for sale any more.`] };
  if (product.stock <= 0) return { ...line, notes: [`${product.title} is out of stock right now.`] };
  const quantity = Math.min(item.quantity, product.stock);
  return { ...line, quantity, nowInCents: product.priceInCents, productId: product.id, notes: quantity < item.quantity ? [`Only ${quantity} left.`] : [] };
}

const dateKey = (date: Dates[number]) => [date.cookingDayId ?? "", date.date, date.arriveOn ?? ""].join("|");

/** Dates that work for every dish, because one pick-up is easier than three. */
export function sharedDates(lines: { dates: Dates; portions: number; quantity: number }[]): Dates {
  const [first, ...rest] = lines;
  if (!first) return [];
  const need = lines.reduce((sum, line) => sum + line.portions * line.quantity, 0);
  return first.dates.filter((date) => rest.every((line) => line.dates.some((other) => dateKey(other) === dateKey(date))) && (date.left === null || lines.length === 1 || date.left >= need || !date.cookingDayId));
}

const STYLES = `<style>
    .again{max-width:640px;margin:0 auto;padding:20px 14px 48px}
    .again h1{margin:4px 0 6px;font-size:26px}
    .again .lead{margin:0 0 16px;color:#4b5563;line-height:1.5}
    .again ul{list-style:none;margin:0 0 18px;padding:0;display:grid;gap:10px}
    .again li{padding:14px 16px;border:1px solid #dbe7dd;border-radius:14px;background:#fff;font-size:14px;line-height:1.5;color:#4b5563}
    .again li.is-out{background:#f6f7f6}
    .again .row{display:flex;justify-content:space-between;gap:12px;color:#111827;font-size:16px;font-weight:700}
    .again .new-price{display:block;color:#7a4b00;font-weight:700}
    .again li a{display:inline-flex;align-items:center;min-height:44px;color:#134f3b;font-weight:700;text-decoration:underline}
    .again label.pick-row{display:block;margin:0 0 12px;font-size:14px;font-weight:700}
    .again label[hidden]{display:none}
    .again select{display:block;width:100%;min-height:50px;margin-top:6px;padding:0 12px;border:1px solid #cbd8ce;border-radius:12px;background:#fff;font:inherit;font-weight:400;font-size:16px}
    .again .go{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;border:0;border-radius:12px;background:#134f3b;color:#fff;font:inherit;font-size:16px;font-weight:800;text-decoration:none;cursor:pointer}
    .again .go:focus-visible,.again select:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

function notFound(response: Response): void {
  response.status(404).send(`${baseStyles("Order not found | Eki", "This link isn't valid.", NO_INDEX + STYLES)}<div class="shell">${renderTopbar("")}<main class="again"><h1>We can't find this order</h1><p class="lead">Open the link from your email again.</p><a class="go" href="/find-order">Find my order</a></main></div></body></html>`);
}

/** Only an ordinary paid order: a booking, a ticket, a meal box and a stall each have their own page to buy from. */
export async function canOrderAgain(orderId: string): Promise<boolean> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, bookingId: true, sessionId: true, guestLinkPending: true } });
  return order !== null && !order.bookingId && !order.sessionId && !order.guestLinkPending && !["PENDING", "FAILED"].includes(order.status);
}

export async function getOrderAgainPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "private, no-store");
  const orderId = readOrderTrackToken(String(request.params.token ?? ""));
  if (!orderId || !(await canOrderAgain(orderId))) return notFound(response);
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { vendorId: true, currency: true, items: { orderBy: { createdAt: "asc" }, select: { productId: true, productTitle: true, quantity: true, unitAmount: true, mealSnapshot: true } } } });
  const vendor = order.vendorId ? await prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeSlug: true, isSuspended: true } }) : null;
  if (!vendor || vendor.isSuspended) return notFound(response);
  const slug = vendor.storeSlug;
  const [store, menu, products] = await Promise.all([publicStoresService.getStoreBySlug(slug), publicStoresService.getMenu(slug, { cookie: request.headers.cookie }), publicStoresService.listStoreProducts(slug, { limit: 100 })]);
  const lines = order.items.map((item) => (item.mealSnapshot ? mealAgain(menu, slug, item) : productAgain(products.items, slug, item)));
  const meals = lines.flatMap((line) => (line.meal ? [{ ...line.meal, title: line.title, quantity: line.quantity }] : []));
  const dates = sharedDates(meals);
  const goods = lines.flatMap((line) => (line.productId ? [{ productId: line.productId, quantity: line.quantity }] : []));
  const apart = meals.length > 1 && dates.length === 0;
  const canAdd = !store.awayText && (goods.length > 0 || (meals.length > 0 && !apart));
  const locale = menu?.kitchen.dateLocale ?? "en-GB";
  const money = (cents: number) => esc(menuMoney(cents, order.currency, locale));
  const rows = lines.map((line) => `<li class="${line.nowInCents === null ? "is-out" : ""}"><div class="row"><span>${line.quantity > 1 ? `${line.quantity} × ` : ""}${esc(line.title)}</span>${line.nowInCents === null ? "" : `<span>${money(line.nowInCents * line.quantity)}</span>`}</div>
        ${line.choices ? `<div>${esc(line.choices)}</div>` : ""}
        ${line.nowInCents !== null && line.nowInCents !== line.wasInCents ? `<span class="new-price">The price of ${esc(line.title)} is now ${money(line.nowInCents)}. It was ${money(line.wasInCents)}.</span>` : ""}
        ${line.notes.map((note) => `<div${note.startsWith("Changed") ? ` class="new-price"` : ""}>${esc(note)}</div>`).join("")}
        ${line.href && (line.nowInCents === null || apart) ? `<a href="${esc(line.href)}">Open ${esc(line.title)}</a>` : ""}</li>`).join("");
  const data = {
    slug, meals: meals.map(({ dates: _dates, portions: _portions, ...meal }) => meal), goods,
    dates: dates.map((date) => ({ cookingDayId: date.cookingDayId, date: date.date, arriveOn: date.arriveOn, windows: date.windows, collection: date.collection, delivery: date.delivery, points: date.points.map((point) => ({ id: point.id, name: point.name, from: point.from, to: point.to })),
      text: `${date.arriveOn ? `Arrives ${longDay(date.arriveOn, locale)}` : longDay(date.date, locale)}${date.orderBy && menu ? `, order by ${deadline(date.orderBy, menu)}` : ""}` })),
  };
  const picker = canAdd && meals.length > 0 ? `<label class="pick-row">When would you like it?<select id="again-date"><option value="">Choose a day</option>${data.dates.map((date, at) => `<option value="${at}"${data.dates.length === 1 ? " selected" : ""}>${esc(date.text)}</option>`).join("")}</select></label>
      <label class="pick-row" id="again-way-row" hidden>How would you like to get it?<select id="again-way"></select></label>
      <label class="pick-row" id="again-time-row" hidden>What time?<select id="again-time"></select></label>` : "";
  response.status(200).send(`${baseStyles(`Order again | ${store.storeName}`, `Order again from ${store.storeName}`, NO_INDEX + MENU_STYLES + STYLES)}
  <div class="shell">
    ${renderTopbar(`<a class="top-btn" href="/store/${encodeURIComponent(slug)}">Visit store</a>`)}
    <main class="again">
      <h1>Order again</h1>
      <p class="lead">Your last order from ${esc(store.storeName)}. We've checked today's prices and availability.</p>
      ${store.awayText ? `<p class="menu-note is-closed" role="status">${esc(store.awayText)}</p>` : ""}
      <ul>${rows}</ul>
      ${apart ? `<p class="menu-note is-closed">These dishes aren't cooked on the same day any more. Open each one to choose its day.</p>` : ""}
      ${picker}
      <p class="say" id="again-say" role="alert"></p>
      ${canAdd ? `<button type="button" class="go" id="again-add">Add to order</button>` : `<a class="go" href="/store/${encodeURIComponent(slug)}">See what's on today</a>`}
    </main>
  </div>
  ${menu ? renderMealBasketScript(store, menu) : ""}
  ${canAdd ? `<script>
    (function(){
      var data = ${scriptJson(data)}, collection = ${scriptJson(menu?.kitchen.words.collection ?? "Collection")};
      var say = document.getElementById('again-say'), day = document.getElementById('again-date'), way = document.getElementById('again-way'), time = document.getElementById('again-time');
      function fill(select, options){
        select.textContent = '';
        if(options.length !== 1) options = [['', 'Choose']].concat(options);
        options.forEach(function(entry){ var one = document.createElement('option'); one.value = entry[0]; one.textContent = entry[1]; select.appendChild(one); });
        document.getElementById(select.id + '-row').hidden = options.length === 0;
      }
      function chosen(){ return day && day.value !== '' ? data.dates[Number(day.value)] : null; }
      function point(){ var date = chosen(); return date && way.value.indexOf('POINT:') === 0 ? date.points.find(function(entry){ return 'POINT:' + entry.id === way.value; }) : null; }
      function drawTimes(){
        var date = chosen(), at = point();
        if(!date || !way.value || way.value === 'COURIER'){ time.textContent = ''; document.getElementById('again-time-row').hidden = true; return; }
        fill(time, (at ? [at] : date.windows).map(function(entry){ return [entry.from, entry.from + ' to ' + entry.to]; }));
      }
      function drawWays(){
        var date = chosen(), ways = [];
        if(!date){ document.getElementById('again-way-row').hidden = true; document.getElementById('again-time-row').hidden = true; return; }
        if(date.collection) ways.push(['COLLECTION', collection]);
        date.points.forEach(function(entry){ ways.push(['POINT:' + entry.id, 'Collect at ' + entry.name]); });
        if(date.delivery) ways.push(['LOCAL_DELIVERY', 'Local delivery']);
        if(date.arriveOn) ways.push(['COURIER', 'Sent by courier']);
        fill(way, ways); drawTimes();
      }
      if(day){ day.addEventListener('change', function(){ say.textContent = ''; drawWays(); }); way.addEventListener('change', function(){ say.textContent = ''; drawTimes(); }); time.addEventListener('change', function(){ say.textContent = ''; }); drawWays(); }
      function stop(text, at){ say.textContent = text; say.classList.add('is-error'); at.focus(); }
      document.getElementById('again-add').addEventListener('click', function(){
        if(data.meals.length){
          var date = chosen(), at = point();
          if(!date) return stop('Choose a day.', day);
          if(!way.value) return stop('Choose how you will get your food.', way);
          if(way.value !== 'COURIER' && !time.value) return stop('Choose a time.', time);
          var window1 = way.value === 'COURIER' ? null : (at ? [at] : date.windows).find(function(entry){ return entry.from === time.value; });
          data.meals.forEach(function(meal){
            window.ekiMeals.add({ mealId:meal.mealId, title:meal.title, sizeId:meal.sizeId, optionIds:meal.optionIds, quantity:meal.quantity, note:null, cookingDayId:date.cookingDayId, date:date.date, arriveOn:date.arriveOn || null, from:window1 ? window1.from : '', to:window1 ? window1.to : '', fulfilment:at ? 'COLLECTION' : way.value, pointId:at ? at.id : null, pointName:at ? at.name : null, group:null, groupName:null });
          });
        }
        if(data.goods.length){
          var key = 'eki_public_store_cart_' + data.slug, cart = [];
          try { cart = JSON.parse(localStorage.getItem(key) || '[]'); if(!Array.isArray(cart)) cart = []; } catch (_error) {}
          data.goods.forEach(function(item){ var line = cart.find(function(entry){ return entry.productId === item.productId; }); if(line) line.quantity = Math.max(line.quantity, item.quantity); else cart.push({ productId:item.productId, quantity:item.quantity }); });
          try { localStorage.setItem(key, JSON.stringify(cart)); } catch (_error) {}
        }
        fetch('/api/public/stores/' + encodeURIComponent(data.slug) + '/events', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ event:'reorder', source:'direct' }), keepalive:true }).catch(function(){});
        window.location.href = '/store/' + encodeURIComponent(data.slug) + '/cart';
      });
    })();
  </script>` : ""}
</body></html>`);
}
