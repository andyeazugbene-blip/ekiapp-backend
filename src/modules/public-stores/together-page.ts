/** Two kitchens, two menus, one payment (handbook GL12). */
import { giftCardBox } from "./gift-card-box";
import type { Request, Response } from "express";

import { cookTogetherService } from "../home-cook/cook-together.service";
import { dateToDay } from "../home-cook/kitchen-calendar";
import type { Input } from "../home-cook/input";
import { fact, headers, page } from "./group-pages";
import { asPick, pickData, pickInput, PICKER_SCRIPT, PICKER_STYLES, renderPickItem } from "./meal-picker";
import { deadlineIn, longDay, menuMoney, TERMS_LINKS } from "./menu-widgets";
import { esc } from "./page-widgets";
import { scriptJson } from "./public-seo";
import { bodyOf, readBuyer } from "./stall-page";

const LINE = "Two kitchens, one order on Eki";
const STYLES = `<style>
    .tog-side{margin-top:26px}
    .tog-side h2{margin:0;font-size:19px;line-height:1.3;overflow-wrap:anywhere}
    .tog-side h2+p{margin:4px 0 0;font-size:14px;line-height:1.5;color:#4b5563}
    .tog-side h2+p a{text-decoration:underline}
    .tog-fees{list-style:none;margin:0;padding:0}
    .tog-fees li{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-top:1px solid #ecf1ed;font-size:15px}
  </style>`;

type Who = { userId?: string; cookie?: string };
const whoIs = (request: Request): Who => ({ userId: request.user?.id, cookie: request.headers.cookie });
const storeLink = (slug: string, name: string): string => `<a class="grp-btn" style="margin-top:12px" href="/store/${encodeURIComponent(slug)}">Order from ${esc(name)}</a>`;

