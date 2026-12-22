/** The gift card field every web payment form shares (handbook 5a). */
import type { Request, Response } from "express";

import { AppError } from "../../shared/errors/app-error";
import { checkGiftCard, giftCardsAtCheckoutOn } from "../gift-cards/gift-card-payment";
import { scriptJson } from "./public-seo";

const STYLES = `<style>
    .gc{margin:16px 0;padding:14px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
    .gc[hidden]{display:none}
    .gc summary{min-height:28px;font-size:15px;font-weight:700;color:#134f3b;cursor:pointer}
    .gc .gc-row{display:flex;gap:8px;align-items:flex-end;margin-top:10px}
    .gc .gc-row label{flex:1;min-width:0;margin:0;font-size:13px;font-weight:600}
    .gc .gc-row input{display:block;width:100%;min-height:48px;margin-top:4px;padding:0 12px;border:1px solid #cbd8ce;border-radius:8px;font:inherit;font-size:16px;text-transform:uppercase}
    .gc .gc-row button{width:auto;min-height:48px;margin:0;padding:0 18px;border:0;border-radius:8px;background:#e4f2e8;color:#134f3b;font:inherit;font-size:15px;font-weight:700;cursor:pointer}
    .gc .gc-say{margin:8px 0 0;font-size:14px;line-height:1.45;color:#134f3b}
    .gc .gc-say.is-error{color:#b42318}
    .gc .gc-say:empty{display:none}
    .gc input:focus-visible,.gc button:focus-visible,.gc summary:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

/** Empty while gift cards are switched off. The form reads the code from the input named giftCardCode. */
export async function giftCardBox(currency: string): Promise<string> {
  if (!(await giftCardsAtCheckoutOn())) return "";
  return `${STYLES}<details class="gc" id="gift-card-box">
      <summary>Use a gift card</summary>
      <div class="gc-row"><label>Gift card code<input name="giftCardCode" id="gift-card-code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="24" /></label><button type="button" id="gift-card-check">Check</button></div>
      <p class="gc-say" id="gift-card-say" role="status"></p>
    </details>
    <script>(function(){
      var input = document.getElementById('gift-card-code'), button = document.getElementById('gift-card-check'), box = document.getElementById('gift-card-say');
      function say(text, bad){ box.textContent = text; box.classList.toggle('is-error', Boolean(bad)); }
      function check(){
        if(!input.value.trim()) return say('Type the code from your gift card.', true);
        button.disabled = true; say('Checking...');
        fetch('/api/public/gift-cards/check', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ code:input.value, currency:${scriptJson(currency)} }) })
          .then(function(r){ return r.json().catch(function(){ return {}; }).then(function(d){ if(!r.ok) throw new Error(d.message || d.error || 'We could not check this card. Please try again.'); return d; }); })
          .then(function(d){ say(new Intl.NumberFormat(undefined, { style:'currency', currency:${scriptJson(currency.toUpperCase())} }).format(d.balanceInCents / 100) + ' is on this card. We take it off when you pay. If it covers everything, you won\\'t need your bank card.'); })
          .catch(function(e){ say(e.message === 'Failed to fetch' ? 'No connection. Please try again.' : e.message, true); })
          .then(function(){ button.disabled = false; });
      }
      button.addEventListener('click', check);
      input.addEventListener('input', function(){ say(''); });
      input.addEventListener('keydown', function(event){ if(event.key === 'Enter'){ event.preventDefault(); check(); } });
    })();</script>`;
}

/** The code a form sent, or nothing. Wrong codes are refused when the order is placed. */
export function readGiftCardCode(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  if (raw.length > 40) throw new AppError("We don't recognise that gift card code. Check it and try again.", 404, undefined, "GIFT_CARD_NOT_FOUND");
  return raw.trim();
}

export async function postGiftCardCheck(request: Request, response: Response): Promise<void> {
  const body = (request.body ?? {}) as { code?: unknown; currency?: unknown };
  const currency = typeof body.currency === "string" ? body.currency.trim().toLowerCase() : "";
  if (!/^[a-z]{3}$/.test(currency)) throw new AppError("Currency is required", 400);
  response.setHeader("Cache-Control", "no-store");
  response.status(200).json(await checkGiftCard(readGiftCardCode(body.code), currency));
}
