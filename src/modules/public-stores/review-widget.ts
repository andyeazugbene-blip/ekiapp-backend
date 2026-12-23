/** Handbook M07 on the web: a guest reviews a finished order from their private order page. */
import { prisma } from "../../lib/prisma";
import { launchSettingsService } from "../admin/launch-settings.service";
import { dishesOf } from "../growth/review-cards.service";
import { MAX_REVIEW_PHOTOS, photosOf } from "../reviews/review-photos";
import { shareWording } from "../reviews/review-share";
import { esc } from "./page-widgets";
import { scriptJson } from "./public-seo";
import { photoSrc } from "./small-photo";

const STYLES = `<style>
    .rv{margin:14px 0 18px;padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff}
    .rv h2{margin:0 0 6px;font-size:16px;font-weight:800;color:#111827}
    .rv p{margin:0 0 10px;font-size:14px;line-height:1.5;color:#374151}
    .rv fieldset{margin:0 0 10px;padding:0;border:0}
    .rv fieldset div{display:flex;gap:2px;flex-direction:row-reverse;justify-content:flex-end}
    .rv legend{padding:0;margin-bottom:2px;font-size:13px;font-weight:600;color:#111827}
    .rv fieldset label{position:relative;width:46px;height:46px;font-size:34px;line-height:46px;text-align:center;color:#cbd5e1;cursor:pointer}
    .rv fieldset input{position:absolute;opacity:0;inset:0;width:100%;height:100%;margin:0;cursor:pointer}
    .rv fieldset label:has(input:checked),.rv fieldset label:has(input:checked) ~ label{color:#d97706}
    .rv fieldset label:has(input:focus-visible){outline:3px solid #f59e0b;border-radius:8px}
    .rv textarea{display:block;width:100%;min-height:96px;margin:4px 0 12px;padding:10px 12px;border:1px solid #cbd8ce;border-radius:8px;background:#fff;font:inherit;font-size:16px;resize:vertical}
    .rv .rv-share{display:flex;gap:10px;align-items:flex-start;margin-bottom:12px;font-size:14px;line-height:1.45;color:#374151}
    .rv .rv-share span{min-width:0}
    .rv .rv-share input{flex-shrink:0;width:22px;height:22px;margin:0;accent-color:#134f3b}
    .rv button{width:100%;min-height:48px;border:1px solid #134f3b;border-radius:10px;background:#134f3b;color:#fff;font:inherit;font-size:15px;font-weight:700;cursor:pointer}
    .rv button:disabled{opacity:.6;cursor:default}
    .rv p.rv-note{margin:12px 0 0;font-weight:600;color:#134f3b}.rv p.rv-note:empty{display:none}.rv p.rv-note.is-error{color:#b42318}
    .rv .rv-pick{display:block;width:100%;min-height:46px;margin:4px 0 12px;padding:0 10px;border:1px solid #cbd8ce;border-radius:8px;background:#fff;font:inherit;font-size:16px}
    .rv .rv-photos{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 12px}.rv .rv-photos:empty{display:none}
    .rv .rv-photos span{position:relative;width:76px;height:76px}
    .rv .rv-photos img{width:76px;height:76px;border-radius:10px;object-fit:cover;background:#eef8ee}
    .rv .rv-photos button{position:absolute;top:-8px;right:-8px;width:32px;min-height:32px;padding:0;border:2px solid #fff;border-radius:16px;font-size:14px;line-height:1}
    .rv .rv-add{position:relative;display:flex;align-items:center;justify-content:center;min-height:46px;margin-bottom:12px;border:1px dashed #134f3b;border-radius:10px;color:#134f3b;font-size:14px;font-weight:700;cursor:pointer}
    .rv .rv-add[hidden]{display:none}
    .rv .rv-add input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
    .rv .rv-add:focus-within{outline:3px solid #f59e0b;outline-offset:2px}
    .rv p.rv-stars{color:#d97706;font-size:20px;letter-spacing:2px}
  </style>`;

