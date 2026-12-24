import { weekdayNames } from "../home-cook/kitchen-calendar";
import { DIETARY_WORDS } from "../home-cook/dietary";
import { mealDays, type PublicMenu } from "../home-cook/meal-basket.service";
import type { PublicTogether } from "../home-cook/cook-together.service";
import type { PublicStall } from "../home-cook/stalls.service";
import { APP_PASS_JS, esc } from "./page-widgets";
import { scriptJson } from "./public-seo";
import type { PublicStore } from "./public-stores.types";
import { photoSrc, SMALL_PHOTO_JS, USE_ORIGINAL } from "./small-photo";

export type MenuMeal = PublicMenu["meals"][number];

export const mealPath = (slug: string, mealId: string): string => `/store/${encodeURIComponent(slug)}/meal/${encodeURIComponent(mealId)}`;

export function menuMoney(cents: number, currency: string, locale: string): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
}

export const MENU_STYLES = `<style>
    .tabs{display:flex;gap:8px;margin:14px 0 4px}
    .tabs button{flex:1;min-height:46px;border:1px solid #cbd8ce;border-radius:10px;background:#fff;color:#374151;font-size:14px;font-weight:700}
    .tabs button[aria-selected=true]{background:#134f3b;border-color:#134f3b;color:#fff}
    .menu-note{margin:14px 0;padding:14px 16px;border-radius:12px;background:#e4f2e8;color:#134f3b;font-size:14px;line-height:1.5}
    .menu-note.is-closed{background:#fff6d6;color:#6b5200}
    .meals{list-style:none;margin:12px 0 24px;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
    .meal-card a{display:flex;gap:14px;height:100%;padding:12px;border:1px solid #dbe7dd;border-radius:14px;background:#fff;color:inherit}
    .meal-card img,.meal-thumb{width:96px;height:96px;flex-shrink:0;border-radius:10px;object-fit:cover;background:#eef8ee}
    .meal-card h3{margin:0;font-size:16px;line-height:1.3}
    .meal-card p{margin:4px 0 0;font-size:13px;color:#4b5563;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .meal-card .meal-price{margin-top:8px;font-size:15px;font-weight:800;color:#134f3b}
    .meal-card .meal-off{color:#b42318;font-size:13px;font-weight:700}
    .meal-filters{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 0}
    .meal-filters select{flex:1 1 150px;min-width:0;min-height:46px;padding:0 10px;border:1px solid #cbd8ce;border-radius:10px;background:#fff;color:#111827;font:inherit;font-size:16px}
    .meal-card .meal-suits{color:#134f3b;font-weight:600}
    .kitchen-trust{display:flex;flex-wrap:wrap;gap:6px 16px;margin:12px 0 0;font-size:14px;font-weight:700;color:#134f3b}
    .kitchen-trust a{text-decoration:underline}
    .kitchen-facts{margin:0 0 28px;padding:16px;border:1px solid #dbe7dd;border-radius:14px;background:#fff;font-size:13px;color:#4b5563}
    .kitchen-facts h3{margin:0 0 8px;font-size:15px;color:#111827}
    .kitchen-facts p{margin:4px 0}
    .meal-page{max-width:760px;margin:0 auto;padding:16px 14px 120px}
    .meal-back{display:inline-flex;align-items:center;min-height:44px;color:#134f3b;font-size:14px;font-weight:700}
    .meal-hero{width:100%;aspect-ratio:4/3;max-height:420px;object-fit:cover;border-radius:16px;background:#eef8ee;display:block}
    .meal-page h1{margin:16px 0 4px;font-size:26px;letter-spacing:-.02em}
    .meal-lead{margin:0 0 10px;color:#4b5563;font-size:15px}
    .meal-allergens{margin:14px 0;padding:14px 16px;border-radius:12px;background:#fff6d6;color:#4a3a00;font-size:14px}
    .meal-allergens p{margin:2px 0}
    .kit-offer{margin:24px 0 8px;padding:18px;border:1px solid #cbd8ce;border-radius:14px;background:#fff}
    .kit-offer h2{margin:0 0 6px;font-size:17px;line-height:1.35}
    .kit-offer p{margin:0 0 8px;font-size:14px;color:#4b5563}
    .kit-offer a{color:#134f3b;font-weight:700;text-decoration:underline}
    .kit-offer button{min-height:46px;padding:0 22px;border:1px solid #134f3b;border-radius:12px;background:#fff;color:#134f3b;font-size:15px;font-weight:800}
    .kit-offer .say{margin:10px 0 0}
    .meal-page details{margin:10px 0;font-size:14px;color:#374151}
    .meal-page summary{min-height:44px;display:flex;align-items:center;font-weight:700;cursor:pointer}
    .meal-page fieldset{margin:22px 0 0;padding:0;border:0;min-width:0}
    .meal-page legend{padding:0;margin:0 0 4px;font-size:17px;font-weight:800}
    .meal-page .hint{margin:0 0 8px;font-size:13px;color:#6b7280}
    .pick{display:flex;align-items:center;gap:12px;min-height:50px;padding:10px 14px;margin-top:8px;border:1px solid #cbd8ce;border-radius:12px;background:#fff;font-size:15px;cursor:pointer}
    .pick:has(input:checked){border-color:#134f3b;background:#eef8f2}
    .pick:has(input:disabled){opacity:.55;cursor:default}
    .pick input{width:20px;height:20px;margin:0;flex-shrink:0;accent-color:#134f3b}
    .pick .pick-text{flex:1;min-width:0}
    .pick small{display:block;color:#6b7280;font-size:12px}
    .pick b{font-size:14px;white-space:nowrap}
    .slots{display:flex;flex-wrap:wrap;gap:8px}
    .slots .pick{margin:0}
    .link-btn{min-height:44px;padding:0 4px;border:0;background:transparent;color:#134f3b;font-size:14px;font-weight:700}
    .meal-page textarea,.meal-page input[type=text],.meal-cart input[type=text]{display:block;width:100%;min-height:46px;margin-top:6px;padding:11px 12px;border:1px solid #cbd8ce;border-radius:10px;font:inherit;font-size:16px;background:#fff}
    .meal-page textarea{min-height:84px;resize:vertical}
    .check-row{display:flex;gap:8px;align-items:flex-end;margin-top:12px}
    .check-row label{flex:1;font-size:13px;font-weight:700}
    .check-row button{min-height:46px;padding:0 16px;border:1px solid #134f3b;border-radius:10px;background:#fff;color:#134f3b;font-weight:700}
    .say{margin:10px 0 0;font-size:14px;color:#134f3b}.say:empty{display:none}.say.is-error{color:#b42318;font-weight:600}
    .count{display:inline-flex;align-items:center;border:1px solid #cbd8ce;border-radius:12px;background:#fff}
    .count button{width:46px;height:46px;border:0;background:transparent;color:#134f3b;font-size:22px;font-weight:700}
    .count span{min-width:32px;text-align:center;font-weight:800}
    .meal-bar{position:fixed;left:0;right:0;bottom:0;z-index:20;padding:10px 14px calc(10px + env(safe-area-inset-bottom));background:#fff;border-top:1px solid #dbe7dd}
    .meal-bar-inner{max-width:760px;margin:0 auto}
    .meal-bar .say{margin:0 0 8px;text-align:center}
    .meal-bar button,.meal-bar a.big{display:flex;align-items:center;justify-content:center;width:100%;min-height:50px;border:0;border-radius:12px;background:#134f3b;color:#fff;font-size:16px;font-weight:800}
    .meal-bar button:disabled{opacity:.55;cursor:default}
    .meal-bar a.plain{display:block;padding:12px 0 2px;text-align:center;color:#134f3b;font-size:14px;font-weight:700}
    .meal-group{padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff;margin-bottom:10px}
    .meal-group h3{margin:0;font-size:15px}
    .meal-group>p{margin:2px 0 6px;font-size:13px;color:#4b5563}
    .meal-line{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:1px solid #ecf1ed}
    .meal-line .meal-thumb{width:56px;height:56px}
    .meal-line div.about{flex:1;min-width:0;font-size:14px}
    .meal-line .about small{display:block;color:#6b7280;font-size:12px}
    .meal-line .about strong{display:block}
    .meal-line .about .bad{color:#b42318;font-weight:600}
    .meal-line .count button{width:38px;height:38px;font-size:18px}
    .meal-line .count span{min-width:24px}
    .tabs button:focus-visible,.pick:focus-within,.meal-bar button:focus-visible,.link-btn:focus-visible,.count button:focus-visible,.meal-card a:focus-visible{outline:3px solid #2b7a4b;outline-offset:2px}
  </style>`;

