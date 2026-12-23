import type { OpenDateChange } from "../home-cook/kitchen-changes.service";
import type { BuyerHandover } from "../home-cook/meal-handover";
import { esc } from "./page-widgets";
import { scriptJson } from "./public-seo";

export const ORDER_ACTION_STYLES = `<style>
    .oa{margin-top:14px;padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
    .oa h2{margin:0 0 6px;font-size:16px;font-weight:800;color:#111827}
    .oa p{margin:0 0 12px;font-size:14px;line-height:1.5;color:#374151;white-space:pre-line}
    .oa-code{display:block;margin:4px 0 8px;font-size:40px;font-weight:800;letter-spacing:.24em;color:#134f3b;font-variant-numeric:tabular-nums}
    .oa-row{display:flex;flex-wrap:wrap;gap:10px}
    .oa button{flex:1 1 180px;min-height:48px;padding:0 16px;border:1px solid #134f3b;border-radius:10px;background:#134f3b;color:#fff;font:inherit;font-size:15px;font-weight:700;cursor:pointer}
    .oa button.second{background:#fff;color:#134f3b}
    .oa-way{display:inline-flex;align-items:center;min-height:44px;margin-top:8px;font-size:15px;font-weight:700;color:#134f3b}
    .oa button:disabled{opacity:.6;cursor:default}
    .oa label{display:block;margin-bottom:12px;font-size:13px;font-weight:600;color:#111827}
    .oa select,.oa textarea{display:block;width:100%;min-height:48px;margin-top:4px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:8px;background:#fff;font:inherit;font-size:16px}
    .oa textarea{min-height:96px;resize:vertical}
    .oa-note{margin:12px 0 0;font-size:14px;color:#374151;overflow-wrap:anywhere}
    .oa-note:empty{display:none}
    .oa-note.is-error{color:#b42318}
    .oa details summary{min-height:44px;display:flex;align-items:center;cursor:pointer;font-size:14px;font-weight:700;color:#134f3b}
    .oa button:focus-visible,.oa select:focus-visible,.oa textarea:focus-visible,.oa summary:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

const when = (date: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-GB", { weekday: "long", hour: "2-digit", minute: "2-digit", timeZone, timeZoneName: "short" }).format(date);

/** K03. Opens the buyer's own map app; the kitchen's address goes nowhere until they tap. */
export const directionsUrl = (address: string): string => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`;
export const directionsLink = (handover: BuyerHandover): string =>
  handover.kind === "COLLECTION" && handover.address && !handover.done ? `<a class="oa-way" href="${esc(directionsUrl(handover.address))}" target="_blank" rel="noopener noreferrer">Get directions</a>` : "";

