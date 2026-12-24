import { DIETARY_WORDS } from "../home-cook/dietary";
import type { PublicMenu } from "../home-cook/meal-basket.service";
import { areaFacts, longDay, menuMoney, renderMealBasketScript, TERMS_LINKS, type MenuMeal } from "./menu-widgets";
import { esc, renderAlertWidget } from "./page-widgets";
import type { DishKit } from "../home-cook/kits.service";
import type { MealLock } from "./group-pages";
import { waitlistWording } from "../home-cook/demand.service";
import { scriptJson } from "./public-seo";
import type { PublicStore } from "./public-stores.types";
import { photoSrc } from "./small-photo";

const STORAGE_WORDS = { CHILLED: "Keep chilled", FROZEN: "Keep frozen", AMBIENT: "Keep in a cool, dry place" } as const;

type Choice = MenuMeal["groups"][number];

/** "Choose your protein", "Add extras": the buyer's words for one group. */
function groupLegend(group: Choice): string {
  const name = group.name.toLowerCase();
  return group.min > 0 ? `Choose your ${name}` : `Add ${name}`;
}
function groupHint(group: Choice): string {
  if (group.min === 1 && group.max === 1) return "Choose one.";
  if (group.min > 0) return group.min === group.max ? `Choose ${group.min}.` : `Choose ${group.min} to ${group.max}.`;
  return group.max === 1 ? "Optional." : group.max >= group.options.length ? "Optional. Choose as many as you like." : `Optional. Choose up to ${group.max}.`;
}

/** Everything the page's script needs to offer real dates, times and prices for this meal. */
export function orderData(menu: PublicMenu, meal: MenuMeal, lock: MealLock | null) {
  const regular = meal.readyMade ? menu.readyDates.filter((entry) => !meal.useBy || entry.date <= meal.useBy) : meal.madeToOrder ? menu.orderDates : [];
  const days = menu.cookingDays.flatMap((day) => {
    const entry = day.meals.find((other) => other.mealId === meal.id);
    if (!entry || entry.portionsLeft === 0) return [];
    return [{ cookingDayId: day.id, name: day.name, date: day.date, orderBy: day.orderBy, left: entry.portionsLeft, minimum: day.minPortions && day.portionsOrdered < day.minPortions ? { needed: day.minPortions, ordered: day.portionsOrdered } : null, windows: day.windows, collection: day.collection, delivery: day.delivery, points: day.points }];
  });
  const plain = regular.map((entry) => ({ cookingDayId: null, name: days.length === 0 ? null : meal.readyMade ? "Ready to go" : "Cooked for you", date: entry.date, orderBy: null, left: null, minimum: null, windows: entry.windows, collection: menu.collection !== null, delivery: menu.delivery !== null, points: [] as typeof menu.cookingDays[number]["points"], arriveOn: null as string | null }));
  const sent = meal.byCourier && !lock ? (menu.courier?.dates ?? []).filter((entry) => !meal.useBy || entry.arriveOn <= meal.useBy).map((entry) => ({ cookingDayId: null, name: null, date: entry.date, orderBy: entry.orderBy, left: null, minimum: null, windows: [], collection: false, delivery: false, points: [] as typeof menu.cookingDays[number]["points"], arriveOn: entry.arriveOn as string | null })) : [];
  const dates = [...days.map((day) => ({ ...day, arriveOn: null as string | null })), ...plain, ...sent].sort((a, b) => (a.arriveOn ?? a.date).localeCompare(b.arriveOn ?? b.date));
  return {
    id: meal.id,
    title: meal.title,
    sizes: meal.sizes,
    groups: meal.groups,
    allergens: meal.allergens,
    stock: meal.stock,
    timeZone: menu.kitchen.timeZone,
    postcodeWord: menu.kitchen.words.postcode,
    area: menu.collection?.area ?? null,
    areas: (menu.delivery?.areas ?? []).map((area) => ({ name: area.name, feeInCents: area.feeInCents, facts: areaFacts(area, menu) })),
    courier: sent.length > 0 && menu.courier ? { carrier: menu.courier.carrier, feeInCents: menu.courier.fromFeeInCents, minimum: menu.courier.minOrderInCents } : null,
    // Joining a group, or opened from a collection point: one day, one time and one place.
    dates: !lock ? dates : dates.filter((entry) => lock.open && entry.cookingDayId === lock.cookingDayId && entry.date === lock.date).map((entry) => ({
      ...entry, windows: entry.windows.filter((window) => window.from === lock.from),
      collection: entry.collection && !lock.pointId && lock.fulfilment === "COLLECTION", delivery: entry.delivery && !lock.pointId && lock.fulfilment === "LOCAL_DELIVERY",
      points: entry.points.filter((point) => point.id === lock.pointId),
    })).filter((entry) => entry.points.length > 0 || (entry.windows.length > 0 && (entry.collection || entry.delivery))),
    group: lock?.group ?? null, groupName: lock?.groupName ?? null, groupDelivery: lock?.deliveryText ?? null, back: lock?.back ?? null,
  };
}

