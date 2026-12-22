import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { launchSettingsService } from "../admin/launch-settings.service";
import { otpService } from "../auth/otp.service";
import { messagesService } from "../messages/messages.service";
import { questionUrl, readQuestionToken } from "../messages/web-question-email";
import { ensureEmailAccount } from "./guest-account";
import { readOrderTrackToken } from "./order-track-link";
import { esc, type WebStoreFeatures } from "./page-widgets";
import { scriptJson, storeUrl } from "./public-seo";
import { baseStyles, renderTopbar } from "./public-stores.page";
import type { PublicStore } from "./public-stores.types";

const MAX_TEXT = 1000;
/** From one person to one store in a day, so a web form can't be used to flood a seller. */
const MAX_A_DAY = 20;

const textOf = (value: unknown): string => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new AppError("Write your question first.", 400);
  if (text.length > MAX_TEXT) throw new AppError(`Keep it under ${MAX_TEXT} letters.`, 400);
  return text;
};

async function openStore(slug: string) {
  if (!(await launchSettingsService.isOn("WEB_QUESTIONS"))) throw new AppError("Messages from the web aren't available right now.", 403, undefined, "WEB_QUESTIONS_OFF");
  const vendor = await prisma.vendor.findUnique({ where: { storeSlug: slug }, select: { id: true, userId: true, storeName: true, isTest: true, isSuspended: true } });
  if (!vendor || vendor.isSuspended) throw new AppError("Store not found", 404);
  if (vendor.isTest) throw new AppError("This is a demo store and can't be messaged from the web.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
  return vendor;
}

async function send(senderId: string, conversationId: string, text: string): Promise<void> {
  const sent = await prisma.message.count({ where: { conversationId, senderId, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } } });
  if (sent >= MAX_A_DAY) throw new AppError("You've sent a lot of messages today. Please wait for an answer.", 429, undefined, "TOO_MANY_MESSAGES");
  await messagesService.sendMessage(senderId, conversationId, { text });
}

export async function requestQuestionCode(slug: string, email: string, body: unknown): Promise<void> {
  textOf((body as { text?: unknown } | null)?.text);
  await openStore(slug);
  await otpService.sendOtp(email, "store_question");
}

export async function sendQuestion(slug: string, email: string, code: string, body: unknown): Promise<{ sent: true; url: string }> {
  const text = textOf((body as { text?: unknown } | null)?.text);
  const vendor = await openStore(slug);
  await otpService.verifyOtp(email, code, "store_question");
  const account = await ensureEmailAccount(email);
  if (account.id === vendor.userId) throw new AppError("This is your own store.", 400);
  const conversation = await messagesService.createConversation(account.id, { participantId: vendor.userId });
  await prisma.conversation.update({ where: { id: conversation.id }, data: { askedOnWeb: true } });
  await send(account.id, conversation.id, text);
  return { sent: true, url: questionUrl(conversation.id) };
}

/** The link belongs to the person who asked, never to the seller. */
async function readThread(token: string) {
  const id = readQuestionToken(token);
  const conversation = id ? await prisma.conversation.findUnique({ where: { id } }) : null;
  if (!conversation?.askedOnWeb) return null;
  const vendor = await prisma.vendor.findFirst({ where: { userId: { in: [conversation.participantA, conversation.participantB] } }, select: { userId: true, storeName: true, storeSlug: true, isSuspended: true } });
  if (!vendor) return null;
  const buyerId = conversation.participantA === vendor.userId ? conversation.participantB : conversation.participantA;
  return { conversation, vendor, buyerId };
}

export async function postQuestionReply(request: Request, response: Response): Promise<void> {
  const thread = await readThread(String(request.params.token ?? ""));
  if (!thread) throw new AppError("This link isn't valid.", 404);
  await send(thread.buyerId, thread.conversation.id, textOf(request.body?.text));
  response.status(200).json({ sent: true });
}

/**
 * B06: a message from the private order page. The order link proves who is
 * buying, so no code is asked. The answer goes to the order's own email: the
 * page never hands out the conversation, because order links get forwarded.
 */