/** What the buyer can do about a food order, on their private tracking page. */
export function renderOrderActions(handover: BuyerHandover | null, change: OpenDateChange | null, items: { id: string; name: string }[], token: string): string {
  if (!handover) return "";
  const parts: string[] = [];
  if (change) {
    parts.push(`<section class="oa" style="border-color:#f59e0b">
        <h2>The cook needs to change your date</h2>
        <p>New date: <strong>${esc(change.newWhen)}</strong></p>
        ${change.message ? `<p>From the cook: ${esc(change.message)}</p>` : ""}
        <p>If you don't answer by ${esc(when(change.answerBy, change.timeZone))}, you get all your money back.</p>
        <div class="oa-row">
          <button type="button" data-action="ACCEPT_DATE">Yes, new date is fine</button>
          <button type="button" class="second" data-action="REFUND_ME" data-ask="Cancel this order and get all your money back?">No, refund me</button>
        </div>
      </section>`);
  }
  if (handover.missedAt && !handover.done) {
    parts.push(`<section class="oa"><h2>The cook didn't see you</h2><p>Your food was ready and the collection time has ended. Message the cook to arrange another time. If this is wrong, tell us below.</p></section>`);
  }
  if (handover.kind === "COURIER" && !handover.done && (handover.parcel || handover.canReceive)) {
    const { parcel } = handover;
    parts.push(`<section class="oa">
        <h2>${parcel?.outcome === "SEND_AGAIN" ? "A new parcel is coming" : parcel?.outcome === "WAIT" ? "Your parcel is late" : "Your parcel"}</h2>
        ${parcel?.outcome === "SEND_AGAIN" ? `<p>Something went wrong with the first one. The kitchen is sending another, and you don't pay anything more.</p>` : `<p>${esc(handover.when)}.${parcel ? `\n${esc(parcel.carrier)}${parcel.tracking ? `, tracking number <strong>${esc(parcel.tracking)}</strong>` : ""}` : ""}</p>`}
        <p>Put it in the fridge or freezer as soon as it comes. If it's warm or damaged, don't eat it. Tell us below.</p>
        ${handover.canReceive ? `<div class="oa-row"><button type="button" data-action="RECEIVED" data-ask="Only say yes once you have your food. The cook is paid straight away.">I've got my food</button></div>` : ""}
      </section>`);
  }
  if (handover.code) {
    parts.push(`<section class="oa">
        <h2>Your ${handover.kind === "COLLECTION" ? "collection" : "delivery"} code</h2>
        <strong class="oa-code">${esc(handover.code)}</strong>
        <p>Show this when you get your food, not before. It tells us you have it, so the cook can be paid.</p>
        ${handover.canArrive || handover.canReceive ? `<div class="oa-row">
          ${handover.canArrive ? `<button type="button" data-action="ARRIVED">I'm outside now</button>` : ""}
          ${handover.canReceive ? `<button type="button" class="second" data-action="RECEIVED" data-ask="Only say yes once you have your food. The cook is paid straight away.">I've got my food</button>` : ""}
        </div>` : ""}
        ${directionsLink(handover)}
      </section>`);
  }
  if (handover.code || handover.done || handover.parcel) {
    parts.push(`<section class="oa"><details>
        <summary>Something is wrong</summary>
        <form id="oa-problem">
          <label>What happened?<select name="about">
            <option value="NOT_RECEIVED">I didn't get my food</option>
            <option value="WRONG_ITEM">Something was wrong or missing</option>
            <option value="ILLNESS">It made someone ill</option>
            <option value="ALLERGY">An allergen wasn't listed</option>
            <option value="FOREIGN_OBJECT">I found something in the food</option>
            <option value="UNDERCOOKED">It wasn't cooked or kept cold properly</option>
          </select></label>
          ${items.length > 1 ? `<label>Which meal?<select name="mealId"><option value="">All of it</option>${items.map((item) => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join("")}</select></label>` : ""}
          <label>Tell us more<textarea name="description" maxlength="2000" required></textarea></label>
          <div class="oa-row"><button type="submit">Send to Eki</button></div>
          <p style="margin:12px 0 0;font-size:13px">If someone is seriously ill, call your local emergency number first.</p>
        </form>
      </details></section>`);
  }
  if (parts.length === 0) return "";
  return `<div id="oa">${parts.join("")}<p class="oa-note" id="oa-note" role="status"></p></div>
    <script>
      (function(){
        var root = document.getElementById('oa');
        var note = document.getElementById('oa-note');
        var done = { ARRIVED: 'We told the cook you are outside.', RECEIVED: 'Enjoy your meal.', ACCEPT_DATE: 'New date saved.', REFUND_ME: 'Your refund is on its way.', PROBLEM: 'We have your report. We will be in touch.' };
        function lock(on){ root.querySelectorAll('button').forEach(function(item){ item.disabled = on; }); }
        function say(text, bad){ note.textContent = text; note.className = 'oa-note' + (bad ? ' is-error' : ''); note.scrollIntoView({ block: 'nearest' }); }
        function send(body){
          lock(true);
          say('One moment...');
          fetch('/api/public/orders/' + ${scriptJson(token)} + '/actions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'That did not work. Please try again.'); }); })
            .then(function(){
              say(done[body.action]);
              if(body.action === 'ARRIVED') lock(false); else setTimeout(function(){ location.reload(); }, 1600);
            })
            .catch(function(error){ lock(false); say(error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message, true); });
        }
        root.addEventListener('click', function(event){
          var button = event.target.closest('button[data-action]');
          if(!button || (button.dataset.ask && !window.confirm(button.dataset.ask))) return;
          send({ action: button.dataset.action });
        });
        var form = document.getElementById('oa-problem');
        if(form) form.addEventListener('submit', function(event){
          event.preventDefault();
          var about = form.elements.about.value;
          var safety = about !== 'NOT_RECEIVED' && about !== 'WRONG_ITEM';
          var text = form.elements.description.value.trim();
          if(text.length < 5) return say('Tell us a little more about what happened.', true);
          send({ action: 'PROBLEM', problem: { about: safety ? 'FOOD_SAFETY' : about, kind: safety ? about : undefined, mealId: form.elements.mealId ? form.elements.mealId.value : undefined, description: text } });
        });
      })();
    </script>`;
}
