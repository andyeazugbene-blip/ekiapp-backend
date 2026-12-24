import { newBuyerOfferService, type PublicOffer } from "../growth/new-buyer-offer.service";
import { launchSettingsService } from "../admin/launch-settings.service";
import { whatsAppOn } from "../growth/whatsapp-allowance";
import { sellerEmailWording, sellerWhatsAppWording } from "../communications/seller-permission.service";
import { appWelcomeService } from "../growth/app-welcome.service";
import type { PublicStore } from "./public-stores.types";

/** Optional parts of the web store. Each has a switch in Admin, Settings, Launch decisions. */
export interface WebStoreFeatures {
  follow: boolean;
  /** Buyers can message the seller from the web. */
  questions: boolean;
  sellerEmail: boolean;
  sellerWhatsApp: boolean;
  appPrompts: boolean;
  /** The seller's app welcome offer, such as "10% off", or null. Only shown with app prompts on. */
  welcome: string | null;
  /** The seller's first-order offer, only while it is really open. */
  newBuyer: PublicOffer | null;
  /** Food can be bought for someone else. */
  gifts: boolean;
}

export async function loadWebStoreFeatures(store: Pick<PublicStore, "isTest" | "vendorId">): Promise<WebStoreFeatures> {
  const [follow, sellerEmail, appPrompts, gifts, questions, whatsApp] = await Promise.all([
    launchSettingsService.isOn("STORE_FOLLOW"),
    launchSettingsService.isOn("SELLER_EMAIL_PERMISSION"),
    launchSettingsService.isOn("WEB_APP_PROMPTS"),
    launchSettingsService.isOn("HOME_COOK"),
    launchSettingsService.isOn("WEB_QUESTIONS"),
    whatsAppOn(),
  ]);
  const welcome = appPrompts && !store.isTest ? await appWelcomeService.offerText(store.vendorId) : null;
  // A web follow needs a real email, and demo stores take no real people.
  const newBuyer = store.isTest ? null : await newBuyerOfferService.publicOffer(store.vendorId);
  return { follow: follow && !store.isTest, questions: questions && !store.isTest, sellerEmail, sellerWhatsApp: whatsApp && !store.isTest, appPrompts, welcome, newBuyer, gifts };
}

const offerDetails = (offer: PublicOffer): string => [offer.minimum ? `On orders of ${offer.minimum} or more.` : "", offer.everything ? "" : `Covers: ${offer.covers}.`, `Until ${offer.until}.`].filter(Boolean).join(" ");

/** Handbook M06 on the store and meal pages. */
export function renderNewBuyerBanner(features: WebStoreFeatures): string {
  const offer = features.newBuyer;
  if (!offer) return "";
  return `<div class="first-offer"><strong>New here? ${esc(offer.headline)}</strong><span>${esc(offerDetails(offer))} Add it at checkout.</span></div>`;
}

/** Handbook M06 at checkout: the buyer proves their email with a code, then the offer comes off. */
export function renderNewBuyerCard(features: WebStoreFeatures): string {
  const offer = features.newBuyer;
  if (!offer) return "";
  return `<div class="form-card first-offer-card" id="new-buyer-card">
              <p class="section-label">First order offer</p>
              <strong>${esc(offer.headline)}</strong>
              <p>${esc(offerDetails(offer))} One per person.</p>
              <div id="new-buyer-ask">
                <label class="follow-code" id="new-buyer-code-row" hidden>6-digit code<input id="new-buyer-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></label>
                <button type="button" id="new-buyer-go">Use this offer</button>
              </div>
              <p class="say" id="new-buyer-say" role="status"></p>
            </div>`;
}