/** CX02. Shown at the end of the dish, or straight away when the dish is sold out. */
function renderKitOffer(store: PublicStore, menu: PublicMenu, kit: DishKit): string {
  const slug = encodeURIComponent(store.storeSlug);
  return `<section class="kit-offer" aria-labelledby="kit-title">
      <h2 id="kit-title">Prefer to cook it? Get the ingredients from ${esc(menu.kitchen.name)}.</h2>
      <p>${esc(kit.name)} · serves ${kit.serves} · ${esc(menuMoney(kit.priceInCents, menu.currency, menu.kitchen.dateLocale))}</p>
      <p><a href="/store/${slug}/product/${encodeURIComponent(kit.id)}">See what's in it</a></p>
      <button type="button" id="kit-add">Add kit</button>
      <p class="say" id="kit-say" role="status"></p>
    </section>
    <script>(function(){
      var kit = ${scriptJson(kit)}, key = 'eki_public_store_cart_' + ${scriptJson(store.storeSlug)}, say = document.getElementById('kit-say');
      document.getElementById('kit-add').addEventListener('click', function(){
        var cart = []; try { cart = JSON.parse(localStorage.getItem(key) || '[]'); if(!Array.isArray(cart)) cart = []; } catch (_error) {}
        var line = cart.find(function(item){ return item.productId === kit.id; });
        if((line ? line.quantity : 0) >= kit.stock){ say.classList.add('is-error'); say.textContent = 'Only ' + kit.stock + ' left, and ' + (kit.stock === 1 ? 'it is' : 'they are') + ' in your order.'; return; }
        if(line) line.quantity += 1; else cart.push({ productId: kit.id, quantity: 1 });
        localStorage.setItem(key, JSON.stringify(cart));
        say.classList.remove('is-error'); say.innerHTML = 'Added. The kit is delivered separately from cooked food. <a href="/store/${slug}/cart">View your order</a>';
        window.dispatchEvent(new Event('eki:meals'));
      });
    })();</script>`;
}

