/** The sellers' plans page (/membership), opened from the app. Prices, limits and offers are the real ones. */
import type { Request, Response } from "express";
import { env } from "../../config/env";
import { launchSettingsService } from "../admin/launch-settings.service";
import { publicOrigin } from "../public-stores/public-seo";
import { AppError } from "../../shared/errors/app-error";
import { dateText, money, offerText, priceWith, runningOffer } from "../subscriptions/membership-offer-rules";
import { runningTrial } from "../subscriptions/membership-rules";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { PLANS_SESSION_MS, plansLinkService, type PlansVisitor } from "./plans-link.service";
import { siteFile } from "./site-files";
import { prisma } from "../../lib/prisma";

const COOKIE = "eki_plans";
const APP_URL = "ekiapp://membership";
const esc = (value: unknown): string => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function sessionOf(request: Request): string | undefined {
  return (request.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
}

async function visitorOf(request: Request): Promise<PlansVisitor> {
  const visitor = await plansLinkService.visitor(sessionOf(request));
  if (!visitor) throw new AppError("This page has closed to keep your account safe. Open it again from the Eki app.", 401, undefined, "PAGE_CLOSED");
  return visitor;
}

function sendPage(response: Response, html: string): void {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Robots-Tag", "noindex, nofollow");
  response.status(200).type("html").send(html);
}

export async function getPlansPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Cache-Control", "private, no-store");
  if (request.query.k !== undefined) {
    const session = await plansLinkService.open(request.query.k);
    if (session) {
      response.cookie(COOKIE, session, { httpOnly: true, secure: env.nodeEnv === "production", sameSite: "lax", maxAge: PLANS_SESSION_MS, path: "/membership" });
      return response.redirect(303, "/membership");
    }
    // The same link tapped twice: the page it opened is still theirs.
    return response.redirect(303, (await plansLinkService.visitor(sessionOf(request))) ? "/membership" : "/");
  }
  const visitor = await plansLinkService.visitor(sessionOf(request));
  if (visitor) return sendPage(response, await renderPlans(visitor));
  // Someone who has just paid is never dropped on the home page.
  if (request.query.session_id !== undefined) return sendPage(response, renderReturn());
  response.redirect(302, "/");
}

export async function choosePlan(request: Request, response: Response): Promise<void> {
  const visitor = await visitorOf(request);
  const plan = await subscriptionsService.paidPlan();
  if (!plan) throw new AppError("Membership isn't on sale right now.", 409);
  const page = `${publicOrigin()}/membership`;
  const { checkoutUrl } = await subscriptionsService.createVendorSubscriptionCheckout({
    vendorId: visitor.vendorId, userId: visitor.userId, email: visitor.email, plan: plan.id,
    returnTo: { paid: `${page}?session_id={CHECKOUT_SESSION_ID}`, cancelled: `${page}?cancelled=1` },
  });
  response.setHeader("Cache-Control", "private, no-store");
  response.json({ url: checkoutUrl });
}

export async function openPlanBilling(request: Request, response: Response): Promise<void> {
  const visitor = await visitorOf(request);
  const { portalUrl } = await subscriptionsService.createBillingPortalSession(visitor.userId, `${publicOrigin()}/membership`);
  response.setHeader("Cache-Control", "private, no-store");
  response.json({ url: portalUrl });
}

export async function planPayment(request: Request, response: Response): Promise<void> {
  const visitor = await visitorOf(request);
  response.setHeader("Cache-Control", "private, no-store");
  response.json(await subscriptionsService.checkoutStatus(visitor.userId, request.query.session_id));
}

