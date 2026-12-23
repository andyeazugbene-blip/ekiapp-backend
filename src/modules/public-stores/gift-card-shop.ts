/** Buying an Eki gift card on the web: "Give a taste of home" (handbook 5a, F07). */
import type { Request, Response } from "express";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { stripe } from "../../lib/stripe";
import { AppError } from "../../shared/errors/app-error";
import { giftCardValidityMonths } from "../gift-cards/gift-card-code";
import { giftCardsAtCheckoutOn } from "../gift-cards/gift-card-payment";
import { TERMS_LINKS } from "./menu-widgets";
import { esc } from "./page-widgets";
import { NO_INDEX } from "./public-seo";
import { baseStyles, formatMoney, renderTopbar } from "./public-stores.page";
import { ensureGuestBuyer } from "./public-stores.service";
import { bodyOf, readBuyer } from "./stall-page";

const STYLES = `<style>
    .gs{max-width:560px;margin:0 auto;padding:20px 16px 48px}
    .gs-head{padding:28px 22px;border-radius:16px;background:#134f3b;color:#fff}
    .gs-head h1{margin:0;font-size:28px;line-height:1.2;color:#fff}
    .gs-head p{margin:10px 0 0;font-size:16px;line-height:1.5;color:#fff}
    .gs form,.gs-box{margin-top:16px;padding:18px 16px;border:1px solid #dbe7dd;border-radius:14px;background:#fff}
    .gs fieldset{margin:0 0 18px;padding:0;border:0}
    .gs legend{padding:0;margin-bottom:10px;font-size:17px;font-weight:800;color:#111827}
    .gs-values{display:grid;grid-template-columns:repeat(auto-fill,minmax(128px,1fr));gap:10px}
    .gs-values label{position:relative;display:block}
    .gs-values input{position:absolute;opacity:0;inset:0;width:100%;height:100%;cursor:pointer}
    .gs-values span{display:flex;flex-direction:column;justify-content:center;min-height:64px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:12px;font-size:19px;font-weight:800;color:#111827}
    .gs-values small{font-size:13px;font-weight:500;color:#4b5563}
    .gs-values input:checked+span{border:2px solid #134f3b;background:#e4f2e8}
    .gs-values input:focus-visible+span{outline:3px solid #f59e0b;outline-offset:2px}
    .gs .line{display:block;margin-bottom:12px;font-size:14px;font-weight:600;color:#111827}
    .gs .line input,.gs .line textarea{display:block;width:100%;min-height:48px;margin-top:4px;padding:12px;border:1px solid #cbd8ce;border-radius:8px;font:inherit;font-size:16px}
    .gs .line textarea{min-height:92px;resize:vertical}
    .gs-two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .gs-pay{width:100%;min-height:52px;border:0;border-radius:10px;background:#134f3b;color:#fff;font:inherit;font-size:17px;font-weight:700;cursor:pointer}
    .gs-pay:disabled{opacity:.6;cursor:default}
    .gs-say{margin:12px 0 0;font-size:15px;color:#b42318}
    .gs-say:empty{display:none}
    .gs ul{margin:0;padding-left:20px;font-size:15px;line-height:1.6;color:#374151}
    .gs-small{margin:12px 0 0;font-size:13px;line-height:1.5;color:#4b5563}
    .gs h2{margin:0 0 8px;font-size:19px;color:#111827}
    .gs input:focus-visible,.gs textarea:focus-visible,.gs button:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

const page = (title: string, inner: string, head = ""): string => `${baseStyles(`${title} | Eki`, "Send someone a gift card for home cooked food on Eki.", head)}
  ${STYLES}
  <div class="shell">
    ${renderTopbar(`<span class="top-btn">Gift cards</span>`)}
    <main class="gs">${inner}</main>
  </div>
