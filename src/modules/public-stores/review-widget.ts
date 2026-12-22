/** Handbook M07 on the web: a guest reviews a finished order from their private order page. */
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { shareWording } from "../reviews/review-share";
import { esc } from "./page-widgets";
import { scriptJson } from "./public-seo";

const STYLES = `<style>
    .rv{margin:14px 0 18px;padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
    .rv h2{margin:0 0 6px;font-size:16px;font-weight:800;color:#111827}
    .rv p{margin:0 0 10px;font-size:14px;line-height:1.5;color:#374151}
    .rv fieldset{margin:0 0 10px;padding:0;border:0}
    .rv fieldset div{display:flex;gap:2px;flex-direction:row-reverse;justify-content:flex-end}
    .rv legend{padding:0;margin-bottom:2px;font-size:13px;font-weight:600;color:#111827}
    .rv fieldset label{position:relative;width:46px;height:46px;font-size:34px;line-height:46px;text-align:center;color:#cbd5e1;cursor:pointer}
    .rv fieldset input{position:absolute;opacity:0;inset:0;width:100%;height:100%;margin:0;cursor:pointer}
    .rv fieldset label:has(input:checked),.rv fieldset label:has(input:checked) ~ label{color:#d97706}
    .rv fieldset label:has(input:focus-visible){outline:3px solid #f59e0b;border-radius:8px}
    .rv textarea{display:block;width:100%;min-height:96px;margin:4px 0 12px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:8px;background:#fff;font:inherit;font-size:16px;resize:vertical}
    .rv .rv-share{display:flex;gap:10px;align-items:flex-start;margin-bottom:12px;font-size:14px;line-height:1.45;color:#374151}
    .rv .rv-share input{flex-shrink:0;width:22px;height:22px;margin:0;accent-color:#134f3b}
    .rv button{width:100%;min-height:48px;border:1px solid #134f3b;border-radius:10px;background:#134f3b;color:#fff;font:inherit;font-size:15px;font-weight:700;cursor:pointer}
    .rv button:disabled{opacity:.6;cursor:default}
    .rv p.rv-note{margin:12px 0 0;font-weight:600;color:#134f3b}.rv p.rv-note:empty{display:none}.rv p.rv-note.is-error{color:#b42318}
    .rv p.rv-stars{color:#d97706;font-size:20px;letter-spacing:2px}
  </style>`;

export async function renderReviewSection(orderId: string, token: string): Promise<string> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) return "";
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, guestLinkPending: true, buyerId: true, vendorId: true } });
  if (!order?.vendorId || order.guestLinkPending || (order.status !== "DELIVERED" && order.status !== "COMPLETED")) return "";
  const [vendor, review] = await Promise.all([
    prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeName: true } }),
    prisma.review.findFirst({ where: { orderId, buyerId: order.buyerId }, orderBy: { createdAt: "desc" } }),
  ]);
  const store = vendor?.storeName ?? "The seller";
  const share = (on: boolean) => `<label class="rv-share"><input type="checkbox" name="shareOk"${on ? " checked" : ""} /><span>${esc(shareWording(store))}</span></label>`;
  const status = review && { PENDING: "We check every review before it shows.", APPROVED: "It shows on the store page.", HIDDEN: "It isn't showing right now.", REJECTED: "It broke our review rules, so it isn't showing." }[review.status];
  const inner = review
    ? `<h2>Your review</h2><p class="rv-stars" role="img" aria-label="${review.rating} out of 5 stars">${"★".repeat(review.rating)}${"☆".repeat(5 - review.rating)}</p><p>${esc(review.comment ?? "")}</p><p>${status}</p>${review.comment ? share(review.shareOk) : ""}`
    : `<h2>How was it?</h2><p>Tell ${esc(store)} and other buyers what you really thought.</p>
        <form id="rv-form">
          <fieldset><legend>Your rating</legend><div>${[5, 4, 3, 2, 1].map((n) => `<label title="${n} ${n === 1 ? "star" : "stars"}"><input type="radio" name="rating" value="${n}" aria-label="${n} ${n === 1 ? "star" : "stars"}" /><span aria-hidden="true">★</span></label>`).join("")}</div></fieldset>
          <label style="font-size:13px;font-weight:600">Your review<textarea name="comment" maxlength="1000"></textarea></label>
          ${share(false)}
          <button type="submit">Send review</button>
        </form>`;
  return `${STYLES}<section class="rv" id="rv">${inner}<p class="rv-note" id="rv-note" role="status"></p></section>
    <script>
      (function(){
        var root = document.getElementById('rv'), note = document.getElementById('rv-note'), form = document.getElementById('rv-form');
        function say(text, bad){ note.textContent = text; note.className = 'rv-note' + (bad ? ' is-error' : ''); }
        function send(body){
          return fetch('/api/public/orders/' + ${scriptJson(token)} + '/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'That did not work. Please try again.'); return data; }); });
        }
        function failed(error){ say(error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message, true); }
        if(form) form.addEventListener('submit', function(event){
          event.preventDefault();
          var picked = form.querySelector('input[name=rating]:checked'), words = form.elements.comment.value.trim();
          if(!picked) return say('Choose from 1 to 5 stars.', true);
          if(!words) return say('Write a few words first.', true);
          var button = form.querySelector('button'); button.disabled = true; say('One moment...');
          send({ rating: Number(picked.value), comment: words, shareOk: form.elements.shareOk.checked })
            .then(function(){ form.remove(); say('Thank you. We check every review before it shows.'); })
            .catch(function(error){ button.disabled = false; failed(error); });
        });
        else {
          var box = root.querySelector('input[name=shareOk]');
          if(box) box.addEventListener('change', function(){
            var on = box.checked; box.disabled = true;
            send({ reviewId: ${scriptJson(review?.id ?? "")}, shareOk: on })
              .then(function(){ say(on ? 'Saved. Your words can be shared.' : 'Saved. Your words won\\'t be used in new posts.'); })
              .catch(function(error){ box.checked = !on; failed(error); }).then(function(){ box.disabled = false; });
          });
        }
      })();
    </script>`;
}
