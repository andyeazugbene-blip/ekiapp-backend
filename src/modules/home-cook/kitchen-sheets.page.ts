import type { Request, Response } from "express";

import { prisma } from "../../lib/prisma";
import { esc } from "../public-stores/page-widgets";
import { experiencesService, readGuestListToken } from "./experiences.service";
import { dayToDate } from "./kitchen-calendar";
import { labelsFor, ordersFor, prepTotals, readSheetToken, type MealLabel, type PrepOrder } from "./kitchen-prep.service";

const day = (value: string, style: Intl.DateTimeFormatOptions = { day: "2-digit", month: "short", year: "numeric" }): string =>
  new Intl.DateTimeFormat("en-GB", { ...style, timeZone: "UTC" }).format(dayToDate(value));

const STYLES = `
  *{box-sizing:border-box} body{margin:0;background:#eef3ef;color:#111;font:14px/1.4 Arial,Helvetica,sans-serif}
  .bar{position:sticky;top:0;display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:12px 16px;background:#134f3b;color:#fff}
  .bar p{margin:0;flex:1 1 200px}
  .bar button{min-height:44px;padding:0 18px;border:0;border-radius:8px;background:#fff;color:#134f3b;font:inherit;font-weight:700;cursor:pointer}
  .bar button:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  .sheet{max-width:210mm;margin:16px auto;padding:12mm;background:#fff}
  h1{margin:0 0 4mm;font-size:22px} h2{margin:6mm 0 2mm;font-size:17px}
  table{width:100%;border-collapse:collapse} td{padding:2mm;border-bottom:1px solid #ccc;text-align:left;vertical-align:top} tr{break-inside:avoid}
  .box{display:inline-block;width:5mm;height:5mm;border:1.5px solid #111;vertical-align:middle}
  .warn{padding:3mm;border:2px solid #111}
  .labels{display:grid;grid-template-columns:1fr 1fr;gap:4mm;max-width:210mm;margin:16px auto;padding:8mm;background:#fff}
  .label{break-inside:avoid;min-height:64mm;padding:4mm;border:1px dashed #888;font-size:11px;overflow-wrap:anywhere}
  .label h3{margin:0;font-size:16px;line-height:1.2} .label p{margin:1.5mm 0 0}
  .label .allergens{padding:1.5mm;border:1.5px solid #111;font-size:12px}
  @page{size:A4;margin:8mm}
  @media print{body{background:#fff}.bar{display:none}.sheet,.labels{margin:0;max-width:none;padding:0}}
  @media screen and (max-width:600px){.labels{grid-template-columns:1fr}.sheet{padding:16px}}`;

function label(entry: MealLabel): string {
  const row = (name: string, value: string | null) => (value ? `<p><strong>${name}:</strong> ${esc(value)}</p>` : "");
  const contains = entry.allergens.length > 0 ? `Contains: ${esc(entry.allergens.join(", "))}` : "No allergens declared";
  const ingredients = (entry.ingredients ?? []).map((part) => (part.bold ? `<strong>${esc(part.text)}</strong>` : esc(part.text))).join("");
  return `<article class="label">
    <h3>${esc(entry.title)}</h3>
    ${entry.variant ? `<p>${esc(entry.variant)}</p>` : ""}
    <p class="allergens"><strong>${contains}</strong>${entry.mayContain.length > 0 ? `<br />May contain: ${esc(entry.mayContain.join(", "))}` : ""}</p>
    ${ingredients ? `<p><strong>Ingredients:</strong> ${ingredients}</p>` : ""}
    ${entry.useBy ? `<p style="font-size:13px"><strong>Use by ${esc(day(entry.useBy))}</strong></p>` : ""}
    ${entry.madeOn ? `<p>Made ${esc(day(entry.madeOn))}${entry.batch ? ` · Batch ${esc(entry.batch)}` : ""}</p>` : ""}
    ${row("Storage", entry.storage)}${row("Heating", entry.heating)}
    <p>${esc(entry.kitchen)}${entry.address ? `, ${esc(entry.address)}` : ""}</p>
    <p>${esc(entry.order)} · ${esc(entry.buyer)} · ${esc(entry.position)}</p>${entry.place ? `<p><strong>${esc(entry.place)}</strong></p>` : ""}
  </article>`;
}

function describe(line: PrepOrder["lines"][number]): string {
  const variant = [line.size, ...line.choices.map((choice) => choice.label)].filter(Boolean).join(", ");
  return `${line.quantity} × ${esc(line.title)}${variant ? ` (${esc(variant)})` : ""}${line.note ? `<br /><strong>Note: ${esc(line.note)}</strong>` : ""}`;
}

