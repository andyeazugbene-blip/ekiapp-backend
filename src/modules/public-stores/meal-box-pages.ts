/** Regular meal boxes on the web: starting one, and the buyer's private page to manage it (handbook U02 and U03). */
import type { Request, Response } from "express";

import { env } from "../../config/env";
import { logger, serializeError } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { mondayFirst, weekdayName } from "../home-cook/kitchen-calendar";
import { EVERY } from "../home-cook/meal-box-dates";
import { contents, priceBox, readPicks } from "../home-cook/meal-box-picks";
import { dayName, finishCardPage, mealPlansService, menuFor, openBox, readPlanToken, readStart, totalOf } from "../home-cook/meal-plans.service";
import type { PricedMealLine } from "../home-cook/meal-basket.service";
import { fact, headers, page } from "./group-pages";
import { menuMoney, TERMS_LINKS } from "./menu-widgets";
import { orderTrackUrl } from "./order-track-link";
import { esc } from "./page-widgets";
import { scriptJson } from "./public-seo";
import { publicStoresService } from "./public-stores.service";
import type { PublicStore } from "./public-stores.types";

const LINE = "Regular meal boxes on Eki";
const STYLES = `<style>
    .mbx-list{list-style:none;margin:12px 0 0;padding:4px 16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
    .mbx-list li{padding:12px 0;border-top:1px solid #ecf1ed;font-size:15px;line-height:1.45;overflow-wrap:anywhere}
    .mbx-list li:first-child{border-top:0}
    .mbx-list small{display:block;margin-top:2px;font-size:13px;color:#4b5563}
    .mbx-agree{display:flex;gap:12px;align-items:flex-start;margin-top:18px;padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff;font-size:15px;line-height:1.5;cursor:pointer}
    .mbx-agree input{flex:0 0 24px;width:24px;height:24px;margin:0;accent-color:#134f3b}
    .grp input[type=email],.grp input[type=tel]{display:block;width:100%;min-height:48px;margin-top:6px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:10px;font:inherit;font-size:16px;background:#fff}
    .grp input:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
    .grp .oa button.danger{border-color:#b42318;background:#fff;color:#b42318}
    .grp .oa [hidden]{display:none}
  </style>`;

const itemList = (lines: PricedMealLine[]): string => `<ul class="mbx-list">${contents(lines).map((item) => `<li>${item.quantity > 1 ? `${item.quantity} × ` : ""}${esc(item.title)}<small>${item.allergens.length ? `Contains: ${esc(item.allergens.join(", "))}` : "No listed allergens"}${item.mayContain.length ? `. May contain: ${esc(item.mayContain.join(", "))}` : ""}</small></li>`).join("")}</ul>`;
const notFound = (response: Response, title: string, text: string): void => { response.status(404).send(page(title, `<h1>${esc(title)}</h1><p class="meal-lead">${esc(text)}</p>`, null, LINE)); };
const bodyOf = (request: Request): Record<string, unknown> => (request.body && typeof request.body === "object" && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {});

