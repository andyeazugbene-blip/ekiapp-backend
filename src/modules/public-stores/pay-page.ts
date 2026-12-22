import type { Request, Response } from "express";

import { AppError } from "../../shared/errors/app-error";
import { dateToDay } from "../home-cook/kitchen-calendar";
import { manualOrdersService, readManualPayToken } from "../home-cook/manual-orders.service";
import { mealLineTitle } from "../home-cook/meal-orders";
import type { AgreedBuyer } from "./agreed-payment";
import { giftCardBox, readGiftCardCode } from "./gift-card-box";
import { TERMS_LINKS } from "./menu-widgets";
import { esc } from "./page-widgets";
import { NO_INDEX, scriptJson } from "./public-seo";
import { baseStyles, formatMoney, renderTopbar } from "./public-stores.page";

/** Something the seller and the buyer already agreed, waiting to be paid. */
export interface PayRequest {
  storeName: string;
  title: string;
  when: string;
  handover: string;
  currency: string;
  lines: { name: string; quantity: number; totalInCents: number; note: string | null }[];
  extras: { name: string; totalInCents: number }[];
  totalInCents: number;
  buyerName: string;
  askAddress: boolean;
  /** Set when nothing can be paid here any more. */
  closed: string | null;
}

export interface PayKind {
  read: (token: string) => string | null;
  load: (id: string) => Promise<PayRequest>;
  pay: (id: string, buyer: AgreedBuyer & { deliveryAddress: string }) => Promise<{ checkoutUrl: string }>;
}

const longDay = (day: string): string => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));

const manualOrder: PayKind = {
  read: readManualPayToken,
  async load(id) {
    const { row, vendor, lines, state, orderStatus } = await manualOrdersService.forBuyer(id);
    const open = state === "LINK_WAITING" || orderStatus === "PENDING";
    return {
      storeName: vendor.storeName, title: "Your order", currency: row.currency,
      when: `${longDay(dateToDay(row.date))}, ${row.fromTime} to ${row.toTime}`,
      handover: row.stall ? `Collect at ${row.stall.name}. Show the code you get after you pay.` : row.fulfilment === "COLLECTION" ? "You collect. We show you the address once you've paid." : row.deliveryAddress ? `Delivered to ${row.deliveryAddress}` : "Delivered to you",
      lines: lines.map((line) => ({ name: mealLineTitle(line), quantity: line.quantity, totalInCents: line.totalInCents, note: line.note })),
      extras: row.deliveryFeeInCents > 0 ? [{ name: "Delivery", totalInCents: row.deliveryFeeInCents }] : [],
      totalInCents: row.subtotalInCents + row.deliveryFeeInCents,
      buyerName: row.buyerName,
      askAddress: row.fulfilment === "LOCAL_DELIVERY" && !row.deliveryAddress,
      closed: open ? null
        : state === "LINK_EXPIRED" ? "This payment link has ended. Ask the cook for a new one."
        : state === "CANCELLED" ? "This order was cancelled."
        : "This order is already paid. If you paid by card, your receipt is in your email.",
    };
  },
  pay: (id, buyer) => manualOrdersService.pay(id, buyer),
};

/** Each kind of payment link signs its own tokens, so one kind can never open another. */
const payKinds: PayKind[] = [manualOrder];

function find(token: string): { kind: PayKind; id: string } {
  for (const kind of payKinds) {
    const id = kind.read(token);
    if (id) return { kind, id };
  }
  throw new AppError("This link doesn't work", 404);
}

function renderClosed(title: string, text: string): string {
  return `${baseStyles(`${title} | Eki`, title, NO_INDEX)}
  <div class="shell" style="display:flex;align-items:center;justify-content:center;min-height:100vh">
    <div class="empty-state" style="max-width:460px"><h1 style="margin:0 0 10px;font-size:26px;color:#111827">${esc(title)}</h1><p style="margin:0">${esc(text)}</p></div>
  </div>
</body>
</html>`;
}

