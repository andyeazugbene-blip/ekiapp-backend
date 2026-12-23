import type { Request, Response } from "express";
import type { OrderStatus } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { warningsFor } from "../home-cook/food-incidents.service";
import { handoverService } from "../home-cook/handover.service";
import { buyerHandoverOf, type BuyerHandover } from "../home-cook/meal-handover";
import { partLine } from "../products/kit-contents";
import { readKitParts } from "../products/kit-stock";
import { giftOfOrder, payerGift, readGiftToken, type PayerGift } from "./gifts";
import { directionsLink, ORDER_ACTION_STYLES } from "./order-actions";
import { esc } from "./page-widgets";
import { NO_INDEX, scriptJson } from "./public-seo";
import { baseStyles, renderTopbar } from "./public-stores.page";

const ENDED: OrderStatus[] = ["CANCELLED", "REFUNDED", "FAILED"];
const DONE: OrderStatus[] = ["DELIVERED", "COMPLETED"];

interface GiftLine { name: string; quantity: number; contains: string[]; mayContain: string[]; isMeal: boolean; inside: string[] }
export interface GiftOrderView { id: string; kitchen: string; ended: boolean; done: boolean; status: string; handover: BuyerHandover | null; address: string | null; lines: GiftLine[]; warnings: string[] }
export interface GiftView { recipientName: string; fromName: string; note: string | null; orders: GiftOrderView[] }

/** What the person getting the food may see. Prices, the payer's details and the order number are never read into it. */
export async function giftView(giftId: string): Promise<GiftView | null> {
  const gift = await prisma.orderGift.findUnique({
    where: { id: giftId },
    include: { checkout: { select: { orders: { where: { status: { notIn: ["PENDING", "FAILED"] } }, orderBy: [{ fulfilOn: "asc" }, { fulfilFrom: "asc" }, { createdAt: "asc" }], include: { items: { select: { productId: true, productTitle: true, quantity: true, mealSnapshot: true, kitParts: true } } } } } } },
  });
  const paid = gift?.checkout.orders ?? [];
  if (!gift || paid.length === 0) return null;
  const vendors = new Map((await prisma.vendor.findMany({ where: { id: { in: paid.flatMap((order) => order.vendorId ?? []) } }, select: { id: true, storeName: true } })).map((vendor) => [vendor.id, vendor.storeName]));
  const orders = await Promise.all(paid.map(async (order): Promise<GiftOrderView> => {
    const ended = ENDED.includes(order.status);
    const done = DONE.includes(order.status);
    const handover = ended ? null : await buyerHandoverOf(order);
    return {
      id: order.id, kitchen: vendors.get(order.vendorId ?? "") ?? "the kitchen", ended, done, handover,
      status: done ? "You have your food" : order.status === "DISPATCHED" || order.status === "IN_TRANSIT" ? (handover?.kind === "COLLECTION" ? "Ready to collect" : "On its way") : "Being prepared",
      // Addresses are only useful until the food has arrived.
      address: ended || done ? null : handover ? handover.address : order.deliveryAddress,
      lines: order.items.map((item) => {
        const snapshot = (item.mealSnapshot ?? null) as { allergens?: string[]; mayContain?: string[] } | null;
        return { name: item.productTitle, quantity: item.quantity, isMeal: snapshot !== null, contains: snapshot?.allergens ?? [], mayContain: snapshot?.mayContain ?? [], inside: readKitParts(item.kitParts).flatMap((part) => [partLine({ ...part, quantity: part.quantity * item.quantity }), ...(part.about ? [part.about] : [])]) };
      }),
      warnings: await warningsFor(order),
    };
  }));
  return { recipientName: gift.recipientName, fromName: gift.fromName, note: gift.note, orders };
}

function renderLine(line: GiftLine): string {
  return `<li><strong>${line.quantity} × ${esc(line.name)}</strong>
      ${line.isMeal ? `<span>${line.contains.length > 0 ? `Contains: ${esc(line.contains.join(", "))}` : "No listed allergens"}</span>${line.mayContain.length > 0 ? `<span>May contain: ${esc(line.mayContain.join(", "))}</span>` : ""}` : ""}
      ${line.inside.map((text) => `<span>${esc(text)}</span>`).join("")}</li>`;
}