export async function postOrderMessage(request: Request, response: Response): Promise<void> {
  const orderId = readOrderTrackToken(String(request.params.token ?? ""));
  const order = orderId ? await prisma.order.findUnique({ where: { id: orderId }, select: { buyerId: true, orderNumber: true, guestLinkPending: true, vendorId: true } }) : null;
  const seller = order?.vendorId ? await prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeSlug: true } }) : null;
  if (!order || !seller || order.guestLinkPending) throw new AppError("Order not found", 404);
  const text = textOf(request.body?.text);
  const vendor = await openStore(seller.storeSlug);
  if (order.buyerId === vendor.userId) throw new AppError("This is your own store.", 400);
  const conversation = await messagesService.createConversation(order.buyerId, { participantId: vendor.userId });
  await prisma.conversation.update({ where: { id: conversation.id }, data: { askedOnWeb: true } });
  await send(order.buyerId, conversation.id, `About order ${order.orderNumber}:\n${text}`);
  response.status(200).json({ sent: true });
}

const PAGE_STYLES = `<style>
  .qa{max-width:560px;margin:0 auto;padding:20px 16px 48px}
  .qa h1{font-size:24px;margin:4px 0 12px}
  .qa ol{list-style:none;margin:0 0 16px;padding:0;display:grid;gap:10px}
  .qa li{max-width:85%;padding:12px 14px;border-radius:16px;background:#fff;border:1px solid #E3E6E8;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.45}
  .qa li.me{justify-self:end;background:#EAF6F2;border-color:#CFE8DF}
  .qa li small{display:block;color:#5B6268;margin-top:4px;font-size:12px}
  .qa label{display:block;font-weight:700;margin-bottom:6px}
  .qa textarea{width:100%;box-sizing:border-box;min-height:96px;border:1px solid #CDD2D6;border-radius:12px;padding:12px;font:inherit;font-size:16px}
  .qa button{width:100%;min-height:50px;border:0;border-radius:25px;background:#076B51;color:#fff;font:inherit;font-weight:700;font-size:16px;margin-top:10px;cursor:pointer}
  .qa button:disabled{opacity:.6}
  .qa-say{min-height:20px;font-size:14px;color:#9B2C2C;margin:8px 0 0}
</style>`;

export async function getQuestionPage(request: Request, response: Response): Promise<void> {
  const token = String(request.params.token ?? "");
  const thread = await readThread(token);
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Robots-Tag", "noindex");
  if (!thread) {
    response.status(404).type("html").send(`${baseStyles("Message not found | Eki", "This link isn't valid.", PAGE_STYLES)}<div class="shell">${renderTopbar("")}<main class="qa"><h1>We can't find this message</h1><p>Open the link from your email again, or go back to the store.</p></main></div></body></html>`);
    return;
  }
  const { conversation, vendor, buyerId } = thread;
  const messages = (await prisma.message.findMany({ where: { conversationId: conversation.id, isInternal: false }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true, senderId: true, text: true, createdAt: true } })).reverse();
  const when = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  response.type("html").send(`${baseStyles(`Your messages with ${vendor.storeName} | Eki`, `Your messages with ${vendor.storeName}.`, PAGE_STYLES)}
  <div class="shell">
    ${renderTopbar(vendor.isSuspended ? "" : `<a class="top-btn" href="${esc(storeUrl(vendor.storeSlug))}">Visit store</a>`)}
    <main class="qa">
      <h1>Your messages with ${esc(vendor.storeName)}</h1>
      <ol>${messages.map((message) => `<li class="${message.senderId === buyerId ? "me" : ""}">${esc(message.text)}<small>${message.senderId === buyerId ? "You" : esc(vendor.storeName)} · ${esc(when.format(message.createdAt))}</small></li>`).join("")}</ol>
      <form id="qa-form" novalidate>
        <label for="qa-text">Write back</label>
        <textarea id="qa-text" maxlength="${MAX_TEXT}" required></textarea>
        <button type="submit">Send</button>
        <p class="qa-say" role="status"></p>
      </form>
      <p style="color:#5B6268;font-size:13px">We'll email you when ${esc(vendor.storeName)} answers. This link is private: anyone who has it can read these messages.</p>
    </main>
  </div>
  <script>
    (function(){
      var token = ${scriptJson(token)};
      var form = document.getElementById('qa-form'); var box = document.getElementById('qa-text'); var button = form.querySelector('button'); var say = form.querySelector('.qa-say');
      form.addEventListener('submit', function(event){
        event.preventDefault();
        if(!box.value.trim()) { say.textContent = 'Write your message first.'; return; }
        button.disabled = true; say.textContent = '';
        fetch('/api/public/questions/' + encodeURIComponent(token), { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ text: box.value }) })
          .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || 'Something went wrong. Please try again.'); window.location.reload(); }); })
          .catch(function(error){ say.textContent = error.message; button.disabled = false; });
      });
    })();
  </script>
</body></html>`);
}