const STYLES = `<style>
    .pay{max-width:520px;margin:0 auto;padding:20px 16px 48px}
    .pay h1{margin:0 0 4px;font-size:26px;letter-spacing:-.02em}
    .pay-sub{margin:0 0 18px;font-size:15px;color:#4b5563}
    .pay-box{margin-bottom:16px;padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
    .pay-line{display:flex;justify-content:space-between;gap:16px;padding:8px 0;font-size:15px}
    .pay-line+.pay-line{border-top:1px solid #ecf1ed}
    .pay-line small{display:block;font-size:13px;color:#6b7280}
    .pay-line strong{white-space:nowrap}
    .pay-total{font-size:18px;font-weight:800}
    .pay form label{display:block;margin-bottom:12px;font-size:13px;font-weight:600}
    .pay form input{display:block;width:100%;min-height:48px;margin-top:4px;padding:0 12px;border:1px solid #cbd8ce;border-radius:8px;font:inherit;font-size:16px}
    .pay-two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .pay form button{width:100%;min-height:52px;border:0;border-radius:10px;background:#134f3b;color:#fff;font:inherit;font-size:16px;font-weight:700;cursor:pointer}
    .pay form button:disabled{opacity:.6;cursor:default}
    .pay-note{margin:12px 0 0;font-size:14px;color:#b42318}
    .pay-note:empty{display:none}
    .pay-small{margin:12px 0 0;font-size:13px;color:#6b7280;text-align:center}
    .pay form input:focus-visible,.pay form button:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

function renderPay(request: PayRequest, token: string, giftCard: string): string {
  const money = (cents: number) => esc(formatMoney(cents / 100, request.currency));
  const [firstName, ...rest] = request.buyerName.split(" ");
  const field = (name: string, label: string, type: string, autocomplete: string, value = "") => `<label>${label}<input name="${name}" type="${type}" autocomplete="${autocomplete}" value="${esc(value)}" required /></label>`;
  return `${baseStyles(`Pay ${request.storeName} | Eki`, `Pay ${request.storeName}`, NO_INDEX)}
  ${STYLES}
  <div class="shell">
    ${renderTopbar(`<span class="top-btn">Payment</span>`)}
    <main class="pay">
      <h1>${esc(request.title)}</h1>
      <p class="pay-sub">from ${esc(request.storeName)}</p>
      <div class="pay-box">
        <strong style="display:block;font-size:16px">${esc(request.when)}</strong>
        <span style="font-size:14px;color:#4b5563">${esc(request.handover)}</span>
      </div>
      <div class="pay-box">
        ${request.lines.map((line) => `<div class="pay-line"><span>${line.quantity > 1 ? `${line.quantity} × ` : ""}${esc(line.name)}${line.note ? `<small>${esc(line.note)}</small>` : ""}</span><strong>${money(line.totalInCents)}</strong></div>`).join("")}
        ${request.extras.map((line) => `<div class="pay-line"><span>${esc(line.name)}</span><strong>${money(line.totalInCents)}</strong></div>`).join("")}
        <div class="pay-line pay-total"><span>To pay</span><strong>${money(request.totalInCents)}</strong></div>
      </div>
      <form id="pay-form" class="pay-box" novalidate>
        <div class="pay-two">${field("firstName", "First name", "text", "given-name", firstName)}${field("lastName", "Last name", "text", "family-name", rest.join(" "))}</div>
        ${field("email", "Email for your receipt", "email", "email")}
        ${field("phone", "Phone", "tel", "tel")}
        ${request.askAddress ? field("deliveryAddress", "Delivery address", "text", "street-address") : ""}
        ${giftCard}
        <button type="submit" id="pay-send">Pay ${money(request.totalInCents)}</button>
        <p class="pay-note" id="pay-note" role="alert"></p>
        <p class="pay-small">You pay by card on the next page. No account needed.<br />${TERMS_LINKS}</p>
      </form>
    </main>
  </div>
  <script>
    (function(){
      var form = document.getElementById('pay-form');
      var note = document.getElementById('pay-note');
      var button = document.getElementById('pay-send');
      form.addEventListener('submit', function(event){
        event.preventDefault();
        var body = {}; var missing = null;
        Array.prototype.forEach.call(form.elements, function(input){
          if(!input.name) return;
          body[input.name] = input.value.trim();
          if(!missing && input.required && (!body[input.name] || !input.checkValidity())) missing = input;
        });
        if(missing){ note.textContent = 'Check this: ' + missing.closest('label').firstChild.textContent.toLowerCase() + '.'; missing.focus(); return; }
        note.textContent = ''; button.disabled = true;
        fetch('/api/public/pay/' + ${scriptJson(token)}, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
          .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'The payment page did not open. Please try again.'); return data; }); })
          .then(function(data){ location.href = data.checkoutUrl; })
          .catch(function(error){ button.disabled = false; note.textContent = error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message; });
      });
      window.addEventListener('pageshow', function(){ button.disabled = false; });
    })();
  </script>
</body>
</html>`;
}

export async function getPayPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Robots-Tag", "noindex");
  const token = String(request.params.token ?? "");
  try {
    const { kind, id } = find(token);
    const details = await kind.load(id);
    response.status(200).send(details.closed ? renderClosed("Nothing to pay", details.closed) : renderPay(details, token, await giftCardBox(details.currency)));
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode !== 404) throw error;
    response.status(404).send(renderClosed("This link doesn't work", "Check you have the whole link, or ask the seller to send it again."));
  }
}

export async function postPay(request: Request, response: Response): Promise<void> {
  const { kind, id } = find(String(request.params.token ?? ""));
  const body = (request.body ?? {}) as Record<string, unknown>;
  const read = (name: string, label: string, max: number, required = true): string => {
    const raw = body[name];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (required && !value) throw new AppError(`${label} is required`, 400);
    if (value.length > max) throw new AppError(`${label} is too long`, 400);
    return value;
  };
  const email = read("email", "Email", 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError("Enter a valid email", 400);
  const { checkoutUrl } = await kind.pay(id, {
    signedInUserId: request.user?.id, email, phone: read("phone", "Phone", 40), firstName: read("firstName", "First name", 60), lastName: read("lastName", "Last name", 60),
    country: "", deliveryAddress: read("deliveryAddress", "Delivery address", 300, false),
  });
  response.status(201).json({ checkoutUrl });
}
