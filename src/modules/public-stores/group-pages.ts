/** Ordering together and collecting somewhere other than the kitchen (handbook F04 and GL08 to GL10). */
import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { areasFor, groupChoices, groupOrdersService, isGroupOpen, joinToken, joinUrl, organiserUrl, readJoinToken, readOrganiserToken, type GroupRow } from "../home-cook/group-orders.service";
import { loadKitchen, type Kitchen } from "../home-cook/home-cook-setup.service";
import { addDays, dateToDay } from "../home-cook/kitchen-calendar";
import { localDay } from "../home-cook/home-cook-eligibility";
import type { PublicPoint } from "../home-cook/collection-points.service";
import type { PublicMenu } from "../home-cook/meal-basket.service";
import { deadline, longDay, MENU_STYLES, menuMoney, mealPath, TERMS_LINKS, type MenuMeal } from "./menu-widgets";
import { ORDER_ACTION_STYLES } from "./order-actions";
import { esc } from "./page-widgets";
import { NO_INDEX, scriptJson } from "./public-seo";
import { baseStyles, renderTopbar } from "./public-stores.page";
import { publicStoresService } from "./public-stores.service";
import type { PublicStore } from "./public-stores.types";
import { photoSrc } from "./small-photo";

/** Fixes a meal page to one day, time and place, so nobody joining has to choose them again. */
export interface MealLock {
  group: string | null;
  groupName: string | null;
  pointId: string | null;
  cookingDayId: string | null;
  date: string;
  from: string;
  to: string;
  fulfilment: "COLLECTION" | "LOCAL_DELIVERY";
  /** What each person pays for a shared delivery address, already worked out. */
  deliveryText: string | null;
  heading: string;
  back: string;
  backLabel: string;
  open: boolean;
}

type Shown = { store: PublicStore; menu: PublicMenu; kitchen: Kitchen };
const money = (cents: number, menu: PublicMenu): string => (cents === 0 ? "free" : menuMoney(cents, menu.currency, menu.kitchen.dateLocale));

async function show(slug: string, request: Request): Promise<Shown | null> {
  const [store, menu] = await Promise.all([publicStoresService.getStoreBySlug(slug), publicStoresService.getMenu(slug, { cookie: request.headers.cookie })]);
  const kitchen = menu ? await loadKitchen(store.vendorId) : null;
  return menu && kitchen ? { store, menu, kitchen } : null;
}
async function showGroup(group: GroupRow, request: Request): Promise<Shown | null> {
  const vendor = await prisma.vendor.findUnique({ where: { id: group.vendorId }, select: { storeSlug: true } });
  return vendor ? show(vendor.storeSlug, request) : null;
}

function findPoint(menu: PublicMenu, pointId: string | null): { day: PublicMenu["cookingDays"][number]; point: PublicPoint } | null {
  for (const day of menu.cookingDays) {
    const point = day.points.find((entry) => entry.id === pointId);
    if (point) return { day, point };
  }
  return null;
}

/** What one person pays for a shared delivery address. The kitchen's own fee and smallest order apply to each order, as they do for anyone. */
async function deliveryTerms(group: GroupRow, kitchen: Kitchen, menu: PublicMenu): Promise<string | null> {
  if (group.fulfilment !== "LOCAL_DELIVERY" || !group.postcode) return null;
  const [area] = await areasFor(kitchen, group.postcode);
  if (!area) return null;
  const smallest = area.minOrderInCents > 0 ? ` Each order has to be ${menuMoney(area.minOrderInCents, menu.currency, menu.kitchen.dateLocale)} or more.` : "";
  return `Delivery is ${area.feeInCents === 0 ? "free" : `${money(area.feeInCents, menu)} for each person's order`}.${smallest}`;
}