const orderRows = (orders: PrepOrder[]): string => orders.map((order) => `<tr>
      <td><span class="box"></span></td>
      <td>${order.fulfilment === "COURIER" ? "By courier" : `${esc(order.from)} to ${esc(order.to)}`}<br />${order.fulfilment === "COLLECTION" ? (order.place ? `Collects: ${esc(order.place)}` : "Collects") : `Deliver: ${esc(order.address ?? "")}${order.place ? `<br />${esc(order.place)}` : ""}`}</td>
      <td><strong>${esc(order.buyer)}</strong><br />${esc(order.number)}</td>
      <td>${order.lines.map(describe).join("<br />")}${order.notes ? `<br />${esc(order.notes)}` : ""}</td>
    </tr>`).join("");

function page(title: string, hint: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex" /><title>${esc(title)}</title><style>${STYLES}</style></head>
<body><div class="bar"><p>${esc(hint)}</p>${body ? `<button type="button" onclick="window.print()">Print or save as PDF</button>` : ""}</div>${body}</body></html>`;
}

/** E08: names, dietary needs and a box to tick at the door. */
async function sendGuestList(link: { vendorId: string; sessionId: string }, response: Response): Promise<void> {
  const list = await experiencesService.guestList(link.vendorId, link.sessionId);
  const title = `${list.session.title}, ${day(list.session.date, { weekday: "long", day: "numeric", month: "long" })}`;
  const rows = list.guests.map((guest) => `<tr><td>${guest.checkedIn ? "In" : `<span class="box"></span>`}</td><td><strong>${esc(guest.name)}</strong><br />${esc(guest.orderNumber)}</td><td>${guest.dietary ? `<strong>${esc(guest.dietary)}</strong>` : "No dietary needs given"}</td></tr>`).join("");
  response.send(page(`Guest list, ${title}`, `${list.guests.length} guest${list.guests.length === 1 ? "" : "s"}. Keep this list private and throw it away after the event.`, `<div class="sheet"><h1>${esc(title)}</h1>
    <p>${esc(list.session.fromTime)} to ${esc(list.session.toTime)} · ${esc(list.session.venueName)}</p>
    <table>${rows || "<tr><td>No paid guests yet</td></tr>"}</table></div>`));
}

/** Labels, prep list and packing list for one day, behind a link that lasts an hour. */
export async function getKitchenSheets(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Robots-Tag", "noindex");
  const guests = readGuestListToken(String(request.params.token ?? ""));
  const link = guests ?? readSheetToken(String(request.params.token ?? ""));
  const vendor = link ? await prisma.vendor.findUnique({ where: { id: link.vendorId }, select: { storeName: true, isSuspended: true } }) : null;
  if (!link || !vendor || vendor.isSuspended) {
    response.status(404).send(page("Link ended", "This link has ended. Open it from the Eki app again.", ""));
    return;
  }
  if ("sessionId" in link) return sendGuestList(link, response);
  const title = day(link.date, { weekday: "long", day: "numeric", month: "long" });

  if (request.query.type === "labels") {
    const { labels, missing } = await labelsFor(link.vendorId, link.date);
    const held = missing.map((entry) => `${esc(entry.title)} (${entry.labels}): ${esc(entry.problems.join(", "))}`).join("<br />");
    const warning = held ? `<div class="sheet"><div class="warn"><strong>Not printed yet</strong><br />${held}</div></div>` : "";
    const hint = `${labels.length} label${labels.length === 1 ? "" : "s"} for ${title}. Check every label against what you cooked before you use it.`;
    response.send(page(`Labels, ${title}`, hint, `${warning}<div class="labels">${labels.map(label).join("")}</div>`));
    return;
  }

  const { sure, unpaid } = await ordersFor(link.vendorId, link.date);
  const open = sure.filter((order) => order.status !== "DONE");
  const meals = prepTotals(open).map((meal) => `<tr><td><span class="box"></span></td><td><strong>${meal.quantity} × ${esc(meal.title)}</strong><br />${meal.exact.map((entry) => `${entry.quantity} × ${esc(entry.label)}`).join("<br />")}${meal.allergens.length > 0 ? `<br />Contains: ${esc(meal.allergens.join(", "))}` : ""}</td></tr>`).join("");
  response.send(page(`Prep list, ${title}`, `${vendor.storeName}, ${title}`, `<div class="sheet"><h1>${esc(title)}</h1>
    <h2>To cook</h2><table>${meals || "<tr><td>Nothing to cook</td></tr>"}</table>
    <h2>To pack</h2><table>${orderRows(open) || "<tr><td>No orders</td></tr>"}</table>
    ${unpaid.length > 0 ? `<h2>Not paid yet. Check before you cook these.</h2><table>${orderRows(unpaid)}</table>` : ""}</div>`));
}