/** B06: "Message [Kitchen]" and "Get help" under an order. */
export function renderOrderHelp(store: PublicStore, features: WebStoreFeatures, token: string): string {
  return `<style>
    .oh{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
    .oh a,.oh button,.oh-form button{display:inline-flex;align-items:center;justify-content:center;flex:1 1 180px;min-height:46px;padding:0 14px;border:1px solid #134f3b;border-radius:12px;background:#fff;color:#134f3b;font:inherit;font-size:14px;font-weight:700;text-decoration:none;cursor:pointer}
    .oh-form{margin-top:12px}.oh-form label{display:block;font-size:13px;font-weight:600}
    .oh-form textarea{display:block;width:100%;box-sizing:border-box;min-height:96px;margin:6px 0 10px;padding:12px;border:1px solid #cbd8ce;border-radius:12px;font:inherit;font-size:16px}
    .oh-form button{width:100%;background:#134f3b;color:#fff}.oh-form button:disabled{opacity:.6}
    .oh-form p{min-height:20px;margin:8px 0 0;font-size:14px;color:#374151}
    .oh a:focus-visible,.oh button:focus-visible,.oh-form button:focus-visible,.oh-form textarea:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>
  <div class="oh">
    ${features.questions ? `<button type="button" id="oh-open" aria-expanded="false" aria-controls="oh-form">Message ${esc(store.storeName)}</button>` : ""}
    <a href="/support">Get help</a>
  </div>
  ${features.questions ? `<form class="oh-form" id="oh-form" hidden novalidate>
    <label for="oh-text">Your message</label>
    <textarea id="oh-text" maxlength="${MAX_TEXT}"></textarea>
    <button type="submit">Send</button>
    <p role="status"></p>
  </form>
  <script>
    (function(){
      var open = document.getElementById('oh-open'), form = document.getElementById('oh-form'), box = document.getElementById('oh-text'), send = form.querySelector('button'), say = form.querySelector('p');
      open.addEventListener('click', function(){ form.hidden = !form.hidden; open.setAttribute('aria-expanded', String(!form.hidden)); if(!form.hidden) box.focus(); });
      form.addEventListener('submit', function(event){
        event.preventDefault();
        if(!box.value.trim()){ say.textContent = 'Write your message first.'; box.focus(); return; }
        send.disabled = true; say.textContent = '';
        fetch('/api/public/orders/' + encodeURIComponent(${scriptJson(token)}) + '/message', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ text: box.value }) })
          .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || 'Something went wrong. Please try again.'); box.value = ''; say.textContent = "Sent. We'll email you the answer."; }); })
          .catch(function(error){ say.textContent = error.message; }).then(function(){ send.disabled = false; });
      });
    })();
  </script>` : ""}`;
}