async function lockOf(group: GroupRow, shown: Shown): Promise<MealLock> {
  return {
    group: joinToken(group.id), groupName: group.organiserName, pointId: group.collectionPointId, cookingDayId: group.cookingDayId, date: dateToDay(group.date), from: group.fromTime, to: group.toTime,
    fulfilment: group.fulfilment === "LOCAL_DELIVERY" ? "LOCAL_DELIVERY" : "COLLECTION", deliveryText: await deliveryTerms(group, shown.kitchen, shown.menu),
    heading: `You're joining ${group.organiserName}'s group order`, back: `/group/${joinToken(group.id)}`, backLabel: "Back to the group order", open: isGroupOpen(group),
  };
}

/** `?group=` or `?point=` on a meal page. Null when the page was opened on its own. */
export async function mealLock(request: Request, store: PublicStore, menu: PublicMenu): Promise<MealLock | null> {
  if (typeof request.query.group === "string") {
    const group = await groupOrdersService.find(readJoinToken(request.query.group));
    const kitchen = group && group.vendorId === store.vendorId ? await loadKitchen(store.vendorId) : null;
    return group && kitchen ? lockOf(group, { store, menu, kitchen }) : null;
  }
  const found = typeof request.query.point === "string" ? findPoint(menu, request.query.point) : null;
  if (!found) return null;
  const { day, point } = found;
  return { group: null, groupName: null, pointId: point.id, cookingDayId: day.id, date: day.date, from: point.from, to: point.to, fulfilment: "COLLECTION", deliveryText: null, heading: `Collect at ${point.name}`, back: `/store/${encodeURIComponent(store.storeSlug)}/collect/${encodeURIComponent(point.id)}`, backLabel: point.name, open: true };
}

/** The meals someone can really order for that day. */
function mealsFor(menu: PublicMenu, cookingDayId: string | null, date: string): MenuMeal[] {
  if (menu.paused) return [];
  if (cookingDayId) {
    const day = menu.cookingDays.find((entry) => entry.id === cookingDayId);
    return menu.meals.filter((meal) => day?.meals.some((entry) => entry.mealId === meal.id && entry.portionsLeft !== 0) && meal.sizes.some((size) => size.available));
  }
  return menu.meals.filter((meal) => !meal.soldOut && (!meal.useBy || date <= meal.useBy) && ((meal.madeToOrder && menu.orderDates.some((entry) => entry.date === date)) || (meal.readyMade && menu.readyDates.some((entry) => entry.date === date))));
}

function renderMeals(store: PublicStore, menu: PublicMenu, meals: MenuMeal[], query: string): string {
  if (meals.length === 0) return `<p class="menu-note is-closed">Everything for this day is sold out.</p>`;
  return `<ul class="meals">${meals.map((meal) => `<li class="meal-card"><a href="${mealPath(store.storeSlug, meal.id)}?${esc(query)}">
      ${meal.images[0] ? `<img ${photoSrc(meal.images[0], "list")} alt="${esc(meal.title)}" loading="lazy" />` : ""}
      <div><h3>${esc(meal.title)}</h3><p>${meal.allergens.length ? `Contains ${esc(meal.allergens.join(", "))}` : "No listed allergens"}</p>
      <p class="meal-price">${meal.sizes.length > 1 ? "From " : ""}${esc(menuMoney(meal.fromPriceInCents, menu.currency, menu.kitchen.dateLocale))}</p></div></a></li>`).join("")}</ul>`;
}

