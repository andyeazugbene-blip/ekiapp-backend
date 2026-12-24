/** Choosing food on a page of its own: sizes, extras and a running order. Shared by market stalls and days two kitchens cook together. */
import type { MealGroup, MealSize } from "../home-cook/meal-options";
import { esc } from "./page-widgets";
import { photoSrc } from "./small-photo";

export const PICKER_STYLES = `<style>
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

export interface PickSource { id: string; title: string; image: string | null; sizes: MealSize[]; groups: MealGroup[]; allergens: string[]; mayContain: string[]; /** Null when there is no limit. */ left: number | null }
export interface PickMeal extends PickSource { soldOut: boolean; from: number; simple: boolean }

export function asPick(meal: PickSource): PickMeal {
  const sizes = meal.sizes.filter((size) => size.available);
  return { ...meal, sizes, soldOut: meal.left === 0 || sizes.length === 0, from: Math.min(...(sizes.length > 0 ? sizes : meal.sizes).map((size) => size.priceInCents)), simple: sizes.length === 1 && meal.groups.length === 0 };
}

export const pickInput = (type: "radio" | "checkbox", name: string, value: string, on: boolean, text: string, small: string, price: string, off = false) => `<label class="pick"><input type="${type}" name="${esc(name)}" value="${esc(value)}"${on ? " checked" : ""}${off ? " disabled" : ""} /><span class="pick-text">${esc(text)}${small ? `<small>${esc(small)}</small>` : ""}</span><b>${esc(price)}</b></label>`;

export const renderPickItem = (meal: PickMeal, index: number, open: boolean, money: (cents: number) => string): string => `<li class="stl-item" data-item="${index}">
    <div class="stl-top">${meal.image ? `<img ${photoSrc(meal.image, "list")} alt="${esc(meal.title)}" loading="lazy" />` : ""}<div>
      <h3>${esc(meal.title)}</h3>
      <p class="price">${meal.sizes.length > 1 ? "From " : ""}${esc(money(meal.from))}</p>
      <p>${meal.allergens.length ? `Contains ${esc(meal.allergens.join(", "))}` : "No listed allergens"}</p>
      ${meal.mayContain.length ? `<p>May contain ${esc(meal.mayContain.join(", "))}</p>` : ""}
      ${meal.soldOut ? `<p class="out">Sold out</p>` : meal.left !== null && meal.left <= 10 ? `<p class="low">${meal.left} left</p>` : ""}
    </div></div>
    ${!open || meal.soldOut ? "" : `${meal.simple ? "" : `<form class="stl-more" hidden novalidate>
      ${meal.sizes.length > 1 ? `<fieldset><legend>Choose your size</legend>${meal.sizes.map((size, at) => pickInput("radio", "size", size.id, at === 0, size.label, "", money(size.priceInCents))).join("")}</fieldset>` : ""}
      ${meal.groups.map((group) => `<fieldset data-group="${esc(group.id)}"><legend>${esc(group.min > 0 ? `Choose your ${group.name.toLowerCase()}` : `Add ${group.name.toLowerCase()}`)}</legend><p class="hint">${group.min === 1 && group.max === 1 ? "Choose one." : group.min > 0 ? `Choose ${group.min}${group.max > group.min ? ` to ${group.max}` : ""}.` : `Optional. Choose up to ${group.max}.`}</p>
        ${group.options.map((option) => pickInput(group.min === 1 && group.max === 1 ? "radio" : "checkbox", `g-${group.id}`, option.id, false, option.label, [option.available ? "" : "Sold out", option.allergens.length ? `Contains ${option.allergens.join(", ")}` : ""].filter(Boolean).join(". "), "", !option.available)).join("")}</fieldset>`).join("")}
    </form>`}
    <div class="stl-add"><button type="button" data-add>${meal.simple ? "Add" : "Choose"}</button></div><p class="say" role="status"></p>`}
  </li>`;

/**
 * The page sets `meals`, `locale`, `currency`, `store` and `weigh` first, and
 * has its own `fees()` and `drawn()`. The order form uses the ids below.
 */
export const PICKER_SCRIPT = `  var pay = document.getElementById('stl-pay'), list = document.getElementById('stl-list'), box = document.getElementById('stl-say'), send = pay.querySelector('.grp-send'), lines = [];
  function newKey(){ var bytes = new Uint8Array(16); crypto.getRandomValues(bytes); return Array.prototype.map.call(bytes, function(b){ return ('0' + b.toString(16)).slice(-2); }).join(''); }
  var key = newKey();
  try { lines = (JSON.parse(sessionStorage.getItem(store) || '[]') || []).filter(function(line){ return meals[line.meal] && meals[line.meal].id === line.id && !meals[line.meal].soldOut; }); } catch (_error) { lines = []; }
  function money(cents){ return new Intl.NumberFormat(locale, { style:'currency', currency:currency }).format(cents / 100); }
  function size(meal, id){ return meal.sizes.find(function(entry){ return entry.id === id; }) || meal.sizes[0]; }
  function options(meal, ids){ var found = []; meal.groups.forEach(function(group){ group.options.forEach(function(option){ if(ids.indexOf(option.id) !== -1) found.push(option); }); }); return found; }
  function extra(option, sizeId){ var own = option.priceBySize[sizeId]; return own === undefined ? option.priceInCents : own; }
  function unit(line){ var meal = meals[line.meal], at = size(meal, line.size); return options(meal, line.options).reduce(function(sum, option){ return sum + extra(option, at.id); }, at.priceInCents); }
  function total(){ return lines.reduce(function(sum, line){ return sum + unit(line) * line.quantity; }, 0); }
  function used(index){ return lines.reduce(function(sum, line){ return sum + (line.meal === index ? line.quantity * weight(line) : 0); }, 0); }
  // A cooking day counts portions, so a big pot takes more room. A stall counts what is on the table.
  function weight(line){ var meal = meals[line.meal]; return weigh ? options(meal, line.options).reduce(function(sum, option){ return sum + option.portions; }, size(meal, line.size).portions) : 1; }
  function room(line){ var left = meals[line.meal].left; return left === null || used(line.meal) + weight(line) <= left; }
  function say(text, at){ box.textContent = text; box.classList.toggle('is-error', Boolean(text)); if(at){ at.scrollIntoView({ block:'center', behavior:'smooth' }); if(at.focus) at.focus({ preventScroll:true }); } }
  function changed(){ key = newKey(); try { sessionStorage.setItem(store, JSON.stringify(lines)); } catch (_error) {} draw(); }
  function draw(){
    pay.hidden = lines.length === 0; list.textContent = '';
    lines.forEach(function(line, index){
      var meal = meals[line.meal], li = document.createElement('li'), text = document.createElement('span'), more = document.createElement('small'), count = document.createElement('div');
      text.textContent = meal.title; more.textContent = (meal.sizes.length > 1 ? [size(meal, line.size).label] : []).concat(options(meal, line.options).map(function(option){ return option.label; }), meal.by ? ['Made by ' + meal.by] : [], money(unit(line) * line.quantity)).join(' · '); text.appendChild(more);
      count.className = 'count';
      [[-1, line.quantity > 1 ? '−' : '✕', (line.quantity > 1 ? 'One less ' : 'Remove ') + meal.title], [0], [1, '+', 'One more ' + meal.title]].forEach(function(part){
        if(part[0] === 0){ var n = document.createElement('span'); n.textContent = line.quantity; count.appendChild(n); return; }
        var button = document.createElement('button'); button.type = 'button'; button.textContent = part[1]; button.setAttribute('aria-label', part[2]);
        button.addEventListener('click', function(){ if(part[0] > 0 && !room(line)) return say('Only ' + meal.left + ' left.'); line.quantity += part[0]; if(line.quantity < 1) lines.splice(index, 1); say(''); changed(); });
        count.appendChild(button);
      });
      li.appendChild(text); li.appendChild(count); list.appendChild(li);
    });
    document.getElementById('stl-total').textContent = money(total() + fees()); send.textContent = 'Pay ' + money(total() + fees()); drawn();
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
      var line = { meal:index, id:meal.id, size:sizeId(), options:ids, quantity:1 };
      if(!room(line)){ tell('Only ' + meal.left + ' left.', true); return; }
      var twin = lines.find(function(entry){ return entry.meal === index && entry.size === line.size && entry.options.slice().sort().join() === ids.slice().sort().join(); });
      if(twin) twin.quantity += 1; else lines.push(line);
      if(form){ form.hidden = true; form.reset(); button.textContent = 'Choose'; }
      tell('Added. ' + lines.reduce(function(sum, entry){ return sum + (entry.meal === index ? entry.quantity : 0); }, 0) + ' in your order.'); say(''); changed();
    });
  });`;

/** What the script needs to know about each dish. */
export const pickData = (meal: PickMeal) => ({ id: meal.id, title: meal.title, sizes: meal.sizes, groups: meal.groups, left: meal.left, soldOut: meal.soldOut, simple: meal.simple });