/** Only what the pages need to show and price a basket. The server works everything out again. */
function basketData(menu: PublicMenu) {
  return {
    currency: menu.currency,
    locale: menu.kitchen.dateLocale,
    collection: menu.kitchen.words.collection,
    meals: menu.meals.map(({ id, title, images, sizes, groups, allergens, soldOut }) => ({ id, title, image: images[0] ?? null, sizes, groups, allergens, soldOut })),
    days: menu.cookingDays.map(({ id, name }) => ({ id, name })),
  };
}

/**
 * The meals part of a basket, shared by the store, meal, basket and checkout
 * pages. Kept beside the foodstuff cart, which stays exactly as it was.
 */
export function renderMealBasketScript(store: PublicStore, menu: PublicMenu | null): string {
  if (!menu) return "";
  return `<script>
    window.ekiMeals = (function(){
      var key = 'eki_public_store_meals_' + ${scriptJson(store.storeSlug)};
      var data = ${scriptJson(basketData(menu))};
      function read(){
        try { var saved = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(saved) ? saved.filter(function(line){ return line && line.mealId && Array.isArray(line.optionIds); }) : []; }
        catch (_error) { return []; }
      }
      function write(lines){
        try { localStorage.setItem(key, JSON.stringify(lines)); } catch (_error) {}
        window.dispatchEvent(new Event('eki:meals'));
      }
      function money(cents){ return new Intl.NumberFormat(data.locale, { style:'currency', currency:data.currency.toUpperCase() }).format(cents / 100); }
      function day(date){ return new Intl.DateTimeFormat(data.locale, { weekday:'long', day:'numeric', month:'long', timeZone:'UTC' }).format(new Date(date + 'T00:00:00Z')); }
      ${SMALL_PHOTO_JS}
      function safe(value){ return String(value == null ? '' : value).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
      function describe(line){
        var meal = data.meals.find(function(entry){ return entry.id === line.mealId; });
        var size = meal && meal.sizes.find(function(entry){ return entry.id === line.sizeId; });
        if(!meal || !size) return { ok:false, title: line.title || 'This meal', unit:0, choices:'' };
        var picked = [];
        meal.groups.forEach(function(group){ group.options.forEach(function(option){ if(line.optionIds.indexOf(option.id) !== -1) picked.push(option); }); });
        var ok = !meal.soldOut && size.available && picked.length === line.optionIds.length && picked.every(function(option){ return option.available; });
        var unit = picked.reduce(function(sum, option){ var own = option.priceBySize[size.id]; return sum + (own === undefined ? option.priceInCents : own); }, size.priceInCents);
        var names = (meal.sizes.length > 1 ? [size.label] : []).concat(picked.map(function(option){ return option.label; }));
        var allergens = meal.allergens.slice();
        picked.forEach(function(option){ option.allergens.forEach(function(name){ if(allergens.indexOf(name) === -1) allergens.push(name); }); });
        return { ok:ok, title:meal.title, image:meal.image, unit:unit, choices:names.join(', '), allergens:allergens.join(', ') };
      }
      function same(a, b){ return ['mealId','sizeId','cookingDayId','date','from','fulfilment','note','pointId','group'].every(function(field){ return (a[field] || '') === (b[field] || ''); }) && a.optionIds.slice().sort().join() === b.optionIds.slice().sort().join(); }
      function add(line){
        var lines = read();
        var twin = lines.find(function(entry){ return same(entry, line); });
        if(twin) twin.quantity = Math.min(100, twin.quantity + line.quantity); else lines.push(line);
        write(lines);
      }
      function count(){ return read().reduce(function(sum, line){ return sum + line.quantity; }, 0); }
      function total(){ return read().reduce(function(sum, line){ return sum + describe(line).unit * line.quantity; }, 0); }
      function groups(){
        var found = {};
        read().forEach(function(line, index){
          var id = [line.date, line.from, line.fulfilment, line.cookingDayId || '', line.pointId || '', line.group || ''].join('|');
          (found[id] = found[id] || { id:id, first:line, lines:[] }).lines.push({ line:line, index:index });
        });
        return Object.keys(found).sort().map(function(id){ return found[id]; });
      }
      function heading(group){
        var line = group.first;
        var dayName = line.cookingDayId && data.days.find(function(entry){ return entry.id === line.cookingDayId; });
        if(line.fulfilment === 'COURIER') return '<h3>Arrives ' + safe(day(line.arriveOn || line.date)) + '</h3><p>Sent by courier on ' + safe(day(line.date)) + '</p>';
        return '<h3>' + safe(day(line.date)) + ', ' + safe(line.from) + ' to ' + safe(line.to) + '</h3><p>' + safe(line.pointName ? 'Collect at ' + line.pointName : line.fulfilment === 'COLLECTION' ? data.collection : 'Delivery') + (line.groupName ? ' · ' + safe(line.groupName) + "\'s group order" : '') + (dayName && dayName.name ? ' · ' + safe(dayName.name) : '') + '</p>';
      }
      /** Draws the meals, one box for each time food is handed over. */
      function mount(box, small){
        function draw(){
          box.innerHTML = groups().map(function(group){
            return '<div class="meal-group">' + heading(group) + group.lines.map(function(entry){
              var line = entry.line, about = describe(line);
              return '<div class="meal-line">' + (about.image && !small ? '<img class="meal-thumb" alt="" src="' + safe(smallPhoto(about.image)) + '" data-full="' + safe(about.image) + '" onerror="${USE_ORIGINAL}">' : '') +
                '<div class="about"><strong>' + safe(about.title) + '</strong>' + (about.choices ? '<small>' + safe(about.choices) + '</small>' : '') + '<small>' + (about.ok ? about.allergens ? 'Contains ' + safe(about.allergens) : 'No listed allergens' : '') + '</small>' + (line.note ? '<small>Note: ' + safe(line.note) + '</small>' : '') +
                (about.ok ? '<strong>' + safe(money(about.unit * line.quantity)) + '</strong>' : '<span class="bad">Not available any more</span>') + '</div>' +
                '<div class="count"><button type="button" data-meal-step="-1" data-meal-line="' + entry.index + '" aria-label="' + (line.quantity > 1 ? 'One less ' : 'Remove ') + safe(about.title) + '">' + (line.quantity > 1 ? '−' : '✕') + '</button><span>' + line.quantity + '</span><button type="button" data-meal-step="1" data-meal-line="' + entry.index + '" aria-label="One more ' + safe(about.title) + '">+</button></div></div>';
            }).join('') + '</div>';
          }).join('');
        }
        box.addEventListener('click', function(event){
          var button = event.target.closest('[data-meal-step]');
          if(!button) return;
          var lines = read(), line = lines[Number(button.getAttribute('data-meal-line'))];
          if(!line) return;
          line.quantity = Math.min(100, line.quantity + Number(button.getAttribute('data-meal-step')));
          write(lines.filter(function(entry){ return entry.quantity > 0; }));
        });
        window.addEventListener('eki:meals', draw);
        draw();
      }
      /** What the server is asked for: no names or prices, only choices. */
      function lines(){ return read().map(function(line){ return { mealId:line.mealId, sizeId:line.sizeId, optionIds:line.optionIds, quantity:line.quantity, note:line.note || null, cookingDayId:line.cookingDayId || null, date:line.date, from:line.from, fulfilment:line.fulfilment, pointId:line.pointId || null, group:line.group || null }; }); }
      return { read:read, write:write, add:add, count:count, total:total, money:money, day:day, safe:safe, mount:mount, lines:lines, data:data, clearKey:key };
    })();
  </script>`;
}

