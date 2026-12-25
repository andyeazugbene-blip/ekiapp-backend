import type { Request, Response } from "express";

import { logger } from "../../lib/logger";
import { nomba } from "../../lib/nomba";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit, requireAuditReason } from "../../shared/utils/audit";
import { handleNombaNotice, settleNombaPayment } from "./local-payment.service";
import { recordRefundAnswer } from "./local-refund.service";

/** POST /api/nomba/webhook */
export async function handleNombaWebhook(request: Request, response: Response): Promise<void> {
  const raw = Buffer.isBuffer(request.body) ? request.body.toString("utf8") : "";
  let notice: unknown = null;
  try { notice = JSON.parse(raw); } catch { /* refused below like any other bad notice */ }
  if (!notice || typeof notice !== "object" || !nomba.verifyWebhook(notice, request.header("nomba-signature") ?? "", request.header("nomba-timestamp") ?? "")) {
    throw new AppError("Invalid signature", 400);
  }
  await handleNombaNotice(notice);
  response.status(200).json({ received: true });
}

const PAGES = {
  paid: { title: "Payment received", text: "Thank you. Your order is confirmed and the seller has been told." },
  failed: { title: "Payment not completed", text: "You haven't paid for this order. Open the app to try again." },
  returned: { title: "Your money is going back", text: "This payment arrived after the order had closed, so we're refunding it. A card can take up to 7 working days to show it." },
  open: { title: "Checking your payment", text: "Your bank hasn't confirmed it yet. We'll update your order in the app as soon as it does. Don't pay twice." },
};

/** GET /api/local-payments/return: where the payment page sends the buyer. Shows no order details, since anyone with the link can open it. */
export async function localPaymentReturn(request: Request, response: Response): Promise<void> {
  const reference = typeof request.query.ref === "string" ? request.query.ref.slice(0, 80) : "";
  let page: keyof typeof PAGES = "open";
  if (/^eki-escrow-[0-9a-f]{24}$/.test(reference)) {
    try {
      const payment = await prisma.paystackTransaction.findUnique({ where: { reference }, select: { status: true, orderId: true } });
      const state = payment?.status === "PENDING" ? await settleNombaPayment(reference) : payment?.status === "SUCCESS" || payment?.status === "REVERSED" ? "paid" : "failed";
      const order = payment && state === "paid" ? await prisma.order.findUnique({ where: { id: payment.orderId }, select: { status: true } }) : null;
      page = state === "paid" ? (order && ["FAILED", "CANCELLED", "REFUNDED"].includes(order.status) ? "returned" : "paid") : state === "failed" ? "failed" : "open";
    } catch (error) {
      logger.error("Payment could not be checked on return", { reference, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const { title, text } = PAGES[page];
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.status(200).type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>${title} | Eki</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#f7f8f7;color:#1f2a26;font-family:Manrope,-apple-system,'Segoe UI',sans-serif}
    main{max-width:420px;width:100%;background:#fff;border:1px solid #e2e9e5;border-radius:18px;padding:28px;text-align:center}
    h1{margin:0 0 8px;font-size:24px}p{margin:0 0 20px;color:#5f6b66;line-height:1.5}
    a{display:block;padding:14px;border-radius:12px;background:#076b51;color:#fff;font-weight:700;text-decoration:none}
  </style>
</head>
<body><main><h1>${title}</h1><p>${text}</p><a href="ekiapp://local-payment${page === "open" || page === "paid" ? `?ref=${encodeURIComponent(reference)}` : ""}">Open the Eki app</a></main></body>
</html>`);
}

/** POST /api/admin/refunds/:id/answer: an admin looked at the payment company and says whether the refund went. */
export async function adminRecordRefundAnswer(request: Request, response: Response): Promise<void> {
  const { sent } = (request.body ?? {}) as { sent?: unknown };
  if (typeof sent !== "boolean") throw new AppError("Say whether the refund was sent", 400);
  const reason = requireAuditReason((request.body as { reason?: unknown }).reason);
  const refundId = String(request.params.id ?? "");
  const result = await recordRefundAnswer(refundId, sent);
  await recordAudit({
    actorId: request.user!.id, action: "refund.answer_recorded", entityType: "Refund", entityId: refundId,
    beforeState: { status: result.before }, afterState: { status: result.after }, metadata: { orderId: result.orderId }, reason, request, failClosed: true,
  });
  response.status(200).json({ id: refundId, status: result.after });
}