function renderOrder(order: GiftOrderView, from: string): string {
  const warnings = order.warnings.map((text) => `<section class="oa gift-warning" role="alert"><h2>Please don't eat this food</h2><p>${esc(text)}</p></section>`).join("");
  if (order.ended) return `${warnings}<section class="oa"><h2>This gift is closed</h2><p>If you haven't had your food from ${esc(order.kitchen)}, it isn't coming. ${esc(from)} can tell you more.</p></section>`;
  const { handover } = order;
  return `${warnings}<section class="oa">
      <h2>${esc(order.status)}</h2>
      ${handover ? `<p>${esc(handover.label)}: <strong>${esc(handover.when)}</strong></p>` : ""}
      ${handover?.place && order.address ? `<p><strong>${esc(handover.place)}</strong></p>` : ""}
      ${order.address ? `<p>${esc(order.address)}</p>` : ""}
      ${handover && order.address ? directionsLink(handover) : ""}
      ${handover?.note && !order.done ? `<p>${esc(handover.note)}</p>` : ""}
      ${handover?.code ? `<p style="margin-bottom:0">Your ${handover.kind === "COLLECTION" ? "collection" : "delivery"} code</p><strong class="oa-code">${esc(handover.code)}</strong><p>Show this when you get your food, not before.</p>` : ""}
      ${handover?.canArrive ? `<div class="oa-row"><button type="button" data-order="${esc(order.id)}">I'm outside now</button></div>` : ""}
    </section>
    <section class="oa"><h2>Your food from ${esc(order.kitchen)}</h2><ul class="gift-food">${order.lines.map(renderLine).join("")}</ul>
      <p class="gift-small">If you have an allergy and aren't sure, ask ${esc(from)} to check with the kitchen before you eat.</p></section>`;
}

const STYLES = `<style>
    .gift-wrap{max-width:560px;margin:0 auto;padding:20px 14px 48px}
    .gift-head{padding:28px 22px;border-radius:16px;background:#134f3b;color:#fff}
    .gift-head h1{margin:0;font-size:26px;line-height:1.2;font-weight:800;color:#fff;overflow-wrap:anywhere}
    .gift-head p{margin:10px 0 0;font-size:16px;line-height:1.5;color:#fff;white-space:pre-line;overflow-wrap:anywhere}
    .gift-food{list-style:none;margin:0;padding:0}
    .gift-food li{padding:12px 0;border-top:1px solid #ecf1ed;font-size:15px}
    .gift-food li:first-child{border-top:0;padding-top:4px}
    .gift-food strong,.gift-food span{display:block;overflow-wrap:anywhere}
    .gift-food span{margin-top:4px;font-size:14px;line-height:1.45;color:#374151}
    .oa .gift-small{margin:10px 0 0;font-size:13px}
    .oa.gift-warning{border:2px solid #b42318;background:#fef3f2}
    .oa.gift-warning h2{color:#b42318}
  </style>`;

function shell(title: string, body: string): string {
  return `${baseStyles(title, "Your food gift", `${NO_INDEX}<meta property="og:title" content="${esc(title)}" />${ORDER_ACTION_STYLES}${STYLES}`)}
  <div class="shell">${renderTopbar("", "A gift for you")}<main class="gift-wrap">${body}</main></div></body></html>`;
}

export function renderGiftPage(gift: GiftView, token: string): string {
  const orders = gift.orders.map((order) => renderOrder(order, gift.fromName)).join("");
  return shell(`A gift from ${gift.fromName}`, `<header class="gift-head"><h1>${esc(gift.recipientName)}, ${esc(gift.fromName)} sent you food</h1>${gift.note ? `<p>${esc(gift.note)}</p>` : ""}</header>
      ${orders}<p class="oa-note" id="gift-say" role="status"></p>
      <p class="gift-small" style="margin-top:16px;font-size:13px;color:#4b5563">Anyone with this link can see this page, so keep it to yourself. Eki won't contact you.</p>
      <script>
        document.querySelectorAll('[data-order]').forEach(function(button){
          button.addEventListener('click', function(){
            var say = document.getElementById('gift-say');
            button.disabled = true; say.className = 'oa-note'; say.textContent = 'One moment...';
            fetch('/api/public/gifts/' + ${scriptJson(token)} + '/arrived', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ orderId: button.getAttribute('data-order') }) })
              .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'That did not work. Please try again.'); say.textContent = 'We told the cook you are outside.'; }); })
              .catch(function(error){ button.disabled = false; say.className = 'oa-note is-error'; say.textContent = error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message; });
          });
        });
      </script>`);
}

export async function getGiftPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Robots-Tag", "noindex");
  const token = String(request.params.token ?? "");
  const id = readGiftToken(token);
  const gift = id ? await giftView(id) : null;
  if (!gift) {
    response.status(404).send(shell("Gift not found", `<section class="oa"><h2>We can't find this gift</h2><p>Check you have the whole link, or ask the person who sent it to send it again.</p></section>`));
    return;
  }
  response.status(200).send(renderGiftPage(gift, token));
}

export async function postGiftArrived(request: Request, response: Response): Promise<void> {
  const id = readGiftToken(String(request.params.token ?? ""));
  const orderId = typeof request.body?.orderId === "string" ? request.body.orderId : "";
  const order = id ? await prisma.order.findFirst({ where: { id: orderId, checkout: { gift: { id } } } }) : null;
  if (!order) throw new AppError("Gift not found", 404);
  response.status(200).json(await handoverService.buyerArrived(order));
}

