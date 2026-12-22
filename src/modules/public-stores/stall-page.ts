/** The page behind a stall's QR code: see what's there, choose, pay on your phone (handbook U06). */
import type { Request, Response } from "express";

import { AppError } from "../../shared/errors/app-error";
import { dateToDay } from "../home-cook/kitchen-calendar";
import { stallsService } from "../home-cook/stalls.service";
import { fact, headers, page } from "./group-pages";
import { deadlineIn, longDay, menuMoney, TERMS_LINKS } from "./menu-widgets";
import { esc } from "./page-widgets";
import { scriptJson } from "./public-seo";
import { publicStoresService } from "./public-stores.service";

const LINE = "Order at a stall on Eki";
const STYLES = `<style>
    .stl-items{list-style:none;margin:12px 0 0;padding:0;display:grid;gap:12px}
    .stl-item{padding:14px;border:1px solid #dbe7dd;border-radius:14px;background:#fff}
    .stl-top{display:flex;gap:14px;align-items:flex-start}
    .stl-top img{width:76px;height:76px;flex-shrink:0;border-radius:10px;object-fit:cover;background:#eef8ee}
    .stl-top div{flex:1;min-width:0}
    .stl-top h3{margin:0;font-size:17px;line-height:1.3;overflow-wrap:anywhere}
    .stl-top p{margin:3px 0 0;font-size:14px;line-height:1.45;color:#4b5563}
    .stl-top p.price{font-size:16px;font-weight:800;color:#134f3b}
    .stl-top p.low{color:#6b5200;font-weight:700}
    .stl-top p.out{color:#b42318;font-weight:700}
    .stl-add{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px}
    .stl-add>button{flex:1;min-height:48px;border:1px solid #134f3b;border-radius:10px;background:#fff;color:#134f3b;font-size:15px;font-weight:700}
    .stl-add>button:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
    .stl-more{margin-top:12px;padding-top:4px;border-top:1px solid #ecf1ed}
    .stl-list{list-style:none;margin:0;padding:0}
    .stl-list li{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:1px solid #ecf1ed;font-size:15px}
    .stl-list li:first-child{border-top:0}
    .stl-list li>span{flex:1;min-width:0;overflow-wrap:anywhere}
    .stl-list small{display:block;font-size:13px;color:#4b5563}
    .stl-total{display:flex;justify-content:space-between;padding-top:12px;border-top:2px solid #dbe7dd;font-size:18px;font-weight:800}
    .grp input[type=email],.grp input[type=tel]{display:block;width:100%;min-height:48px;margin-top:6px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:10px;font:inherit;font-size:16px;background:#fff}
    .grp input:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
    .stl [hidden]{display:none!important}
  </style>`;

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
  const shown = meals.map((meal) => {
    const sizes = meal.sizes.filter((size) => size.available);
    return { ...meal, sizes, soldOut: meal.left === 0 || sizes.length === 0, from: Math.min(...(sizes.length > 0 ? sizes : meal.sizes).map((size) => size.priceInCents)), simple: sizes.length === 1 && meal.groups.length === 0 };
  });
  const pick = (type: "radio" | "checkbox", name: string, value: string, on: boolean, text: string, small: string, price: string, off = false) => `<label class="pick"><input type="${type}" name="${esc(name)}" value="${esc(value)}"${on ? " checked" : ""}${off ? " disabled" : ""} /><span class="pick-text">${esc(text)}${small ? `<small>${esc(small)}</small>` : ""}</span><b>${esc(price)}</b></label>`;
  const item = (meal: (typeof shown)[number], index: number) => `<li class="stl-item" data-item="${index}">
      <div class="stl-top">${meal.image ? `<img src="${esc(meal.image)}" alt="${esc(meal.title)}" loading="lazy" />` : ""}<div>
        <h3>${esc(meal.title)}</h3>
        <p class="price">${meal.sizes.length > 1 ? "From " : ""}${esc(money(meal.from))}</p>
        <p>${meal.allergens.length ? `Contains ${esc(meal.allergens.join(", "))}` : "No listed allergens"}</p>
        ${meal.mayContain.length ? `<p>May contain ${esc(meal.mayContain.join(", "))}</p>` : ""}
        ${meal.soldOut ? `<p class="out">Sold out</p>` : meal.left <= 10 ? `<p class="low">${meal.left} left</p>` : ""}
      </div></div>
      ${!open || meal.soldOut ? "" : `${meal.simple ? "" : `<form class="stl-more" hidden novalidate>
        ${meal.sizes.length > 1 ? `<fieldset><legend>Choose your size</legend>${meal.sizes.map((size, at) => pick("radio", "size", size.id, at === 0, size.label, "", money(size.priceInCents))).join("")}</fieldset>` : ""}
        ${meal.groups.map((group) => `<fieldset data-group="${esc(group.id)}"><legend>${esc(group.min > 0 ? `Choose your ${group.name.toLowerCase()}` : `Add ${group.name.toLowerCase()}`)}</legend><p class="hint">${group.min === 1 && group.max === 1 ? "Choose one." : group.min > 0 ? `Choose ${group.min}${group.max > group.min ? ` to ${group.max}` : ""}.` : `Optional. Choose up to ${group.max}.`}</p>
          ${group.options.map((option) => pick(group.min === 1 && group.max === 1 ? "radio" : "checkbox", `g-${group.id}`, option.id, false, option.label, [option.available ? "" : "Sold out", option.allergens.length ? `Contains ${option.allergens.join(", ")}` : ""].filter(Boolean).join(". "), "", !option.available)).join("")}</fieldset>`).join("")}
      </form>`}
      <div class="stl-add"><button type="button" data-add>${meal.simple ? "Add" : "Choose"}</button></div><p class="say" role="status"></p>`}
    </li>`;

  response.status(200).send(page(title, `${STYLES}<div class="stl"><header class="grp-head"><h1>${esc(title)}</h1><p>${esc(lead)}</p></header>
      <ul class="grp-facts">${fact("When", `${day}, ${stall.fromTime} to ${stall.toTime}`)}${fact("Where", [stall.area, stall.address].filter(Boolean).join(", "))}${fact("Find us", stall.note)}${fact("Pre-order by", phase === "PREORDER" && stall.preorderBy ? deadlineIn(stall.preorderBy, dateLocale, kitchen.profile.timeZone) : null)}</ul>
      ${phase === "CANCELLED" || shown.length === 0 ? "" : `<h2>${open ? "Choose your food" : "What we're selling"}</h2><ul class="stl-items">${shown.map(item).join("")}</ul>`}
      ${phase === "OPEN" && !open && shown.every((meal) => meal.soldOut) ? `<p class="menu-note is-closed">Everything is sold out.</p>` : ""}
      ${phase === "PREORDER" && times.length === 0 ? `<p class="menu-note is-closed">Every pre-order time is taken. You can still buy at the stall on the day.</p>` : ""}
      ${open ? `<form id="stl-pay" novalidate hidden>
        <h2>Your order</h2>
        <div class="oa"><ul class="stl-list" id="stl-list"></ul><div class="stl-total"><span>To pay</span><span id="stl-total"></span></div></div>
        <fieldset${times.length === 1 ? " hidden" : ""}><legend>When will you collect?</legend>${times.map((time, at) => pick("radio", "time", String(at), times.length === 1 || time.now, time.now ? "Now, at the stall" : `${time.from} to ${time.to}`, time.now ? "" : time.left !== null && time.left <= 10 ? `${time.left} ${time.left === 1 ? "place" : "places"} left` : "", "")).join("")}</fieldset>
        <fieldset><legend>Your details</legend>
          <div class="grid-2"><label class="line">First name<input type="text" name="firstName" autocomplete="given-name" maxlength="60" /></label><label class="line">Last name<input type="text" name="lastName" autocomplete="family-name" maxlength="60" /></label></div>
          <label class="line">Email for your receipt and code<input type="email" name="email" autocomplete="email" maxlength="254" /></label>
          <label class="line">Phone<input type="tel" name="phone" autocomplete="tel" maxlength="40" /></label>
        </fieldset>
        <button type="submit" class="grp-send">Pay</button>
        <p class="say" id="stl-say" role="alert"></p>
        <p class="grp-small">You pay by card on the next page. No account needed. ${TERMS_LINKS}</p>
      </form>` : ""}
      <p class="grp-small">Cooked by ${esc(store.storeName)}${kitchen.profile.buyerFacingAddress ? `, ${esc(kitchen.profile.buyerFacingAddress)}` : ""}. Tell the cook about any allergy before you eat. <a href="/store/${encodeURIComponent(store.storeSlug)}">See the full menu</a></p>
      <p class="grp-small">${esc(store.storeName)} sells with Eki · <a href="/get-app">Sell your own cooking</a></p></div>
      ${open ? `<script>(function(){
        var meals = ${scriptJson(shown.map(({ id, title, sizes, groups, left, soldOut, simple }) => ({ id, title, sizes, groups, left, soldOut, simple })))}, times = ${scriptJson(times)}, locale = ${scriptJson(dateLocale)}, currency = ${scriptJson(kitchen.vendor.currency.toUpperCase())}, store = 'eki_stall_' + ${scriptJson(stall.id)};
        var pay = document.getElementById('stl-pay'), list = document.getElementById('stl-list'), box = document.getElementById('stl-say'), send = pay.querySelector('.grp-send'), lines = [];
        function newKey(){ var bytes = new Uint8Array(16); crypto.getRandomValues(bytes); return Array.prototype.map.call(bytes, function(b){ return ('0' + b.toString(16)).slice(-2); }).join(''); }
        var key = newKey();
        try { lines = (JSON.parse(sessionStorage.getItem(store) || '[]') || []).filter(function(line){ return meals[line.meal] && meals[line.meal].id === line.id && !meals[line.meal].soldOut; }); } catch (_error) { lines = []; }
        function money(cents){ return new Intl.NumberFormat(locale, { style:'currency', currency:currency }).format(cents / 100); }
        function size(meal, id){ return meal.sizes.find(function(entry){ return entry.id === id; }) || meal.sizes[0]; }
        function options(meal, ids){ var found = []; meal.groups.forEach(function(group){ group.options.forEach(function(option){ if(ids.indexOf(option.id) !== -1) found.push(option); }); }); return found; }
        function extra(option, sizeId){ var own = option.priceBySize[sizeId]; return own === undefined ? option.priceInCents : own; }
        function unit(line){ var meal = meals[line.meal], at = size(meal, line.size); return options(meal, line.options).reduce(function(sum, option){ return sum + extra(option, at.id); }, at.priceInCents); }
        function total(){ return lines.reduce(function(sum, line){ return sum + unit(line) * line.quantity; }, 0); }
        function used(index){ return lines.reduce(function(sum, line){ return sum + (line.meal === index ? line.quantity : 0); }, 0); }
        function say(text, at){ box.textContent = text; box.classList.toggle('is-error', Boolean(text)); if(at){ at.scrollIntoView({ block:'center', behavior:'smooth' }); if(at.focus) at.focus({ preventScroll:true }); } }
        function changed(){ key = newKey(); try { sessionStorage.setItem(store, JSON.stringify(lines)); } catch (_error) {} draw(); }
        function draw(){
          pay.hidden = lines.length === 0; list.textContent = '';
          lines.forEach(function(line, index){
            var meal = meals[line.meal], li = document.createElement('li'), text = document.createElement('span'), more = document.createElement('small'), count = document.createElement('div');
            text.textContent = meal.title; more.textContent = (meal.sizes.length > 1 ? [size(meal, line.size).label] : []).concat(options(meal, line.options).map(function(option){ return option.label; }), money(unit(line) * line.quantity)).join(' · '); text.appendChild(more);
            count.className = 'count';
            [[-1, line.quantity > 1 ? '−' : '✕', (line.quantity > 1 ? 'One less ' : 'Remove ') + meal.title], [0], [1, '+', 'One more ' + meal.title]].forEach(function(part){
              if(part[0] === 0){ var n = document.createElement('span'); n.textContent = line.quantity; count.appendChild(n); return; }
              var button = document.createElement('button'); button.type = 'button'; button.textContent = part[1]; button.setAttribute('aria-label', part[2]);
              button.addEventListener('click', function(){ if(part[0] > 0 && used(line.meal) >= meal.left) return say('Only ' + meal.left + ' left.'); line.quantity += part[0]; if(line.quantity < 1) lines.splice(index, 1); say(''); changed(); });
              count.appendChild(button);
            });
            li.appendChild(text); li.appendChild(count); list.appendChild(li);
          });
          document.getElementById('stl-total').textContent = money(total()); send.textContent = 'Pay ' + money(total());
        }
        document.querySelectorAll('[data-item]').forEach(function(card){
          var index = Number(card.getAttribute('data-item')), meal = meals[index], button = card.querySelector('[data-add]'), form = card.querySelector('form'), note = card.querySelector('.say');
          if(!button) return;
          function tell(text, bad){ note.textContent = text; note.classList.toggle('is-error', Boolean(bad)); }
          function chosen(){ return Array.prototype.slice.call(form.querySelectorAll('fieldset[data-group] input:checked')).map(function(input){ return input.value; }); }
          function sizeId(){ var on = form && form.querySelector('input[name=size]:checked'); return on ? on.value : meal.sizes[0].id; }
          function refresh(){
            var ids = chosen(), on = options(meal, ids);
            meal.groups.forEach(function(group){
              var inputs = Array.prototype.slice.call(form.querySelectorAll('input[name="g-' + group.id + '"]')), count = inputs.filter(function(input){ return input.checked; }).length;
              inputs.forEach(function(input){
                var option = group.options.find(function(entry){ return entry.id === input.value; }), cost = extra(option, sizeId());
                var clash = on.some(function(other){ return other.id !== option.id && (other.notWith.indexOf(option.id) !== -1 || option.notWith.indexOf(other.id) !== -1); });
                input.disabled = !option.available || (!input.checked && (clash || (input.type === 'checkbox' && count >= group.max)));
                input.closest('label').querySelector('b').textContent = cost ? '+' + money(cost) : '';
              });
            });
            button.textContent = 'Add · ' + money(unit({ meal:index, size:sizeId(), options:ids }));
          }
          if(form) form.addEventListener('change', function(){ tell(''); refresh(); });
          button.addEventListener('click', function(){
            if(form && form.hidden){ form.hidden = false; refresh(); form.scrollIntoView({ block:'nearest', behavior:'smooth' }); return; }
            var ids = form ? chosen() : [];
            var short = form && meal.groups.find(function(group){ return form.querySelectorAll('input[name="g-' + group.id + '"]:checked').length < group.min; });
            if(short){ tell(short.min === 1 ? 'Choose your ' + short.name.toLowerCase() + '.' : short.name + ': choose at least ' + short.min + '.', true); return; }
            if(used(index) >= meal.left){ tell('Only ' + meal.left + ' left.', true); return; }
            var line = { meal:index, id:meal.id, size:sizeId(), options:ids, quantity:1 };
            var twin = lines.find(function(entry){ return entry.meal === index && entry.size === line.size && entry.options.slice().sort().join() === ids.slice().sort().join(); });
            if(twin) twin.quantity += 1; else lines.push(line);
            if(form){ form.hidden = true; form.reset(); button.textContent = 'Choose'; }
            tell('Added. ' + used(index) + ' in your order.'); say(''); changed();
          });
        });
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

export async function postStallOrder(request: Request, response: Response): Promise<void> {
  const body = request.body && typeof request.body === "object" && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {};
  const read = (name: string, label: string, max: number): string => {
    const raw = body[name];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) throw new AppError(`${label} is required`, 400);
    if (value.length > max) throw new AppError(`${label} is too long`, 400);
    return value;
  };
  const email = read("email", "Email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError("Enter a valid email", 400);
  const buyer = { signedInUserId: request.user?.id, email, phone: read("phone", "Phone", 40), firstName: read("firstName", "First name", 60), lastName: read("lastName", "Last name", 60), country: "" };
  const { checkoutUrl } = await stallsService.start(String(request.params.id ?? ""), body, buyer);
  response.status(201).json({ checkoutUrl });
}