</body>
</html>`;

const money = (cents: number, currency: string): string => formatMoney(cents / 100, currency);

async function onSale() {
  if (!(await giftCardsAtCheckoutOn())) return [];
  return prisma.giftCard.findMany({ where: { isActive: true, archivedAt: null }, orderBy: [{ currency: "asc" }, { priceAmount: "asc" }], select: { id: true, title: true, priceAmount: true, currency: true }, take: 24 });
}

const months = () => giftCardValidityMonths();

function renderShop(cards: Awaited<ReturnType<typeof onSale>>, cancelled: boolean): string {
  if (cards.length === 0) return page("Gift cards", `<div class="gs-box"><h2>Gift cards aren't on sale right now</h2><p class="gs-small">Please look again soon. A gift card you already have still works.</p></div>`);
  const oneCurrency = new Set(cards.map((card) => card.currency.toLowerCase())).size === 1;
  return page("Give a taste of home", `<div class="gs-head"><h1>Give a taste of home</h1><p>Send an Eki gift card by email. They choose the kitchen and the food.</p></div>
      <form id="gs-form" novalidate>
        ${cancelled ? `<p class="gs-small" style="margin:0 0 14px">You left the payment page. Nothing was charged.</p>` : ""}
        <fieldset><legend>Choose a value</legend><div class="gs-values">${cards.map((card, index) => `<label><input type="radio" name="giftCardId" value="${esc(card.id)}" data-price="${esc(money(card.priceAmount, card.currency))}"${index === 0 ? " checked" : ""} /><span>${esc(money(card.priceAmount, card.currency))}${oneCurrency ? "" : `<small>${esc(card.currency.toUpperCase())}</small>`}</span></label>`).join("")}</div></fieldset>
        <fieldset><legend>Who is it for?</legend>
          <label class="line">Their name<input name="recipientName" autocomplete="off" maxlength="80" /></label>
          <label class="line">Their email<input name="recipientEmail" type="email" autocomplete="off" maxlength="254" /></label>
          <label class="line">A note (optional)<textarea name="message" maxlength="300"></textarea></label>
        </fieldset>
        <fieldset><legend>Your details</legend>
          <div class="gs-two"><label class="line">First name<input name="firstName" autocomplete="given-name" maxlength="60" /></label><label class="line">Last name<input name="lastName" autocomplete="family-name" maxlength="60" /></label></div>
          <label class="line">Email for your receipt<input name="email" type="email" autocomplete="email" maxlength="254" /></label>
          <label class="line">Phone<input name="phone" type="tel" autocomplete="tel" maxlength="40" /></label>
        </fieldset>
        <fieldset style="margin-bottom:14px"><legend>What it can be used for</legend><ul>
          <li>Meals, private chefs, events and tickets on Eki, paid on the web.</li>
          <li>Kitchens that sell in the same currency as the card.</li>
          <li>One order or several, until nothing is left.</li>
          <li>Valid for ${months()} months. It can't be swapped for cash.</li></ul></fieldset>
        <button class="gs-pay" type="submit">Buy gift card</button>
        <p class="gs-say" id="gs-say" role="alert"></p>
        <p class="gs-small">You pay by card on the next page. We send the gift card as soon as the payment is confirmed. ${TERMS_LINKS}</p>
      </form>
      <script>(function(){
        var form = document.getElementById('gs-form'), button = form.querySelector('.gs-pay'), box = document.getElementById('gs-say'), names = ['recipientName','recipientEmail','firstName','lastName','email','phone'];
        function label(){ var on = form.querySelector('input[name=giftCardId]:checked'); button.textContent = on ? 'Buy gift card · ' + on.getAttribute('data-price') : 'Buy gift card'; }
        function read(name){ return String(form.elements[name].value || '').trim(); }
        form.addEventListener('change', label);
        form.addEventListener('input', function(){ box.textContent = ''; });
        form.addEventListener('submit', function(event){
          event.preventDefault();
          var on = form.querySelector('input[name=giftCardId]:checked');
          var gap = names.find(function(name){ return !read(name) || !form.elements[name].checkValidity(); });
          if(gap){ box.textContent = 'Check this: ' + form.elements[gap].closest('label').firstChild.textContent.toLowerCase() + '.'; form.elements[gap].focus(); return; }
          var body = { giftCardId:on.value, message:read('message') };
          names.forEach(function(name){ body[name] = read(name); });
          button.disabled = true; button.textContent = 'One moment...'; box.textContent = '';
          fetch('/api/public/gift-cards/buy', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) })
            .then(function(r){ return r.json().catch(function(){ return {}; }).then(function(d){ if(!r.ok) throw new Error(d.message || d.error || 'The payment page did not open. Please try again.'); return d; }); })
            .then(function(d){ location.href = d.checkoutUrl; })
            .catch(function(e){ button.disabled = false; label(); box.textContent = e.message === 'Failed to fetch' ? 'No connection. Please try again.' : e.message; });
        });
        window.addEventListener('pageshow', function(){ button.disabled = false; label(); });
      })();</script>`);
}

