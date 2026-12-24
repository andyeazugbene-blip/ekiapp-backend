import { pageFailure } from "./page-failure";
import type { Request, Response } from "express";

import { demandService } from "../home-cook/demand.service";
import { esc, renderAlertWidget } from "./page-widgets";
import { baseStyles, renderTopbar } from "./public-stores.page";
import { scriptJson, storeUrl } from "./public-seo";
import { SMALL_PHOTO_JS } from "./small-photo";

const POLL_STYLES = `<style>
  .poll{max-width:560px;margin:0 auto;padding:20px 16px 48px}
  .poll h1{font-size:26px;margin:4px 0 6px}
  .poll .by{color:#5B6268;margin:0 0 16px}
  .poll-option{display:flex;align-items:center;gap:12px;width:100%;text-align:left;border:1px solid #E3E6E8;background:#fff;border-radius:16px;padding:10px;margin:8px 0;font:inherit;cursor:pointer;position:relative;overflow:hidden}
  .poll-option img,.poll-option .ph{width:56px;height:56px;border-radius:12px;object-fit:cover;background:#F2E8DA;flex:none;position:relative;z-index:1}
  .poll-option .name{font-weight:700;flex:1;position:relative;z-index:1}
  .poll-option .count{font-weight:700;color:#076B51;position:relative;z-index:1}
  .poll-option .bar{position:absolute;inset:0 auto 0 0;background:#EAF6F2;z-index:0}
  .poll-option[aria-pressed=true]{border-color:#076B51;box-shadow:0 0 0 2px #076B51 inset}
  .poll-option:disabled{cursor:default}
  .poll-note{color:#5B6268;font-size:14px;margin:10px 0}
  .poll-done{background:#EAF6F2;border-radius:16px;padding:16px;margin:12px 0}
  .poll-done a{display:inline-block;margin-top:10px;background:#076B51;color:#fff;border-radius:24px;padding:12px 22px;font-weight:700;text-decoration:none}
</style>`;

type Poll = Awaited<ReturnType<typeof demandService.publicPoll>>;

function renderPollPage(poll: Poll): string {
  const deadline = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(poll.closesAt));
  const announced = poll.cookingDay && poll.chosenOptionId
    ? `<div class="poll-done"><strong>It's happening: ${esc(poll.storeName)} is cooking ${esc(poll.options.find((option) => option.id === poll.chosenOptionId)?.title ?? "the winner")} on ${esc(poll.cookingDay.date)}.</strong><br /><a href="${esc(poll.cookingDay.url)}">Order now</a></div>`
    : "";
  return `${baseStyles(`${poll.question} | ${poll.storeName}`, `Vote for what ${poll.storeName} cooks next on Eki.`, POLL_STYLES)}
  <div class="shell">
    ${renderTopbar(`<a class="top-btn" href="${esc(storeUrl(poll.storeSlug))}">Visit store</a>`)}
    <main class="poll">
      <p class="by">${esc(poll.storeName)} asks</p>
      <h1>${esc(poll.question)}</h1>
      ${announced}
      <p class="poll-note" id="poll-state">${poll.open ? `Voting closes ${esc(deadline)}. A vote shows interest. It isn't an order and you won't be charged.` : "Voting has closed."}</p>
      <div id="poll-options"></div>
      ${poll.cookingDay ? "" : renderAlertWidget({ slug: poll.storeSlug, kind: "POLL", id: poll.id, heading: "Want to know what wins?", wording: poll.alertWording, button: "Email me once", done: "We'll email you once." })}
    </main>
  </div>
  <script>
    (function(){
      var poll = ${scriptJson(poll)};
      var box = document.getElementById('poll-options');
      ${SMALL_PHOTO_JS}
      var key = 'eki_voter';
      function voter(){
        try {
          var saved = localStorage.getItem(key);
          if(saved) return saved;
          var bytes = new Uint8Array(18); crypto.getRandomValues(bytes);
          var made = Array.prototype.map.call(bytes, function(b){ return ('0' + b.toString(16)).slice(-2); }).join('');
          localStorage.setItem(key, made); return made;
        } catch (_error) { return null; }
      }
      var me = voter();
      function paint(data){
        poll = data;
        var showCounts = !!data.myVote || !data.open;
        box.innerHTML = '';
        data.options.forEach(function(option){
          var share = data.totalVotes ? Math.round(option.votes * 100 / data.totalVotes) : 0;
          var b = document.createElement('button');
          b.type = 'button'; b.className = 'poll-option'; b.disabled = !data.open;
          b.setAttribute('aria-pressed', String(data.myVote === option.id));
          function part(tag, cls, text){ var node = document.createElement(tag); if(cls) node.className = cls; if(text !== undefined) node.textContent = text; b.appendChild(node); return node; }
          if(showCounts) part('span', 'bar').style.width = share + '%';
          if(option.image && /^https:[/][/]/.test(option.image)) { var img = part('img'); img.alt = ''; img.onerror = function(){ img.onerror = null; img.src = option.image; }; img.src = smallPhoto(option.image); } else part('span', 'ph');
          part('span', 'name', option.title);
          if(showCounts) part('span', 'count', String(option.votes));
          b.addEventListener('click', function(){ vote(option.id); });
          box.appendChild(b);
        });
        if(data.myVote){ var note = document.createElement('p'); note.className = 'poll-note'; note.textContent = 'Thanks for voting. You can change your vote until the poll closes. ' + data.totalVotes + ' vote' + (data.totalVotes === 1 ? '' : 's') + ' so far.'; box.appendChild(note); }
      }
      function vote(optionId){
        if(!me) { alert('Voting needs this browser to remember you. Please allow site storage and try again.'); return; }
        fetch('/api/public/stores/' + encodeURIComponent(poll.storeSlug) + '/polls/' + encodeURIComponent(poll.id) + '/vote', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ optionId: optionId, voter: me }) })
          .then(function(response){ return response.json().then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'Your vote did not go through.'); return data; }); })
          .then(paint).catch(function(error){ document.getElementById('poll-state').textContent = error.message; });
      }
      paint(poll);
      if(me) fetch('/api/public/stores/' + encodeURIComponent(poll.storeSlug) + '/polls/' + encodeURIComponent(poll.id) + '?voter=' + me).then(function(r){ return r.ok ? r.json() : null; }).then(function(data){ if(data) paint(data); }).catch(function(){});
    })();
  </script>
</body>
</html>`;
}

export async function getPublicPollPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  try {
    const poll = await demandService.publicPoll(String(request.params.slug ?? ""), String(request.params.pollId ?? ""), null);
    response.status(200).send(renderPollPage(poll));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(`${baseStyles("Not found | Eki", "Not found")}<div class="shell"><p style="padding:40px 16px">${status === 404 ? "This poll isn't available." : "Something went wrong. Please try again."}</p></div></body></html>`);
  }
}