/** For the payer, on the confirmation and order pages. */
export function renderPayerGift(gift: PayerGift | null): string {
  if (!gift) return "";
  const words = `${gift.fromName} sent you food. See what it is and when you get it: ${gift.url}`;
  return `${ORDER_ACTION_STYLES}<section class="oa" id="payer-gift" style="text-align:left;max-width:520px;margin:18px auto;border-color:#134f3b">
      <h2>Send ${esc(gift.recipientName)} their gift page</h2>
      <p>It shows the food, allergens, time and code. It has no prices. We don't contact them, so please send it yourself.</p>
      <div class="oa-row"><a id="gift-whatsapp" href="https://wa.me/?text=${encodeURIComponent(words)}" target="_blank" rel="noopener noreferrer" style="flex:1 1 180px;display:flex;align-items:center;justify-content:center;min-height:48px;padding:0 16px;border-radius:10px;background:#134f3b;color:#fff;font-size:15px;font-weight:700">Send on WhatsApp</a>
        <button type="button" class="second" id="gift-copy">Copy link</button></div>
      <p style="margin:12px 0 0"><a href="${esc(gift.url)}" style="font-weight:700;text-decoration:underline">See what they see</a></p>
      <p class="oa-note" id="gift-copied" role="status"></p>
      <script>document.getElementById('gift-copy').addEventListener('click', function(){
        var say = document.getElementById('gift-copied'), link = ${scriptJson(gift.url)};
        function shown(){ say.textContent = 'Copy this link: ' + link; }
        if(navigator.clipboard) navigator.clipboard.writeText(link).then(function(){ say.textContent = 'Link copied.'; }, shown); else shown();
      });</script>
    </section>`;
}
/** `justPaid` is for the page after payment, which can open a moment before our own record changes. */
export async function payerGiftSection(orderId: string, justPaid = false): Promise<string> {
  const [gift, order] = await Promise.all([giftOfOrder(orderId), prisma.order.findUnique({ where: { id: orderId }, select: { status: true } })]);
  return order ? renderPayerGift(payerGift(gift, justPaid ? "PAID" : order.status)) : "";
}

/** Handbook F06 at checkout. Only what the cook or driver needs, and nothing that lets anyone message the recipient. */
export function renderGiftFields(): string {
  return `<div class="form-card" id="gift-card">
              <label class="permission"><input type="checkbox" id="gift-on" aria-controls="gift-fields" /><span><strong id="gift-label">Send this as a gift</strong><br />They get a private page with the food, allergens, time and code. No prices.</span></label>
              <div id="gift-fields" hidden style="margin-top:14px">
                <div class="grid-2">
                  <label class="field"><span>Who is it for?</span><input name="giftFor" maxlength="60" autocomplete="off" required disabled /></label>
                  <label class="field"><span>Who is it from?</span><input name="giftFrom" maxlength="60" autocomplete="off" required disabled /></label>
                  <label class="field field-full"><span>Their phone number (optional). Only the seller sees it, to find them on the day.</span><input name="giftPhone" type="tel" maxlength="30" autocomplete="off" disabled /></label>
                  <label class="field field-full"><span>Your message (optional)</span><textarea name="giftNote" maxlength="300" rows="3" disabled style="width:100%;padding:10px 12px;border:1px solid #dbe7dd;border-radius:6px;font:inherit;font-size:16px;resize:vertical"></textarea></label>
                </div>
                <p style="margin:12px 0 0;font-size:13px;line-height:1.5;color:#374151">Ask them about allergies before you pay. After you pay, you send them the page yourself. We don't contact them.</p>
              </div>
            </div>`;
}

/** Runs inside the checkout page's own script, where `form` is the checkout form. */
export const GIFT_JS = `
      var giftOn = document.getElementById('gift-on');
      function fitGift(){
        if(!giftOn) return;
        var on = giftOn.checked, box = document.getElementById('gift-fields');
        box.hidden = !on;
        box.querySelectorAll('input,textarea').forEach(function(field){ field.disabled = !on; });
        if(on && !form.elements.giftFrom.value) form.elements.giftFrom.value = String(form.elements.firstName.value || '').trim();
        document.getElementById('address-title').textContent = on ? "Their delivery address" : 'Delivery address';
        // A saved address is the payer's own, so the browser shouldn't offer it for a gift.
        document.querySelectorAll('#address-card input').forEach(function(field){
          if(!field.dataset.fill) field.dataset.fill = field.getAttribute('autocomplete') || 'on';
          field.setAttribute('autocomplete', on ? 'off' : field.dataset.fill);
        });
      }
      function readGift(){
        if(!giftOn || !giftOn.checked) return undefined;
        function text(name){ return String(form.elements[name].value || '').trim(); }
        return { recipientName: text('giftFor'), fromName: text('giftFrom'), recipientPhone: text('giftPhone') || undefined, note: text('giftNote') || undefined };
      }
      if(giftOn){ giftOn.addEventListener('change', function(){ fitGift(); if(giftOn.checked) form.elements.giftFor.focus(); }); fitGift(); }`;