export async function getMealBoxPage(request: Request, response: Response): Promise<void> {
  headers(response, false);
  const store = await publicStoresService.getStoreBySlug(String(request.params.slug ?? "")).catch(() => null);
  const open = store && !store.isTest ? await openBox(String(request.params.boxId ?? ""), store.vendorId) : null;
  if (!store || !open) return notFound(response, "This meal box isn't open", "The kitchen isn't taking new people for it right now.");
  const { box, kitchen } = open;
  const locale = kitchen.place.rules.dateLocale;
  const words = kitchen.place.rules.words;
  const lines = box.fixedMenu ? await priceBox(kitchen, readPicks(box.picks)).catch(() => []) : [];
  const price = menuMoney(box.priceInCents, box.currency, locale);
  const pick = (name: string, value: string, on: boolean, title: string, small = "") => `<label class="pick"><input type="radio" name="${name}" value="${esc(value)}"${on ? " checked" : ""} /><span class="pick-text">${esc(title)}${small ? `<small>${esc(small)}</small>` : ""}</span></label>`;
  const oneWay = box.collectionOn !== box.deliveryOn;
  response.status(200).send(page(`${box.title} from ${store.storeName}`, `${STYLES}<a class="meal-back" href="/store/${encodeURIComponent(store.storeSlug)}">← ${esc(store.storeName)}</a>
      <header class="grp-head"><h1>${esc(box.title)} from ${esc(store.storeName)}</h1><p><strong>Make your favourites a regular thing.</strong> ${esc(price)} ${EVERY[box.frequency]}. Skip, pause or cancel online.</p></header>
      ${box.description ? `<p class="meal-lead" style="white-space:pre-line">${esc(box.description)}</p>` : ""}
      <h2>What you get</h2>
      ${box.fixedMenu ? itemList(lines) : `<p class="menu-note">The cook chooses the menu for each box. We email you what's in it, with its allergens, before your last moment to skip it. Without a menu you aren't charged.</p>`}
      <ul class="grp-facts">${fact("Size", `${box.portions} ${box.portions === 1 ? "portion" : "portions"} in each box`)}${fact("How often", EVERY[box.frequency].replace(/^e/, "E"))}${fact("Time", `${box.fromTime} to ${box.toTime}`)}</ul>
      <form id="mbx" novalidate>
        <fieldset><legend>Which day?</legend>${mondayFirst(box.weekdays).map((day) => pick("weekday", String(day), box.weekdays.length === 1, weekdayName(day, locale))).join("")}</fieldset>
        <fieldset><legend>How will you get it?</legend>
          ${box.collectionOn ? pick("fulfilment", "COLLECTION", oneWay, words.collection, "You see the address once a box is paid.") : ""}
          ${box.deliveryOn ? pick("fulfilment", "LOCAL_DELIVERY", oneWay, "Local delivery", "The kitchen's delivery fee for your area is added to each box.") : ""}
        </fieldset>
        <fieldset id="mbx-address"${box.deliveryOn && oneWay ? "" : " hidden"}><legend>Where should it go?</legend>
          <label class="line">Street address<input type="text" name="streetAddress" autocomplete="address-line1" maxlength="160" /></label>
          <div class="grid-2"><label class="line">Town or city<input type="text" name="city" autocomplete="address-level2" maxlength="80" /></label><label class="line">${esc(words.postcode)}<input type="text" name="postcode" autocomplete="postal-code" maxlength="12" /></label></div>
        </fieldset>
        <fieldset><legend>Your details</legend>
          <div class="grid-2"><label class="line">First name<input type="text" name="firstName" autocomplete="given-name" maxlength="60" /></label><label class="line">Last name<input type="text" name="lastName" autocomplete="family-name" maxlength="60" /></label></div>
          <label class="line">Email<input type="email" name="email" autocomplete="email" maxlength="254" /></label>
          <label class="line">Phone<input type="tel" name="phone" autocomplete="tel" maxlength="40" /></label>
        </fieldset>
        <div id="mbx-sum" hidden><h2>Your regular payment</h2><ul class="grp-facts" id="mbx-facts"></ul>
          <label class="mbx-agree"><input type="checkbox" name="consent" /><span id="mbx-words"></span></label></div>
        <button type="submit" class="grp-send">Subscribe</button>
        <p class="say" id="mbx-say" role="alert"></p>
        <p class="grp-small">You save your card on the next page. Nothing is charged today. ${TERMS_LINKS}</p>
      </form>
      <script>(function(){
        var form = document.getElementById('mbx'), by = function(id){ return document.getElementById(id); }, api = '/api/public/stores/' + encodeURIComponent(${scriptJson(store.storeSlug)}) + '/boxes/' + encodeURIComponent(${scriptJson(box.id)});
        var quote = null, asked = 0, key = newKey(), button = form.querySelector('button');
        function newKey(){ var bytes = new Uint8Array(16); crypto.getRandomValues(bytes); return Array.prototype.map.call(bytes, function(b){ return ('0' + b.toString(16)).slice(-2); }).join(''); }
        function read(name){ var field = form.elements[name]; return field ? String(field.value || '').trim() : ''; }
        function say(text, at){ by('mbx-say').textContent = text; by('mbx-say').classList.toggle('is-error', Boolean(text)); if(at){ at.scrollIntoView({ block:'center', behavior:'smooth' }); if(at.focus) at.focus({ preventScroll:true }); } }
        function choice(){ return { weekday:Number(read('weekday')), fulfilment:read('fulfilment'), postcode:read('postcode'), streetAddress:read('streetAddress'), city:read('city') }; }
        function post(path, body){ return fetch(api + path, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) }).then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'That did not work. Please try again.'); return data; }); }); }
        function words(error){ return error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message; }
        function hide(){ quote = null; by('mbx-sum').hidden = true; form.elements.consent.checked = false; }
        function price(){
          var mine = ++asked; hide();
          if(read('weekday') === '' || !read('fulfilment') || (read('fulfilment') === 'LOCAL_DELIVERY' && !read('postcode'))) return Promise.resolve();
          return post('/quote', choice()).then(function(data){
            if(mine !== asked) return;
            quote = data; by('mbx-facts').innerHTML = '';
            data.rows.forEach(function(row){ var li = document.createElement('li'), a = document.createElement('strong'), b = document.createElement('span'); a.textContent = row[0]; b.textContent = row[1]; li.appendChild(a); li.appendChild(b); by('mbx-facts').appendChild(li); });
            by('mbx-words').textContent = data.consent; by('mbx-sum').hidden = false; say('');
          }).catch(function(error){ if(mine === asked) say(words(error)); });
        }
        form.addEventListener('change', function(event){
          var name = event.target.name;
          if(name === 'consent'){ say(''); return; }
          key = newKey();
          if(name === 'fulfilment') by('mbx-address').hidden = read('fulfilment') !== 'LOCAL_DELIVERY';
          if(name === 'weekday' || name === 'fulfilment' || name === 'postcode') price();
        });
        form.addEventListener('submit', function(event){
          event.preventDefault();
          if(read('weekday') === '') return say('Choose a day.', form.elements.weekday[0] || form.elements.weekday);
          if(!read('fulfilment')) return say('Choose how you will get your box.', form.elements.fulfilment[0] || form.elements.fulfilment);
          var need = (read('fulfilment') === 'LOCAL_DELIVERY' ? ['streetAddress','city','postcode'] : []).concat(['firstName','lastName','email','phone']);
          var gap = need.find(function(name){ return !read(name) || !form.elements[name].checkValidity(); });
          if(gap) return say('Check this: ' + form.elements[gap].closest('label').firstChild.textContent.toLowerCase() + '.', form.elements[gap]);
          if(!quote) return price().then(function(){ if(quote) say('Read what you will pay, then tick the box.', form.elements.consent); });
          if(!form.elements.consent.checked) return say('Tick the box to agree to the regular payments.', form.elements.consent);
          var body = choice(); ['firstName','lastName','email','phone'].forEach(function(name){ body[name] = read(name); });
          body.consent = true; body.totalInCents = quote.totalInCents; body.attemptKey = key;
          button.disabled = true; button.textContent = 'One moment...'; say('');
          post('/start', body).then(function(data){ location.href = data.checkoutUrl; }).catch(function(error){ button.disabled = false; button.textContent = 'Subscribe'; var text = words(error); price().then(function(){ say(text); }); });
        });
        window.addEventListener('pageshow', function(){ button.disabled = false; button.textContent = 'Subscribe'; });
        price();
      })();</script>`, store, LINE));
}