export async function getTogetherPage(request: Request, response: Response): Promise<void> {
  headers(response, false);
  const found = await cookTogetherService.forBuyers(String(request.params.id ?? ""), whoIs(request));
  if (!found || (!found.sides[0] && !found.sides[1])) return void response.status(404).send(page("We can't find this page", `<header class="grp-head"><h1>We can't find this page</h1><p>Check you have the whole link, or ask the kitchen that sent it.</p></header>`, null, LINE));
  const { row, on, sides } = found;
  const stores = [row.host, row.guest];
  const title = `${row.host.storeName} × ${row.guest.storeName}`;
  const locale = (sides[0] ?? sides[1])!.kitchen.place.rules.dateLocale;
  const date = longDay(dateToDay(row.date), locale);
  const { currency } = stores[0];
  const money = (cents: number) => menuMoney(cents, currency, locale);

  if (!on) {
    const left = stores.filter((_store, at) => sides[at]);
    return void response.status(200).send(page(title, `<header class="grp-head"><h1>${esc(title)}</h1><p>These kitchens aren't cooking together on ${esc(date)} any more. If you already paid, look for our email about your order.</p></header>${left.map((store) => storeLink(store.storeSlug, store.storeName)).join("")}`, null, LINE));
  }

  const meals = sides.flatMap((side, at) => (side?.meals ?? []).map((meal) => ({ side: at, pick: asPick({ ...meal, image: meal.images[0] ?? null }) })));
  const testStore = sides.some((side) => side?.kitchen.vendor.isTest);
  const open = !testStore && meals.some((entry) => !entry.pick.soldOut);
  /** Every way to get the food from one kitchen: each time, at each place. */
  const ways = sides.map((side) => {
    if (!side?.day || !side.menu) return [];
    const { day, menu } = side;
    return [
      ...(day.collection ? day.windows.map(({ from, to }) => ({ from, fulfilment: "COLLECTION", pointId: null as string | null, fee: 0, text: `Collect, ${from} to ${to}`, small: [menu.collection?.area, "Full address after you pay"].filter(Boolean).join(". ") })) : []),
      ...day.points.map((point) => ({ from: point.from, fulfilment: "COLLECTION", pointId: point.id as string | null, fee: point.feeInCents, text: `Collect at ${point.name}, ${point.from} to ${point.to}`, small: [point.area, point.feeInCents > 0 ? `${money(point.feeInCents)} fee` : ""].filter(Boolean).join(". ") })),
      ...(day.delivery ? day.windows.map(({ from, to }) => ({ from, fulfilment: "LOCAL_DELIVERY", pointId: null as string | null, fee: 0, text: `Delivered, ${from} to ${to}`, small: "The price depends on your address" })) : []),
    ];
  });
  const anyDelivery = ways.some((list) => list.some((way) => way.fulfilment === "LOCAL_DELIVERY"));
  const postcodeWord = (sides[0] ?? sides[1])!.kitchen.place.rules.words.postcode;

  const menuOf = (at: number): string => {
    const store = stores[at];
    const side = sides[at];
    const day = side?.day;
    const why = !side ? "This kitchen isn't taking orders right now." : side.opensAt ? `Opens to everyone ${deadlineIn(side.opensAt, locale, side.kitchen.profile.timeZone)}. Followers in the Eki app can order now.` : "This kitchen has stopped taking orders for this day.";
    return `<section class="tog-side"><h2>Made by ${esc(store.storeName)}</h2>
        ${day && side ? `<p>Order by ${esc(deadlineIn(day.orderBy, locale, side.kitchen.profile.timeZone))}. <a href="/store/${encodeURIComponent(store.storeSlug)}">About this kitchen</a></p>
        ${side.minPortions ? `<p class="menu-note">${esc(store.storeName)} cooks only if ${side.minPortions} portions are ordered. If not, you get your money back for their food.</p>` : ""}
        <ul class="stl-items">${meals.map((entry, index) => (entry.side === at ? renderPickItem(entry.pick, index, open, money) : "")).join("")}</ul>` : `<p class="menu-note is-closed">${esc(why)}</p>`}</section>`;
  };

  response.status(200).send(page(title, `${PICKER_STYLES}${STYLES}<div class="stl"><header class="grp-head"><h1>${esc(title)}</h1><p>Two kitchens cook on ${esc(date)}. Choose from both menus and pay once.</p></header>
      <ul class="grp-facts">${fact("When", date)}${fact("Host", `${row.host.storeName} hosts this day. Each dish, and what it contains, comes from the kitchen named above it.`)}</ul>
      ${menuOf(0)}${menuOf(1)}
      ${open ? `<form id="stl-pay" novalidate hidden>
        <h2>Your order</h2>
        <div class="oa"><ul class="stl-list" id="stl-list"></ul><ul class="tog-fees" id="tog-fees"></ul><div class="stl-total"><span>To pay</span><span id="stl-total"></span></div></div>
        ${ways.map((list, at) => `<fieldset data-side="${at}" hidden><legend>Your food from ${esc(stores[at].storeName)}</legend>${list.map((way, index) => pickInput("radio", `way-${at}`, String(index), list.length === 1, way.text, way.small, "")).join("")}</fieldset>`).join("")}
        ${anyDelivery ? `<fieldset id="tog-address" hidden><legend>Where should it go?</legend>
          <label class="line">Address<input type="text" name="address" autocomplete="street-address" maxlength="300" /></label>
          <label class="line">${esc(postcodeWord)}<input type="text" name="postcode" autocomplete="postal-code" maxlength="20" /></label></fieldset>` : ""}
        <fieldset><legend>Your details</legend>
          <div class="grid-2"><label class="line">First name<input type="text" name="firstName" autocomplete="given-name" maxlength="60" /></label><label class="line">Last name<input type="text" name="lastName" autocomplete="family-name" maxlength="60" /></label></div>
          <label class="line">Email for your receipt and codes<input type="email" name="email" autocomplete="email" maxlength="254" /></label>
          <label class="line">Phone<input type="tel" name="phone" autocomplete="tel" maxlength="40" /></label>
        </fieldset>
        ${await giftCardBox(currency)}
        <button type="submit" class="grp-send">Pay</button>
        <p class="say" id="stl-say" role="alert"></p>
        <p class="grp-small">One checkout for both. You get one order and one code for each kitchen. ${TERMS_LINKS}</p>
      </form>` : `<p class="menu-note is-closed">${testStore ? "This is a demo page and can't take real orders." : "Nothing is left to order for this day."}</p>`}
      <p class="grp-small">Tell each kitchen about any allergy before you eat.</p>
      <p class="grp-small">${esc(title)} sell with Eki · <a href="/get-app">Sell your own cooking</a></p></div>
      ${open ? `<script>(function(){
        var meals = ${scriptJson(meals.map((entry) => ({ ...pickData(entry.pick), side: entry.side, by: stores[entry.side].storeName })))}, ways = ${scriptJson(ways.map((list) => list.map(({ from, fulfilment, pointId, fee }) => ({ from, fulfilment, pointId, fee }))))}, names = ${scriptJson(stores.map((store) => store.storeName))}, locale = ${scriptJson(locale)}, currency = ${scriptJson(currency.toUpperCase())}, store = 'eki_together_' + ${scriptJson(row.id)};
        var weigh = true, quote = null, place = document.getElementById('tog-address'), feeList = document.getElementById('tog-fees'), base = '/api/public/together/' + encodeURIComponent(${scriptJson(row.id)});
        ${PICKER_SCRIPT}
        function buysFrom(at){ return lines.some(function(line){ return meals[line.meal].side === at; }); }
        function wayOf(at){ var on = pay.querySelector('input[name="way-' + at + '"]:checked'); return on ? ways[at][Number(on.value)] : null; }
        function sidesOn(){ return [0, 1].filter(buysFrom); }
        function delivers(){ return sidesOn().some(function(at){ var way = wayOf(at); return Boolean(way && way.fulfilment === 'LOCAL_DELIVERY'); }); }
        function read(name){ return pay.elements[name] ? String(pay.elements[name].value || '').trim() : ''; }
        function order(){ return { items:lines.map(function(line){ return { side:meals[line.meal].side, mealId:line.id, sizeId:line.size, optionIds:line.options, quantity:line.quantity }; }), ways:sidesOn().map(function(at){ var way = wayOf(at) || {}; return { side:at, from:way.from, fulfilment:way.fulfilment, pointId:way.pointId || null }; }), postcode:delivers() ? read('postcode') : null }; }
        // A delivery price is only used for exactly the order it was worked out for.
        function known(){ return quote && quote.of === JSON.stringify(order()) ? quote : null; }
        function feeLines(){ if(known()) return known().fees; return sidesOn().flatMap(function(at){ var way = wayOf(at); return way && way.fee ? [{ name:'Collection point, ' + names[at], amountInCents:way.fee }] : []; }); }
        function fees(){ return feeLines().reduce(function(sum, fee){ return sum + fee.amountInCents; }, 0); }
        function drawn(){
          document.querySelectorAll('[data-side]').forEach(function(set){ set.hidden = !buysFrom(Number(set.getAttribute('data-side'))); });
          if(place) place.hidden = !delivers();
          feeList.textContent = '';
          feeLines().forEach(function(fee){ var li = document.createElement('li'), name = document.createElement('span'), cost = document.createElement('span'); name.textContent = fee.name; cost.textContent = money(fee.amountInCents); li.appendChild(name); li.appendChild(cost); feeList.appendChild(li); });
          if(delivers() && !known()) send.textContent = 'Check delivery price';
        }
        function post(path, body){ return fetch(base + path, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) }).then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'The payment page did not open. Please try again.'); return data; }); }); }
        pay.addEventListener('input', function(){ if(box.textContent) say(''); });
        pay.addEventListener('change', function(){ key = newKey(); draw(); });
        pay.addEventListener('submit', function(event){
          event.preventDefault();
          var missing = sidesOn().find(function(at){ return !wayOf(at); });
          if(missing !== undefined) return say('Choose how to get your food from ' + names[missing] + '.', pay.querySelector('input[name="way-' + missing + '"]'));
          var checkFirst = delivers() && !known(), need = delivers() ? ['address','postcode'] : [];
          if(!checkFirst) need = need.concat(['firstName','lastName','email','phone']);
          var gap = need.find(function(name){ return !read(name) || !pay.elements[name].checkValidity(); });
          if(gap) return say('Check this: ' + pay.elements[gap].closest('label').firstChild.textContent.toLowerCase() + '.', pay.elements[gap]);
          var body = order(); send.disabled = true; send.textContent = 'One moment...'; say('');
          function failed(error){ send.disabled = false; draw(); say(error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message); }
          if(checkFirst) return post('/price', body).then(function(data){ quote = { of:JSON.stringify(body), fees:data.fees }; send.disabled = false; draw(); }).catch(failed);
          body.totalInCents = total() + fees(); body.attemptKey = key; body.address = delivers() ? read('address') : null;
          ['firstName','lastName','email','phone'].forEach(function(name){ body[name] = read(name); });
          if(pay.elements.giftCardCode) body.giftCardCode = read('giftCardCode');
          post('/order', body).then(function(data){ location.href = data.checkoutUrl; }).catch(failed);
        });
        // Coming back from the payment page: what is left may have changed.
        window.addEventListener('pageshow', function(event){ if(event.persisted) location.reload(); });
        draw();
      })();</script>` : ""}`, null, LINE));
}

export async function postTogetherPrice(request: Request, response: Response): Promise<void> {
  const { fees, totalInCents } = await cookTogetherService.price(String(request.params.id ?? ""), bodyOf(request) as Input, whoIs(request));
  response.status(200).json({ fees, totalInCents });
}

export async function postTogetherOrder(request: Request, response: Response): Promise<void> {
  const { checkoutUrl } = await cookTogetherService.start(String(request.params.id ?? ""), bodyOf(request) as Input, readBuyer(request), whoIs(request));
  response.status(201).json({ checkoutUrl });
}