async function renderPlans(visitor: PlansVisitor): Promise<string> {
  const [plan, own, starter, cookingDays, subscription, trial] = await Promise.all([
    subscriptionsService.paidPlan(), subscriptionsService.planForVendor(visitor.vendorId), subscriptionsService.defaultPlan(), launchSettingsService.get("FREE_COOKING_DROPS_PER_MONTH"),
    prisma.vendorSubscription.findUnique({ where: { vendorId: visitor.vendorId }, select: { status: true, stripeSubscriptionId: true, stripeCustomerId: true, cancelledAt: true, currentPeriodEnd: true } }),
    runningTrial(visitor.vendorId),
  ]);
  const byCard = !!subscription?.stripeSubscriptionId && ["ACTIVE", "PAST_DUE"].includes(subscription.status);
  const free = starter.monthlyPriceCents === 0 ? starter : null;
  const limit = free?.maxProducts ?? -1;
  if (!plan) return shell("Eki membership", "Membership isn't on sale right now", "Your store carries on as it is.", `<div class="plans one"><div class="m"><h2>${esc(visitor.storeName)}</h2><p class="line">Nothing changes for you.</p>${back("Back to the app")}</div></div>`);

  const price = money(plan.monthlyPriceCents, plan.currency);
  const perks = [
    plan.maxProducts === -1 ? "Unlimited listings (fair use)" : `Up to ${plan.maxProducts} live listings across both sides`,
    "Unlimited cooking days (fair use)",
    plan.discounts || plan.bundles || plan.flashSales ? `${[plan.discounts && "Coupons", plan.bundles && "bundles", plan.flashSales && "flash sales"].filter(Boolean).join(", ").replace(/^./, (letter) => letter.toUpperCase()).replace(/, ([^,]*)$/, " and $1")}` : "",
    plan.marketingTools ? "Offers and messages to your buyers" : "",
    plan.analytics ? "Insights on both sides of your store" : "",
    plan.prioritySupport ? "Priority support" : "",
  ].filter(Boolean);

  let state: string;
  if (byCard) {
    const offer = await runningOffer(visitor.vendorId);
    const next = subscription!.currentPeriodEnd ? dateText(subscription!.currentPeriodEnd) : null;
    const line = subscription!.status === "PAST_DUE" ? "Your last payment didn't go through. Update your card to keep your membership."
      : subscription!.cancelledAt ? `You've cancelled. You keep your membership${next ? ` until ${next}` : " until the end of the period you paid for"}.`
      : `Your membership is active.${next ? ` It renews on ${next}.` : ""}`;
    state = `<p class="line" id="state">${esc(line)}</p>${offer ? `<p class="line"><b>${esc(offerText(offer))}</b>${offer.endsAt ? ` until ${esc(dateText(offer.endsAt))}` : ""}</p>` : ""}${list(perks)}<button type="button" id="billing">Manage billing</button><p class="fine">Change your card, see your invoices or cancel.</p>`;
    return shell("Your Eki membership", "Keep every listing live", "One membership covers foodstuffs and home cooking, in the same store.", `<div class="plans one"><div class="m"><h2>Eki Membership</h2><div class="p">${price}<small> a month</small></div>${state}</div></div><p id="msg" role="status"></p>${back("Back to the app", true)}`);
  }
  const terms = await subscriptionsService.checkoutTerms(visitor.vendorId, plan, subscription);
  const now = terms.offer ? money(priceWith(terms.offer, plan.monthlyPriceCents), plan.currency) : price;
  const later = terms.offer?.months ? ` for ${plural(terms.offer.months, "month")}, then ${price} a month` : "";
  const start = terms.freeUntil ? `Nothing to pay until your free time ends on ${dateText(terms.freeUntil)}. Then ${now} a month${later}.`
    : terms.trialDays > 0 ? `Your first ${plural(terms.trialDays, "day")} are free. Then ${now} a month${later}.`
    : `${now} today, then every month${later ? `${later.replace(/^ for/, " for")}` : ""}.`;
  const badge = terms.offer ? `<p class="deal">Your offer: ${esc(offerText(terms.offer))}${terms.offer.claimBy ? `. Use it by ${esc(dateText(terms.offer.claimBy))}` : ""}</p>` : "";
  const freeList = free ? [
    limit === -1 ? "Unlimited live listings" : `${plural(limit, "live listing")} across both sides`,
    `${plural(cookingDays, "new cooking day")} a month`,
    "All six ways to sell as a home cook",
    "Buyers can check out without an account",
    "Labels and preparation lists",
    "Cart recovery and Smart Reorder reminders",
  ] : [];
  const freeCard = free
    ? `<div><h2>Free</h2><div class="p">${money(0, plan.currency)}</div>${trial ? `<p class="line">You have full access for free until ${esc(dateText(trial.endsAt))}.</p>` : own.monthlyPriceCents === 0 ? `<p class="line">Your plan now.</p>` : ""}${list(freeList)}<button type="button" class="q" data-app>Continue free</button></div>`
    : `<div><h2>Not now</h2><p class="line">Your store carries on as it is today.</p><button type="button" class="q" data-app>Back to the app</button></div>`;
  const body = `<div class="plans"><div class="m"><h2>Eki Membership</h2>${badge}<div class="p">${terms.offer ? `<s>${price}</s> ` : ""}${now}<small> a month</small></div>${free ? `<p class="line">Everything in Free, plus:</p>` : ""}${list(perks)}<button type="button" id="join">Choose membership</button><p class="fine">${esc(start)} Renews every month until you cancel. Cancel any time.</p><p class="fine">By choosing membership you agree to the <a href="/terms">Terms</a> and the <a href="/subscription-policy">Billing policy</a>.</p></div>
${freeCard}</div><p id="msg" role="status"></p>${free ? questions(limit) : ""}`;
  return shell("Eki membership", "Keep every listing live", "One membership covers foodstuffs and home cooking, in the same store.", body);
}

