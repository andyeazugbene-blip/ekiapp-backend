import type { Request, Response } from "express";

import { esc } from "../public-stores/page-widgets";
import { readStatementToken, vendorEarningsService, type EarningRow, type EarningState } from "./vendor-earnings.service";

const STATES: Record<EarningState, string> = { PENDING: "Pending", RELEASED: "In your balance", ON_HOLD: "On hold", REFUNDED: "Refunded" };
const day = (value: Date): string => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(value);
const money = (cents: number, currency: string): string => new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(cents / 100);
const plain = (cents: number): string => (cents / 100).toFixed(2);
const kindOf = (row: EarningRow): string => `${row.typeName}${row.part ? `, ${row.part.toLowerCase()}` : ""}`;
const nextMonth = (month: string, by: number): string => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + by, 1)).toISOString().slice(0, 7);

const STYLES = `
  *{box-sizing:border-box} body{margin:0;background:#f5f7f5;color:#1f2623;font:15px/1.45 Manrope,Arial,Helvetica,sans-serif}
  main{max-width:900px;margin:0 auto;padding:24px 16px 48px} h1{margin:0;font-size:24px} h2{margin:28px 0 8px;font-size:18px} p{margin:6px 0;color:#4b5157}
  .tools{display:flex;flex-wrap:wrap;gap:10px;margin:18px 0}
  .tools a,.tools button{display:inline-flex;align-items:center;min-height:44px;padding:0 16px;border:1px solid #076b51;border-radius:12px;background:#fff;color:#076b51;font:inherit;font-weight:700;text-decoration:none;cursor:pointer}
  .tools a:focus-visible,.tools button:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  .wide{overflow-x:auto;background:#fff;border:1px solid #dfe5e1;border-radius:14px} table{width:100%;border-collapse:collapse;min-width:620px}
  th,td{padding:10px 12px;border-bottom:1px solid #edf0ee;text-align:left} th{color:#4b5157;font-size:13px} .n{text-align:right;font-variant-numeric:tabular-nums} tfoot td{font-weight:700;border:0}
  @page{size:A4;margin:12mm} @media print{body{background:#fff}.tools{display:none}main{padding:0;max-width:none}.wide{overflow:visible;border:0}table{min-width:0;font-size:12px}tr{break-inside:avoid}}`;

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex" /><title>${esc(title)}</title><style>${STYLES}</style></head><body><main>${body}</main></body></html>`;
}

/** One total for each currency; amounts in different currencies are never added together. */
function totals(rows: EarningRow[]): string {
  const sums = new Map<string, { total: number; fee: number; earned: number }>();
  for (const row of rows) {
    if (row.state === "REFUNDED") continue;
    const sum = sums.get(row.currency) ?? { total: 0, fee: 0, earned: 0 };
    sums.set(row.currency, { total: sum.total + row.totalInCents, fee: sum.fee + row.feeInCents, earned: sum.earned + row.earnedInCents });
  }
  return [...sums].map(([currency, sum]) => `<tr><td colspan="3">Total, without refunded orders</td><td class="n">${money(sum.total, currency)}</td><td class="n">${money(sum.fee, currency)}</td><td class="n">${money(sum.earned, currency)}</td><td></td></tr>`).join("");
}

/** Y01 "Download statement": print it, save it as a PDF, or take the rows as a spreadsheet. */
export async function getEarningsStatement(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Robots-Tag", "noindex");
  const vendorId = readStatementToken(String(request.params.token ?? ""));
  if (!vendorId) {
    response.status(404).send(page("Link ended", "<h1>This link has ended</h1><p>Open your statement from Earnings in the Eki app again.</p>"));
    return;
  }
  const data = await vendorEarningsService.statement(vendorId, request.query.month);
  if (request.query.format === "csv") {
    const lines = [["Date", "Order", "Type", "Currency", "Order total", "Eki fee", "You get", "Status"], ...data.rows.map((row) => [row.paidAt.toISOString().slice(0, 10), row.orderNumber, kindOf(row), row.currency, plain(row.totalInCents), plain(row.feeInCents), plain(row.earnedInCents), STATES[row.state]])];
    response.setHeader("Content-Type", "text/csv; charset=utf-8");
    response.setHeader("Content-Disposition", `attachment; filename="eki-statement-${data.month}.csv"`);
    response.send(lines.map((cells) => cells.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(",")).join("\r\n"));
    return;
  }
  const name = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${data.month}-01T00:00:00Z`));
  const rows = data.rows.map((row) => `<tr><td>${day(row.paidAt)}</td><td>${esc(row.orderNumber)}</td><td>${esc(kindOf(row))}</td><td class="n">${money(row.totalInCents, row.currency)}</td><td class="n">${money(row.feeInCents, row.currency)}</td><td class="n">${money(row.earnedInCents, row.currency)}</td><td>${STATES[row.state]}</td></tr>`).join("");
  const payouts = data.payouts.map((payout) => `<tr><td>${day(payout.paidAt!)}</td><td class="n">${money(payout.amount, payout.currency)}</td><td class="n">${money(payout.withdrawalFeeAmount, payout.currency)}</td><td class="n">${money(payout.netAmount ?? payout.amount, payout.currency)}</td></tr>`).join("");
  response.send(page(`Statement, ${name}`, `<h1>Statement for ${esc(name)}</h1><p>${esc(data.storeName)}</p><p>Orders placed in this month. Dates are in UTC.</p>
    <div class="tools">${data.hasEarlier ? `<a href="?month=${nextMonth(data.month, -1)}">Month before</a>` : ""}${data.hasLater ? `<a href="?month=${nextMonth(data.month, 1)}">Month after</a>` : ""}<button type="button" onclick="window.print()">Print or save as PDF</button><a href="?month=${data.month}&amp;format=csv">Download for a spreadsheet</a></div>
    ${rows ? `<div class="wide"><table><thead><tr><th>Date</th><th>Order</th><th>Type</th><th class="n">Order total</th><th class="n">Eki fee</th><th class="n">You get</th><th>Status</th></tr></thead><tbody>${rows}</tbody><tfoot>${totals(data.rows)}</tfoot></table></div>` : "<p>No orders in this month.</p>"}
    ${payouts ? `<h2>Paid to you</h2><div class="wide"><table><thead><tr><th>Date</th><th class="n">Taken from balance</th><th class="n">Withdrawal fee</th><th class="n">Sent to you</th></tr></thead><tbody>${payouts}</tbody></table></div>` : ""}`));
}
