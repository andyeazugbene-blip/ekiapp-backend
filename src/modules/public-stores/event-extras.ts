/** E04, E06, E07, E11 and C08: the host, their other events, sharing, and calendar files. */
import { renderAsk } from "./ask-seller";
import { esc, renderFollow, type WebStoreFeatures } from "./page-widgets";
import { photoSrc } from "./small-photo";
import { publicOrigin, scriptJson, storeUrl } from "./public-seo";
import type { PublicStore } from "./public-stores.types";

export interface EventCard { id: string; title: string; image: string | null; next: string | null; price: string }

export const eventUrl = (slug: string, id: string): string => `${publicOrigin()}/store/${encodeURIComponent(slug)}/experience/${encodeURIComponent(id)}`;

/** Opens the phone's own share sheet, or copies the link where there isn't one. */
export function renderShareEvent(label: string, title: string, url: string): string {
  return `<button class="bk-btn ghost" type="button" id="ev-share" style="margin-top:10px">${esc(label)}</button><p class="bk-ok" id="ev-share-say" role="status"></p>
    <script>
      (function(){
        var button = document.getElementById('ev-share'), say = document.getElementById('ev-share-say'), link = ${scriptJson(url)};
        button.addEventListener('click', function(){
          if(navigator.share){ navigator.share({ title: ${scriptJson(title)}, url: link }).catch(function(){}); return; }
          if(!navigator.clipboard){ say.textContent = link; return; }
          navigator.clipboard.writeText(link).then(function(){ say.textContent = 'Link copied'; }, function(){ say.textContent = link; });
        });
      })();
    </script>`;
}

export function renderHost(store: PublicStore, features: WebStoreFeatures): string {
  const place = [store.city, store.country].filter(Boolean).join(", ");
  const rating = store.rating === null ? "" : `${store.rating} ★ (${store.reviewCount} ${store.reviewCount === 1 ? "review" : "reviews"})`;
  return `<section class="bk-box" id="host"><h2>About the host</h2>
    <p style="margin:0"><strong>${esc(store.storeName)}</strong></p>
    <p class="bk-muted">${esc([place, rating].filter(Boolean).join(" · "))}</p>
    ${store.description ? `<p style="margin:8px 0 0;white-space:pre-wrap;font-size:15px">${esc(store.description)}</p>` : ""}
    <div class="actions-row">${renderFollow(store, features)}
      ${features.questions ? `<button type="button" class="follow-btn" id="ev-ask" aria-expanded="false" aria-controls="eki-ask">Message</button>` : ""}
      <a class="follow-btn" href="${esc(storeUrl(store.storeSlug))}">Visit store</a>
    </div>
    ${features.questions ? `${renderAsk(store, true)}
    <script>
      (function(){
        var open = document.getElementById('ev-ask'), form = document.getElementById('eki-ask');
        open.addEventListener('click', function(){ form.hidden = !form.hidden; open.setAttribute('aria-expanded', String(!form.hidden)); if(!form.hidden) form.elements.text.focus(); });
      })();
    </script>` : ""}
  </section>`;
}

/** Nothing when the host has no other open event. */
export function renderMoreEvents(slug: string, heading: string, events: EventCard[]): string {
  if (events.length === 0) return "";
  return `<section class="bk-box" id="more"><h2>${esc(heading)}</h2>${events.slice(0, 4).map((event) => `<a class="bk-line" style="color:inherit;text-decoration:none;align-items:center" href="/store/${encodeURIComponent(slug)}/experience/${encodeURIComponent(event.id)}">
      <span style="display:flex;gap:12px;align-items:center">${event.image ? `<img ${photoSrc(event.image, "list")} alt="" loading="lazy" style="width:56px;height:56px;border-radius:10px;object-fit:cover;flex:none" />` : ""}<span><b>${esc(event.title)}</b>${event.next ? `<small>${esc(event.next)}</small>` : ""}</span></span><strong>${esc(event.price)}</strong></a>`).join("")}</section>`;
}

const stamp = (date: Date): string => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** One event in the calendar format every phone opens. */
export function calendarFile(event: { uid: string; start: Date; end: Date; title: string; place: string }): string {
  const clean = (value: string) => value.replace(/[\\;,]/g, (match) => `\\${match}`).replace(/\r?\n/g, "\\n");
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Eki//Tickets//EN", "BEGIN:VEVENT", `UID:${event.uid}@eki`, `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(event.start)}`, `DTEND:${stamp(event.end)}`, `SUMMARY:${clean(event.title)}`, `LOCATION:${clean(event.place)}`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
}
