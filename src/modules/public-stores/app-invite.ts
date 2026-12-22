/**
 * Home Cook handbook, "App download incentive flow": the invitations a web
 * buyer sees after paying (AD02, AD03, the second-order card) and on tracking.
 * They never block or slow buying, and none shows inside the Eki app.
 */
import { prisma } from "../../lib/prisma";
import { loyaltyService } from "../growth/loyalty.service";
import { appWelcomeService, WELCOME_DAYS } from "../growth/app-welcome.service";
import { APP_PASS_JS, esc, type WebStoreFeatures } from "./page-widgets";
import type { PublicStore } from "./public-stores.types";

export const APP_INVITE_STYLES = `
    .invite-sheet{border:0;border-radius:18px;padding:22px;max-width:360px;width:calc(100% - 32px);color:#111827}
    .invite-sheet::backdrop{background:rgba(17,24,39,.45)}
    .invite-sheet h2{margin:0 0 10px;font-size:18px}
    .invite-sheet ul{list-style:none;padding:0;margin:0 0 14px}
    .invite-sheet li{display:flex;gap:8px;font-size:13px;margin-top:8px}
    .invite-sheet li::before{content:"✓";color:#134f3b;font-weight:700}
    .invite-sheet .primary{display:flex;align-items:center;justify-content:center;min-height:42px;border-radius:12px;background:#134f3b;color:#fff;font-weight:700;text-decoration:none}
    .invite-sheet .secondary{display:flex;align-items:center;justify-content:center;min-height:38px;margin-top:8px;border-radius:12px;border:1px solid #dbe7dd;color:#134f3b;font-weight:600;text-decoration:none;font-size:13px}
    .invite-sheet .quiet{display:block;width:100%;margin-top:8px;border:0;background:none;color:#6b7280;font-size:13px;padding:8px}
    .invite-sheet small{display:block;margin-top:10px;color:#6b7280;font-size:11px;line-height:1.4}
    .invite-actions{display:flex;gap:8px;margin-top:14px}
    .invite-actions .white-btn{margin-top:0}
    .invite-actions .not-now{flex:0 0 auto;min-height:38px;padding:0 14px;border:1px solid rgba(255,255,255,.5);border-radius:10px;background:none;color:#fff;font-weight:600}
`;

const dateText = (date: Date) => date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** The app card under "Track my order" (AD02), its sheet (AD03), or the stronger card for a second web order. */
export async function renderConfirmationInvite(store: PublicStore, orderIds: string[], features: WebStoreFeatures): Promise<string> {
  if (!features.appPrompts || orderIds.length === 0) return "";
  const first = await prisma.order.findUnique({ where: { id: orderIds[0] }, select: { id: true, buyerId: true, createdAt: true } });
  if (!first) return "";
  const webOrders = await prisma.order.count({
    where: { buyerId: first.buyerId, vendorId: store.vendorId, status: { notIn: ["PENDING", "FAILED", "CANCELLED", "REFUNDED"] }, checkout: { metadata: { path: ["source"], equals: "public_store" } } },
  });
  const name = esc(store.storeName);
  const offer = features.welcome ? esc(features.welcome) : null;
  const until = dateText(new Date(first.createdAt.getTime() + WELCOME_DAYS * 86400_000));
  const openInApp = `ekiapp://web-order?t=${encodeURIComponent(appWelcomeService.orderToken(first.id))}`;
  const lead = offer
    ? `Your order is in. Get live updates in the Eki app and ${offer} your next order from ${name}.`
    : "Your order is in. Get live updates in the Eki app.";
  // Raw text: esc() below makes it safe as an attribute, and textContent shows it as plain text.
  const stamps = webOrders >= 2 && (await loyaltyService.isOpen(store.vendorId));
  const twice = webOrders >= 2 ? `You've ordered twice from ${store.storeName}. Save both orders to the app${stamps ? " and keep your loyalty stamps" : ""}.` : "";
  return `<div class="confirm-card" id="eki-invite" hidden data-twice="${esc(twice)}" data-slug="${esc(store.storeSlug)}">
        <h2 id="eki-invite-text">${lead}</h2>
        <div class="invite-actions">
          <button type="button" class="white-btn" id="eki-invite-open">Get the app</button>
          <button type="button" class="not-now" id="eki-invite-close">Not now</button>
        </div>
      </div>
      <dialog class="invite-sheet" id="eki-invite-sheet" aria-labelledby="eki-invite-sheet-title">
        <h2 id="eki-invite-sheet-title">Get more from ${name}</h2>
        <ul>
          ${offer ? `<li>${offer} your next order</li>` : ""}
          <li>Live updates at every step</li>
          <li>First to hear about new cooking days</li>
          <li>Reorder in one tap</li>
        </ul>
        <a class="primary" href="/get-app">Get the Eki app</a>
        <a class="secondary" href="${openInApp}">I have the app: save this order</a>
        <button type="button" class="quiet" id="eki-invite-sheet-close">Not now</button>
        <small>${offer ? `Offer applies to your next order from ${name} in the app, until ${until}. ` : ""}In the app, choose "Ordered on the web?" and use the email from this order.</small>
      </dialog>
      <script>
        (function(){
          ${APP_PASS_JS}
          var card = document.getElementById('eki-invite');
          var sheet = document.getElementById('eki-invite-sheet');
          if(!card || ekiAppPass()) return;
          var quietKey = 'eki_invite_closed';
          var twiceKey = 'eki_invite_twice_' + card.getAttribute('data-slug');
          try {
            var twice = card.getAttribute('data-twice');
            if(twice && !localStorage.getItem(twiceKey)){
              document.getElementById('eki-invite-text').textContent = twice;
              localStorage.setItem(twiceKey, String(Date.now()));
            } else if(Date.now() - Number(localStorage.getItem(quietKey) || 0) < 7 * 86400000) return;
          } catch (_error) {}
          card.hidden = false;
          document.getElementById('eki-invite-close').addEventListener('click', function(){
            card.hidden = true;
            try { localStorage.setItem(quietKey, String(Date.now())); } catch (_error) {}
          });
          document.getElementById('eki-invite-open').addEventListener('click', function(){
            if(sheet.showModal) sheet.showModal(); else location.href = '/get-app';
          });
          document.getElementById('eki-invite-sheet-close').addEventListener('click', function(){ sheet.close(); });
        })();
      </script>`;
}

/** Tracking (W8): once per order, when it is out for delivery or ready to collect. */
export function renderTrackInvite(orderId: string, ready: boolean, features: WebStoreFeatures): string {
  if (!features.appPrompts || !ready) return "";
  const openInApp = `ekiapp://web-order?t=${encodeURIComponent(appWelcomeService.orderToken(orderId))}`;
  return `<div class="confirm-card" id="eki-track-invite" hidden data-order="${esc(orderId)}">
        <h2>Get a notification the moment it arrives.</h2>
        <div class="invite-actions">
          <a class="white-btn" style="display:inline-flex;align-items:center;justify-content:center;text-decoration:none" href="${openInApp}">Open in the Eki app</a>
          <a class="not-now" style="display:inline-flex;align-items:center;text-decoration:none" href="/get-app">Get the app</a>
        </div>
      </div>
      <script>
        (function(){
          ${APP_PASS_JS}
          var box = document.getElementById('eki-track-invite');
          if(!box || ekiAppPass()) return;
          var key = 'eki_track_invite_' + box.getAttribute('data-order');
          try { if(localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch (_error) {}
          box.hidden = false;
        })();
      </script>`;
}