/** "min £20, Fri, Sat, order by 12:00": the limits of one delivery area. */
export function areaFacts(area: NonNullable<PublicMenu["delivery"]>["areas"][number], menu: PublicMenu): string {
  const { dateLocale } = menu.kitchen;
  return [
    area.minOrderInCents > 0 ? `smallest order ${menuMoney(area.minOrderInCents, menu.currency, dateLocale)}` : null,
    area.weekdays.length > 0 ? weekdayNames(area.weekdays, dateLocale) : null,
    area.orderByTime ? `order by ${area.orderByTime}` : null,
  ].filter(Boolean).join(", ");
}

export const deadlineIn = (at: Date, locale: string, timeZone: string): string =>
  new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone }).format(at);
export const deadline = (at: Date, menu: PublicMenu): string => deadlineIn(at, menu.kitchen.dateLocale, menu.kitchen.timeZone);
export const longDay = (date: string, locale: string): string => new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

export const TERMS_LINKS = `<a href="/refund-policy" style="text-decoration:underline">Cancellations and refunds</a> · <a href="/terms" style="text-decoration:underline">Terms</a>`;

/** The Home Cook part of a store page. */
/**
 * Handbook AD09. Everyone else: when the next cooking day opens. Inside the Eki
 * app, the page swaps the app's pass for a store cookie once and reloads, so a
 * follower sees the day and can order.
 */