/** B01: Share, Message and Request a quote, beside Follow. */
export function renderStoreActions(store: PublicStore, features: WebStoreFeatures, quotes: boolean): string {
  return `<div class="store-actions">
      <button type="button" class="follow-btn" id="eki-share">Share</button>
      ${features.questions ? `<button type="button" class="follow-btn" id="eki-ask-open" aria-expanded="false" aria-controls="eki-ask">Message</button>` : ""}
      ${quotes ? `<a class="follow-btn" href="#book">Request a quote</a>` : ""}
      <span class="share-say" id="eki-share-say" role="status"></span>
    </div>
    ${features.questions ? renderAsk(store, true) : ""}
    <script>
      (function(){
        var share = document.getElementById('eki-share'); var say = document.getElementById('eki-share-say');
        var link = ${scriptJson(storeUrl(store.storeSlug))}; var name = ${scriptJson(store.storeName)};
        share.addEventListener('click', function(){
          if(navigator.share) { navigator.share({ title: name, url: link }).catch(function(){}); return; }
          if(!navigator.clipboard) { say.textContent = link; return; }
          navigator.clipboard.writeText(link).then(function(){ say.textContent = 'Link copied'; }, function(){ say.textContent = link; });
        });
        var open = document.getElementById('eki-ask-open'); var form = document.getElementById('eki-ask');
        if(open && form) open.addEventListener('click', function(){ form.hidden = !form.hidden; open.setAttribute('aria-expanded', String(!form.hidden)); if(!form.hidden) form.elements.text.focus(); });
      })();
    </script>`;
}

/** "Ask [Seller] a question": an email code stands in for signing in. */
export function renderAsk(store: PublicStore, hidden = false): string {
  return `<form class="follow-form" id="eki-ask" data-slug="${esc(store.storeSlug)}"${hidden ? " hidden" : ""} novalidate>
      <p><strong>Ask ${esc(store.storeName)} a question</strong></p>
      <label>Your question<textarea name="text" rows="4" maxlength="${MAX_TEXT}" required></textarea></label>
      <label>Email<input type="email" name="email" autocomplete="email" required /></label>
      <label class="follow-code" hidden>6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></label>
      <button type="submit">Send code</button>
      <p class="follow-note" role="status"></p>
      <p class="ask-small">We email you a code to check it's you, and the answer when it comes. The seller doesn't see your email.</p>
    </form>
    <script>
      (function(){
        var form = document.getElementById('eki-ask'); var slug = form.getAttribute('data-slug');
        var text = form.elements.text; var email = form.elements.email; var code = form.elements.code;
        var row = form.querySelector('.follow-code'); var button = form.querySelector('button'); var note = form.querySelector('.follow-note'); var waiting = false;
        function say(words, bad){ note.textContent = words; note.classList.toggle('is-error', !!bad); }
        email.addEventListener('input', function(){ if(waiting){ waiting = false; row.hidden = true; code.value = ''; button.textContent = 'Send code'; say(''); } });
        form.addEventListener('submit', function(event){
          event.preventDefault();
          var address = email.value.trim().toLowerCase();
          if(!text.value.trim()) { say('Write your question first.', true); text.focus(); return; }
          if(!/^[^ @]+@[^ @]+[.][^ @]+$/.test(address)) { say('Enter your email address.', true); email.focus(); return; }
          if(waiting && !/^[0-9]{6}$/.test(code.value.trim())) { say('Enter the 6-digit code from your email.', true); code.focus(); return; }
          button.disabled = true;
          fetch('/api/public/stores/' + encodeURIComponent(slug) + '/questions/' + (waiting ? 'send' : 'code'), { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ email: address, code: code.value.trim(), text: text.value }) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || 'Something went wrong. Please try again.'); return data; }); })
            .then(function(data){
              if(!waiting) { waiting = true; row.hidden = false; button.textContent = 'Send question'; say('We sent a code to ' + address + '.'); code.focus(); return; }
              waiting = false; row.hidden = true; code.value = ''; text.value = ''; button.textContent = 'Send code'; say('Sent. We\\'ll email you the answer. ');
              var link = document.createElement('a'); link.href = data.url; link.textContent = 'See your messages'; note.appendChild(link);
            })
            .catch(function(error){ say(error.message, true); }).finally(function(){ button.disabled = false; });
        });
      })();
    </script>`;
}