const list = (items: string[]) => `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;
const back = (label: string, below = false) => `<button type="button" class="q${below ? " below" : ""}" data-app>${esc(label)}</button>`;
const questions = (limit: number) => `<section class="qa" aria-label="Questions"><div><h3>What happens when my free trial ends?</h3><p>If you started it in the app without a card, you move to the free plan. You’re only charged if you choose membership.</p></div>${limit === -1 ? "" : `<div><h3>Will I lose my listings?</h3><p>No. You pick ${limit} to keep live and the rest are paused and saved.</p></div>`}<div><h3>What about orders I’ve already accepted?</h3><p>They go ahead as normal on either plan.</p></div><div><h3>Do I pay twice if I sell both?</h3><p>No. Foodstuffs and Home Cook share one membership.</p></div></section>`;

function renderReturn(): string {
  return shell("Eki membership", "Back to Eki", "Open the app to see your membership.", `<div class="plans one"><div class="m"><h2>Your membership is in the app</h2><p class="line">If you have just paid, it shows there as soon as the payment is confirmed. Please don’t pay again.</p><button type="button" data-app>Open the Eki app</button></div></div>`);
}

function shell(title: string, heading: string, intro: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex,nofollow"><meta name="theme-color" content="#14523A"><link rel="icon" href="${siteFile("icon-180.png")}">
<style>
@font-face{font-family:Inter;src:url(${siteFile("inter.woff2")}) format('woff2');font-weight:100 900;font-display:swap}
:root{color-scheme:light}*{box-sizing:border-box;min-width:0}
body{margin:0;background:#fff;color:#101010;font:17px/1.5 Inter,system-ui,sans-serif;overflow-x:clip}
h1,h2,h3,p,ul{margin:0;padding:0}ul{list-style:none}.w{width:min(980px,100% - 40px);margin-inline:auto}
.top{background:#14523A;color:#fff;padding:22px 0 150px}.logo{display:block;width:78px;height:auto}
h1{font-size:clamp(40px,7vw,76px);line-height:1;letter-spacing:-.045em;font-weight:850;margin:34px 0 18px;max-width:11em;text-wrap:balance}.top p{font-size:19px;max-width:32em}
.plans{display:grid;grid-template-columns:1.15fr 1fr;margin-top:-104px;border-radius:14px;overflow:hidden;box-shadow:0 24px 50px -24px rgba(10,40,28,.5)}.plans.one{grid-template-columns:1fr;max-width:560px}
.plans>div{padding:clamp(24px,4vw,44px);background:#E8F5EE;display:flex;flex-direction:column}.plans .m{background:#F7C52B}
h2{font-size:23px;line-height:1.2;letter-spacing:-.02em;font-weight:750}.p{font-size:clamp(52px,8vw,80px);line-height:1;letter-spacing:-.05em;font-weight:850;margin:12px 0 4px}.p small{font-size:18px;letter-spacing:0;font-weight:600}.p s{font-size:.5em;font-weight:650;letter-spacing:-.03em;text-decoration-thickness:3px}
.deal{align-self:flex-start;background:#14523A;color:#fff;border-radius:50px;padding:7px 16px;font-size:15px;font-weight:650;margin-top:12px}.line{margin-top:12px}
li{padding-left:28px;position:relative;margin-top:10px}ul{margin:14px 0 28px}li::before{content:"";position:absolute;left:2px;top:7px;width:13px;height:7px;border:solid;border-width:0 0 2.5px 2.5px;transform:rotate(-45deg)}
button{font:700 18px Inter,sans-serif;min-height:58px;border-radius:50px;border:0;background:#101010;color:#fff;cursor:pointer;margin-top:auto;padding:0 24px}button:hover{background:#14523A}button:disabled{opacity:.6;cursor:default}.line+button{margin-top:28px}.q{background:transparent;color:#14523A;box-shadow:inset 0 0 0 2px #1B6B4A}.q:hover{background:#CCE5D9}.q.below{margin:4px 0 70px}
:focus-visible{outline:3px solid #101010;outline-offset:3px}
.fine{font-size:15px;margin-top:12px}.fine a{color:inherit}#msg{font-weight:600;padding:20px 0 0;min-height:52px;color:#14523A}#msg.bad{color:#B42318}#msg button{display:block;margin-top:12px}
.qa{padding:36px 0 80px;display:grid;grid-template-columns:1fr 1fr;gap:32px 48px}.qa h3{font-size:19px;letter-spacing:-.012em;margin-bottom:6px}.qa p{color:#444b55}
@media(max-width:720px){.plans,.qa{grid-template-columns:1fr}button{width:100%}}
</style></head><body>
<header class="top"><div class="w"><img class="logo" src="${siteFile("logo-white.webp")}" alt="Eki" width="156" height="92"><h1>${esc(heading)}</h1><p>${esc(intro)}</p></div></header>
<main class="w">${body}</main>
<script>(function(){
var $=function(i){return document.getElementById(i)},msg=$('msg'),q=new URLSearchParams(location.search);
function say(t,bad){if(!msg)return;msg.textContent=t;msg.className=bad?'bad':'';if(t)msg.scrollIntoView({block:'center'})}
function toApp(){location.href='${APP_URL}';setTimeout(function(){if(!document.hidden)say('If nothing opened, go back to the Eki app yourself. Nothing was changed.')},1800)}
document.querySelectorAll('[data-app]').forEach(function(b){b.addEventListener('click',toApp)});
function go(button,path,wait){if(!button)return;button.addEventListener('click',function(){var label=button.textContent;button.disabled=true;button.textContent=wait;say('');
fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',credentials:'same-origin'}).then(function(r){return r.json().catch(function(){return{}}).then(function(d){if(!r.ok||!d.url)throw new Error(d.message||(typeof d.error==='string'&&d.error)||'That didn’t work. Try again.');location.href=d.url})}).catch(function(e){say(e instanceof TypeError?'You seem to be offline. Try again.':e.message,true);button.disabled=false;button.textContent=label})})}
go($('join'),'/membership/choose','Opening the payment page…');go($('billing'),'/membership/billing','Opening…');
window.addEventListener('pageshow',function(e){if(e.persisted)location.reload()});
if(q.get('cancelled'))say('You have not been charged. Choose membership whenever you’re ready.');
var paid=q.get('session_id'),tries=0;
function check(){fetch('/membership/payment?session_id='+encodeURIComponent(paid),{credentials:'same-origin'}).then(function(r){return r.ok?r.json():{}}).catch(function(){return{}}).then(function(d){
if(d.state==='ACTIVE'){location.replace('/membership?done=1');return}
if(d.state==='NOT_PAID'){if($('join'))$('join').disabled=false;say('You have not paid yet. Choose membership to try again.');return}
if(++tries<8){setTimeout(check,2500);return}
if($('join'))$('join').disabled=true;say('Your payment is still being confirmed. Please don’t pay again. You can go back to the app; your membership switches on by itself.')})}
if(paid&&msg){say('Checking your payment. Please don’t pay again.');if($('join'))$('join').disabled=true;check()}
if(q.get('done'))say('Payment confirmed. Your membership is on.');
})()</script>
</body></html>`;
}