/** B03: size, choices, date, time and how to get it, then one button. */
export function renderMealBody(store: PublicStore, menu: PublicMenu, meal: MenuMeal, appPrompts = false, kit: DishKit | null = null, lock: MealLock | null = null, ask = "", reviews = "", more = ""): string {
  const data = orderData(menu, meal, lock);
  const locale = menu.kitchen.dateLocale;
  const price = (cents: number) => esc(menuMoney(cents, menu.currency, locale));
  const storeHref = `/store/${encodeURIComponent(store.storeSlug)}`;
  const closed = menu.paused || meal.soldOut || (lock !== null && data.dates.length === 0);
  const firstSize = meal.sizes.find((size) => size.available);
  const sizes = meal.sizes.length < 2 ? "" : `<fieldset><legend>Choose your size</legend>
          ${meal.sizes.map((size) => `<label class="pick"><input type="radio" name="size" value="${esc(size.id)}"${size.available ? "" : " disabled"}${size === firstSize ? " checked" : ""} /><span class="pick-text">${esc(size.label)}${size.available ? "" : "<small>Sold out</small>"}</span><b>${price(size.priceInCents)}</b></label>`).join("")}
        </fieldset>`;
  const groups = meal.groups.map((group) => `<fieldset data-group="${esc(group.id)}"><legend>${esc(groupLegend(group))}</legend><p class="hint">${esc(groupHint(group))}</p>
          ${group.options.map((option) => `<label class="pick"><input type="${group.min === 1 && group.max === 1 ? "radio" : "checkbox"}" name="group-${esc(group.id)}" value="${esc(option.id)}"${option.available ? "" : " disabled"} /><span class="pick-text">${esc(option.label)}${option.available ? "" : "<small>Sold out</small>"}${option.allergens.length ? `<small>Contains ${esc(option.allergens.join(", "))}</small>` : ""}</span><b data-extra="${esc(option.id)}"></b></label>`).join("")}
        </fieldset>`).join("");

  return `<div class="meal-page">
      <a class="meal-back" href="${lock ? esc(lock.back) : `${storeHref}#meals`}">← ${esc(lock ? lock.backLabel : store.storeName)}</a>
      ${lock ? `<p class="menu-note"><strong>${esc(lock.heading)}</strong><br />${esc(longDay(lock.date, locale))}, ${esc(lock.from)} to ${esc(lock.to)}. You choose and pay for your own food.</p>` : ""}
      ${meal.images[0] ? `<img class="meal-hero" ${photoSrc(meal.images[0], "full")} alt="${esc(meal.title)}" />` : ""}
      <h1>${esc(meal.title)}</h1>
      <p class="meal-lead"><strong>${meal.sizes.length > 1 ? "From " : ""}${price(meal.fromPriceInCents)}</strong></p>
      ${meal.description ? `<p class="meal-lead">${esc(meal.description)}</p>` : ""}
      <div class="meal-allergens" aria-live="polite">
        <p id="meal-contains"><strong>${meal.allergens.length ? `Contains ${esc(meal.allergens.join(", "))}` : "No listed allergens"}</strong></p>
        ${meal.mayContain.length ? `<p>May contain ${esc(meal.mayContain.join(", "))}</p>` : ""}
        ${meal.dietary.length ? `<p>Suitable for: ${esc(meal.dietary.map((label) => DIETARY_WORDS[label] ?? label).join(", "))}</p>` : ""}
        <p>Allergen information comes from ${esc(store.storeName)}. Message them if you have questions before ordering.</p>
      </div>
      ${ask ? `<details><summary>Ask ${esc(store.storeName)} a question</summary>${ask}</details>` : ""}
      ${meal.careNote ? `<details><summary>Storage and reheating</summary><p>${esc(meal.careNote)}</p></details>` : ""}
      ${meal.ingredients ? `<details><summary>Ingredients</summary><p>${esc(meal.ingredients)}</p></details>` : ""}
      ${meal.storage ? `<p class="hint">${STORAGE_WORDS[meal.storage]}.${meal.useBy ? ` Use by ${esc(new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${meal.useBy}T00:00:00Z`)))}.` : ""}</p>` : ""}
      ${closed ? `<p class="menu-note is-closed">${menu.paused ? "This kitchen isn't taking new orders right now." : meal.soldOut ? "This meal is sold out." : lock?.open ? "This meal isn't available for this day." : "This group order has closed."}</p>
      ${menu.paused || store.isTest || !meal.soldOut ? "" : renderAlertWidget({ slug: store.storeSlug, kind: "WAITLIST", id: meal.id, heading: "Missed out this time?", wording: waitlistWording(store.storeName, meal.title), button: "Notify me next time", done: "You're on the list." })}
      ${appPrompts && !store.isTest ? `<p class="hint">App followers hear first when ${esc(store.storeName)} opens the next cooking day. <a href="/get-app">Follow in the app</a></p>` : ""}
      <p><a class="meal-back" href="${storeHref}#meals">See the rest of the menu →</a></p>` : `<form id="meal-form" novalidate>
        ${sizes}${groups}
        <fieldset><legend>When do you want it?</legend><div id="meal-dates"></div></fieldset>
        <fieldset id="meal-ways-box" hidden><legend>How would you like to get your order?</legend><div id="meal-ways"></div>
          <div id="meal-delivery" hidden>
            <div class="check-row"><label>Your ${esc(menu.kitchen.words.postcode.replace(/^P/, "p"))}<input type="text" id="meal-postcode" autocomplete="postal-code" maxlength="12" /></label><button type="button" id="meal-check">Check delivery</button></div>
            <p class="say" id="meal-delivery-say" role="status"></p>
          </div>
        </fieldset>
        <fieldset id="meal-times-box" hidden><legend>What time?</legend><div class="slots" id="meal-times"></div></fieldset>
        <fieldset><legend>Notes for the cook</legend><p class="hint">Optional. Allergies? Check the list above first.</p>
          <textarea id="meal-note" maxlength="300" placeholder="Less spicy, please" aria-label="Notes for the cook"></textarea></fieldset>
        <fieldset><legend>How many?</legend><div class="count"><button type="button" id="meal-less" aria-label="One less">−</button><span id="meal-count" aria-live="polite">1</span><button type="button" id="meal-more" aria-label="One more">+</button></div></fieldset>
        <p class="hint" style="margin-top:20px">Cooked by ${esc(menu.kitchen.name)}${menu.kitchen.businessAddress ? `, ${esc(menu.kitchen.businessAddress)}` : ""}. ${TERMS_LINKS}</p>
      </form>`}
      ${kit ? renderKitOffer(store, menu, kit) : ""}
      ${lock ? "" : more}
      ${reviews}
    </div>
    ${closed ? "" : `<div class="meal-bar"><div class="meal-bar-inner">
      <p class="say" id="meal-say" role="alert"></p>
      <button type="submit" form="meal-form" id="meal-add">Add to order</button>
      <div id="meal-added" hidden><a class="big" href="${storeHref}/cart">View your order</a><a class="plain" href="${lock ? esc(lock.back) : `${storeHref}#meals`}">Add something else</a></div>
    </div></div>
    ${renderMealBasketScript(store, menu)}
    <script>${mealPageScript(store, data)}</script>`}`;
}

function mealPageScript(store: PublicStore, data: ReturnType<typeof orderData>): string {
  return `
      (function(){
        var meals = window.ekiMeals, meal = ${scriptJson(data)}, slug = ${scriptJson(store.storeSlug)}, FIRST = 6;
        var byId = function(id){ return document.getElementById(id); };
        var form = byId('meal-form'), quantity = 1, chosen = null, from = null, way = null, showAll = false;
        try { byId('meal-postcode').value = localStorage.getItem('eki_postcode') || ''; } catch (_error) {}

        function size(){ var on = form.querySelector('input[name=size]:checked'); return meal.sizes.find(function(entry){ return on ? entry.id === on.value : entry.available; }); }
        function inputs(group){ return Array.prototype.slice.call(form.querySelectorAll('[data-group="' + group.id + '"] input')); }
        function picked(){
          var found = [];
          meal.groups.forEach(function(group){ inputs(group).forEach(function(input){ if(input.checked) found.push(group.options.find(function(option){ return option.id === input.value; })); }); });
          return found;
        }
        function extra(option){ var own = option.priceBySize[size().id]; return own === undefined ? option.priceInCents : own; }
        function unit(){ return picked().reduce(function(sum, option){ return sum + extra(option); }, size().priceInCents); }

        // A choice that can't go with one already made is switched off, and a full group stops at its limit.
        function refresh(){
          var on = picked();
          meal.groups.forEach(function(group){
            var all = inputs(group), count = all.filter(function(input){ return input.checked; }).length;
            all.forEach(function(input){
              var option = group.options.find(function(entry){ return entry.id === input.value; });
              var clash = on.some(function(other){ return other.id !== option.id && (other.notWith.indexOf(option.id) !== -1 || option.notWith.indexOf(other.id) !== -1); });
              var full = input.type === 'checkbox' && group.max > 1 && count >= group.max && !input.checked;
              input.disabled = !option.available || (!input.checked && (clash || full));
            });
            group.options.forEach(function(option){ var tag = form.querySelector('[data-extra="' + option.id + '"]'), cents = extra(option); tag.textContent = cents ? '+' + meals.money(cents) : ''; });
          });
          var allergens = meal.allergens.slice();
          on.forEach(function(option){ option.allergens.forEach(function(name){ if(allergens.indexOf(name) === -1) allergens.push(name); }); });
          byId('meal-contains').firstElementChild.textContent = allergens.length ? 'Contains ' + allergens.join(', ') : 'No listed allergens';
          byId('meal-count').textContent = quantity;
          byId('meal-add').textContent = (chosen && chosen.minimum ? 'Reserve my portion · ' : 'Add to order · ') + meals.money(unit() * quantity);
          say('');
        }
        function say(text){ byId('meal-say').textContent = text; byId('meal-say').classList.toggle('is-error', Boolean(text)); }

        function pick(name, value, checked, title, small){
          return '<label class="pick"><input type="radio" name="' + name + '" value="' + meals.safe(value) + '"' + (checked ? ' checked' : '') + '><span class="pick-text">' + meals.safe(title) + (small ? '<small>' + meals.safe(small) + '</small>' : '') + '</span></label>';
        }
        function deadline(at){ return new Intl.DateTimeFormat(meals.data.locale, { weekday:'short', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit', timeZone:meal.timeZone }).format(new Date(at)); }
        function drawDates(){
          var shown = showAll ? meal.dates : meal.dates.slice(0, FIRST);
          // A buyer far away needs to see that a courier can bring it, even when nearer dates come first.
          var sent = meal.dates.find(function(date){ return date.arriveOn; });
          if(sent && shown.indexOf(sent) === -1) shown = shown.slice(0, FIRST - 1).concat(sent);
          byId('meal-dates').innerHTML = shown.map(function(date){
            var facts = [date.name, date.orderBy ? 'Order by ' + deadline(date.orderBy) : null, date.left !== null && date.left <= 10 ? date.left + ' left' : null, date.minimum ? 'Cooks if ' + date.minimum.needed + ' are ordered (' + date.minimum.ordered + ' so far), or full refund' : null].filter(Boolean).join(' · ');
            return pick('date', meal.dates.indexOf(date), chosen === date, date.arriveOn ? 'Arrives ' + meals.day(date.arriveOn) : meals.day(date.date), date.arriveOn ? 'Sent ' + meals.day(date.date) + ' by courier · ' + facts : facts);
          }).join('') + (meal.dates.length > shown.length ? '<button type="button" class="link-btn" id="meal-more-dates">Show more dates</button>' : '');
        }
        function drawRest(){
          byId('meal-ways-box').hidden = !chosen;
          if(!chosen){ byId('meal-times-box').hidden = true; return; }
          var ways = [];
          if(chosen.collection) ways.push(['COLLECTION', meals.data.collection, (meal.area ? meal.area + '. ' : '') + 'You get the full address after you pay.']);
          chosen.points.forEach(function(point){ ways.push(['POINT:' + point.id, 'Collect at ' + point.name, [point.area, point.from + ' to ' + point.to, point.feeInCents ? meals.money(point.feeInCents) + ' for each order' : 'No fee', 'Order by ' + deadline(point.orderBy), point.minOrders && point.orders < point.minOrders ? 'Goes ahead if ' + point.minOrders + ' people order (' + point.orders + ' so far), or full refund' : null, point.left !== null && point.left <= 10 ? point.left + ' places left' : null].filter(Boolean).join(' · ')]); });
          if(chosen.delivery) ways.push(['LOCAL_DELIVERY', meal.group ? 'Delivered to ' + meal.groupName + "'s address" : 'Local delivery', meal.group ? meal.groupDelivery : meal.areas.map(function(area){ return area.name + ' ' + (area.feeInCents ? meals.money(area.feeInCents) : 'free') + (area.facts ? ' (' + area.facts + ')' : ''); }).join(', ')]);
          if(chosen.arriveOn) ways.push(['COURIER', 'Sent by courier', [meal.courier.carrier, 'From ' + (meal.courier.feeInCents ? meals.money(meal.courier.feeInCents) : 'free'), meal.courier.minimum ? 'Smallest order ' + meals.money(meal.courier.minimum) : null, 'Packed to stay cold. Put it in the fridge or freezer when it comes.'].filter(Boolean).join(' · ')]);
          if(!ways.some(function(entry){ return entry[0] === way; })) way = ways.length === 1 ? ways[0][0] : null;
          byId('meal-ways').innerHTML = ways.map(function(entry){ return pick('way', entry[0], entry[0] === way, entry[1], entry[2]); }).join('');
          drawTimes();
        }
        function point(){ return chosen && way && way.indexOf('POINT:') === 0 ? chosen.points.find(function(entry){ return 'POINT:' + entry.id === way; }) : null; }
        // A collection point has its own time; everything else uses the kitchen's.
        function times(){ var at = point(); return at ? [{ from:at.from, to:at.to }] : chosen.windows; }
        function drawTimes(){
          var open = times();
          if(!open.some(function(entry){ return entry.from === from; })) from = open.length === 1 ? open[0].from : null;
          byId('meal-times-box').hidden = open.length === 0;
          byId('meal-times').innerHTML = open.map(function(entry){ return pick('time', entry.from, entry.from === from, entry.from + ' to ' + entry.to, ''); }).join('');
          byId('meal-delivery').hidden = (way !== 'LOCAL_DELIVERY' && way !== 'COURIER') || Boolean(meal.group);
        }
        function problem(){
          for(var i = 0; i < meal.groups.length; i++){
            var group = meal.groups[i], count = inputs(group).filter(function(input){ return input.checked; }).length;
            if(count < group.min) return { text: group.min === 1 ? 'Choose your ' + group.name.toLowerCase() + '.' : group.name + ': choose at least ' + group.min + '.', at: form.querySelector('[data-group="' + group.id + '"]') };
          }
          if(!chosen) return { text:'Choose a date.', at:byId('meal-dates') };
          if(!way) return { text:'Choose how you will get your food.', at:byId('meal-ways-box') };
          if(!from && way !== 'COURIER') return { text:'Choose a time.', at:byId('meal-times-box') };
          if(meal.stock !== null && quantity > meal.stock) return { text:'Only ' + meal.stock + ' left.', at:byId('meal-count') };
          return null;
        }
        function line(){
          return { mealId:meal.id, title:meal.title, sizeId:size().id, optionIds:picked().map(function(option){ return option.id; }), quantity:quantity, note:byId('meal-note').value.trim() || null, cookingDayId:chosen.cookingDayId, date:chosen.date, arriveOn:chosen.arriveOn || null, from:chosen.arriveOn ? '' : from, to:chosen.arriveOn ? '' : times().find(function(entry){ return entry.from === from; }).to, fulfilment:point() ? 'COLLECTION' : way, pointId:point() ? point().id : null, pointName:point() ? point().name : null, group:meal.group, groupName:meal.groupName };
        }
        function stop(found){ say(found.text); if(found.at) found.at.scrollIntoView({ block:'center', behavior:'smooth' }); }

        form.addEventListener('change', function(event){
          var input = event.target;
          if(input.name === 'date'){ chosen = meal.dates[Number(input.value)]; drawRest(); refresh(); }
          if(input.name === 'time') from = input.value;
          if(input.name === 'way'){ way = input.value; drawTimes(); }
          // "One, if you want" works like a choice you can also take back.
          if(input.type === 'checkbox' && input.checked){
            var group = meal.groups.find(function(entry){ return 'group-' + entry.id === input.name; });
            if(group && group.max === 1) inputs(group).forEach(function(other){ if(other !== input) other.checked = false; });
          }
          byId('meal-added').hidden = true; byId('meal-add').hidden = false;
          refresh();
        });
        form.addEventListener('click', function(event){
          if(event.target.id === 'meal-more-dates'){ showAll = true; drawDates(); }
          if(event.target.id === 'meal-less' || event.target.id === 'meal-more'){ quantity = Math.min(100, Math.max(1, quantity + (event.target.id === 'meal-more' ? 1 : -1))); byId('meal-added').hidden = true; byId('meal-add').hidden = false; refresh(); }
          if(event.target.id === 'meal-check') checkDelivery();
        });
        function checkDelivery(){
          var box = byId('meal-delivery-say'), postcode = byId('meal-postcode').value.trim();
          var found = postcode ? problem() : { text:'Add your ' + meal.postcodeWord.replace(/^P/, 'p') + '.' };
          box.classList.add('is-error');
          if(found){ box.textContent = found.text; return; }
          try { localStorage.setItem('eki_postcode', postcode); } catch (_error) {}
          box.classList.remove('is-error'); box.textContent = 'Checking...';
          var wanted = line(); delete wanted.title; delete wanted.to; delete wanted.arriveOn; delete wanted.pointName; delete wanted.groupName;
          fetch('/api/public/stores/' + encodeURIComponent(slug) + '/menu/quote', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ meals:[wanted], postcode:postcode }) })
            .then(function(response){ return response.json().then(function(answer){
              if(!response.ok) throw new Error(answer.message);
              var fee = answer.groups[0].deliveryFeeInCents;
              box.textContent = fee ? 'Yes, for ' + meals.money(fee) + '.' : 'Yes, for free.';
            }); })
            .catch(function(error){ box.classList.add('is-error'); box.textContent = error && error.message && !/fetch|JSON/i.test(error.message) ? error.message : "We couldn't check. Try again."; });
        }
        byId('meal-postcode').addEventListener('keydown', function(event){ if(event.key === 'Enter'){ event.preventDefault(); checkDelivery(); } });
        form.addEventListener('submit', function(event){
          event.preventDefault();
          var found = problem();
          if(found) return stop(found);
          meals.add(line());
          byId('meal-add').hidden = true; byId('meal-added').hidden = false;
          var box = byId('meal-say'); box.classList.remove('is-error'); box.textContent = 'Added to your order.';
          fetch('/api/public/stores/' + encodeURIComponent(slug) + '/events', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ event:'add_to_cart', source:'direct', productId:meal.id, quantity:quantity }) }).catch(function(){});
        });
        function countCart(){
          var foodstuffs = 0;
          try { foodstuffs = JSON.parse(localStorage.getItem('eki_public_store_cart_' + slug) || '[]').reduce(function(sum, item){ return sum + item.quantity; }, 0); } catch (_error) {}
          byId('meal-cart-button').textContent = 'View Cart (' + (foodstuffs + meals.count()) + ')';
        }
        window.addEventListener('eki:meals', countCart);
        window.addEventListener('pageshow', countCart);
        countCart();
        if(meal.dates.length === 1) chosen = meal.dates[0];
        drawDates(); drawRest(); refresh();
      })();`;
}
