/** The page behind a stall's QR code: see what's there, choose, pay on your phone (handbook U06). */
import { giftCardBox, readGiftCardCode } from "./gift-card-box";
import type { Request, Response } from "express";

import { AppError } from "../../shared/errors/app-error";
import { dateToDay } from "../home-cook/kitchen-calendar";
import { stallsService } from "../home-cook/stalls.service";
import type { AgreedBuyer } from "./agreed-payment";
import { shareOf } from "./share-results";
import { fact, headers, page } from "./group-pages";
import { deadlineIn, longDay, menuMoney, TERMS_LINKS } from "./menu-widgets";
import { asPick, pickData, pickInput, PICKER_SCRIPT, PICKER_STYLES, renderPickItem } from "./meal-picker";
import { esc } from "./page-widgets";
import { scriptJson } from "./public-seo";
import { publicStoresService } from "./public-stores.service";

const LINE = "Order at a stall on Eki";
const lost = (response: Response): void => { response.status(404).send(page("We can't find this stall", `<header class="grp-head"><h1>We can't find this stall</h1><p>Check you have the whole link, or scan the code at the stall again.</p></header>`, null, LINE)); };

export async function getStallPage(request: Request, response: Response): Promise<void> {
  headers(response, false);
  const found = await stallsService.forBuyers(String(request.params.id ?? ""));
  const store = found ? await publicStoresService.getStoreBySlug(found.kitchen.vendor.storeSlug).catch(() => null) : null;
  if (!found || !store) return lost(response);
  const { stall, kitchen, phase, times, meals } = found;
  const { dateLocale } = kitchen.place.rules;
  const money = (cents: number) => menuMoney(cents, kitchen.vendor.currency, dateLocale);
  const day = longDay(dateToDay(stall.date), dateLocale);
  const open = times.length > 0 && meals.some((meal) => meal.left > 0) && !store.isTest;
  const title = `${store.storeName} at ${stall.name}`;
  const lead = phase === "OPEN" ? "Choose, pay on your phone, then show your code at the stall."
    : phase === "PREORDER" ? `Pre-order and skip the queue. Collect from the stall on ${day}.`
    : phase === "WAITING" ? `Come and see us on ${day}. You can order here from ${stall.fromTime}.`
    : phase === "CANCELLED" ? "This stall is cancelled. Anyone who paid is getting all their money back."
    : "This event has finished.";
  const shown = meals.map(asPick);

  response.status(200).send(page(title, `${PICKER_STYLES}<div class="stl"><header class="grp-head"><h1>${esc(title)}</h1><p>${esc(lead)}</p></header>
      <ul class="grp-facts">${fact("When", `${day}, ${stall.fromTime} to ${stall.toTime}`)}${fact("Where", [stall.area, stall.address].filter(Boolean).join(", "))}${fact("Find us", stall.note)}${fact("Pre-order by", phase === "PREORDER" && stall.preorderBy ? deadlineIn(stall.preorderBy, dateLocale, kitchen.profile.timeZone) : null)}</ul>
      ${phase === "CANCELLED" || shown.length === 0 ? "" : `<h2>${open ? "Choose your food" : "What we're selling"}</h2><ul class="stl-items">${shown.map((meal, index) => renderPickItem(meal, index, open, money)).join("")}</ul>`}
      ${phase === "OPEN" && !open && shown.every((meal) => meal.soldOut) ? `<p class="menu-note is-closed">Everything is sold out.</p>` : ""}
      ${phase === "PREORDER" && times.length === 0 ? `<p class="menu-note is-closed">Every pre-order time is taken. You can still buy at the stall on the day.</p>` : ""}
      ${open ? `<form id="stl-pay" novalidate hidden>
        <h2>Your order</h2>
        <div class="oa"><ul class="stl-list" id="stl-list"></ul><div class="stl-total"><span>To pay</span><span id="stl-total"></span></div></div>
        <fieldset${times.length === 1 ? " hidden" : ""}><legend>When will you collect?</legend>${times.map((time, at) => pickInput("radio", "time", String(at), times.length === 1 || time.now, time.now ? "Now, at the stall" : `${time.from} to ${time.to}`, time.now ? "" : time.left !== null && time.left <= 10 ? `${time.left} ${time.left === 1 ? "place" : "places"} left` : "", "")).join("")}</fieldset>
        <fieldset><legend>Your details</legend>
          <div class="grid-2"><label class="line">First name<input type="text" name="firstName" autocomplete="given-name" maxlength="60" /></label><label class="line">Last name<input type="text" name="lastName" autocomplete="family-name" maxlength="60" /></label></div>
          <label class="line">Email for your receipt and code<input type="email" name="email" autocomplete="email" maxlength="254" /></label>
          <label class="line">Phone<input type="tel" name="phone" autocomplete="tel" maxlength="40" /></label>
        </fieldset>
        ${await giftCardBox(kitchen.vendor.currency)}
        <button type="submit" class="grp-send">Pay</button>
        <p class="say" id="stl-say" role="alert"></p>
        <p class="grp-small">You pay by card on the next page. No account needed. ${TERMS_LINKS}</p>
      </form>` : ""}
      <p class="grp-small">Cooked by ${esc(store.storeName)}${kitchen.profile.buyerFacingAddress ? `, ${esc(kitchen.profile.buyerFacingAddress)}` : ""}. Tell the cook about any allergy before you eat. <a href="/store/${encodeURIComponent(store.storeSlug)}">See the full menu</a></p>
      <p class="grp-small">${esc(store.storeName)} sells with Eki · <a href="/get-app">Sell your own cooking</a></p></div>
      ${open ? `<script>(function(){
        var meals = ${scriptJson(shown.map(pickData))}, times = ${scriptJson(times)}, locale = ${scriptJson(dateLocale)}, currency = ${scriptJson(kitchen.vendor.currency.toUpperCase())}, store = 'eki_stall_' + ${scriptJson(stall.id)};
        var weigh = false; function fees(){ return 0; } function drawn(){}
        ${PICKER_SCRIPT}
        function read(name){ return String(pay.elements[name].value || '').trim(); }
        pay.addEventListener('input', function(){ if(box.textContent) say(''); });
        pay.addEventListener('change', function(event){ if(event.target.name === 'time') key = newKey(); });
        pay.addEventListener('submit', function(event){
          event.preventDefault();
          var on = pay.querySelector('input[name=time]:checked');
          if(!on) return say('Choose when you will collect.', pay.querySelector('input[name=time]'));
          var gap = ['firstName','lastName','email','phone'].find(function(name){ return !read(name) || !pay.elements[name].checkValidity(); });
          if(gap) return say('Check this: ' + pay.elements[gap].closest('label').firstChild.textContent.toLowerCase() + '.', pay.elements[gap]);
          var time = times[Number(on.value)], body = { from:time.from, to:time.to, totalInCents:total(), attemptKey:key, items:lines.map(function(line){ return { mealId:line.id, sizeId:line.size, optionIds:line.options, quantity:line.quantity }; }) };
          ['firstName','lastName','email','phone'].forEach(function(name){ body[name] = read(name); });
          if(pay.elements.giftCardCode) body.giftCardCode = read('giftCardCode');
          send.disabled = true; send.textContent = 'One moment...'; say('');
          fetch('/api/public/stalls/' + encodeURIComponent(${scriptJson(stall.id)}) + '/order', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'The payment page did not open. Please try again.'); return data; }); })
            .then(function(data){ location.href = data.checkoutUrl; })
            .catch(function(error){ send.disabled = false; send.textContent = 'Pay ' + money(total()); say(error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message); });
        });
        // Coming back from the payment page: what is left may have changed.
        window.addEventListener('pageshow', function(event){ if(event.persisted) location.reload(); });
        draw();
      })();</script>` : ""}`, null, LINE));
}

/** The JSON a page sent, or nothing. */
export const bodyOf = (request: Request): Record<string, unknown> => (request.body && typeof request.body === "object" && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {});

/** Who is paying, from a page that asks for no account. */
export function readBuyer(request: Request): AgreedBuyer {
  const body = bodyOf(request);
  const read = (name: string, label: string, max: number): string => {
    const raw = body[name];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) throw new AppError(`${label} is required`, 400);
    if (value.length > max) throw new AppError(`${label} is too long`, 400);
    return value;
  };
  const email = read("email", "Email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError("Enter a valid email", 400);
  return { signedInUserId: request.user?.id, email, phone: read("phone", "Phone", 40), firstName: read("firstName", "First name", 60), lastName: read("lastName", "Last name", 60), country: "", giftCardCode: readGiftCardCode(body.giftCardCode), share: shareOf(request) };
}

export async function postStallOrder(request: Request, response: Response): Promise<void> {
  const { checkoutUrl } = await stallsService.start(String(request.params.id ?? ""), bodyOf(request), readBuyer(request));
  response.status(201).json({ checkoutUrl });
}