export async function renderReviewSection(orderId: string, token: string): Promise<string> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) return "";
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, guestLinkPending: true, buyerId: true, vendorId: true, bookingId: true, sessionId: true } });
  if (!order?.vendorId || order.guestLinkPending || (order.status !== "DELIVERED" && order.status !== "COMPLETED")) return "";
  const [vendor, review, items] = await Promise.all([
    prisma.vendor.findUnique({ where: { id: order.vendorId }, select: { storeName: true } }),
    prisma.review.findFirst({ where: { orderId, buyerId: order.buyerId }, orderBy: { createdAt: "desc" } }),
    prisma.orderItem.findMany({ where: { orderId }, select: { productId: true, productTitle: true, mealSnapshot: true }, orderBy: { createdAt: "asc" } }),
  ]);
  const dishes = dishesOf(items);
  const isFood = items.some((item) => item.mealSnapshot !== null);
  const shown = review ? (await photosOf([review])).get(review.id) ?? [] : [];
  const store = vendor?.storeName ?? "The seller";
  const share = (on: boolean) => `<label class="rv-share"><input type="checkbox" name="shareOk"${on ? " checked" : ""} /><span>${esc(shareWording(store))}</span></label>`;
  const status = review && { PENDING: "We check every review before it shows.", APPROVED: "It shows on the store page.", HIDDEN: "It isn't showing right now.", REJECTED: "It broke our review rules, so it isn't showing." }[review.status];
  const inner = review
    ? `<h2>Your review</h2><p class="rv-stars" role="img" aria-label="${review.rating} out of 5 stars">${"★".repeat(review.rating)}${"☆".repeat(5 - review.rating)}</p><p>${esc(review.comment ?? "")}</p>${shown.length > 0 ? `<div class="rv-photos">${shown.map((url, at) => `<span><img ${photoSrc(url, "list")} alt="Your photo ${at + 1}" /></span>`).join("")}</div>` : ""}<p>${status}</p>${review.comment ? share(review.shareOk) : ""}`
    : `<h2>How was ${order.bookingId ? `it with ${esc(store)}` : order.sessionId ? "your experience" : isFood ? "your meal" : "your order"}?</h2><p>Tell ${esc(store)} and other buyers what you really thought. Reviews come from completed orders only.</p>
        <form id="rv-form">
          <fieldset><legend>Your rating</legend><div>${[5, 4, 3, 2, 1].map((n) => `<label title="${n} ${n === 1 ? "star" : "stars"}"><input type="radio" name="rating" value="${n}" aria-label="${n} ${n === 1 ? "star" : "stars"}" /><span aria-hidden="true">★</span></label>`).join("")}</div></fieldset>
          ${dishes.length > 1 ? `<label style="font-size:13px;font-weight:600">What is it about?<select name="productId" class="rv-pick"><option value="">The whole order</option>${dishes.map((dish) => `<option value="${esc(dish.id)}">${esc(dish.name)}</option>`).join("")}</select></label>` : ""}
          <label style="font-size:13px;font-weight:600">What did you love?<textarea name="comment" maxlength="1000"></textarea></label>
          <div class="rv-photos" id="rv-photos"></div>
          <label class="rv-add" id="rv-add">Add photos<input type="file" id="rv-file" accept="image/*" multiple /></label>
          ${share(false)}
          <button type="submit">Post review</button>
        </form>`;
  return `${STYLES}<section class="rv" id="rv">${inner}<p class="rv-note" id="rv-note" role="status"></p></section>
    <script>
      (function(){
        var root = document.getElementById('rv'), note = document.getElementById('rv-note'), form = document.getElementById('rv-form');
        function say(text, bad){ note.textContent = text; note.className = 'rv-note' + (bad ? ' is-error' : ''); }
        function send(body){ return post('review', body); }
        function post(path, body){
          return fetch('/api/public/orders/' + ${scriptJson(token)} + '/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'That did not work. Please try again.'); return data; }); });
        }
        // A phone photo is made smaller here, which also leaves out where it was taken.
        var photos = [], MOST = ${MAX_REVIEW_PHOTOS}, busy = 0;
        function shrink(file){
          return new Promise(function(done, stop){
            var picture = new Image(), reader = new FileReader(), sorry = function(){ stop(new Error("We can't open that photo. Choose another one.")); };
            picture.onload = function(){
              var scale = Math.min(1, 1600 / Math.max(picture.naturalWidth, picture.naturalHeight)), canvas = document.createElement('canvas');
              canvas.width = Math.max(1, Math.round(picture.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(picture.naturalHeight * scale));
              canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height); done(canvas.toDataURL('image/jpeg', 0.82));
            };
            picture.onerror = sorry; reader.onerror = sorry;
            reader.onload = function(){ picture.src = reader.result; };
            reader.readAsDataURL(file);
          });
        }
        function drawPhotos(){
          var box = document.getElementById('rv-photos'); box.textContent = '';
          photos.forEach(function(photo, at){
            var one = document.createElement('span'), picture = document.createElement('img'), remove = document.createElement('button');
            picture.src = photo.preview; picture.alt = 'Your photo ' + (at + 1); remove.type = 'button'; remove.textContent = '✕'; remove.setAttribute('aria-label', 'Remove photo ' + (at + 1));
            remove.addEventListener('click', function(){ photos.splice(photos.indexOf(photo), 1); drawPhotos(); });
            one.appendChild(picture); one.appendChild(remove); box.appendChild(one);
          });
          document.getElementById('rv-add').hidden = photos.length >= MOST;
        }
        var file = document.getElementById('rv-file');
        if(file) file.addEventListener('change', function(){
          var chosen = Array.prototype.slice.call(file.files || []), room = MOST - photos.length; file.value = '';
          if(!chosen.length) return;
          var send1 = form.querySelector('button[type=submit]'); busy += 1; send1.disabled = true; say('Adding your photos...');
          chosen.slice(0, room).reduce(function(before, one){
            return before.then(function(){ return shrink(one); }).then(function(image){
              return post('review-photo', { image: image }).then(function(answer){ photos.push({ id: answer.photo.id, preview: image }); drawPhotos(); });
            });
          }, Promise.resolve()).then(function(){ say(chosen.length > room ? 'You can add up to ' + MOST + ' photos.' : ''); }).catch(failed).then(function(){ busy -= 1; send1.disabled = busy > 0; });
        });
        function failed(error){ say(error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message, true); }
        if(form) form.addEventListener('submit', function(event){
          event.preventDefault();
          var picked = form.querySelector('input[name=rating]:checked'), words = form.elements.comment.value.trim();
          if(!picked) return say('Choose from 1 to 5 stars.', true);
          if(!words) return say('Write a few words first.', true);
          var button = form.querySelector('button[type=submit]'); button.disabled = true; say('One moment...');
          send({ rating: Number(picked.value), comment: words, productId: form.elements.productId ? form.elements.productId.value : '', photoIds: photos.map(function(photo){ return photo.id; }), shareOk: form.elements.shareOk.checked })
            .then(function(){ form.remove(); say('Thank you. We check every review before it shows.'); })
            .catch(function(error){ button.disabled = false; failed(error); });
        });
        else {
          var box = root.querySelector('input[name=shareOk]');
          if(box) box.addEventListener('change', function(){
            var on = box.checked; box.disabled = true;
            send({ reviewId: ${scriptJson(review?.id ?? "")}, shareOk: on })
              .then(function(){ say(on ? 'Saved. Your words can be shared.' : 'Saved. Your words won\\'t be used in new posts.'); })
              .catch(function(error){ box.checked = !on; failed(error); }).then(function(){ box.disabled = false; });
          });
        }
      })();
    </script>`;
}
