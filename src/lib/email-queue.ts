import { emailsQueue } from "../queues";
import { sendEmailDetailed } from "./email";
import { logger } from "./logger";
import type { SendEmailInput, SendEmailResult } from "./email";

/**
 * Send an email directly (non-blocking) — never throws.
 *
 * Previously this enqueued to BullMQ's "emails" queue first and only sent
 * directly as a fallback if that failed. There is no worker anywhere in
 * this repo that ever processes the "emails" queue (unlike notifications,
 * which at least has a standalone-runnable notifications.worker.ts), so if
 * REDIS_URL were ever set in production every email — including password
 * resets and OTP codes — would have been silently queued and never sent.
 * Best-effort-enqueues afterwards purely so a future worker, if one is ever
 * written and deployed, has a record to consume; delivery never depends on it.
 */
const SEND_TIMEOUT_MS = 10_000;

/**
 * Sends an email and waits for the provider's answer. Never throws.
 *
 * Bug fix 2026-12-02: this used to start the send without waiting for it.
 * On Vercel the function can stop as soon as the response is sent, so the
 * email might never leave, and callers recorded it as queued with no way to
 * know. Production showed vendor reminder emails stuck as QUEUED for weeks.
 */
export async function enqueueEmail(input: SendEmailInput): Promise<SendEmailResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<SendEmailResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: "timeout_unconfirmed" }), SEND_TIMEOUT_MS);
  });
  const result = await Promise.race([
    sendEmailDetailed(input).catch((error): SendEmailResult => ({ ok: false, error: error instanceof Error ? error.message : String(error) })),
    timeout,
  ]);
  if (timer) clearTimeout(timer);
  if (!result.ok) {
    logger.error("Email send failed", { subject: input.subject, error: result.error });
  }

  if (emailsQueue) {
    emailsQueue.add("send-email", input).catch((error) => {
      logger.warn("Email best-effort enqueue failed (non-blocking)", {
        subject: input.subject,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    });
  }
  return result;
}