function renderEarlyAccess(store: PublicStore, menu: PublicMenu): string {
  if (!menu.earlyAccess) return "";
  return `<p class="menu-note">A new cooking day opens to everyone ${esc(menu.earlyAccess.opensAtText)}. Followers of ${esc(store.storeName)} in the Eki app can order now. <a href="/get-app" style="color:inherit;text-decoration:underline;font-weight:700">Get the app</a></p>
      <script>(function(){ ${APP_PASS_JS}
        var pass = ekiAppPass(); if(!pass) return;
        var slug = ${scriptJson(store.storeSlug)}; var tried = 'eki_early_tried_' + slug;
        try { if(sessionStorage.getItem(tried)) return; sessionStorage.setItem(tried, '1'); } catch (_error) { return; }
        fetch('/api/public/stores/' + encodeURIComponent(slug) + '/early-pass', { method:'POST', credentials:'same-origin', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ appToken:pass }) })
          .then(function(res){ return res.json(); })
          .then(function(answer){ if(answer && answer.early) location.replace(location.pathname + '?early=' + Date.now() + location.hash); })
          .catch(function(){});
      })();</script>`;
}

/** Days this kitchen shares with another one. */
export const renderTogether = (days: PublicTogether[]): string =>
  days.slice(0, 3).map((day) => `<p class="menu-note"><strong>${esc(`Cooking with ${day.with}, ${longDay(day.date, day.dateLocale)}`)}</strong><br />Two menus, one payment. <a href="/together/${encodeURIComponent(day.id)}" style="font-weight:700;text-decoration:underline">See both menus</a></p>`).join("");