const STYLES = `<style>
    .grp{max-width:760px;margin:0 auto;padding:20px 14px 48px}
    .grp-head{padding:24px 20px;border-radius:16px;background:#134f3b;color:#fff}
    .grp-head h1{margin:0;font-size:25px;line-height:1.25;font-weight:800;color:#fff;overflow-wrap:anywhere}
    .grp-head p{margin:10px 0 0;font-size:15px;line-height:1.5;color:#fff;overflow-wrap:anywhere}
    .grp>h2{margin:26px 0 0;font-size:18px}
    .grp .oa h2{margin:0 0 10px;font-size:17px}
    .grp .oa-note{margin:12px 0 0}
    .grp .oa-note:empty{display:none}
    .grp-facts{list-style:none;margin:16px 0 0;padding:4px 16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
    .grp-facts li{display:flex;gap:14px;padding:11px 0;border-top:1px solid #ecf1ed;font-size:15px;line-height:1.45}
    .grp-facts li:first-child{border-top:0}
    .grp-facts strong{flex:0 0 96px;font-size:13px;line-height:22px;color:#4b5563}
    .grp-facts span{flex:1;min-width:0;overflow-wrap:anywhere}
    .grp-small{margin:16px 0 0;font-size:13px;line-height:1.5;color:#4b5563}
    .grp-small a{text-decoration:underline}
    .grp-people{list-style:none;margin:0;padding:0}
    .grp-people li{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-top:1px solid #ecf1ed;font-size:15px}
    .grp-people li:first-child{border-top:0}
    .grp-people b{color:#134f3b}.grp-people i{color:#6b5200;font-style:normal}
    .grp-btn{display:flex;align-items:center;justify-content:center;flex:1 1 180px;min-height:48px;padding:0 16px;border-radius:10px;background:#134f3b;color:#fff;font-size:15px;font-weight:700}
    .grp-btn:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
    .grp .grid-2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .grp input[type=text],.grp input[type=date],.grp input[type=time]{display:block;width:100%;min-height:48px;margin-top:6px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:10px;font:inherit;font-size:16px;background:#fff}
    .grp fieldset label.line{display:block;margin-top:10px;font-size:14px;font-weight:600}
    .grp-send{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;margin-top:24px;border:0;border-radius:12px;background:#134f3b;color:#fff;font:inherit;font-size:16px;font-weight:800;cursor:pointer}
    .grp-send:disabled{opacity:.6;cursor:default}
    .grp-send:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

export const fact = (label: string, text: string | null): string => (text ? `<li><strong>${esc(label)}</strong><span>${esc(text)}</span></li>` : "");

/** The frame every small buyer page shares. */
export function page(title: string, body: string, store: PublicStore | null, line: string): string {
  const cart = store ? `<a class="top-btn" href="/store/${encodeURIComponent(store.storeSlug)}/cart">View Cart</a>` : "";
  return `${baseStyles(title, line, `${NO_INDEX}<meta property="og:title" content="${esc(title)}" /><meta property="og:description" content="${esc(line)}" />${MENU_STYLES}${ORDER_ACTION_STYLES}${STYLES}`)}
  <div class="shell">${renderTopbar(cart, esc(line))}<main class="grp meal-page">${body}</main></div></body></html>`;
}

export function headers(response: Response, privatePage: boolean): void {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Robots-Tag", "noindex");
  if (privatePage) response.setHeader("Referrer-Policy", "no-referrer");
}
const lost = (response: Response, heading: string, words: string): void => {
  response.status(404).send(page(heading, `<section class="oa"><h2>${esc(heading)}</h2><p>${esc(words)}</p></section>`, null, "Order together on Eki"));
};

const thresholdText = (point: Pick<PublicPoint, "minOrders" | "orders">): string | null =>
  point.minOrders === null ? null : point.orders >= point.minOrders ? "Going ahead: enough orders are in." : `Only if ${point.minOrders} people order. ${point.orders} so far. If not, everyone gets all their money back.`;

/** F04. */
export async function getPointPage(request: Request, response: Response): Promise<void> {
  headers(response, false);
  const slug = String(request.params.slug ?? "");
  const shown = await show(slug, request).catch(() => null);
  const found = shown ? findPoint(shown.menu, String(request.params.pointId ?? "")) : null;
  if (!shown || !found) return lost(response, "This collection isn't open", "Its deadline may have passed, or it may be full. Open the kitchen's store to see other ways to order.");
  const { store, menu } = shown;
  const { day, point } = found;
  const { dateLocale, words } = menu.kitchen;
  response.status(200).send(page(`Collect at ${point.name}`, `<header class="grp-head"><h1>Collect at ${esc(point.name)}</h1><p>${esc(store.storeName)} brings your food here. You order and pay for your own.</p></header>
      <ul class="grp-facts">
        ${fact("When", `${longDay(day.date, dateLocale)}, ${point.from} to ${point.to}`)}
        ${fact("Where", `${point.area ? `${point.area}. ` : ""}You get the full address after you pay.`)}
        ${fact("Order by", deadline(point.orderBy, menu))}
        ${fact("Fee", point.feeInCents === 0 ? "No collection fee" : `${money(point.feeInCents, menu)} for each order`)}
        ${fact("Going ahead", thresholdText(point))}
        ${fact("Places", point.left !== null && point.left <= 10 ? `${point.left} left` : null)}
      </ul>
      <h2>Choose your meal</h2>
      ${renderMeals(store, menu, mealsFor(menu, day.id, day.date), `point=${encodeURIComponent(point.id)}`)}
      <p class="grp-small">After you pay you get your own code. Show it when you collect. ${words.collection === "Collection" ? "" : `This is a ${esc(words.collection.toLowerCase())} order. `}${TERMS_LINKS}</p>`, store, `${store.storeName} on Eki`));
}

/** GL08. */
export async function getStartGroupPage(request: Request, response: Response): Promise<void> {
  headers(response, false);
  const shown = await show(String(request.params.slug ?? ""), request).catch(() => null);
  const choices = shown && !shown.menu.paused ? await groupChoices(shown.kitchen, shown.menu) : [];
  const now = Date.now();
  // People need time to join before the kitchen closes.
  const usable = choices.filter((choice) => choice.closesAt.getTime() - now > 60 * 60_000);
  if (!shown || usable.length === 0) return lost(response, "Group orders aren't open right now", "This kitchen has no dates a group can order for yet. Please look again later.");
  const { store, menu, kitchen } = shown;
  const { timeZone } = kitchen.profile;
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const data = usable.slice(0, 400).map((choice) => {
    const day = menu.cookingDays.find((entry) => entry.id === choice.cookingDayId);
    const point = day?.points.find((entry) => entry.id === choice.pointId);
    // Three hours before the kitchen closes, or halfway when there is less time than that.
    const early = new Date(Math.max(choice.closesAt.getTime() - 3 * 3_600_000, now + (choice.closesAt.getTime() - now) / 2));
    return {
      cookingDayId: choice.cookingDayId, pointId: choice.pointId, date: choice.date, from: choice.from, to: choice.to, fulfilment: choice.fulfilment,
      dayText: longDay(choice.date, menu.kitchen.dateLocale), dayName: day?.name ?? null,
      wayText: point ? `Collect at ${point.name}` : choice.fulfilment === "COLLECTION" ? menu.kitchen.words.collection : "One delivery address",
      wayHint: point ? [point.area, point.feeInCents ? `${money(point.feeInCents, menu)} for each order` : null, thresholdText(point)].filter(Boolean).join(". ") : choice.fulfilment === "COLLECTION" ? `${menu.collection?.area ? `${menu.collection.area}. ` : ""}Each person collects their own.` : `Each person's order pays the kitchen's delivery fee: ${(menu.delivery?.areas ?? []).map((area) => `${area.name} ${money(area.feeInCents, menu)}`).join(", ")}.`,
      joinDate: localDay(early, timeZone), joinTime: clock.format(early), closes: deadline(choice.closesAt, menu), lastDate: localDay(choice.closesAt, timeZone),
    };
  });
  const postcodeWord = menu.kitchen.words.postcode;
  response.status(200).send(page(`Start a group order with ${store.storeName}`, `<a class="meal-back" href="/store/${encodeURIComponent(store.storeSlug)}">← ${esc(store.storeName)}</a>
      <h1>Start a group order</h1>
      <p class="meal-lead">You choose the day and place, then share a link. Everyone picks and pays for their own food. You never pay for anyone else.</p>
      <form id="grp-form" novalidate>
        <fieldset><legend>Cooking day or date</legend><div id="grp-days"></div></fieldset>
        <fieldset id="grp-way-box" hidden><legend>Collection point or delivery address</legend><div id="grp-ways"></div></fieldset>
        <fieldset id="grp-time-box" hidden><legend>What time?</legend><div class="slots" id="grp-times"></div></fieldset>
        <fieldset id="grp-address" hidden><legend>Where should it go?</legend><p class="hint">People see this address only after they pay.</p>
          <label class="line">Street address<input type="text" name="streetAddress" autocomplete="address-line1" maxlength="160" /></label>
          <div class="grid-2"><label class="line">Town or city<input type="text" name="city" autocomplete="address-level2" maxlength="80" /></label><label class="line">${esc(postcodeWord)}<input type="text" name="postcode" autocomplete="postal-code" maxlength="12" /></label></div>
        </fieldset>
        <fieldset id="grp-by-box" hidden><legend>Join by</legend><p class="hint" id="grp-by-hint"></p>
          <div class="grid-2"><label class="line">Day<input type="date" name="joinByDate" min="${addDays(localDay(new Date(), timeZone), 0)}" /></label><label class="line">Time<input type="time" name="joinByTime" /></label></div>
        </fieldset>
        <fieldset><legend>Your first name</legend><p class="hint">People see it on the link.</p><input type="text" name="name" autocomplete="given-name" maxlength="40" aria-label="Your first name" /></fieldset>
        <button type="submit" class="grp-send" id="grp-send">Create link</button>
        <!-- Under the button, so clearing it never moves the button while it is being tapped. -->
        <p class="say" id="grp-say" role="alert"></p>
        <p class="grp-small">Portions aren't held for the group. Each person's food is set aside when they pay.</p>
      </form>
      <script>(function(){
        var all = ${scriptJson(data)}, slug = ${scriptJson(store.storeSlug)};
        var form = document.getElementById('grp-form'), byId = function(id){ return document.getElementById(id); };
        var day = null, way = null, time = null, touched = false;
        function safe(value){ return String(value == null ? '' : value).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
        function dayKey(entry){ return entry.date + '|' + (entry.cookingDayId || ''); }
        function wayKey(entry){ return entry.fulfilment + '|' + (entry.pointId || ''); }
        function unique(list, key){ var seen = {}; return list.filter(function(entry){ var id = key(entry); if(seen[id]) return false; seen[id] = true; return true; }); }
        function pick(name, value, on, title, small){ return '<label class="pick"><input type="radio" name="' + name + '" value="' + safe(value) + '"' + (on ? ' checked' : '') + '><span class="pick-text">' + safe(title) + (small ? '<small>' + safe(small) + '</small>' : '') + '</span></label>'; }
        function ofDay(){ return all.filter(function(entry){ return dayKey(entry) === day; }); }
        function ofWay(){ return ofDay().filter(function(entry){ return wayKey(entry) === way; }); }
        function current(){ return ofWay().find(function(entry){ return entry.from === time; }) || null; }
        function drawDays(){ byId('grp-days').innerHTML = unique(all, dayKey).slice(0, 12).map(function(entry){ return pick('grpDay', dayKey(entry), dayKey(entry) === day, entry.dayText, entry.dayName); }).join(''); }
        function drawWays(){
          var ways = unique(ofDay(), wayKey);
          if(!ways.some(function(entry){ return wayKey(entry) === way; })) way = ways.length === 1 ? wayKey(ways[0]) : null;
          byId('grp-way-box').hidden = !day;
          byId('grp-ways').innerHTML = ways.map(function(entry){ return pick('grpWay', wayKey(entry), wayKey(entry) === way, entry.wayText, entry.wayHint); }).join('');
        }
        function drawTimes(){
          var times = ofWay();
          if(!times.some(function(entry){ return entry.from === time; })) time = times.length === 1 ? times[0].from : null;
          byId('grp-time-box').hidden = !way;
          byId('grp-times').innerHTML = times.map(function(entry){ return pick('grpTime', entry.from, entry.from === time, entry.from + ' to ' + entry.to, ''); }).join('');
          byId('grp-address').hidden = !way || way.indexOf('LOCAL_DELIVERY') !== 0;
        }
        function drawBy(){
          var entry = current();
          byId('grp-by-box').hidden = !entry;
          if(!entry) return;
          byId('grp-by-hint').textContent = 'It has to be before ' + entry.closes + ', when the kitchen stops taking orders.';
          form.elements.joinByDate.max = entry.lastDate;
          if(!touched){ form.elements.joinByDate.value = entry.joinDate; form.elements.joinByTime.value = entry.joinTime; }
        }
        function say(text, at){ byId('grp-say').textContent = text; byId('grp-say').classList.toggle('is-error', Boolean(text)); if(at){ at.scrollIntoView({ block:'center', behavior:'smooth' }); if(at.focus) at.focus({ preventScroll:true }); } }
        form.addEventListener('change', function(event){
          var input = event.target; say('');
          if(input.name === 'grpDay'){ day = input.value; drawWays(); drawTimes(); }
          if(input.name === 'grpWay'){ way = input.value; drawTimes(); }
          if(input.name === 'grpTime') time = input.value;
          if(input.name === 'joinByDate' || input.name === 'joinByTime') touched = true;
          drawBy();
        });
        form.addEventListener('submit', function(event){
          event.preventDefault();
          var entry = current(), read = function(name){ return String(form.elements[name].value || '').trim(); };
          if(!day) return say('Choose a day.', byId('grp-days'));
          if(!way) return say('Choose how you will get the food.', byId('grp-ways'));
          if(!entry) return say('Choose a time.', byId('grp-times'));
          if(entry.fulfilment === 'LOCAL_DELIVERY'){ var gap = ['streetAddress','city','postcode'].find(function(name){ return !read(name); }); if(gap) return say('Add the full delivery address.', form.elements[gap]); }
          if(!read('joinByDate') || !read('joinByTime')) return say('Choose when people should order by.', form.elements.joinByDate);
          if(!read('name')) return say('Add your first name.', form.elements.name);
          var button = byId('grp-send'); button.disabled = true; button.textContent = 'One moment...'; say('');
          var body = { cookingDayId:entry.cookingDayId, pointId:entry.pointId, date:entry.date, from:entry.from, fulfilment:entry.fulfilment, name:read('name'), joinByDate:read('joinByDate'), joinByTime:read('joinByTime') };
          if(entry.fulfilment === 'LOCAL_DELIVERY') ['streetAddress','city','postcode'].forEach(function(name){ body[name] = read(name); });
          fetch('/api/public/stores/' + encodeURIComponent(slug) + '/groups', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(answer){
              if(!response.ok) throw new Error(answer.message || answer.error || 'That did not work. Please try again.');
              // Lets this browser find the organiser's page again from the shared link.
              try { localStorage.setItem('eki_group_' + answer.joinUrl.split('/').pop(), answer.organiserUrl); } catch (_error) {}
              location.href = new URL(answer.organiserUrl).pathname + '?new=1';
            }); })
            .catch(function(error){ button.disabled = false; button.textContent = 'Create link'; say(/fetch|network/i.test(error.message) ? 'No connection. Please try again.' : error.message); });
        });
        if(unique(all, dayKey).length === 1) day = dayKey(all[0]);
        drawDays(); drawWays(); drawTimes(); drawBy();
      })();</script>`, store, `${store.storeName} on Eki`));
}

function groupFacts(group: GroupRow, menu: PublicMenu, delivery: string | null, forJoiner: boolean): string {
  const point = group.collectionPoint;
  const live = point ? findPoint(menu, point.id)?.point ?? null : null;
  const where = point ? `Collect at ${point.name}${point.area ? `, ${point.area}` : ""}. You get the full address after you pay.`
    : group.fulfilment === "LOCAL_DELIVERY" ? (forJoiner ? `Delivered to ${group.organiserName}'s address. You see it after you pay.` : `Delivered to ${group.deliveryAddress ?? "your address"}`)
    : `${menu.kitchen.words.collection} from ${menu.kitchen.name}${menu.collection?.area ? `, ${menu.collection.area}` : ""}. You get the full address after you pay.`;
  return `<ul class="grp-facts">
        ${fact("When", `${longDay(dateToDay(group.date), menu.kitchen.dateLocale)}, ${group.fromTime} to ${group.toTime}`)}
        ${fact("Where", where)}
        ${fact("Order by", deadline(group.joinBy, menu))}
        ${fact("Fee", point ? (point.feeInCents === 0 ? "No collection fee" : `${money(point.feeInCents, menu)} for each order`) : delivery)}
        ${fact("Going ahead", live ? thresholdText(live) : null)}
      </ul>`;
}

