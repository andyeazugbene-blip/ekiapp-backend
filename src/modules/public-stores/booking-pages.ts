import { orderTrackPath } from "./order-track-link";
import { renderReviewSection } from "./review-widget";
import { DIETARY_WORDS } from "../home-cook/dietary";
import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { assertNoBreak } from "../vendors/store-break";
import { AppError } from "../../shared/errors/app-error";
import { otpService } from "../auth/otp.service";
import { bookingsService, readBookingToken } from "../home-cook/bookings.service";
import { chefService } from "../home-cook/chef.service";
import { experiencesService, readInviteToken } from "../home-cook/experiences.service";
import { blockersFor } from "../home-cook/home-cook-eligibility";
import { loadKitchen } from "../home-cook/home-cook-setup.service";
import { dateToDay } from "../home-cook/kitchen-calendar";
import { ticketSquareText } from "../home-cook/ticket-code";
import { createGuestAccount } from "./guest-account";
import { shareOf } from "./share-results";
import { giftCardBox, readGiftCardCode } from "./gift-card-box";
import { qrPath } from "./qr-code";
import { TERMS_LINKS } from "./menu-widgets";
import { readOrderTrackToken } from "./order-track-link";
import { calendarFile, eventUrl, renderHost, renderMoreEvents, renderShareEvent, type EventCard } from "./event-extras";
import { photoSrc } from "./small-photo";
import { esc, loadWebStoreFeatures, WIDGET_STYLES, type WebStoreFeatures } from "./page-widgets";
import { NO_INDEX, productHead, scriptJson } from "./public-seo";
import { publicStoresService } from "./public-stores.service";
import type { PublicStore } from "./public-stores.types";
import { renderReviewList } from "./review-list";
import { baseStyles, formatMoney, renderTopbar } from "./public-stores.page";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const money = (cents: number, currency: string) => esc(formatMoney(cents / 100, currency));
const body = (request: Request): Record<string, unknown> => (request.body && typeof request.body === "object" && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {});
const text = (value: unknown, label: string, max: number, required = true): string => {
  const raw = typeof value === "string" ? value.trim() : "";
  if (required && !raw) throw new AppError(`${label} is required`, 400);
  if (raw.length > max) throw new AppError(`${label} is too long`, 400);
  return raw;
};
const emailOf = (value: unknown): string => {
  const email = text(value, "Email", 254).toLowerCase();
  if (!EMAIL.test(email)) throw new AppError("Enter a valid email", 400);
  return email;
};
const words = (list: string[]) => list.map((entry) => DIETARY_WORDS[entry] ?? entry.charAt(0) + entry.slice(1).toLowerCase().replace(/_/g, " ")).join(", ");
const hours = (minutes: number) => (minutes % 60 === 0 ? `${minutes / 60} ${minutes === 60 ? "hour" : "hours"}` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`);

const STYLES = `<style>
  .bk{max-width:560px;margin:0 auto;padding:20px 16px 48px}
  .bk h1{margin:0 0 4px;font-size:26px;letter-spacing:-.02em}
  .bk h2{margin:0 0 10px;font-size:18px}
  .bk-sub{margin:0 0 18px;font-size:15px;color:#4b5563}
  .bk-box{margin-bottom:16px;padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
  .bk-line{display:flex;justify-content:space-between;gap:16px;padding:8px 0;font-size:15px}
  .bk-line+.bk-line{border-top:1px solid #ecf1ed}
  .bk-line small,.bk-line b{overflow-wrap:anywhere}
  .bk-line small{display:block;font-size:13px;color:#6b7280}
  .bk-line strong{max-width:72%;text-align:right;overflow-wrap:break-word}
  .bk-total{font-size:18px;font-weight:800}
  .bk-chip{display:inline-block;padding:4px 10px;border-radius:999px;background:#e8f3ec;color:#134f3b;font-size:13px;font-weight:700}
  .bk-chip.warn{background:#fff4e5;color:#8a4b00}.bk-chip.off{background:#f3f4f6;color:#4b5563}
  .bk-muted{font-size:14px;color:#4b5563;margin:6px 0 0}
  .bk form label,.bk-dialog label{display:block;margin-bottom:12px;font-size:13px;font-weight:600}
  .bk input,.bk select,.bk textarea,.bk-dialog input,.bk-dialog select,.bk-dialog textarea{display:block;width:100%;min-height:48px;margin-top:4px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:8px;font:inherit;font-size:16px;background:#fff}
  .bk textarea,.bk-dialog textarea{min-height:88px;resize:vertical}
  .bk-two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .bk-tips{border:0;margin:0 0 12px;padding:0;display:flex;flex-wrap:wrap;gap:8px}.bk-tips legend{padding:0;margin-bottom:8px;font-weight:600}
  .bk-tips label{margin:0;position:relative;cursor:pointer}.bk-tips input{position:absolute;opacity:0;width:100%;height:100%;min-height:0;margin:0;cursor:pointer}
  .bk-tips span{display:flex;align-items:center;min-height:44px;padding:0 16px;border:1px solid #cbd8ce;border-radius:10px;font-weight:600}
  .bk-tips input:checked+span{background:#134f3b;border-color:#134f3b;color:#fff}.bk-tips input:focus-visible+span{outline:3px solid #7fb89a;outline-offset:2px}
  #tip-other[hidden]{display:none}
  .bk-btn{display:block;width:100%;min-height:52px;border:0;border-radius:10px;background:#134f3b;color:#fff;font:inherit;font-size:16px;font-weight:700;cursor:pointer;text-align:center;text-decoration:none;line-height:52px}
  .bk-btn.ghost{background:#fff;color:#134f3b;border:1px solid #134f3b}
  .bk-btn.danger{background:#fff;color:#b42318;border:1px solid #f1b8b2}
  .bk-btn+.bk-btn{margin-top:10px}
  .bk-btn:disabled{opacity:.6;cursor:default}
  .bk-note{margin:12px 0 0;font-size:14px;color:#b42318}.bk-note:empty{display:none}
  .bk-ok{margin:12px 0 0;font-size:14px;color:#134f3b}.bk-ok:empty{display:none}
  .bk-small{margin:12px 0 0;font-size:13px;color:#6b7280;text-align:center}
  .bk-msg{padding:10px 12px;border-radius:10px;margin-bottom:8px;font-size:15px;white-space:pre-wrap;max-width:85%}
  .bk-msg.me{background:#e8f3ec;margin-left:auto}.bk-msg.them{background:#f3f4f6}.bk-msg.eki{background:#fff4e5;max-width:100%}
  .bk-msg small{display:block;font-size:12px;color:#6b7280;margin-top:4px}
  .bk-square{display:block;width:100%;max-width:220px;height:auto;margin:12px auto;background:#fff;border-radius:10px}
  .bk-code{font-family:ui-monospace,Menlo,monospace;font-size:28px;font-weight:800;letter-spacing:.18em;padding:12px;border:2px dashed #134f3b;border-radius:10px;text-align:center;margin:8px 0}
  .bk input:focus-visible,.bk button:focus-visible,.bk a:focus-visible,.bk-dialog *:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  .svc{margin:28px 0}.svc h2{font-size:22px;margin:0 0 6px}.svc>p{margin:0 0 16px;color:#4b5563}
  .svc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px;list-style:none;padding:0;margin:0}
  .svc-card{display:flex;flex-direction:column;gap:6px;padding:16px;border:1px solid #dbe7dd;border-radius:14px;background:#fff}
  .svc-card img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:10px}
  .svc-card h3{margin:4px 0 0;font-size:17px}.svc-card p{margin:0;font-size:14px;color:#4b5563}
  .svc-card .bk-btn{margin-top:auto;min-height:46px;line-height:46px;font-size:15px}
  .svc-price{font-weight:800;color:#111827!important;font-size:15px!important}
  .bk-dialog{width:min(520px,calc(100vw - 24px));max-height:calc(100vh - 24px);border:0;border-radius:16px;padding:20px;box-sizing:border-box}
  .bk-dialog::backdrop{background:rgba(17,24,39,.45)}
  .bk-dialog h2{margin:0 0 4px;font-size:20px}
  .bk-x{float:right;border:0;background:none;font-size:26px;line-height:1;cursor:pointer;padding:4px 8px}
  .seat{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
</style>`;

const page = (title: string, inner: string, script = "", head = NO_INDEX) => `${baseStyles(`${title} | Eki`, title, head)}
  ${STYLES}
  <div class="shell">
    ${renderTopbar(`<span class="top-btn">Eki</span>`)}
    <main class="bk">${inner}</main>
  </div>
  ${script}
</body>
</html>`;

function closedPage(title: string, message: string): string {
  return page(title, `<div class="bk-box"><h1>${esc(title)}</h1><p class="bk-muted">${esc(message)}</p></div>`);
}

function privateHeaders(response: Response): void {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Robots-Tag", "noindex");
}

/** Small helper shared by every page: posts JSON and shows the server's own words on failure. */
const POST_JS = `function post(url, data){
  return fetch(url, { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify(data || {}) })
    .then(function(r){ return r.json().catch(function(){ return {}; }).then(function(d){ if(!r.ok) throw new Error(d.message || d.error || 'Something went wrong. Please try again.'); return d; }); })
    .catch(function(e){ throw new Error(e.message === 'Failed to fetch' ? 'No connection. Please try again.' : e.message); });
}
function missingWords(input){ var label = input.closest('label').firstChild.textContent.trim(); return input.value.trim() ? 'Check “' + label + '”.' : 'Please fill in “' + label + '”.'; }
function fields(form){ var o = {}; Array.prototype.forEach.call(form.elements, function(i){ if(i.name) o[i.name] = (i.type === 'checkbox') ? i.checked : i.value.trim(); }); return o; }`;

// ---------- Store page: "Book this cook" ----------

export interface StoreServices {
  chef: Awaited<ReturnType<typeof chefService.publicChef>>;
  party: boolean;
  experiences: { id: string; title: string; image: string | null; fromInCents: number; currency: string; next: string | null }[];
}

/** What a buyer can book from this seller, given what the seller set up and may sell. */
/** The Home Cook reads the store and tracking pages make, kept on one object so page tests can stand in for them. */
export const homeCookPageData = {
  services: (vendorId: string) => loadStoreServices(vendorId),
  linkedOrder: (orderId: string) => prisma.order.findUnique({ where: { id: orderId }, select: { bookingId: true, sessionId: true, orderNumber: true, vendorId: true } }),
};

export async function loadStoreServices(vendorId: string): Promise<StoreServices | null> {
  const kitchen = await loadKitchen(vendorId).catch(() => null);
  if (!kitchen) return null;
  const can = (method: "PARTY_ORDER" | "PRIVATE_CHEF" | "DINING_EXPERIENCE") => blockersFor(method, kitchen.eligibility).length === 0;
  const chef = can("PRIVATE_CHEF") ? await chefService.publicChef(vendorId) : null;
  const rows = can("DINING_EXPERIENCE")
    ? await prisma.experience.findMany({ where: { vendorId, status: "LIVE", sessions: { some: { status: "OPEN", inviteOnly: false, bookBy: { gt: new Date() } } } }, include: { product: true, sessions: { where: { status: "OPEN", inviteOnly: false, bookBy: { gt: new Date() } }, orderBy: [{ date: "asc" }, { fromTime: "asc" }] } }, take: 12 })
    : [];
  const day = new Intl.DateTimeFormat(kitchen.place.rules.dateLocale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const services: StoreServices = {
    chef,
    party: can("PARTY_ORDER"),
    experiences: rows.map((row) => ({
      id: row.productId, title: row.product.title, image: row.product.images[0] ?? null, currency: row.product.currency,
      fromInCents: Math.min(...row.sessions.map((session) => session.priceInCents)),
      next: row.sessions[0] ? `${day.format(row.sessions[0].date)}, ${row.sessions[0].fromTime}` : null,
    })),
  };
  return services.chef || services.party || services.experiences.length > 0 ? services : null;
}

export function renderServicesSection(storeSlug: string, storeName: string, services: StoreServices): string {
  const chef = services.chef;
  const packages = chef?.packages ?? [];
  const cards: string[] = [];
  for (const entry of packages) {
    cards.push(`<li class="svc-card">
      ${entry.image ? `<img ${photoSrc(entry.image, "list")} alt="" loading="lazy" />` : ""}
      <h3>${esc(entry.title)}</h3>
      <p>A private dining experience from ${esc(storeName)}</p>
      <p class="svc-price">${money(entry.priceInCents, entry.currency)}${entry.perPerson ? " a person" : " in total"}</p>
      <p>${entry.minGuests} to ${entry.maxGuests} guests · about ${hours(entry.durationMinutes)}${entry.ingredientsIncluded ? " · ingredients included" : ""}</p>
      ${entry.dietary.length ? `<p>${esc(words(entry.dietary))}</p>` : ""}
      <p>${entry.allergens.length ? `Contains: ${esc(words(entry.allergens))}` : "No listed allergens"}${entry.mayContain.length ? `. May contain: ${esc(words(entry.mayContain))}` : ""}</p>
      ${entry.menu ? `<details><summary style="font-size:14px;cursor:pointer">See the menu</summary><p style="white-space:pre-wrap;margin-top:6px">${esc(entry.menu)}</p></details>` : ""}
      <button class="bk-btn" type="button" data-book="PRIVATE_CHEF" data-package="${esc(entry.id)}" data-title="${esc(entry.title)}" data-min="${entry.minGuests}" data-max="${entry.maxGuests}" data-instant="${entry.instantBook ? "1" : ""}">${entry.instantBook ? "Check date and book" : "Request this"}</button>
    </li>`);
  }
  if (chef) {
    cards.push(`<li class="svc-card">
      ${chef.photos[0] ? `<img ${photoSrc(chef.photos[0], "list")} alt="" loading="lazy" />` : ""}
      <h3>Private chef</h3>
      <p>${esc(chef.headline)}</p>
      <p>Cooks in: ${esc(chef.serviceArea)}${chef.languages.length ? ` · Speaks ${esc(chef.languages.join(", "))}` : ""}</p>
      ${chef.bio ? `<details><summary style="font-size:14px;cursor:pointer">About the chef</summary><p style="white-space:pre-wrap;margin-top:6px">${esc(chef.bio)}</p></details>` : ""}
      <button class="bk-btn ghost" type="button" data-book="PRIVATE_CHEF" data-title="Request a quote from ${esc(storeName)}">Ask for something else</button>
    </li>`);
  }
  if (services.party) {
    cards.push(`<li class="svc-card">
      <h3>Party food</h3>
      <p>Feeding a crowd? Tell ${esc(storeName)} about your birthday, wedding or office lunch and get a quote.</p>
      <button class="bk-btn" type="button" data-book="PARTY_ORDER" data-title="Order for your event">Request a quote</button>
    </li>`);
  }
  const experiences: string[] = [];
  for (const entry of services.experiences) {
    experiences.push(`<li class="svc-card">
      ${entry.image ? `<img ${photoSrc(entry.image, "list")} alt="" loading="lazy" />` : ""}
      <h3>${esc(entry.title)}</h3>
      <p class="svc-price">From ${money(entry.fromInCents, entry.currency)} a seat</p>
      ${entry.next ? `<p>Next date: ${esc(entry.next)}</p>` : ""}
      <a class="bk-btn" href="/store/${encodeURIComponent(storeSlug)}/experience/${encodeURIComponent(entry.id)}">View dates</a>
    </li>`);
  }
  const minDay = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  return `${STYLES}<section id="book" class="svc">
    ${cards.length > 0 ? `<h2>${chef ? `Book ${esc(storeName)} for your occasion` : `Book ${esc(storeName)}`}</h2>
    <p>Only ${esc(storeName)} sees your request. You pay nothing until you accept a quote.</p>
    <ul class="svc-grid">${cards.join("")}</ul>` : ""}
    ${experiences.length > 0 ? `<h2${cards.length > 0 ? ` style="margin-top:28px"` : ""}>Experiences with ${esc(storeName)}</h2>
    <ul class="svc-grid">${experiences.join("")}</ul>` : ""}
  </section>
  <dialog class="bk-dialog" id="bk-dialog" aria-labelledby="bk-title">
    <button class="bk-x" type="button" id="bk-close" aria-label="Close">×</button>
    <h2 id="bk-title">Request</h2>
    <p class="bk-muted" id="bk-hint" style="margin:0 0 14px"></p>
    <form id="bk-form" novalidate>
      <div id="bk-step1">
        <h3 style="margin:0 0 12px">Tell us about your occasion</h3>
        <label>What's it for?<input name="occasion" maxlength="120" placeholder="Birthday dinner" required /></label>
        <div class="bk-two"><label>Date<input name="date" type="date" min="${minDay}" required /></label><label>Start time<input name="fromTime" type="time" value="19:00" required /></label></div>
        <div class="bk-two"><label>Guests<input name="guests" type="number" min="1" max="1000" value="6" required /></label><label id="bk-area-label">Area<input name="area" maxlength="80" placeholder="Town or postcode" required /></label></div>
        <label id="bk-handover">How do you get the food?<select name="handover"><option value="COLLECTION">I'll collect it</option><option value="LOCAL_DELIVERY">Deliver it to me</option></select></label>
        <label>Budget (optional)<input name="budget" type="number" min="0" step="1" inputmode="numeric" /></label>
        <label>Dietary needs and allergies<textarea name="dietary" maxlength="500" placeholder="One guest is vegan, one has a nut allergy"></textarea></label>
        <label>Anything else (optional)<textarea name="details" maxlength="1500"></textarea></label>
        <div class="bk-two"><label>First name<input name="firstName" autocomplete="given-name" maxlength="60" required /></label><label>Last name<input name="lastName" autocomplete="family-name" maxlength="60" required /></label></div>
        <label>Email<input name="email" type="email" autocomplete="email" maxlength="254" required /></label>
        <p class="bk-small" style="text-align:left;margin:-4px 0 14px">We don't share your email, phone or address with the seller until you book.</p>
        <button class="bk-btn" type="submit" id="bk-send">Send me a code</button>
      </div>
      <div id="bk-step2" hidden>
        <p class="bk-muted" id="bk-sent"></p>
        <label>6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></label>
        <button class="bk-btn" type="button" id="bk-confirm">Send request</button>
        <button class="bk-btn ghost" type="button" id="bk-back">Change details</button>
      </div>
      <p class="bk-note" id="bk-note" role="alert"></p>
    </form>
  </dialog>
  <script>
  (function(){
    ${POST_JS}
    var slug = ${scriptJson(storeSlug)};
    var dialog = document.getElementById('bk-dialog'), form = document.getElementById('bk-form'), note = document.getElementById('bk-note');
    var step1 = document.getElementById('bk-step1'), step2 = document.getElementById('bk-step2');
    var current = {};
    function show(el){ step1.hidden = el !== step1; step2.hidden = el !== step2; note.textContent = ''; }
    document.querySelectorAll('[data-book]').forEach(function(button){
      button.addEventListener('click', function(){
        current = { kind: button.dataset.book, packageId: button.dataset.package || null, min: Number(button.dataset.min || 1), max: Number(button.dataset.max || 1000) };
        document.getElementById('bk-title').textContent = button.dataset.title || 'Request';
        document.getElementById('bk-hint').textContent = current.kind === 'PRIVATE_CHEF' ? (button.dataset.instant ? 'If the chef is free, you can book and pay straight away.' : 'The chef replies with a quote, usually within 2 days.') : 'The cook replies with a quote, usually within 2 days.';
        document.getElementById('bk-handover').hidden = current.kind !== 'PARTY_ORDER';
        document.getElementById('bk-area-label').firstChild.textContent = current.kind === 'PRIVATE_CHEF' ? 'Area where the chef cooks' : 'Area';
        var guests = form.elements.guests; guests.min = current.min; guests.max = current.max;
        if(Number(guests.value) < current.min || Number(guests.value) > current.max) guests.value = current.min;
        show(step1); dialog.showModal();
      });
    });
    document.getElementById('bk-close').addEventListener('click', function(){ dialog.close(); });
    document.getElementById('bk-back').addEventListener('click', function(){ show(step1); });
    form.addEventListener('submit', function(event){
      event.preventDefault();
      var missing = Array.prototype.find.call(step1.querySelectorAll('input[required]'), function(input){ return !input.value.trim() || !input.checkValidity(); });
      if(missing){ note.textContent = missingWords(missing); missing.focus(); return; }
      var button = document.getElementById('bk-send'); button.disabled = true; note.textContent = '';
      post('/api/public/stores/' + encodeURIComponent(slug) + '/bookings/code', { email: form.elements.email.value.trim() })
        .then(function(){ document.getElementById('bk-sent').textContent = 'We sent a code to ' + form.elements.email.value.trim() + '. It works for 10 minutes.'; show(step2); form.elements.code.focus(); })
        .catch(function(e){ note.textContent = e.message; })
        .then(function(){ button.disabled = false; });
    });
    document.getElementById('bk-confirm').addEventListener('click', function(){
      var data = fields(form);
      if(!/^\\d{6}$/.test(data.code)){ note.textContent = 'Enter the 6-digit code from your email.'; return; }
      data.kind = current.kind; data.packageId = current.packageId;
      data.guests = Number(data.guests); data.budgetInCents = data.budget ? Math.round(Number(data.budget) * 100) : null; delete data.budget;
      if(data.kind !== 'PARTY_ORDER') delete data.handover;
      var button = this; button.disabled = true; note.textContent = '';
      post('/api/public/stores/' + encodeURIComponent(slug) + '/bookings', data)
        .then(function(result){ location.href = result.link; })
        .catch(function(e){ note.textContent = e.message; button.disabled = false; });
    });
    form.addEventListener('input', function(){ note.textContent = ''; });
  })();
  </script>`;
}

// ---------- Booking request API ----------

async function storeForBooking(slug: string) {
  const vendor = await prisma.vendor.findUnique({ where: { storeSlug: slug }, select: { id: true, isTest: true, isSuspended: true } });
  if (!vendor || vendor.isSuspended) throw new AppError("Store not found", 404);
  if (vendor.isTest) throw new AppError("This is a demo store. Requests can't be sent from the web.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
  await assertNoBreak([vendor.id]);
  return vendor;
}

export async function postBookingCode(request: Request, response: Response): Promise<void> {
  await storeForBooking(String(request.params.slug ?? ""));
  await otpService.sendOtp(emailOf(body(request).email), "booking_request");
  response.json({ sent: true });
}

export async function postBookingRequest(request: Request, response: Response): Promise<void> {
  const slug = String(request.params.slug ?? "");
  await storeForBooking(slug);
  const input = body(request);
  const email = emailOf(input.email);
  const name = `${text(input.firstName, "First name", 60)} ${text(input.lastName, "Last name", 60)}`.trim();
  await otpService.verifyOtp(email, text(input.code, "Code", 6), "booking_request");
  // The code proves this person holds the email. An existing account keeps its own name.
  const account = (await prisma.user.findUnique({ where: { email }, select: { id: true } })) ?? (await createGuestAccount({ email, name, emailProven: true })) ?? (await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } }));
  const result = await bookingsService.request(account.id, slug, input);
  response.status(201).json({ link: result.link, instant: result.instant });
}

// ---------- The private booking page ----------

function bookingId(request: Request): string {
  const id = readBookingToken(String(request.params.token ?? ""));
  if (!id) throw new AppError("This link doesn't work", 404);
  return id;
}

const STATUS_WORDS: Record<string, { chip: string; tone: string; text: string }> = {
  REQUESTED: { chip: "Waiting for a reply", tone: "warn", text: "The seller has your request. We'll email you when they reply." },
  QUOTED: { chip: "Quote ready", tone: "", text: "Look at the quote below. Your date is only held once you pay." },
  BOOKED: { chip: "Booked", tone: "", text: "You're booked. Message the seller here if anything changes." },
  COMPLETED: { chip: "Done", tone: "", text: "The seller has marked this as done." },
  DECLINED: { chip: "Not available", tone: "off", text: "The seller can't take this one. You can change the details and ask again." },
  EXPIRED: { chip: "Ran out", tone: "off", text: "This request ran out before it was booked. You can change the details and ask again." },
  CANCELLED: { chip: "Cancelled", tone: "off", text: "This booking was cancelled." },
  CLOSED: { chip: "Closed", tone: "off", text: "You closed this request." },
};

type BuyerBooking = Awaited<ReturnType<typeof bookingsService.forBuyer>>;

function quoteBox(quote: NonNullable<BuyerBooking["quote"]>, title: string): string {
  return `<div class="bk-box"><h2>${esc(title)}</h2>
    <p class="bk-muted" style="margin:0 0 8px">${esc(quote.dateWords)}, ${esc(quote.fromTime)} to ${esc(quote.toTime)} · ${quote.guests} guests</p>
    ${quote.lines.map((line) => `<div class="bk-line"><span>${esc(line.name)}${line.detail ? `<small>${esc(line.detail)}</small>` : ""}</span><strong>${money(line.amountInCents, quote.currency)}</strong></div>`).join("")}
    <div class="bk-line bk-total"><span>Total</span><strong>${money(quote.totalInCents, quote.currency)}</strong></div>
    ${quote.depositInCents > 0 ? `<div class="bk-line"><span>Deposit to book</span><strong>${money(quote.depositInCents, quote.currency)}</strong></div><div class="bk-line"><span>Balance${quote.balanceDueOn ? `<small>Due by ${esc(quote.balanceDueWords ?? quote.balanceDueOn)}</small>` : ""}</span><strong>${money(quote.balanceInCents, quote.currency)}</strong></div>` : ""}
    ${quote.note ? `<p class="bk-muted" style="white-space:pre-wrap">From the seller: ${esc(quote.note)}</p>` : ""}
    <p class="bk-muted"><strong>Cancellation terms:</strong> ${esc(quote.termsInWords)}</p>
  </div>`;
}

function renderBooking(view: BuyerBooking, token: string, buyer: { firstName: string; lastName: string; email: string }, giftCard: string, review: string): string {
  const status = view.status === "BOOKED" && view.arrivedAt ? { chip: view.kind === "PRIVATE_CHEF" ? "Your chef has arrived" : "Your food has arrived", tone: "", text: "The seller is at your address now." } : STATUS_WORDS[view.status] ?? STATUS_WORDS.REQUESTED;
  const kindWord = view.kind === "PRIVATE_CHEF" ? "Private chef" : "Party food";
  const handover = view.handover === "COLLECTION" ? "You collect" : view.handover === "LOCAL_DELIVERY" ? "Delivered to you" : "The chef comes to you";
  const field = (name: string, label: string, type: string, autocomplete: string, value = "") => `<label>${label}<input name="${name}" type="${type}" autocomplete="${autocomplete}" value="${esc(value)}" required /></label>`;
  const due = view.due;
  const parts: string[] = [];
  parts.push(`<p class="bk-sub">${esc(kindWord)} with ${esc(view.storeName)} · ${esc(view.reference)}</p>
    <div class="bk-box"><span class="bk-chip ${status.tone}">${esc(status.chip)}</span><p class="bk-muted">${esc(view.status === "CANCELLED" && view.cancelReason ? `${status.text} ${view.cancelledBy === "BUYER" ? "" : `Reason: ${view.cancelReason}`}` : status.text)}</p>
      ${view.status === "BOOKED" && view.balanceLate ? `<p class="bk-note">Your balance is late. Pay it below or message the seller.</p>` : ""}
    </div>
    <div class="bk-box">
      <div class="bk-line"><span>When</span><strong>${esc(view.dateWords)}, ${esc(view.fromTime)}</strong></div>
      <div class="bk-line"><span>Guests</span><strong>${view.guests}</strong></div>
      <div class="bk-line"><span>Where</span><strong>${esc(handover)}${view.area ? `, ${esc(view.area)}` : ""}</strong></div>
      ${view.dietary ? `<div class="bk-line"><span>Dietary needs<small>${esc(view.dietary)}</small></span></div>` : ""}
      ${view.status === "BOOKED" && !view.started ? `<a class="bk-btn ghost" style="margin-top:12px" href="/api/public/bookings/${esc(token)}/calendar.ics">Add to calendar</a>` : ""}
    </div>`);
  if (view.revision) parts.push(`${quoteBox(view.revision, "The seller suggests a change")}<div class="bk-box"><p class="bk-muted" style="margin:0 0 12px">Nothing changes unless you accept.${view.revision.totalInCents > view.totalInCents ? " Your balance goes up to match." : ""}</p><button class="bk-btn" type="button" data-act="accept-change">Accept the change</button></div>`);
  if (view.quote && !view.revision) parts.push(quoteBox(view.quote, view.status === "QUOTED" ? `${view.kind === "PARTY_ORDER" ? "Your party order" : "Your chef booking"} from ${view.storeName}` : "What you agreed"));
  if (view.paidInCents > 0) parts.push(`<div class="bk-box"><h2>Paid</h2>${view.payments.map((payment) => `<div class="bk-line"><span>${payment.part === "DEPOSIT" ? "Deposit" : payment.part === "BALANCE" ? "Balance" : "Payment"}<small>${esc(payment.orderNumber)}</small></span><strong>${money(payment.amountInCents, view.currency)}</strong></div>`).join("")}</div>`);
  if (due) {
    const label = due.part === "DEPOSIT" ? "Accept and pay deposit" : due.part === "BALANCE" ? "Pay remaining balance" : "Pay and book";
    parts.push(`<form class="bk-box" id="pay-form" novalidate><h2>${label}</h2>
      ${view.payingNow ? `<p class="bk-muted" style="margin:0 0 12px">You started paying earlier. Continue below; you won't be charged twice.</p>` : ""}
      <div class="bk-two">${field("firstName", "First name", "text", "given-name", buyer.firstName)}${field("lastName", "Last name", "text", "family-name", buyer.lastName)}</div>
      <label>Email for your receipt<input value="${esc(buyer.email)}" disabled /></label>
      ${field("phone", "Phone", "tel", "tel")}
      ${view.askAddress && due.part !== "BALANCE" ? field("deliveryAddress", view.kind === "PRIVATE_CHEF" ? "Address where the chef cooks" : "Delivery address", "text", "street-address") : ""}
      ${giftCard}
      <button class="bk-btn" type="submit">${label}: ${money(due.amountInCents, view.currency)}</button>
      <p class="bk-small">You pay by card on the next page. The seller sees your phone${view.askAddress ? " and address" : ""} only after you pay.<br />${TERMS_LINKS}</p>
    </form>`);
  }
  if (view.canConfirm) parts.push(`<div class="bk-box"><h2>How did it go?</h2><p class="bk-muted" style="margin:0 0 12px">If all went well, confirm it and the seller is paid now. If something was wrong, tell us within 24 hours of them marking it done.</p><button class="bk-btn" type="button" data-act="confirm">It went well</button></div>`);
  if (review) parts.push(review);
  if (view.tip?.givenInCents) parts.push(`<div class="bk-box"><h2>Your tip</h2><p class="bk-muted" style="margin:0">You gave ${esc(view.storeName)} ${money(view.tip.givenInCents, view.currency)}. Thank you.</p></div>`);
  else if (view.tip) parts.push(`<form class="bk-box" id="tip-form" novalidate><h2>Add a tip</h2><p class="bk-muted" style="margin:0 0 12px">Only if you'd like to thank ${esc(view.storeName)}.</p>
      <fieldset class="bk-tips"><legend>Choose an amount</legend>${view.tip.choices.map((cents) => `<label><input type="radio" name="tip" value="${cents}" /><span>${money(cents, view.currency)}</span></label>`).join("")}<label><input type="radio" name="tip" value="other" /><span>Other</span></label></fieldset>
      <label id="tip-other" hidden>Your amount (${esc(view.currency.toUpperCase())})<input name="other" type="text" inputmode="decimal" autocomplete="off" maxlength="7" /></label>
      <button class="bk-btn ghost" type="submit">Add a tip</button><p class="bk-small">You pay by card on the next page.</p></form>`);
  if (view.status === "COMPLETED") parts.push(`<div class="bk-box"><h2>Book again</h2><p class="bk-muted" style="margin:0 0 12px">Choose a new date. Your past booking stays here.</p><a class="bk-btn ghost" href="/store/${encodeURIComponent(view.storeSlug)}#book">Book ${esc(view.storeName)} again</a></div>`);
  parts.push(`<div class="bk-box"><h2>Messages</h2><div id="msgs">${view.messages.length === 0 ? `<p class="bk-muted" style="margin:0 0 10px">No messages yet.</p>` : view.messages.map((message) => `<div class="bk-msg ${message.from === "BUYER" ? "me" : message.from === "EKI" ? "eki" : "them"}">${esc(message.body)}<small>${message.from === "BUYER" ? "You" : message.from === "EKI" ? "Eki" : esc(view.storeName)}</small></div>`).join("")}</div>
    ${view.status !== "CLOSED" ? `<form id="msg-form" novalidate><label>Write a message<textarea name="body" maxlength="1000"></textarea></label><button class="bk-btn ghost" type="submit">Send</button></form>` : ""}</div>`);
  const actions: string[] = [];
  if (view.canEdit || view.canClose || view.canCancel || view.canReport) actions.push(`<h2>Need help with a booking?</h2>`);
  if (view.canEdit) actions.push(`<a class="bk-btn ghost" href="/store/${encodeURIComponent(view.storeSlug)}#book">Change the details and ask again</a>`);
  if (view.canClose) actions.push(`<button class="bk-btn danger" type="button" data-act="close">Close request</button>`);
  if (view.canCancel) actions.push(`<button class="bk-btn danger" type="button" data-act="cancel">Cancel my booking</button>`);
  if (view.canReport) actions.push(`<details class="bk-box" id="report"><summary style="cursor:pointer;font-weight:700">Report a problem</summary><form id="report-form" novalidate style="margin-top:12px"><p class="bk-muted">If anyone is in danger, call the emergency services first.</p><label>What's wrong?<select name="about"><option value="NOT_AS_AGREED">It wasn't what we agreed</option><option value="FOOD_SAFETY">Someone got ill or had a reaction</option><option value="PERSONAL_SAFETY">I felt unsafe</option></select></label><label>What happened<textarea name="description" maxlength="2000" required></textarea></label><button class="bk-btn danger" type="submit">Send to Eki</button></form></details>`);
  parts.push(`<div>${actions.join("")}</div><p class="bk-note" id="note" role="alert"></p><p class="bk-ok" id="ok" role="status"></p>
    <p class="bk-small">This page is private. Anyone with the link can see it, so don't share it.</p>`);

  const script = `<script>
  (function(){
    ${POST_JS}
    var base = '/api/public/bookings/' + ${scriptJson(token)} + '/';
    var note = document.getElementById('note'), ok = document.getElementById('ok');
    function fail(e, button){ note.textContent = e.message; ok.textContent = ''; if(button) button.disabled = false; }
    var pay = document.getElementById('pay-form');
    if(pay) pay.addEventListener('submit', function(event){
      event.preventDefault();
      var data = fields(pay), button = pay.querySelector('button[type=submit]');
      var missing = Array.prototype.find.call(pay.querySelectorAll('input[required]'), function(input){ return !input.value.trim() || !input.checkValidity(); });
      if(missing){ note.textContent = missingWords(missing); missing.focus(); return; }
      button.disabled = true; note.textContent = '';
      post(base + 'pay', data).then(function(r){ location.href = r.checkoutUrl; }).catch(function(e){ fail(e, button); });
    });
    window.addEventListener('pageshow', function(){ document.querySelectorAll('button').forEach(function(b){ b.disabled = false; }); });
    var msg = document.getElementById('msg-form');
    if(msg) msg.addEventListener('submit', function(event){
      event.preventDefault(); var data = fields(msg), button = msg.querySelector('button');
      if(!data.body){ note.textContent = 'Write a message first.'; return; }
      button.disabled = true; post(base + 'message', data).then(function(){ location.reload(); }).catch(function(e){ fail(e, button); });
    });
    var tip = document.getElementById('tip-form');
    if(tip){
      var other = document.getElementById('tip-other');
      tip.addEventListener('change', function(){ var on = tip.querySelector('input[name=tip]:checked'); other.hidden = !on || on.value !== 'other'; note.textContent = ''; });
      tip.addEventListener('submit', function(event){
        event.preventDefault();
        var on = tip.querySelector('input[name=tip]:checked'), button = tip.querySelector('button');
        if(!on){ note.textContent = 'Choose an amount for your tip.'; tip.querySelector('input[name=tip]').focus(); return; }
        var typed = tip.elements.other.value.trim().replace(',', '.');
        if(on.value === 'other' && !/^\\d{1,4}(\\.\\d{1,2})?$/.test(typed)){ note.textContent = 'Type your tip as a number, like 12 or 12.50.'; tip.elements.other.focus(); return; }
        button.disabled = true; note.textContent = '';
        post(base + 'tip', { amountInCents: on.value === 'other' ? Math.round(Number(typed) * 100) : Number(on.value) }).then(function(r){ location.href = r.checkoutUrl; }).catch(function(e){ fail(e, button); });
      });
    }
    var report = document.getElementById('report-form');
    if(report) report.addEventListener('submit', function(event){
      event.preventDefault(); var data = fields(report), button = report.querySelector('button');
      if(data.description.length < 5){ note.textContent = 'Tell us a little more about what happened.'; return; }
      button.disabled = true; post(base + 'report', data).then(function(){ ok.textContent = 'Thanks. Eki will contact you both. Nobody is paid while we look.'; report.closest('details').open = false; }).catch(function(e){ fail(e, button); });
    });
    document.querySelectorAll('[data-act]').forEach(function(button){
      button.addEventListener('click', function(){
        var act = button.dataset.act;
        if(act === 'close' && !confirm('Close this request? The seller will be told.')) return;
        if(act === 'cancel'){
          button.disabled = true;
          post(base + 'cancel-preview').then(function(p){
            var words = p.percent === 100 ? 'You get all ' : p.percent > 0 ? 'You get ' + p.percent + '% back: ' : 'Under the cancellation terms you get nothing back. ';
            var amount = new Intl.NumberFormat(undefined, { style:'currency', currency:${scriptJson(view.currency.toUpperCase())} }).format(p.refundInCents / 100);
            if(!confirm('Cancel your booking? ' + words + (p.refundInCents > 0 ? amount + ' back to your card.' : '') + ' This can\\'t be undone.')){ button.disabled = false; return; }
            return post(base + 'cancel').then(function(){ location.reload(); });
          }).catch(function(e){ fail(e, button); });
          return;
        }
        button.disabled = true;
        post(base + act).then(function(){ location.reload(); }).catch(function(e){ fail(e, button); });
      });
    });
  })();
  </script>`;
  return page(`${view.occasion} | ${view.storeName}`, `<h1>${esc(view.occasion)}</h1>${parts.join("")}`, script);
}

/** A booking paid in two parts is two orders, but gets one review. */
async function bookingReview(orderIds: string[]): Promise<string> {
  const written = await prisma.review.findFirst({ where: { orderId: { in: orderIds } }, select: { orderId: true } });
  const orderId = written?.orderId ?? orderIds[orderIds.length - 1];
  return orderId ? renderReviewSection(orderId, orderTrackPath(orderId).split("/").pop()!) : "";
}

export async function getBookingPage(request: Request, response: Response): Promise<void> {
  privateHeaders(response);
  try {
    const id = bookingId(request);
    const view = await bookingsService.forBuyer(id);
    const booking = await prisma.serviceBooking.findUniqueOrThrow({ where: { id }, select: { buyer: { select: { name: true, email: true } } } });
    const [firstName, ...rest] = (booking.buyer.name ?? "").split(" ");
    response.status(200).send(renderBooking(view, String(request.params.token), { firstName: firstName ?? "", lastName: rest.join(" "), email: booking.buyer.email }, view.due ? await giftCardBox(view.currency) : "", view.status === "COMPLETED" ? await bookingReview(view.payments.map((payment) => payment.orderId)) : ""));
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode !== 404) throw error;
    response.status(404).send(closedPage("This link doesn't work", "Check you have the whole link from your email."));
  }
}

/** Everything a buyer can do from their booking page. The signed link is the key. */
export async function postBookingAction(request: Request, response: Response): Promise<void> {
  const id = bookingId(request);
  const input = body(request);
  const action = String(request.params.action ?? "");
  switch (action) {
    case "pay": {
      const owner = await prisma.serviceBooking.findUniqueOrThrow({ where: { id }, select: { buyer: { select: { email: true } } } });
      response.status(201).json(await bookingsService.pay(id, {
        email: owner.buyer.email, phone: text(input.phone, "Phone", 40), firstName: text(input.firstName, "First name", 60), lastName: text(input.lastName, "Last name", 60),
        country: "", deliveryAddress: text(input.deliveryAddress, "Address", 300, false), giftCardCode: readGiftCardCode(input.giftCardCode),
      }));
      return;
    }
    case "tip": response.status(201).json(await bookingsService.tip(id, input.amountInCents)); return;
    case "accept-change": response.json(await bookingsService.acceptRevision(id)); return;
    case "cancel-preview": response.json(await bookingsService.cancelPreview(id)); return;
    case "cancel": {
      const owner = await prisma.serviceBooking.findUniqueOrThrow({ where: { id }, select: { buyerId: true } });
      response.json(await bookingsService.cancel(id, { who: "BUYER", actorId: owner.buyerId, reason: "Cancelled by the buyer" }));
      return;
    }
    case "close": {
      const owner = await prisma.serviceBooking.findUniqueOrThrow({ where: { id }, select: { buyerId: true } });
      response.json(await bookingsService.cancel(id, { who: "BUYER", actorId: owner.buyerId, reason: "Closed by the buyer" }));
      return;
    }
    case "edit": response.json(await bookingsService.editRequest(id, input)); return;
    case "message": response.status(201).json(await bookingsService.message(id, "BUYER", input.body)); return;
    case "confirm": response.json(await bookingsService.confirm(id)); return;
    case "report": response.status(201).json(await bookingsService.report(id, input)); return;
    default: throw new AppError("Not found", 404);
  }
}

// ---------- Dining experiences ----------

/** The host's other open events, never the one being looked at. */
export async function moreEvents(vendorId: string, except: string): Promise<EventCard[]> {
  const services = await loadStoreServices(vendorId);
  return (services?.experiences ?? []).filter((entry) => entry.id !== except).map((entry) => ({ id: entry.id, title: entry.title, image: entry.image, next: entry.next, price: `From ${formatMoney(entry.fromInCents / 100, entry.currency)}` }));
}

interface EventExtras { store: PublicStore; features: WebStoreFeatures; reviews: string; more: EventCard[] }

async function eventExtras(vendorId: string, slug: string, productId: string): Promise<EventExtras> {
  const store = await publicStoresService.getStoreBySlug(slug);
  const [features, reviews, more] = await Promise.all([loadWebStoreFeatures(store), renderReviewList({ vendorId }, "en-GB"), moreEvents(vendorId, productId)]);
  return { store, features, reviews, more };
}

type PublicExperience = NonNullable<Awaited<ReturnType<typeof experiencesService.publicExperience>>>;

function renderExperience(experience: PublicExperience, invite: string | null, giftCard: string, extras: EventExtras): string {
  const { store, features } = extras;
  const { storeName, storeSlug } = store;
  const sessions = experience.sessions;
  const options = sessions.map((session) => `<label class="bk-line" style="cursor:pointer;align-items:center"><span><input type="radio" name="session" value="${esc(session.id)}" data-price="${session.priceInCents}" data-left="${session.seatsLeft}" data-max="${session.maxPerOrder}" ${session.seatsLeft === 0 ? "disabled" : ""} style="width:auto;min-height:0;display:inline;margin:0 8px 0 0" />
      ${esc(session.dateWords)}, ${esc(session.fromTime)} to ${esc(session.toTime)}<small>${esc(session.area)} · ${session.seatsLeft === 0 ? "Full" : `${session.seatsLeft} ${session.seatsLeft === 1 ? "seat" : "seats"} left`}${session.movedFrom ? " · New date" : ""}</small><small>${esc(session.termsInWords)}</small></span>
      <strong>${money(session.priceInCents, experience.currency)}</strong></label>`).join("");
  const inner = `<p class="bk-sub">with ${esc(storeName)}</p>
    ${experience.images[0] ? `<img ${photoSrc(experience.images[0], "full")} alt="" style="width:100%;border-radius:12px;margin-bottom:16px;aspect-ratio:16/10;object-fit:cover" />` : ""}
    ${experience.description ? `<div class="bk-box"><h2>What to expect</h2><p style="margin:0;white-space:pre-wrap">${esc(experience.description)}</p></div>` : ""}
    <div class="bk-box"><h2>The menu</h2><p style="margin:0;white-space:pre-wrap">${esc(experience.menu)}</p>
      <p class="bk-muted">${experience.allergens.length ? `Contains: ${esc(words(experience.allergens))}` : "No listed allergens"}${experience.mayContain.length ? `. May contain: ${esc(words(experience.mayContain))}` : ""}</p>
      ${experience.dietary.length ? `<p class="bk-muted">Suits: ${esc(words(experience.dietary))}</p>` : ""}
      <p class="bk-muted">About ${hours(experience.durationMinutes)} · In ${esc(experience.language)}${experience.ageRule ? ` · ${esc(experience.ageRule)}` : ""}</p>
      ${experience.accessibility ? `<p class="bk-muted">Access: ${esc(experience.accessibility)}</p>` : ""}
      <p class="bk-muted">Exact address shared after booking.</p>
    </div>
    ${sessions.length === 0 ? `<div class="bk-box"><p class="bk-muted" style="margin:0">No dates are open right now.${features.follow ? ` Follow ${esc(storeName)} below to hear about new ones.` : ""}</p></div>` : `
    <form id="buy" class="bk-box" novalidate>
      <h2>Reserve your seats</h2>${options}
      <label style="margin-top:12px">Seats<select name="seats" id="seats"></select></label>
      <div id="guests"></div>
      <div class="bk-two"><label>First name<input name="firstName" autocomplete="given-name" maxlength="60" required /></label><label>Last name<input name="lastName" autocomplete="family-name" maxlength="60" required /></label></div>
      <label>Email for your tickets<input name="email" type="email" autocomplete="email" maxlength="254" required /></label>
      <label>Phone<input name="phone" type="tel" autocomplete="tel" maxlength="40" required /></label>
      ${giftCard}
      <button class="bk-btn" type="submit" id="pay">Choose a date</button>
      <p class="bk-note" id="note" role="alert"></p>
      <p class="bk-small">You pay by card on the next page. No account needed.<br />${TERMS_LINKS}</p>
    </form>`}
    ${renderHost(store, features)}
    ${extras.reviews}
    ${renderMoreEvents(storeSlug, `More from ${storeName}`, extras.more)}
    ${invite ? "" : renderShareEvent("Share this event", experience.title, eventUrl(storeSlug, experience.id))}`;
  const script = `<script>
  (function(){
    ${POST_JS}
    var form = document.getElementById('buy'); if(!form) return;
    var seats = document.getElementById('seats'), guests = document.getElementById('guests'), pay = document.getElementById('pay'), note = document.getElementById('note');
    var currency = ${scriptJson(experience.currency.toUpperCase())}, invite = ${scriptJson(invite)};
    function chosen(){ return form.querySelector('input[name=session]:checked'); }
    function fmt(c){ return new Intl.NumberFormat(undefined, { style:'currency', currency: currency }).format(c / 100); }
    function refresh(){
      var s = chosen(); var most = s ? Math.min(Number(s.dataset.left), Number(s.dataset.max)) : 1; var keep = Number(seats.value || 1);
      seats.innerHTML = ''; for(var i = 1; i <= most; i++){ var o = document.createElement('option'); o.value = i; o.textContent = i; seats.appendChild(o); }
      seats.value = Math.min(keep, most); drawGuests();
      pay.textContent = s ? 'Pay ' + fmt(Number(s.dataset.price) * Number(seats.value)) : 'Choose a date';
    }
    function drawGuests(){
      var n = Number(seats.value || 1), html = '';
      for(var i = 0; i < n; i++) html += '<div class="bk-two"><label>Guest ' + (i + 1) + ' name (optional)<input data-guest="name" maxlength="80" /></label><label>Dietary needs<input data-guest="dietary" maxlength="300" placeholder="None" /></label></div>';
      guests.innerHTML = html;
    }
    form.addEventListener('change', function(e){ if(e.target.name === 'session' || e.target === seats) refresh(); note.textContent = ''; });
    refresh();
    form.addEventListener('submit', function(event){
      event.preventDefault();
      var s = chosen(); if(!s){ note.textContent = 'Choose a date first.'; return; }
      var missing = Array.prototype.find.call(form.querySelectorAll('input[required]'), function(input){ return !input.value.trim() || !input.checkValidity(); });
      if(missing){ note.textContent = missingWords(missing); missing.focus(); return; }
      var names = guests.querySelectorAll('[data-guest=name]'), diets = guests.querySelectorAll('[data-guest=dietary]'), list = [];
      for(var i = 0; i < names.length; i++) list.push({ name: names[i].value.trim(), dietary: diets[i].value.trim() });
      var data = { seats: Number(seats.value), guests: list, firstName: form.elements.firstName.value.trim(), lastName: form.elements.lastName.value.trim(), email: form.elements.email.value.trim(), phone: form.elements.phone.value.trim(), invite: invite, giftCardCode: form.elements.giftCardCode ? form.elements.giftCardCode.value.trim() : '' };
      pay.disabled = true; note.textContent = '';
      post('/api/public/sessions/' + encodeURIComponent(s.value) + '/checkout', data).then(function(r){ location.href = r.checkoutUrl; }).catch(function(e){ note.textContent = e.message; pay.disabled = false; });
    });
    window.addEventListener('pageshow', function(){ pay.disabled = false; });
  })();
  </script>`;
  // An invitation is private, and an event with no open date has no price to show.
  const listed = !invite && sessions.length > 0;
  const head = listed ? productHead(store, { id: experience.id, title: experience.title, description: experience.description, images: experience.images, category: null, currency: experience.currency, priceInCents: Math.min(...sessions.map((session) => session.priceInCents)), stock: sessions.reduce((sum, session) => sum + session.seatsLeft, 0) }, eventUrl(storeSlug, experience.id)) : NO_INDEX;
  return page(`${experience.title} | ${storeName}`, `<h1>${esc(experience.title)}</h1>${inner}`, script, WIDGET_STYLES + head);
}

export async function getExperiencePage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "public, max-age=30, s-maxage=60");
  const vendor = await prisma.vendor.findUnique({ where: { storeSlug: String(request.params.slug ?? "") }, select: { id: true, storeName: true, storeSlug: true, isSuspended: true } });
  const experience = vendor && !vendor.isSuspended ? await experiencesService.publicExperience(vendor.id, String(request.params.id ?? "")) : null;
  if (!vendor || !experience) {
    response.status(404).send(closedPage("Not found", "This experience isn't available. It may have ended."));
    return;
  }
  response.status(200).send(renderExperience(experience, null, await giftCardBox(experience.currency), await eventExtras(vendor.id, vendor.storeSlug, experience.id)));
}

export async function getInvitePage(request: Request, response: Response): Promise<void> {
  privateHeaders(response);
  const token = String(request.params.token ?? "");
  const sessionId = readInviteToken(token);
  const session = sessionId ? await prisma.experienceSession.findUnique({ where: { id: sessionId }, select: { productId: true, vendor: { select: { id: true, storeName: true, storeSlug: true, isSuspended: true } } } }) : null;
  const experience = session && !session.vendor.isSuspended ? await experiencesService.publicExperience(session.vendor.id, session.productId, sessionId) : null;
  if (!session || !experience) {
    response.status(404).send(closedPage("This invitation doesn't work", "The date may have ended or been cancelled."));
    return;
  }
  response.status(200).send(renderExperience({ ...experience, sessions: experience.sessions.filter((entry) => entry.id === sessionId) }, token, await giftCardBox(experience.currency), await eventExtras(session.vendor.id, session.vendor.storeSlug, experience.id)));
}

export async function postSessionCheckout(request: Request, response: Response): Promise<void> {
  const input = body(request);
  const result = await experiencesService.buy(String(request.params.id ?? ""), input, {
    signedInUserId: undefined, email: emailOf(input.email), phone: text(input.phone, "Phone", 40), firstName: text(input.firstName, "First name", 60), lastName: text(input.lastName, "Last name", 60), country: "", giftCardCode: readGiftCardCode(input.giftCardCode), share: shareOf(request),
  }, typeof input.invite === "string" ? input.invite : null);
  response.status(201).json({ checkoutUrl: result.checkoutUrl });
}

// ---------- Tickets on the private order page ----------

type TicketView = NonNullable<Awaited<ReturnType<typeof experiencesService.ticketsFor>>>;

/** What the host's camera reads at the door. The white edge is part of the code. */
function ticketSquare(code: string, guest: string): string {
  return `<svg class="bk-square" viewBox="0 0 200 200" role="img" aria-label="Ticket to scan for ${esc(guest)}"><rect width="200" height="200" fill="#fff"/><path fill="#0b1f17" d="${qrPath(ticketSquareText(code), 24, 24, 152)}"/></svg>`;
}

/** Set once the event is over: the review form, and what else this host has planned. */
export interface AfterEvent { storeSlug: string; review: string; more: EventCard[] }

export function renderTicketPage(view: TicketView, token: string, storeName: string, orderNumber: string, extra: AfterEvent): string {
  const over = view.end <= new Date();
  const cancelled = view.sessionStatus === "CANCELLED";
  const inner = `<p class="bk-sub">with ${esc(storeName)} · ${esc(orderNumber)}</p>
    <div class="bk-box">
      ${cancelled ? `<span class="bk-chip off">Cancelled</span><p class="bk-muted">${esc(view.cancelReason ?? "This date was cancelled.")} Your money is on its way back.</p>` : !view.paid ? `<span class="bk-chip warn">Not paid</span><p class="bk-muted">This booking wasn't paid, so there are no tickets.</p>` : `<span class="bk-chip">${over ? "Finished" : "You're booked"}</span>${over ? `<p class="bk-muted">Thanks for coming to ${esc(view.title)}.</p>` : ""}${view.movedFrom && !over ? `<p class="bk-note">This event has a new date. Keep your seats, or cancel below for all your money back.</p>` : ""}`}
      <div class="bk-line"><span>When</span><strong>${esc(view.dateWords)}, ${esc(view.fromTime)} to ${esc(view.toTime)}</strong></div>
      <div class="bk-line"><span>Where</span><strong>${view.address ? esc(view.address) : esc(view.area)}</strong></div>
      ${view.arrivalNote && view.paid ? `<p class="bk-muted">${esc(view.arrivalNote)}</p>` : ""}
      ${view.accessNotes && view.paid ? `<p class="bk-muted">Access: ${esc(view.accessNotes)}</p>` : ""}
      ${view.paid && !cancelled && !over ? `<a class="bk-btn ghost" style="margin-top:12px" href="/api/public/orders/${esc(token)}/calendar.ics">Add to calendar</a>${view.inviteOnly ? "" : renderShareEvent("Invite friends", view.title, eventUrl(extra.storeSlug, view.experienceId))}` : ""}
    </div>
    ${extra.review}
    ${over || cancelled ? renderMoreEvents(extra.storeSlug, "See next dates", extra.more) : ""}
    ${view.tickets.length > 0 && !cancelled && !over ? `<div class="bk-box"><h2>Your tickets</h2><p class="bk-muted" style="margin:0 0 8px">Show the square or the code at the door, or give your name.</p>${view.tickets.map((ticket, index) => `<div style="margin-bottom:12px"><strong>${esc(ticket.guestName ?? `Guest ${index + 1}`)}</strong>${ticket.checkedIn ? ' <span class="bk-chip">Checked in</span>' : ""}${ticket.checkedIn ? "" : ticketSquare(ticket.code, ticket.guestName ?? `Guest ${index + 1}`)}<div class="bk-code">${esc(ticket.code)}</div></div>`).join("")}</div>` : ""}
    ${view.refundPercentNow !== null && !cancelled ? `<div class="bk-box"><h2>Can't come?</h2><p class="bk-muted" style="margin:0 0 12px">${view.movedFrom ? "The date changed, so you can get all your money back." : esc(view.termsInWords)}</p><button class="bk-btn danger" type="button" id="cancel" data-percent="${view.refundPercentNow}">Cancel my seats${view.refundPercentNow > 0 ? ` (${view.refundPercentNow}% back)` : ""}</button></div>` : ""}
    ${view.canReport ? `<details class="bk-box"><summary style="cursor:pointer;font-weight:700">Report a problem</summary><form id="report-form" novalidate style="margin-top:12px"><p class="bk-muted">If anyone is in danger, call the emergency services first.</p><label>What's wrong?<select name="about"><option value="NOT_AS_AGREED">It wasn't as described</option><option value="FOOD_SAFETY">Someone got ill or had a reaction</option><option value="PERSONAL_SAFETY">I felt unsafe</option></select></label><label>What happened<textarea name="description" maxlength="2000" required></textarea></label><button class="bk-btn danger" type="submit">Send to Eki</button></form></details>` : ""}
    <p class="bk-note" id="note" role="alert"></p><p class="bk-ok" id="ok" role="status"></p>
    <p class="bk-small">This page is private. Anyone with the link can see your tickets.</p>`;
  const script = `<script>
  (function(){
    ${POST_JS}
    var base = '/api/public/orders/' + ${scriptJson(token)} + '/tickets/';
    var note = document.getElementById('note'), ok = document.getElementById('ok');
    var cancel = document.getElementById('cancel');
    if(cancel) cancel.addEventListener('click', function(){
      var p = Number(cancel.dataset.percent);
      if(!confirm(p > 0 ? 'Cancel your seats? You get ' + p + '% back to your card. This can\\'t be undone.' : 'Cancel your seats? Under the cancellation terms you get nothing back. This can\\'t be undone.')) return;
      cancel.disabled = true; post(base + 'cancel').then(function(){ location.reload(); }).catch(function(e){ note.textContent = e.message; cancel.disabled = false; });
    });
    var report = document.getElementById('report-form');
    if(report) report.addEventListener('submit', function(event){
      event.preventDefault(); var data = fields(report), button = report.querySelector('button');
      if(data.description.length < 5){ note.textContent = 'Tell us a little more about what happened.'; return; }
      button.disabled = true; post(base + 'report', data).then(function(){ ok.textContent = 'Thanks. Eki will look into it. The host is not paid while we look.'; }).catch(function(e){ note.textContent = e.message; button.disabled = false; });
    });
  })();
  </script>`;
  return page(`${view.title} tickets`, `<h1>${esc(view.title)}</h1>${inner}`, script);
}

function trackOrderId(request: Request): string {
  const id = readOrderTrackToken(String(request.params.token ?? ""));
  if (!id) throw new AppError("This link doesn't work", 404);
  return id;
}

export async function postTicketAction(request: Request, response: Response): Promise<void> {
  const orderId = trackOrderId(request);
  const action = String(request.params.action ?? "");
  if (action === "cancel") response.json(await experiencesService.cancelTickets(orderId));
  else if (action === "report") response.status(201).json(await experiencesService.reportTickets(orderId, body(request)));
  else throw new AppError("Not found", 404);
}

export async function getTicketCalendar(request: Request, response: Response): Promise<void> {
  const orderId = trackOrderId(request);
  const view = await experiencesService.ticketsFor(orderId);
  if (!view?.paid || view.sessionStatus === "CANCELLED") throw new AppError("Not found", 404);
  sendCalendar(response, calendarFile({ uid: orderId, start: view.start, end: view.end, title: view.title, place: view.address ?? view.area }));
}

/** C08: the same for a chef or party booking. */
export async function getBookingCalendar(request: Request, response: Response): Promise<void> {
  const id = bookingId(request);
  const event = await bookingsService.calendarEvent(id);
  if (!event) throw new AppError("Not found", 404);
  sendCalendar(response, calendarFile({ uid: id, ...event }));
}

function sendCalendar(response: Response, file: string): void {
  response.setHeader("Content-Type", "text/calendar; charset=utf-8");
  response.setHeader("Content-Disposition", 'attachment; filename="eki-event.ics"');
  response.setHeader("Cache-Control", "no-store");
  response.status(200).send(file);
}