export function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export const WIDGET_STYLES = `<style>
    [hidden]{display:none!important}
    .app-bar{display:flex;align-items:center;gap:10px;padding:8px 12px;background:#e4f2e8;color:#134f3b;font-size:13px;line-height:1.35}
    .app-bar p{margin:0;flex:1;min-width:0;font-weight:600}
    .app-bar a{flex-shrink:0;display:inline-flex;align-items:center;min-height:36px;padding:0 14px;border-radius:8px;background:#134f3b;color:#fff;font-weight:700;text-decoration:none}
    .app-bar button{flex-shrink:0;width:36px;height:36px;border:0;border-radius:8px;background:transparent;color:#134f3b;font-size:18px;cursor:pointer}
    .first-offer{margin:14px 0;padding:14px 16px;border-radius:12px;background:#fff4d6;color:#3d2c00;font-size:14px;line-height:1.45}
    .first-offer strong{display:block;font-size:16px}
    .first-offer-card p{margin:4px 0 10px;font-size:13px;line-height:1.5;color:#374151}
    .first-offer-card label{display:block;margin-bottom:10px;font-size:13px;font-weight:600}
    .first-offer-card input{display:block;width:100%;max-width:220px;min-height:48px;margin-top:4px;padding:0 12px;border:1px solid #cbd8ce;border-radius:8px;font:inherit;font-size:18px;letter-spacing:.12em}
    .first-offer-card button{min-height:46px;padding:0 18px;border:1px solid #134f3b;border-radius:10px;background:#fff;color:#134f3b;font:inherit;font-size:14px;font-weight:700;cursor:pointer}
    .first-offer-card button:disabled{opacity:.6;cursor:default}
    .first-offer-card .say.is-good{color:#134f3b;font-weight:700}
    .follow{margin-top:10px}
    .follow-btn{display:inline-flex;align-items:center;min-height:38px;padding:0 16px;border:1px solid #134f3b;border-radius:999px;background:#fff;color:#134f3b;font:inherit;font-size:13px;font-weight:700;cursor:pointer}
    .follow-btn{text-decoration:none}
    .actions-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}
    .actions-row .follow,.actions-row .store-actions{display:contents}
    .actions-row .follow-form{order:9;flex:1 1 100%;box-sizing:border-box;margin:2px 0 0}
    .share-say:empty{display:none}
    .follow-note a{color:#134f3b;font-weight:700;text-decoration:underline}
    .share-say{font-size:13px}
    .follow-form textarea{display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:8px;font:inherit;font-size:16px}
    .follow-form .ask-small{margin:10px 0 0;font-size:12px}
    .follow-btn.is-following{background:#134f3b;color:#fff;border-color:#fff}
    .follow-form{margin:10px 0 0;max-width:380px;padding:14px;border:1px solid #dbe7dd;border-radius:12px;background:#fff;color:#111827;text-align:left}
    .follow-form p{margin:0 0 10px;font-size:13px;color:#4b5563}
    .follow-form label{display:block;font-size:12px;font-weight:600;margin-bottom:10px}
    .follow-form input{display:block;width:100%;min-height:44px;margin-top:4px;padding:0 12px;border:1px solid #cbd8ce;border-radius:8px;font:inherit;font-size:16px}
    .follow-form button{width:100%;min-height:44px;border:0;border-radius:8px;background:#134f3b;color:#fff;font:inherit;font-size:14px;font-weight:700;cursor:pointer}
    .follow-form button:disabled{opacity:.6;cursor:default}
    .follow-form .follow-note{margin:10px 0 0}
    .follow-form .follow-note:empty{display:none}
    .follow-form .follow-note.is-error{color:#b42318}
    .permission{display:flex;align-items:flex-start;gap:10px;font-size:13px;line-height:1.45;color:#374151;cursor:pointer}
    .permission input{flex-shrink:0;width:20px;height:20px;margin:0;accent-color:#134f3b}
    .app-bar a:focus-visible,.app-bar button:focus-visible,.follow button:focus-visible,.follow input:focus-visible,.permission input:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

/** Handbook AD01: closing the bar keeps it away for a week on that browser. */
const APP_BAR_QUIET_DAYS = 7;

/**
 * Reads the pass the Eki app adds after "#app=" when it opens a store page,
 * keeps it for this tab only, and takes it out of the address bar. An empty
 * string means the page is not open in the app.
 */
export const APP_PASS_JS = `function ekiAppPass(){
        var key = 'eki_app_pass';
        var found = /(^#|&)app=([A-Za-z0-9_.-]{10,400})/.exec(location.hash || '');
        try {
          if(found){
            sessionStorage.setItem(key, found[2]);
            // Keep any anchor the link had, such as #meals, and scroll to it.
            var rest = location.hash.replace(found[0], '').replace(/^#?&?/, '');
            history.replaceState(null, '', location.pathname + location.search + (rest ? '#' + rest : ''));
            var target = rest && document.getElementById(rest);
            if(target) target.scrollIntoView();
          }
          return sessionStorage.getItem(key) || '';
        } catch (_error) { return found ? found[2] : ''; }
      }`;

export function renderAppBar(store: PublicStore, features: WebStoreFeatures): string {
  // With the bar off, still keep the app's pass for checkout.
  if (!features.appPrompts) return `<script>(function(){ ${APP_PASS_JS} ekiAppPass(); })();</script>`;
  return `<div class="app-bar" id="eki-app-bar">
      <p>${features.welcome
        ? `Get ${esc(features.welcome)} your next order from ${esc(store.storeName)} in the Eki app.`
        : `Track orders and reorder from ${esc(store.storeName)} in the Eki app.`}</p>
      <a href="/get-app">Get the app</a>
      <button type="button" id="eki-app-bar-close" aria-label="Close">✕</button>
    </div>
    <script>
      (function(){
        var bar = document.getElementById('eki-app-bar');
        var key = 'eki_app_bar_closed';
        ${APP_PASS_JS}
        // Already in the app: nothing to invite to.
        if(ekiAppPass()) { bar.hidden = true; return; }
        try { if(Date.now() - Number(localStorage.getItem(key) || 0) < ${APP_BAR_QUIET_DAYS} * 86400000) bar.hidden = true; } catch (_error) {}
        document.getElementById('eki-app-bar-close').addEventListener('click', function(){
          bar.hidden = true;
          try { localStorage.setItem(key, String(Date.now())); } catch (_error) {}
        });
      })();
    </script>`;
}

export function renderFollow(store: PublicStore, features: WebStoreFeatures): string {
  if (!features.follow) return "";
  return `<div class="follow" id="eki-follow" data-slug="${esc(store.storeSlug)}">
      <button type="button" class="follow-btn" aria-expanded="false" aria-controls="eki-follow-form">Follow</button>
      <form class="follow-form" id="eki-follow-form" hidden novalidate>
        <p><strong>Follow ${esc(store.storeName)} on Eki for new menus and offers.</strong> We'll email you a code to check it's you.</p>
        <label>Email<input type="email" name="email" autocomplete="email" required /></label>
        <label class="follow-code" hidden>6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></label>
        <button type="submit">Send code</button>
        <p class="follow-note" role="status"></p>
      </form>
    </div>
    <script>
      (function(){
        var box = document.getElementById('eki-follow');
        var slug = box.getAttribute('data-slug');
        var key = 'eki_follow_' + slug;
        var button = box.querySelector('.follow-btn');
        var form = box.querySelector('form');
        var codeRow = box.querySelector('.follow-code');
        var emailInput = form.elements.email;
        var codeInput = form.elements.code;
        var send = form.querySelector('button');
        var note = box.querySelector('.follow-note');
        var waitingForCode = false;
        function saved(){ try { return localStorage.getItem(key); } catch (_error) { return null; } }
        function save(value){ try { if(value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch (_error) {} }
        function say(text, bad){ note.textContent = text; note.classList.toggle('is-error', !!bad); }
        function paint(on){
          button.textContent = on ? 'Following ✓' : 'Follow';
          button.classList.toggle('is-following', on);
          button.setAttribute('aria-label', on ? 'Following. Tap to unfollow' : 'Follow this store');
        }
        function open(show){ form.hidden = !show; button.setAttribute('aria-expanded', String(show)); if(show) emailInput.focus(); }
        function post(path, body){
          return fetch('/api/public/stores/' + path, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){
              if(!response.ok) throw new Error(data.message || data.error || 'Something went wrong. Please try again.');
              return data;
            }); });
        }
        function toEmailStep(){ waitingForCode = false; codeRow.hidden = true; codeInput.value = ''; send.textContent = 'Send code'; }
        button.addEventListener('click', function(){
          var token = saved();
          if(!token) { open(form.hidden); return; }
          button.disabled = true;
          post('follow/remove', { token: token }).then(function(){ save(null); paint(false); }).catch(function(error){ alert(error.message); }).finally(function(){ button.disabled = false; });
        });
        emailInput.addEventListener('input', function(){ if(waitingForCode){ toEmailStep(); say(''); } });
        form.addEventListener('submit', function(event){
          event.preventDefault();
          var email = emailInput.value.trim().toLowerCase();
          var code = codeInput.value.trim();
          if(!/^[^ @]+@[^ @]+[.][^ @]+$/.test(email)) { say('Enter your email address.', true); return; }
          if(waitingForCode && !/^[0-9]{6}$/.test(code)) { say('Enter the 6-digit code from your email.', true); return; }
          send.disabled = true;
          var path = encodeURIComponent(slug) + '/follow/' + (waitingForCode ? 'confirm' : 'request');
          post(path, waitingForCode ? { email: email, code: code } : { email: email }).then(function(data){
            if(!waitingForCode){
              waitingForCode = true; codeRow.hidden = false; send.textContent = 'Follow'; say('We sent a code to ' + email + '.'); codeInput.focus();
              return;
            }
            save(data.followToken); toEmailStep(); say(''); open(false); paint(true); button.focus();
          }).catch(function(error){ say(error.message, true); }).finally(function(){ send.disabled = false; });
        });
        paint(!!saved());
      })();
    </script>`;
}

/** Never ticked for the buyer, and never needed to pay. */
export function renderSellerPermission(store: PublicStore, features: WebStoreFeatures): string {
  if (!features.sellerEmail && !features.sellerWhatsApp) return "";
  const box = (name: string, words: string) => `<label class="permission"><input type="checkbox" name="${name}" value="yes" /><span>${esc(words)}</span></label>`;
  return `<div class="form-card">
              ${features.sellerEmail ? box("sellerEmailOptIn", sellerEmailWording(store.storeName)) : ""}
              ${features.sellerWhatsApp ? box("sellerWhatsAppOptIn", sellerWhatsAppWording(store.storeName)) : ""}
            </div>`;
}

const ALERT_STYLES = `<style>
  .alert-box{margin:16px 0;padding:16px;border:1px solid #E3E6E8;border-radius:16px;background:#fff}
  .alert-box h3{margin:0 0 6px;font-size:17px}
  .alert-box label.permission{display:flex;gap:10px;align-items:flex-start;margin:10px 0;font-size:14px;line-height:1.45}
  .alert-box input[type=email],.alert-box input[inputmode=numeric]{width:100%;box-sizing:border-box;height:46px;border:1px solid #CDD2D6;border-radius:12px;padding:0 12px;font-size:16px;margin:6px 0}
  .alert-box button{width:100%;height:48px;border:0;border-radius:24px;background:#076B51;color:#fff;font-weight:700;font-size:16px;margin-top:6px}
  .alert-box button:disabled{opacity:.6}
  .alert-say{min-height:20px;font-size:14px;color:#076B51;margin:8px 0 0}
  .alert-say.is-error{color:#9B2C2C}
</style>`;

/**
 * Asks for one email only, with an unticked box and an emailed code.
 * It never signs the buyer up for the store's ongoing offers.
 */
export function renderAlertWidget(input: { slug: string; kind: "WAITLIST" | "POLL"; id: string; heading: string; wording: string; button: string; done: string }): string {
  const target = input.kind === "WAITLIST" ? { kind: "WAITLIST", productId: input.id } : { kind: "POLL", pollId: input.id };
  return `${ALERT_STYLES}
    <form class="alert-box" id="eki-alert" data-slug="${esc(input.slug)}" data-target="${esc(JSON.stringify(target))}" novalidate>
      <h3>${esc(input.heading)}</h3>
      <label class="permission"><input type="checkbox" name="ok" /><span>${esc(input.wording)}</span></label>
      <label>Your email<input type="email" name="email" autocomplete="email" maxlength="254" /></label>
      <label class="alert-code" hidden>6-digit code<input inputmode="numeric" name="code" maxlength="6" autocomplete="one-time-code" /></label>
      <button type="submit">${esc(input.button)}</button>
      <p class="alert-say" role="status"></p>
    </form>
    <script>
      (function(){
        var form = document.getElementById('eki-alert');
        var slug = form.getAttribute('data-slug');
        var target = JSON.parse(form.getAttribute('data-target'));
        var say = form.querySelector('.alert-say');
        var codeRow = form.querySelector('.alert-code');
        var button = form.querySelector('button');
        var waiting = false;
        function tell(text, bad){ say.textContent = text; say.classList.toggle('is-error', !!bad); }
        function post(path, body){
          return fetch('/api/public/stores/' + encodeURIComponent(slug) + '/alerts/' + path, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(Object.assign({}, target, body)) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){
              if(!response.ok) throw new Error(data.message || data.error || 'Something went wrong. Please try again.');
              return data;
            }); });
        }
        form.elements.email.addEventListener('input', function(){ if(waiting){ waiting = false; codeRow.hidden = true; button.textContent = ${JSON.stringify(input.button)}; tell(''); } });
        form.addEventListener('submit', function(event){
          event.preventDefault();
          var email = form.elements.email.value.trim().toLowerCase();
          var code = form.elements.code.value.trim();
          if(!form.elements.ok.checked) { tell('Tick the box to choose this email.', true); return; }
          if(!/^[^ @]+@[^ @]+[.][^ @]+$/.test(email)) { tell('Enter your email address.', true); return; }
          if(waiting && !/^[0-9]{6}$/.test(code)) { tell('Enter the 6-digit code from your email.', true); return; }
          button.disabled = true;
          post(waiting ? 'confirm' : 'request', waiting ? { email: email, code: code } : { email: email }).then(function(){
            if(!waiting){ waiting = true; codeRow.hidden = false; button.textContent = 'Confirm'; tell('We sent a code to ' + email + '.'); form.elements.code.focus(); return; }
            form.innerHTML = '<h3>' + ${JSON.stringify(esc(input.done))} + '</h3><p class="alert-say">Just this one email. You can cancel from the email itself.</p>';
          }).catch(function(error){ tell(error.message, true); }).finally(function(){ button.disabled = false; });
        });
      })();
    </script>`;
}

/** GL05: a small "sells with Eki" line on the seller's web pages. It never links to other sellers. */
export async function renderMadeWithEki(store: Pick<PublicStore, "storeName" | "storeSlug" | "isTest">): Promise<string> {
  if (store.isTest || !(await launchSettingsService.isOn("HOME_COOK"))) return "";
  return `<footer style="text-align:center;padding:22px 16px 34px;font-size:14px;color:#5B6268">${esc(store.storeName)} sells with Eki · <a href="/sell/from/${encodeURIComponent(store.storeSlug)}" style="color:#076B51;font-weight:600">Sell your own cooking</a></footer>`;
}