/** GL09. */
export async function getJoinGroupPage(request: Request, response: Response): Promise<void> {
  headers(response, true);
  const token = String(request.params.token ?? "");
  const group = await groupOrdersService.find(readJoinToken(token));
  const shown = group ? await showGroup(group, request).catch(() => null) : null;
  if (!group || !shown) return lost(response, "We can't find this group order", "Check you have the whole link, or ask the person who sent it to send it again.");
  const { store, menu } = shown;
  const open = isGroupOpen(group) && !menu.paused;
  const delivery = await deliveryTerms(group, shown.kitchen, menu);
  const title = `Join ${group.organiserName}'s order from ${store.storeName}`;
  response.status(200).send(page(title, `<header class="grp-head"><h1>${esc(title)}</h1><p>Choose and pay for your own food. Nobody else pays for you, and you don't pay for them.</p></header>
      <p class="menu-note" id="grp-mine" hidden>You started this group order. <a id="grp-mine-link" href="#" style="font-weight:700;text-decoration:underline">See who has joined</a></p>
      ${groupFacts(group, menu, delivery, true)}
      ${open ? `<h2>Choose your meal</h2>${renderMeals(store, menu, mealsFor(menu, group.cookingDayId, dateToDay(group.date)), `group=${encodeURIComponent(token)}`)}
      <p class="grp-small">${esc(group.organiserName)} sees your first name and whether you paid. Not what you chose or what it cost. You get your own code to show when you get your food. ${TERMS_LINKS}</p>`
      : `<p class="menu-note is-closed">This group order has closed. If you already paid, your order is still on. <a href="/store/${encodeURIComponent(store.storeSlug)}" style="font-weight:700;text-decoration:underline">Order on your own</a></p>`}
      <script>(function(){ try { var mine = localStorage.getItem('eki_group_' + ${scriptJson(token)}); if(!mine) return; var path = new URL(mine).pathname; if(path.indexOf('/group-organiser/') !== 0) return; document.getElementById('grp-mine-link').href = path; document.getElementById('grp-mine').hidden = false; } catch (_error) {} })();</script>`, store, "Order together on Eki"));
}

