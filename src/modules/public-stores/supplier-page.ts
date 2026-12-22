/** Handbook CX05: where a supplier's own link lands. It names that supplier only, and shows no prices. */
import type { Request, Response } from "express";

import { suppliersService } from "../supply/suppliers.service";
import { esc } from "./page-widgets";
import { baseStyles, renderTopbar } from "./public-stores.page";

const STYLES = `<meta name="robots" content="noindex" /><style>
    .sp{max-width:480px;margin:0 auto;padding:28px 16px 56px}
    .sp-card{padding:24px 20px;border:1px solid #e1e6e2;border-radius:18px;background:#fff}
    .sp h1{margin:0 0 10px;font-size:26px;line-height:1.25;color:#111827}
    .sp p{margin:0;font-size:16px;line-height:1.55;color:#4b5563}
    .sp-btn{display:flex;align-items:center;justify-content:center;min-height:52px;margin-top:18px;border-radius:12px;background:#134f3b;color:#fff;font-weight:700;font-size:16px;text-decoration:none}
    .sp-btn.is-line{margin-top:10px;background:#fff;color:#134f3b;border:1px solid #134f3b}
    .sp ol{margin:22px 0 0;padding-left:20px;color:#4b5563;font-size:15px;line-height:1.6}
    .sp-code{display:block;margin-top:6px;padding:12px;border-radius:12px;background:#eef6f1;color:#134f3b;font-size:22px;font-weight:800;letter-spacing:.12em;text-align:center;user-select:all}
    .sp a:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
  </style>`;

const page = (title: string, description: string, inner: string) => `${baseStyles(title, description, STYLES)}
  <div class="shell">
    ${renderTopbar("", "For cooks and food sellers")}
    <main class="sp"><div class="sp-card">${inner}</div></main>
  </div>
</body>
</html>`;

export async function getSupplierInvitePage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  const code = String(request.params.code ?? "").toLowerCase();
  let name: string | null = null;
  try {
    name = /^[a-z0-9]{10}$/.test(code) ? (await suppliersService.invitation(`/supplier/${code}`, null)).name : null;
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === undefined) throw error;
  }
  if (!name) {
    response.status(404).send(page("Link not found | Eki", "This supplier link doesn't work.", `<h1>This link doesn't work any more</h1><p>Ask your supplier to send you a new one.</p>`));
    return;
  }
  const supplier = esc(name);
  // The code is also shown, because a phone that installs the app first loses the link.
  response.status(200).send(page(`${name} invited you to Eki`, `Run your cooking days and reorder from ${name} in one place. Free to start.`, `<h1>${supplier} invited you to Eki</h1>
      <p>Run your cooking days and reorder from ${supplier} in one place. Free to start.</p>
      <a class="sp-btn" href="ekiapp://supplier-invite?code=${code}">Get started</a>
      <a class="sp-btn is-line" href="/get-app">I need the Eki app</a>
      <ol>
        <li>Get the Eki app and make your account.</li>
        <li>Open this link again, or type this code in My suppliers.<span class="sp-code">${code}</span></li>
      </ol>`));
}
