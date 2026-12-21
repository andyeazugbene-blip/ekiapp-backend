/**
 * Home Cook handbook 9b loop 7 (GL14): "What does your pot really make?"
 *
 * Everything runs in the visitor's browser: the numbers are never sent or
 * stored. The formula is the 10a calculator's (app/utils/profitCalculator.ts);
 * a test runs both on the same inputs. The sign-up link goes through
 * /sell/start, which records where the visitor came from.
 */
import type { Request, Response } from "express";

import { launchSettingsService } from "../admin/launch-settings.service";
import { EVENT_NAMES, eventsService } from "../events/events.service";
import { baseStyles, renderTopbar } from "../public-stores/public-stores.page";

/** Kept as plain JavaScript so the page and the test use the very same text. */
export const ESTIMATE_JS = `function estimateProfit(input) {
  var fixed = Math.max(0, Math.round(input.fixedCosts));
  var variable = Math.max(0, Math.round(input.perPortionCost));
  var portions = Math.max(0, Math.floor(input.portions));
  var price = Math.max(0, Math.round(input.pricePerPortion));
  var totalCosts = fixed + variable * portions;
  var revenue = price * portions;
  var margin = price - variable;
  var breakEven = margin > 0 ? Math.max(fixed === 0 ? 0 : 1, Math.ceil(fixed / margin)) : null;
  return {
    totalCosts: totalCosts,
    revenue: revenue,
    costPerPortion: portions > 0 ? Math.round(totalCosts / portions) : null,
    surplus: revenue - totalCosts,
    breakEven: breakEven,
    shortOfBreakEven: breakEven === null || breakEven > portions
  };
}`;

const SOURCES = new Set(["profit-calculator", "store-footer", "wrapped", "card"]);

const STYLES = `<style>
  .calc{max-width:560px;margin:0 auto;padding:18px 16px 48px}
  .calc h1{font-size:28px;line-height:1.2;margin:6px 0 8px}
  .calc p.lead{color:#5B6268;margin:0 0 18px;line-height:1.5}
  .calc label{display:block;font-weight:700;margin:14px 0 6px}
  .calc .hint{font-weight:400;color:#5B6268;font-size:14px}
  .calc input{width:100%;box-sizing:border-box;height:50px;border:1px solid #CDD2D6;border-radius:12px;padding:0 14px;font-size:17px}
  .calc input[aria-invalid=true]{border-color:#B3261E}
  .calc button,.calc a.btn{display:flex;align-items:center;justify-content:center;width:100%;height:52px;border-radius:26px;border:0;background:#076B51;color:#fff;font-weight:700;font-size:16px;margin:10px 0;text-decoration:none}
  .calc .line{background:#fff;color:#076B51;border:1px solid #076B51}
  .calc .result{background:#F2F7F5;border-radius:18px;padding:18px;margin:18px 0}
  .calc .row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #E1E6E3}
  .calc .row:last-child{border-bottom:0}
  .calc .big{font-size:22px;font-weight:800}
  .calc .note{color:#5B6268;font-size:14px;line-height:1.5}
  .calc .error{color:#B3261E;font-size:14px;margin-top:4px}
</style>`;