/** "Paid" is only ever read from our own record, which Stripe's confirmation writes. */
async function renderAfter(sessionId: string): Promise<string | null> {
  const session = await stripe.checkout.sessions.retrieve(sessionId).catch(() => null);
  if (session?.metadata?.kind !== "gift_card_purchase") return null;
  const bought = await prisma.purchasedGiftCard.findUnique({ where: { id: session.metadata.purchasedGiftCardId ?? "" }, select: { paidAt: true, amount: true, currency: true, recipientName: true, recipientEmail: true } });
  if (!bought) return null;
  if (bought.paidAt) {
    return page("Gift card sent", `<div class="gs-head"><h1>Your gift is on its way</h1><p>We sent a ${esc(money(bought.amount, bought.currency))} gift card to ${esc(bought.recipientName ?? "them")} at ${esc(bought.recipientEmail ?? "their email")}.</p></div>
      <div class="gs-box"><h2>What happens next</h2><ul><li>They get an email with the code and your note.</li><li>Your receipt is in your email.</li><li>If it doesn't arrive, ask them to look in spam, then <a href="/support">contact us</a>.</li></ul><p class="gs-small"><a href="/gift-cards">Buy another gift card</a></p></div>`, NO_INDEX);
  }
  if (session.payment_status !== "paid") return page("Not paid yet", `<div class="gs-box"><h2>This gift card isn't paid for</h2><p class="gs-small">Nothing was sent. <a href="/gift-cards">Go back and try again</a>.</p></div>`, NO_INDEX);
  return page("Confirming your payment", `<div class="gs-box"><h2>We're confirming your payment</h2><p class="gs-small">This usually takes a few seconds. This page updates on its own. You don't need to pay again.</p></div>`, `${NO_INDEX}<meta http-equiv="refresh" content="5" />`);
}

export async function getGiftCardShop(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  const sessionId = typeof request.query.paid === "string" ? request.query.paid.trim() : "";
  if (sessionId) {
    const after = await renderAfter(sessionId);
    response.status(after ? 200 : 404).send(after ?? page("Not found", `<div class="gs-box"><h2>We can't find this gift card</h2><p class="gs-small">Check your email for the receipt, or <a href="/support">contact us</a>.</p></div>`, NO_INDEX));
    return;
  }
  response.status(200).send(renderShop(await onSale(), request.query.cancelled === "true"));
}

export async function postBuyGiftCard(request: Request, response: Response): Promise<void> {
  const body = bodyOf(request);
  const buyer = readBuyer(request);
  const recipientName = typeof body.recipientName === "string" ? body.recipientName.trim() : "";
  const recipientEmail = typeof body.recipientEmail === "string" ? body.recipientEmail.trim().toLowerCase() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!recipientName || recipientName.length > 80) throw new AppError("Add their name", 400);
  if (recipientEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) throw new AppError("Enter a valid email for them", 400);
  if (message.length > 300) throw new AppError("The note is too long", 400);
  const card = (await onSale()).find((entry) => entry.id === body.giftCardId);
  if (!card) throw new AppError("This gift card isn't on sale any more. Choose another value.", 409, undefined, "GIFT_CARD_NOT_ON_SALE");

  const owner = await ensureGuestBuyer(buyer);
  const bought = await prisma.purchasedGiftCard.create({
    data: { buyerId: owner.id, giftCardId: card.id, recipientEmail, recipientName, message: message || null, amount: card.priceAmount, currency: card.currency, status: "PENDING_PAYMENT" },
    select: { id: true },
  });
  const base = process.env.FRONTEND_URL ?? "https://www.culinarytales.app";
  const metadata = { kind: "gift_card_purchase", buyerId: owner.id, purchasedGiftCardId: bought.id, giftCardId: card.id };
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      customer_email: owner.email,
      success_url: `${base}/gift-cards?paid={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}/gift-cards?cancelled=true`,
      metadata,
      payment_intent_data: { metadata },
      line_items: [{ quantity: 1, price_data: { currency: card.currency.toLowerCase(), unit_amount: card.priceAmount, product_data: { name: `Eki gift card for ${recipientName}`.slice(0, 250) } } }],
    }, { idempotencyKey: `gift-card-${bought.id}` });
    if (!session.url) throw new Error("No payment page");
    response.status(201).json({ checkoutUrl: session.url });
  } catch (error) {
    await prisma.purchasedGiftCard.update({ where: { id: bought.id }, data: { status: "CANCELLED", statusReason: "Payment could not be started", statusChangedAt: new Date() } }).catch(() => undefined);
    logger.error("Could not open a gift card payment page", { purchasedGiftCardId: bought.id, errorMessage: error instanceof Error ? error.message : String(error) });
    throw new AppError("The payment page didn't open. Please try again.", 502, undefined, "PAYMENT_PAGE_FAILED");
  }
}