/** GL10. */
export async function getOrganiserPage(request: Request, response: Response): Promise<void> {
  headers(response, true);
  const token = String(request.params.token ?? "");
  const group = await groupOrdersService.find(readOrganiserToken(token));
  const shown = group ? await showGroup(group, request).catch(() => null) : null;
  if (!group || !shown) return lost(response, "We can't find this group order", "Check you have the whole link.");
  const { store, menu } = shown;
  const open = isGroupOpen(group) && !menu.paused;
  const [people, delivery] = await Promise.all([groupOrdersService.people(group.id), deliveryTerms(group, shown.kitchen, menu)]);
  const paid = people.filter((person) => person.paid).length;
  const link = joinUrl(group.id);
  const words = `Join my group order from ${store.storeName} for ${longDay(dateToDay(group.date), menu.kitchen.dateLocale)}. Choose and pay for your own food by ${deadline(group.joinBy, menu)}: ${link}`;
  response.status(200).send(page("Your group order", `<header class="grp-head"><h1>Your group order from ${esc(store.storeName)}</h1><p>${open ? `People can join until ${esc(deadline(group.joinBy, menu))}.` : "No one new can join now."}</p></header>
      ${open ? `<section class="oa"><h2>${request.query.new === "1" ? "Your link is ready. Share it now" : "Share link again"}</h2>
        <div class="oa-row"><a class="grp-btn" id="grp-whatsapp" href="https://wa.me/?text=${encodeURIComponent(words)}" target="_blank" rel="noopener noreferrer">Send on WhatsApp</a><button type="button" class="second" data-copy="${esc(link)}">Copy link</button></div>
        <p class="oa-note" role="status"></p>
        <p style="margin:12px 0 0"><a href="/group/${esc(joinToken(group.id))}" style="font-weight:700;text-decoration:underline">Choose your own food</a></p></section>` : ""}
      <section class="oa"><h2>${paid === 0 ? "Nobody has paid yet" : `${paid} ${paid === 1 ? "person has" : "people have"} paid`}</h2>
        ${people.length > 0 ? `<ul class="grp-people">${people.map((person) => `<li><span>${esc(person.name)}</span>${person.paid ? "<b>Paid</b>" : "<i>Paying now</i>"}</li>`).join("")}</ul>` : `<p style="margin:0">Names show here when people pay.</p>`}</section>
      ${groupFacts(group, menu, delivery, false)}
      <section class="oa"><h2>Keep this page</h2><p>It's private to you. Save the link to see who has joined later.</p>
        <div class="oa-row"><button type="button" class="second" data-copy="${esc(organiserUrl(group.id))}">Copy my private link</button>${open ? `<button type="button" class="second" id="grp-close">Close group early</button>` : ""}</div>
        <p class="oa-note" role="status"></p></section>
      <p class="grp-small">You're only charged for your own food. Everyone gets their own order page and code by email.</p>
      <script>(function(){
        document.querySelectorAll('[data-copy]').forEach(function(button){ button.addEventListener('click', function(){
          var link = button.getAttribute('data-copy'), say = button.closest('.oa').querySelector('.oa-note');
          function shown(){ say.textContent = 'Copy this link: ' + link; }
          if(navigator.clipboard) navigator.clipboard.writeText(link).then(function(){ say.textContent = 'Link copied.'; }, shown); else shown();
        }); });
        var close = document.getElementById('grp-close'), sure = false;
        if(close) close.addEventListener('click', function(){
          var say = close.closest('.oa').querySelector('.oa-note');
          if(!sure){ sure = true; close.textContent = 'Yes, stop new people'; say.textContent = "Orders already paid stay on. You can't undo this."; return; }
          close.disabled = true;
          fetch('/api/public/groups/' + ${scriptJson(token)} + '/close', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:'{}' })
            .then(function(response){ if(!response.ok) throw new Error(); location.replace(location.pathname); })
            .catch(function(){ close.disabled = false; say.classList.add('is-error'); say.textContent = 'That did not work. Please try again.'; });
        });
      })();</script>`, store, "Order together on Eki"));
}

export async function postStartGroup(request: Request, response: Response): Promise<void> {
  const slug = String(request.params.slug ?? "");
  const store = await publicStoresService.getStoreBySlug(slug);
  if (store.isTest) throw new AppError("This is a demo store and can't take real orders.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
  // Asked without a follower's pass, so a group can only be started for a day that everyone can order for.
  const [menu, kitchen] = await Promise.all([publicStoresService.getMenu(slug), loadKitchen(store.vendorId)]);
  if (!menu || !kitchen) throw new AppError("This kitchen isn't taking orders right now.", 409, undefined, "KITCHEN_CLOSED");
  const body = request.body && typeof request.body === "object" && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {};
  response.status(201).json(await groupOrdersService.start(kitchen, menu, body));
}

export async function postCloseGroup(request: Request, response: Response): Promise<void> {
  response.status(200).json(await groupOrdersService.close(String(request.params.token ?? "")));
}