/** Where this kitchen is selling next. Shown even when it takes no other orders. */
export const renderStalls = (stalls: PublicStall[]): string =>
  stalls.slice(0, 3).map((stall) => `<p class="menu-note"><strong>${esc(stall.phase === "OPEN" ? `At ${stall.name} now` : `At ${stall.name}, ${longDay(stall.date, stall.dateLocale)}`)}</strong><br />${esc([stall.area, `${stall.from} to ${stall.to}`].filter(Boolean).join(", "))}. <a href="/stall/${encodeURIComponent(stall.id)}" style="font-weight:700;text-decoration:underline">${stall.phase === "OPEN" ? "Order at the stall" : stall.phase === "PREORDER" ? "Pre-order and skip the queue" : "See what they're selling"}</a></p>`).join("");

const WAY_WORDS = { LOCAL_DELIVERY: "Local delivery", COURIER: "Sent by courier" } as const;

/** Handbook 6a: narrow a menu by day, by how you get it and by dietary needs. Each choice shows only when it can change the list. */
function renderFilters(menu: PublicMenu, days: Map<string, ReturnType<typeof mealDays>>): string {
  if (menu.paused || menu.meals.length < 2) return "";
  const { dateLocale, words } = menu.kitchen;
  const all = [...days.values()].flat();
  const dates = [...new Set(all.map((entry) => entry.date))].sort().slice(0, 28);
  const ways = (["COLLECTION", "LOCAL_DELIVERY", "COURIER"] as const).filter((way) => all.some((entry) => entry.ways.includes(way)));
  const suits = Object.keys(DIETARY_WORDS).filter((label) => menu.meals.some((meal) => meal.dietary.includes(label)));
  const shortDate = new Intl.DateTimeFormat(dateLocale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const pick = (name: string, label: string, any: string, options: [string, string][]) => `<select data-meal-filter="${name}" aria-label="${label}"><option value="">${any}</option>${options.map(([value, text]) => `<option value="${esc(value)}">${esc(text)}</option>`).join("")}</select>`;
  const selects = [
    dates.length > 1 ? pick("day", "Day", "Any day", dates.map((date) => [date, shortDate.format(new Date(`${date}T00:00:00Z`))])) : "",
    ways.length > 1 ? pick("way", "How you get it", "Collect or deliver", ways.map((way) => [way, way === "COLLECTION" ? words.collection : WAY_WORDS[way]])) : "",
    suits.length > 0 ? pick("suits", "Dietary needs", "Any diet", suits.map((label) => [label, DIETARY_WORDS[label]])) : "",
  ].join("");
  if (!selects) return "";
  return `<div class="meal-filters" role="group" aria-label="Filter meals">${selects}</div>
      <p class="say" id="meals-found" role="status"></p>
      <script>document.addEventListener('DOMContentLoaded', function(){
        var picks = [].slice.call(document.querySelectorAll('[data-meal-filter]')), cards = [].slice.call(document.querySelectorAll('#meals [data-days]')), say = document.getElementById('meals-found');
        function value(name){ var pick = picks.find(function(entry){ return entry.getAttribute('data-meal-filter') === name; }); return pick ? pick.value : ''; }
        function draw(){
          var day = value('day'), way = value('way'), suits = value('suits'), shown = 0;
          cards.forEach(function(card){
            var fits = (!day && !way) || card.getAttribute('data-days').split(' ').some(function(entry){ var parts = entry.split(':'); return parts.length === 2 && (!day || parts[0] === day) && (!way || parts[1].split(',').indexOf(way) !== -1); });
            if(suits && card.getAttribute('data-suits').split(' ').indexOf(suits) === -1) fits = false;
            card.hidden = !fits; if(fits) shown += 1;
          });
          say.textContent = !day && !way && !suits ? '' : shown === 0 ? 'No meals match. Try another day or choice.' : shown === 1 ? '1 meal matches.' : shown + ' meals match.';
        }
        picks.forEach(function(pick){ pick.addEventListener('change', draw); });
        draw();
      });</script>`;
}

export function renderMenuSection(store: PublicStore, menu: PublicMenu): string {
  const { dateLocale, words, businessAddress, cuisines } = menu.kitchen;
  const next = menu.cookingDays[0];
  const days = new Map(menu.meals.map((meal) => [meal.id, mealDays(menu, meal)]));
  const cards = menu.meals.map((meal) => `
        <li class="meal-card" data-days="${(days.get(meal.id) ?? []).map((entry) => `${entry.date}:${entry.ways.join(",")}`).join(" ")}" data-suits="${esc(meal.dietary.join(" "))}"><a href="${mealPath(store.storeSlug, meal.id)}">
          ${meal.images[0] ? `<img ${photoSrc(meal.images[0], "list")} alt="${esc(meal.title)}" loading="lazy" />` : ""}
          <div>
            <h3>${esc(meal.title)}</h3>
            ${meal.description ? `<p>${esc(meal.description)}</p>` : ""}
            ${meal.dietary.length ? `<p class="meal-suits">${esc(meal.dietary.map((label) => DIETARY_WORDS[label] ?? label).join(", "))}</p>` : ""}
            ${menu.paused || meal.soldOut ? `<p class="meal-off">${menu.paused ? "Not taking orders" : "Sold out"}</p>` : `<p class="meal-price">${meal.sizes.length > 1 ? "From " : ""}${esc(menuMoney(meal.fromPriceInCents, menu.currency, dateLocale))}</p>`}
          </div>
        </a></li>`).join("");
  const points = menu.cookingDays.flatMap((day) => day.points.map((point) => ({ day, point })));
  const canGroup = !menu.paused && !store.isTest && (menu.cookingDays.some((day) => !day.earlyUntil) || menu.orderDates.length > 0 || menu.readyDates.length > 0);
  const ways = [
    menu.collection ? `${words.collection}: ${menu.collection.area ?? "address shown after you pay"}` : null,
    menu.delivery ? `Local delivery: ${menu.delivery.areas.map((area) => `${area.name} (${[area.feeInCents === 0 ? "free" : menuMoney(area.feeInCents, menu.currency, dateLocale), areaFacts(area, menu)].filter(Boolean).join(", ")})`).join("; ")}` : null,
    menu.courier && menu.meals.some((meal) => meal.byCourier) ? `Sent by courier: chilled and frozen meals ${menu.courier.everywhere ? "to most of the country" : "to some areas"}, from ${menu.courier.fromFeeInCents === 0 ? "free" : menuMoney(menu.courier.fromFeeInCents, menu.currency, dateLocale)}` : null,
  ].filter((way): way is string => way !== null);
  const trust = [
    menu.kitchen.registered ? "<span>Registered food business</span>" : "",
    menu.kitchen.ratingUrl ? `<a href="${esc(menu.kitchen.ratingUrl)}" target="_blank" rel="noopener noreferrer">See our food hygiene rating</a>` : "",
  ].join("");
  return `<section id="meals">
      ${trust ? `<p class="kitchen-trust">${trust}</p>` : ""}
      ${renderEarlyAccess(store, menu)}
      ${menu.cookingDays.flatMap((day) => (day.earlyUntil ? [`<p class="menu-note"><strong>Early access for app followers</strong><br />${esc(day.name ? `${day.name}, ${longDay(day.date, dateLocale)}` : longDay(day.date, dateLocale))}. You can order now. It opens to everyone ${esc(deadline(day.earlyUntil, menu))}.</p>`] : [])).join("")}
      ${menu.paused ? `<p class="menu-note is-closed">${esc(store.storeName)} isn't taking orders right now. Follow to hear when they cook next.</p>`
        : next ? `<p class="menu-note"><strong>${esc(next.name ?? "Next cooking day")}: ${esc(longDay(next.date, dateLocale))}</strong><br />Order by ${esc(deadline(next.orderBy, menu))}${next.portionsLeft !== null && next.maxPortions !== null ? `<br />${next.portionsLeft === 0 ? "Sold out" : `${next.portionsLeft} of ${next.maxPortions} left`}` : ""}${next.minPortions ? (next.portionsOrdered >= next.minPortions ? "<br />It's happening! Enough orders are in." : `<br /><strong>Help make this cooking day happen</strong><br />${next.portionsOrdered} of ${next.minPortions} portions reserved. If it doesn't go ahead, you're refunded in full.`) : ""}</p>` : ""}
      <div class="section-head"><h2>Choose your meal</h2><span class="muted">${esc(cuisines.join(", "))}</span></div>
      ${renderFilters(menu, days)}
      <ul class="meals">${cards}</ul>
      ${canGroup ? `<p class="menu-note"><strong>Ordering for family, work or an event?</strong><br />Share one link. Everyone chooses and pays for their own food. <a href="/store/${encodeURIComponent(store.storeSlug)}/group" style="font-weight:700;text-decoration:underline">Start a group order</a></p>` : ""}
      ${menu.boxes.length > 0 ? `<div class="section-head"><h2>Regular meal boxes</h2></div><ul class="meals">${menu.boxes.map((box) => `<li class="meal-card"><a href="/store/${encodeURIComponent(store.storeSlug)}/box/${encodeURIComponent(box.id)}"><div><h3>${esc(box.title)}</h3><p>${box.portions} ${box.portions === 1 ? "portion" : "portions"} ${esc(box.every)}. Skip, pause or cancel online.</p><p class="meal-price">${esc(menuMoney(box.priceInCents, box.currency, dateLocale))} ${esc(box.every)}</p></div></a></li>`).join("")}</ul>` : ""}
      <div class="kitchen-facts">
        <h3>How you get your food</h3>
        ${ways.map((way) => `<p>${esc(way)}</p>`).join("")}
        ${points.map(({ day, point }) => `<p>${esc(longDay(day.date, dateLocale))}: <a href="/store/${encodeURIComponent(store.storeSlug)}/collect/${encodeURIComponent(point.id)}" style="font-weight:700;text-decoration:underline">collect at ${esc(point.name)}</a>${point.area ? `, ${esc(point.area)}` : ""}</p>`).join("")}
        <p>Cooked by ${esc(menu.kitchen.name)}${businessAddress ? `, ${esc(businessAddress)}` : ""}</p>
        <p>Every meal lists its allergens. Check them before you order.</p>
        <p>${TERMS_LINKS}</p>
      </div>
    </section>`;
}

/** Tabs appear only when both sides have something to buy. */
export function renderSectionTabs(store: PublicStore, newestFirst: "meals" | "foodstuffs"): string {
  return `<div class="tabs" role="tablist" aria-label="What this seller offers">
        <button type="button" role="tab" id="tab-meals" aria-controls="meals">Meals &amp; experiences</button>
        <button type="button" role="tab" id="tab-foodstuffs" aria-controls="foodstuffs">Shop Foodstuffs</button>
      </div>
      <script>
        document.addEventListener('DOMContentLoaded', function(){
          var key = 'eki_store_tab_' + ${scriptJson(store.storeSlug)};
          function open(name, remember){
            ['meals','foodstuffs'].forEach(function(id){
              document.getElementById(id).hidden = id !== name;
              document.getElementById('tab-' + id).setAttribute('aria-selected', String(id === name));
            });
            if(remember) try { localStorage.setItem(key, name); } catch (_error) {}
          }
          var asked = location.hash.slice(1), last = null;
          try { last = localStorage.getItem(key); } catch (_error) {}
          open([asked, last].find(function(name){ return name === 'meals' || name === 'foodstuffs'; }) || '${newestFirst}', false);
          ['meals','foodstuffs'].forEach(function(id){ document.getElementById('tab-' + id).addEventListener('click', function(){ open(id, true); }); });
        });
      </script>`;
}