async function storeOf(request: Request): Promise<PublicStore> {
  const store = await publicStoresService.getStoreBySlug(String(request.params.slug ?? ""));
  if (store.isTest) throw new AppError("This is a demo store and can't take real orders.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
  return store;
}

export async function postMealBoxQuote(request: Request, response: Response): Promise<void> {
  const store = await storeOf(request);
  const boxId = String(request.params.boxId ?? "");
  const [quote, open] = await Promise.all([mealPlansService.quote(store.vendorId, boxId, readStart(bodyOf(request))), openBox(boxId, store.vendorId)]);
  const money = (cents: number) => menuMoney(cents, open!.box.currency, open!.kitchen.place.rules.dateLocale);
  response.status(200).json({
    totalInCents: quote.totalInCents, consent: quote.consent,
    rows: [["First box", quote.firstText], ["Box", money(open!.box.priceInCents)], ...(quote.deliveryFeeInCents > 0 ? [["Delivery", money(quote.deliveryFeeInCents)]] : []), ["Each time", money(quote.totalInCents)]],
  });
}

export async function postMealBoxStart(request: Request, response: Response): Promise<void> {
  const store = await storeOf(request);
  const body = bodyOf(request);
  const read = (name: string, label: string, max: number): string => {
    const raw = body[name];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) throw new AppError(`${label} is required`, 400);
    if (value.length > max) throw new AppError(`${label} is too long`, 400);
    return value;
  };
  const email = read("email", "Email", 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError("Enter a valid email", 400);
  const attemptKey = read("attemptKey", "Attempt", 64);
  if (!/^[a-f0-9]{32}$/.test(attemptKey)) throw new AppError("Reload the page and try again", 400);
  response.status(201).json(await mealPlansService.start(store.vendorId, String(request.params.boxId ?? ""), readStart(body),
    { signedInUserId: request.user?.id, email, phone: read("phone", "Phone", 40), firstName: read("firstName", "First name", 60), lastName: read("lastName", "Last name", 60), country: "" },
    { totalInCents: typeof body.totalInCents === "number" ? body.totalInCents : -1, consent: body.consent, attemptKey }));
}

// ---------- The buyer's own page ----------

export async function getMealPlanPage(request: Request, response: Response): Promise<void> {
  headers(response, true);
  const token = String(request.params.token ?? "");
  const id = readPlanToken(token);
  let plan = id ? await prisma.mealPlan.findUnique({ where: { id }, select: { status: true, stripeSessionId: true, vendorId: true, boxId: true } }) : null;
  if (!id || !plan) return notFound(response, "We can't find this meal box", "Check you have the whole link.");
  let cardNews = "";
  if (typeof request.query.card === "string" && request.query.card === plan.stripeSessionId) {
    const saved = await finishCardPage(request.query.card).catch((error) => { logger.error("A meal box card could not be checked", { planId: id, ...serializeError(error) }); return false; });
    cardNews = saved ? "Your card is saved." : "We're still waiting for your card. Reload this page in a minute.";
    plan = await prisma.mealPlan.findUniqueOrThrow({ where: { id }, select: { status: true, stripeSessionId: true, vendorId: true, boxId: true } });
  }
  const vendor = await prisma.vendor.findUnique({ where: { id: plan.vendorId }, select: { storeSlug: true, storeName: true } });
  const storeLink = vendor ? `${env.frontendUrl}/store/${encodeURIComponent(vendor.storeSlug)}` : env.frontendUrl;
  const started = await mealPlansService.view(id).catch((error) => { if (error instanceof AppError && error.statusCode === 404) return null; throw error; });
  if (!started) {
    response.status(200).send(page("Your meal box hasn't started", `${STYLES}<header class="grp-head"><h1>Your meal box hasn't started yet</h1><p>${cardNews ? esc(cardNews) : "You didn't finish saving your card, so nothing is booked and nothing will be charged."}</p></header>
      <p style="margin-top:20px"><a class="grp-btn" href="${esc(`${storeLink}/box/${encodeURIComponent(plan.boxId)}`)}">Start again</a></p>`, null, LINE));
    return;
  }

  const { plan: row, kitchen, date } = started;
  const locale = kitchen.place.rules.dateLocale;
  const money = (cents: number): string => menuMoney(cents, row.currency, locale);
  const moment = (at: Date): string => new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: kitchen.profile.timeZone }).format(at);
  const ended = row.status === "CANCELLED";
  const paused = row.status === "PAUSED";
  const card = row.cardLast4 ? `${row.cardBrand ? `${row.cardBrand[0].toUpperCase()}${row.cardBrand.slice(1)} ` : "Card "}ending ${row.cardLast4}` : "No card saved";
  const showNext = !ended && date !== null && (!paused || started.stillComing);
  const off = date !== null && !started.lines.length && menuFor(row.box, date)?.off === true;
  const cancelNote = "You won't be charged again. A box you've already paid for still comes.";
  const button = (action: string, label: string, sure: string, note: string, kind = "second", value = "") => `<button type="button" class="${kind}" data-act="${action}" data-sure="${esc(sure)}" data-note="${esc(note)}"${value ? ` data-value="${esc(value)}"` : ""}>${esc(label)}</button>`;
  response.status(200).send(page("Your meal box", `${STYLES}<header class="grp-head"><h1>${esc(row.title)}</h1><p>${ended ? "This meal box is cancelled. You won't be charged again." : paused ? "Paused. You won't be charged until you start it again." : `${esc(money(totalOf(row)))} ${EVERY[row.frequency]} from ${esc(vendor?.storeName ?? "the kitchen")}`}</p></header>
      ${cardNews ? `<p class="menu-note" role="status">${esc(cardNews)}</p>` : ""}
      ${started.failed && !ended ? `<section class="oa"><h2>We couldn't take payment for your meal box</h2><p>${started.saveBy && started.saveBy > new Date() ? `Update your card by ${esc(moment(started.saveBy))} to get your next box.` : paused ? "Update your card to start your boxes again." : "Update your card to get your next box."} You haven't been charged.</p><div class="oa-row">${button("card", "Update card", "", "", "")}</div><p class="oa-note" role="status"></p></section>` : ""}
      ${showNext ? `<section class="oa"><h2>${off ? "No box on" : "Next box:"} ${esc(dayName(date, locale))}</h2>
        <p>${off ? "" : `${row.fulfilment === "COLLECTION" ? "Collect it" : "We bring it"} ${esc(row.fromTime)} to ${esc(row.toTime)}. `}${off ? "The cook isn't making boxes that week, so you won't be charged." : started.failed ? "" : `You'll be charged ${esc(money(totalOf(row)))} on ${esc(dayName(started.chargeOn!, locale))}.`}</p>
        ${started.lines.length > 0 ? itemList(started.lines) : off ? "" : `<p>The cook hasn't chosen this menu yet. We email you as soon as it's ready.</p>`}
        ${started.canChange && !off ? `<div class="oa-row" style="margin-top:14px">${button("skip", "Skip next box", "Yes, skip it", "You won't be charged for this box.")}</div>` : started.failed || off ? "" : `<p style="margin:14px 0 0">It's too late to skip this box. Later boxes can still be changed.</p>`}
        <p class="oa-note" role="status"></p></section>` : ""}
      ${started.skipped.length > 0 && !ended && !paused ? `<section class="oa"><h2>Skipped</h2>${started.skipped.map((day) => `<div class="oa-row" style="align-items:center"><span style="flex:1 1 160px">${esc(dayName(day, locale))}</span>${button("unskip", "Put it back", "", "", "second", day)}</div>`).join("")}<p class="oa-note" role="status"></p></section>` : ""}
      ${started.paid.length > 0 ? `<section class="oa"><h2>Boxes you've paid for</h2><ul class="grp-people">${started.paid.map((box) => `<li><span>${esc(dayName(box.date, locale))}</span><a href="${esc(orderTrackUrl(box.orderId))}" style="font-weight:700;text-decoration:underline">See order</a></li>`).join("")}</ul></section>` : ""}
      ${ended ? `<p style="margin-top:20px"><a class="grp-btn" href="${esc(storeLink)}">See ${esc(vendor?.storeName ?? "the kitchen")}</a></p>` : `
      <ul class="grp-facts">${fact("Day", weekdayName(row.weekday, locale))}${fact("Payment", card)}${fact("Address", row.deliveryAddress)}</ul>
      <section class="oa"><h2>Change your meal box</h2><div class="oa-row">
        ${paused ? button("resume", "Start my boxes again", "", "", "") : button("pause", "Pause", "Yes, pause it", started.stillComing && !started.canChange ? "Your next box still comes, because it's too late to stop it. Nothing after it does." : "No boxes and no charges until you start again.")}
        ${started.failed ? "" : button("card", "Change card", "", "")}
        ${button("cancel", "Cancel subscription", "Cancel your meal box?", cancelNote, "danger")}
      </div><p class="oa-note" role="status"></p></section>
      ${started.otherDays.length > 0 ? `<section class="oa"><h2>Change day</h2><div class="oa-row">${mondayFirst(started.otherDays).map((day) => button("day", weekdayName(day, locale), "", "", "second", String(day))).join("")}</div><p class="oa-note" role="status"></p></section>` : ""}`}
      <p class="grp-small">This page is private to you. Keep the link: it's in every email about this meal box.</p>
      <script>(function(){
        var api = '/api/public/meal-boxes/' + ${scriptJson(token)} + '/', open = null;
        if(location.search) history.replaceState(null, '', location.pathname);
        function reset(){ if(!open) return; open.button.textContent = open.label; if(open.keep) open.keep.remove(); open.say.textContent = ''; open = null; }
        document.querySelectorAll('[data-act]').forEach(function(button){ button.addEventListener('click', function(){
          var act = button.getAttribute('data-act'), sure = button.getAttribute('data-sure'), say = button.closest('.oa').querySelector('.oa-note');
          if(sure && (!open || open.button !== button)){
            reset(); var keep = document.createElement('button'); keep.type = 'button'; keep.className = 'second'; keep.textContent = act === 'cancel' ? 'Keep it' : 'Go back'; keep.addEventListener('click', reset);
            open = { button:button, label:button.textContent, say:say, keep:keep };
            button.textContent = act === 'cancel' ? 'Yes, cancel subscription' : sure; button.after(keep); say.classList.remove('is-error'); say.textContent = (act === 'cancel' ? sure + ' ' : '') + button.getAttribute('data-note'); return;
          }
          button.disabled = true; say.classList.remove('is-error'); say.textContent = 'One moment...';
          fetch(api + act, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ value:button.getAttribute('data-value') }) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'That did not work. Please try again.'); return data; }); })
            .then(function(data){ if(data.checkoutUrl) location.href = data.checkoutUrl; else location.replace(location.pathname); })
            .catch(function(error){ button.disabled = false; say.classList.add('is-error'); say.textContent = error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message; });
        }); });
        window.addEventListener('pageshow', function(event){ if(event.persisted) location.reload(); });
      })();</script>`, null, LINE));
}

export async function postMealPlanAction(request: Request, response: Response): Promise<void> {
  const id = readPlanToken(String(request.params.token ?? ""));
  if (!id) throw new AppError("This link doesn't work", 404);
  const { value } = bodyOf(request);
  switch (request.params.action) {
    case "skip": await mealPlansService.skip(id); break;
    case "unskip": await mealPlansService.unskip(id, value); break;
    case "pause": await mealPlansService.pause(id); break;
    case "resume": await mealPlansService.resume(id); break;
    case "day": await mealPlansService.changeDay(id, Number(value)); break;
    case "cancel": await mealPlansService.cancel(id, "BUYER"); break;
    case "card": response.status(200).json(await mealPlansService.updateCard(id)); return;
    default: throw new AppError("Not found", 404);
  }
  response.status(200).json({ ok: true });
}
