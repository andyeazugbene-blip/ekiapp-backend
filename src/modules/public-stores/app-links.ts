import type { Request, Response } from "express";

export const APP_STORE_URL = "https://apps.apple.com/app/id6776307497";
export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.ekiapp.mobile";

/** Sends a phone to its own app store. A computer gets both links. */
export function getAppRedirect(request: Request, response: Response): void {
  const agent = String(request.headers["user-agent"] ?? "");
  response.setHeader("Cache-Control", "no-store");
  if (/iPhone|iPad|iPod/i.test(agent)) return response.redirect(302, APP_STORE_URL);
  if (/Android/i.test(agent)) return response.redirect(302, PLAY_STORE_URL);
  response.status(200).type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>Get the Eki app</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#f6faf6;color:#111827;font-family:Inter,-apple-system,'Segoe UI',sans-serif}
    main{max-width:420px;width:100%;background:#fff;border:1px solid #dbe7dd;border-radius:18px;padding:28px;text-align:center}
    h1{margin:0 0 8px;font-size:24px}p{margin:0 0 20px;color:#5f6b66;line-height:1.5}
    a{display:block;margin-top:10px;padding:14px;border-radius:12px;background:#134f3b;color:#fff;font-weight:700;text-decoration:none}
  </style>
</head>
<body>
  <main>
    <h1>Get the Eki app</h1>
    <p>Open this page on your phone, or choose your app store.</p>
    <a href="${APP_STORE_URL}">App Store (iPhone)</a>
    <a href="${PLAY_STORE_URL}">Google Play (Android)</a>
  </main>
</body>
</html>`);
}
