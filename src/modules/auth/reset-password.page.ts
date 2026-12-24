import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { tokenLookup } from "../../shared/utils/link-token";
import { headers, page } from "../public-stores/group-pages";

const LINE = "Your Eki account";

type LinkState = "ready" | "used" | "expired" | "missing";

/** Looks at the link without using it up: mail apps often open links by themselves first. */
async function linkState(token: unknown): Promise<LinkState> {
  const lookup = tokenLookup(token);
  if (!lookup) return "missing";
  const row = await prisma.passwordResetToken.findFirst({ where: { token: lookup }, select: { usedAt: true, expiresAt: true } });
  if (!row) return "missing";
  if (row.usedAt) return "used";
  return row.expiresAt < new Date() ? "expired" : "ready";
}

const STYLES = `<style>
    .rp label{display:block;margin-top:16px;font-size:14px;font-weight:700}
    .rp input{display:block;width:100%;min-height:48px;margin-top:6px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:10px;font:inherit;font-size:16px;background:#fff}
    .rp input:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
    .rp .rp-show{display:inline-flex;align-items:center;gap:10px;min-height:44px;margin-top:8px;font-weight:500}
    .rp .rp-show input{width:20px;height:20px;min-height:0;margin:0}
    .rp .rp-error{margin:14px 0 0;color:#a31616;font-size:15px;line-height:1.45}
    .rp .rp-error:empty{display:none}
    .rp .grp-btn{margin-top:18px}
    .rp .grp-small a{display:inline-flex;align-items:center;min-height:44px}
    .rp [hidden]{display:none!important}
  </style>`;

const NEW_PASSWORD = `<form id="rp-form" novalidate>
      <p>At least 8 characters, with a capital letter, a small letter and a number.</p>
      <label for="rp-new">New password</label>
      <input id="rp-new" type="password" autocomplete="new-password" autocapitalize="none" spellcheck="false" maxlength="128" required />
      <label for="rp-again">New password again</label>
      <input id="rp-again" type="password" autocomplete="new-password" autocapitalize="none" spellcheck="false" maxlength="128" required />
      <label class="rp-show"><input id="rp-show" type="checkbox" />Show password</label>
      <p class="rp-error" id="rp-error" role="alert"></p>
      <button class="grp-send" type="submit">Save new password</button>
    </form>`;

const ASK_AGAIN = `<form id="rp-ask" novalidate>
      <label for="rp-email">Email address</label>
      <input id="rp-email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" placeholder="you@example.com" required />
      <p class="rp-error" id="rp-ask-error" role="alert"></p>
      <button class="grp-send" type="submit">Send me a new link</button>
    </form>`;

const WHY: Record<Exclude<LinkState, "ready">, [heading: string, text: string]> = {
  used: ["This link was already used", "Each link works once, and only the newest email works. Open the newest one, or ask for a new link."],
  expired: ["This link is too old", "For your safety a link works for one hour. Ask for a new one."],
  missing: ["Reset your password", "Enter your email and we'll send you a link to choose a new password."],
};

const SCRIPT = `<script>
(function(){
  var $=function(id){return document.getElementById(id)};
  function show(id){["rp-choose","rp-again-box","rp-done","rp-sent"].forEach(function(name){$(name).hidden=name!==id});window.scrollTo(0,0);var h=$(id).querySelector("h2");if(h)h.focus()}
  function send(url,body,button,error,ok){
    error.textContent="";button.disabled=true;
    fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(function(r){
      return r.json().catch(function(){return {}}).then(function(data){
        if(r.ok)return ok();
        if(r.status===429){error.textContent="Too many tries. Wait 15 minutes and try again.";return}
        var said=String(data.message||data.error||"");
        if(/reset token/i.test(said)){show("rp-again-box");$("rp-why").textContent="This link has been used or is too old. Ask for a new one.";return}
        error.textContent=said||"Something went wrong. Please try again.";
      })
    }).catch(function(){error.textContent="We couldn't connect. Check your internet and try again."}).then(function(){button.disabled=false});
  }
  $("rp-show").addEventListener("change",function(){var type=this.checked?"text":"password";$("rp-new").type=type;$("rp-again").type=type});
  $("rp-form").addEventListener("submit",function(e){
    e.preventDefault();var one=$("rp-new").value,two=$("rp-again").value,error=$("rp-error");
    if(one.length<8||!/[A-Z]/.test(one)||!/[a-z]/.test(one)||!/[0-9]/.test(one)){error.textContent="Use at least 8 characters, with a capital letter, a small letter and a number.";$("rp-new").focus();return}
    if(one!==two){error.textContent="The two passwords are not the same.";$("rp-again").focus();return}
    send("/api/auth/reset-password",{token:new URLSearchParams(location.search).get("token"),password:one},this.querySelector("button"),error,function(){$("rp-new").value="";$("rp-again").value="";show("rp-done")});
  });
  $("rp-ask").addEventListener("submit",function(e){
    e.preventDefault();var email=$("rp-email").value.trim().toLowerCase(),error=$("rp-ask-error");
    if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)){error.textContent="Enter your email address.";$("rp-email").focus();return}
    send("/api/auth/forgot-password",{email:email},this.querySelector("button"),error,function(){show("rp-sent")});
  });
})();
</script>`;

/** Where the "Reset your password" email leads. The link itself never appears in the page. */
export async function getResetPasswordPage(request: Request, response: Response): Promise<void> {
  const state = await linkState(request.query.token);
  const [heading, text] = WHY[state === "ready" ? "missing" : state];
  headers(response, true);
  response.status(200).send(page(state === "ready" ? "Choose a new password" : heading, `${STYLES}<div class="rp">
    <section class="oa" id="rp-choose"${state === "ready" ? "" : " hidden"}><h2 tabindex="-1">Choose a new password</h2>${NEW_PASSWORD}</section>
    <section class="oa" id="rp-again-box"${state === "ready" ? " hidden" : ""}><h2 tabindex="-1">${heading}</h2><p id="rp-why">${text}</p>${ASK_AGAIN}</section>
    <section class="oa" id="rp-sent" hidden><h2 tabindex="-1">Check your email</h2><p>If this email has an Eki account, a link is on its way. It works for one hour. Look in your spam folder too.</p></section>
    <section class="oa" id="rp-done" hidden><h2 tabindex="-1">Your password is changed</h2><p>Open the Eki app and log in with your new password. You've been signed out on every device.</p><a class="grp-btn" href="ekiapp://login">Open the Eki app</a><p class="grp-small"><a href="/get-app">Get the app</a></p></section>
  </div>${SCRIPT}`, null, LINE));
}