export function renderProfitCalculatorPage(): string {
  const field = (id: string, label: string, hint: string, mode: "decimal" | "numeric") =>
    `<label for="${id}">${label} <span class="hint">${hint}</span></label><input id="${id}" inputmode="${mode}" autocomplete="off" aria-describedby="${id}-error" /><div class="error" id="${id}-error" role="alert"></div>`;
  return `${baseStyles("What does your pot really make? | Eki", "A free calculator for home cooks: what a pot or cooking day makes after ingredients and packaging.", STYLES)}
  <div class="shell">
    ${renderTopbar(`<a class="top-btn" href="/sell">Sell on Eki</a>`)}
    <main class="calc">
      <h1>What does your pot really make?</h1>
      <p class="lead">Add what you spend and what you charge. Your numbers stay on this device; nothing is sent or saved.</p>
      <form id="calc" novalidate>
        ${field("ingredients", "Ingredients", "for the whole pot", "decimal")}
        ${field("packaging", "Packaging", "for the whole pot", "decimal")}
        ${field("other", "Other costs", "gas, transport, anything else", "decimal")}
        ${field("portions", "Portions", "how many you'll sell", "numeric")}
        ${field("price", "Price per portion", "", "decimal")}
        <button type="submit">See my result</button>
      </form>
      <section id="result" class="result" hidden aria-live="polite"></section>
      <div id="after" hidden>
        <button type="button" class="line" id="share">Share result</button>
        <a class="btn" href="/sell/start?src=profit-calculator">Run your cooking days on Eki</a>
        <p class="note" id="say" role="status"></p>
      </div>
      <p class="note">This is an estimate before tax and before any costs you didn't enter. It isn't a promise of income.</p>
    </main>
  </div>
  <script>
    (function(){
      ${ESTIMATE_JS}
      function money(text){ var clean = String(text || '').trim().replace(',', '.'); if(!clean) return 0; if(!/^\\d{1,7}(\\.\\d{1,2})?$/.test(clean)) return null; return Math.round(Number(clean) * 100); }
      function show(minor){ var sign = minor < 0 ? '-' : ''; return sign + (Math.abs(minor) / 100).toFixed(2); }
      var form = document.getElementById('calc'), out = document.getElementById('result'), after = document.getElementById('after'), say = document.getElementById('say');
      var last = '';
      function read(id, whole){
        var input = document.getElementById(id), error = document.getElementById(id + '-error');
        var value = whole ? (/^\\d{1,5}$/.test(input.value.trim()) ? Number(input.value.trim()) : null) : money(input.value);
        var bad = value === null || (whole && value < 1);
        input.setAttribute('aria-invalid', bad ? 'true' : 'false');
        error.textContent = bad ? (whole ? 'Enter a whole number, 1 or more.' : 'Enter an amount like 12.50.') : '';
        return bad ? null : value;
      }
      function row(label, value, big){ var d = document.createElement('div'); d.className = 'row'; var a = document.createElement('span'); a.textContent = label; var b = document.createElement('span'); b.textContent = value; if(big) b.className = 'big'; d.appendChild(a); d.appendChild(b); return d; }
      form.addEventListener('submit', function(event){
        event.preventDefault();
        var ingredients = read('ingredients'), packaging = read('packaging'), other = read('other'), portions = read('portions', true), price = read('price');
        if([ingredients, packaging, other, portions, price].some(function(v){ return v === null; })) { out.hidden = true; after.hidden = true; return; }
        var r = estimateProfit({ fixedCosts: ingredients + packaging + other, perPortionCost: 0, portions: portions, pricePerPortion: price });
        out.replaceChildren();
        var title = document.createElement('strong'); title.textContent = 'Your estimate'; out.appendChild(title);
        out.appendChild(row('Takings', show(r.revenue)));
        out.appendChild(row('Costs', show(r.totalCosts)));
        out.appendChild(row('Cost per portion', r.costPerPortion === null ? '-' : show(r.costPerPortion)));
        out.appendChild(row(r.surplus >= 0 ? 'Left over' : 'Short by', show(Math.abs(r.surplus)), true));
        var p = document.createElement('p'); p.className = 'note';
        p.textContent = r.breakEven === null ? 'At this price no number of portions covers the costs.' : r.shortOfBreakEven ? 'You need to sell ' + r.breakEven + ' portions to cover the costs.' : 'Costs are covered from portion ' + Math.max(r.breakEven, 1) + '.';
        out.appendChild(p);
        out.hidden = false; after.hidden = false; say.textContent = '';
        last = 'My pot: ' + portions + ' portions, about ' + show(r.surplus) + ' left over before tax. Work out yours: ' + location.origin + '/sell/profit-calculator';
      });
      document.getElementById('share').addEventListener('click', function(){
        if(navigator.share) { navigator.share({ text: last }).catch(function(){}); return; }
        (navigator.clipboard ? navigator.clipboard.writeText(last) : Promise.reject()).then(function(){ say.textContent = 'Copied.'; }).catch(function(){ say.textContent = last; });
      });
    })();
  </script>
</body>
</html>`;
}

export async function getProfitCalculatorPage(_request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  if (!(await launchSettingsService.isOn("HOME_COOK"))) {
    response.setHeader("Cache-Control", "no-store");
    response.redirect(302, "/sell");
    return;
  }
  response.setHeader("Cache-Control", "public, max-age=300, s-maxage=900");
  response.status(200).send(renderProfitCalculatorPage());
}

/** Counts which growth link brought a cook to sign up, then opens the sell page. No personal data. */
export async function getSellStart(request: Request, response: Response): Promise<void> {
  const source = typeof request.query.src === "string" && SOURCES.has(request.query.src) ? request.query.src : "other";
  eventsService.emit({ name: EVENT_NAMES.invitation_opened, actorType: "guest", entityType: "GrowthLink", entityId: source, source: "web", payload: { source } });
  response.setHeader("Cache-Control", "no-store");
  response.redirect(302, "/sell");
}
