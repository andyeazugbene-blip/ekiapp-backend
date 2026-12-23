import { AppError } from "../../shared/errors/app-error";

/**
 * Cancellation terms a seller picks for a quote, package or event. The buyer
 * sees them in words before paying, and the refund is worked out from the
 * same table, so the two can never disagree. A seller who cancels always
 * refunds everything, whatever the terms say.
 */
export const BOOKING_TERMS = ["FLEXIBLE", "STANDARD", "STRICT"] as const;
export type BookingTerms = (typeof BOOKING_TERMS)[number];

/** Days before the event, and how much of what was paid comes back from that point on. */
const STEPS: Record<BookingTerms, { daysBefore: number; percent: number }[]> = {
  FLEXIBLE: [{ daysBefore: 2, percent: 100 }],
  STANDARD: [{ daysBefore: 14, percent: 100 }, { daysBefore: 3, percent: 50 }],
  STRICT: [{ daysBefore: 30, percent: 100 }, { daysBefore: 7, percent: 50 }],
};

export const TERMS_NAME: Record<BookingTerms, string> = { FLEXIBLE: "Flexible", STANDARD: "Standard", STRICT: "Firm" };

const days = (count: number) => (count === 1 ? "1 day" : `${count} days`);

/** Anything unknown is read as STANDARD, for the words and for the money alike. */
const stepsFor = (terms: string) => STEPS[(BOOKING_TERMS as readonly string[]).includes(terms) ? (terms as BookingTerms) : "STANDARD"];

/** "Full refund up to 14 days before. Half back up to 3 days before. Nothing after that." */
export function termsInWords(terms: BookingTerms): string {
  const steps = stepsFor(terms);
  const parts = steps.map((step, index) => `${step.percent === 100 ? "Full refund" : `${step.percent}% back`} if you cancel ${index === 0 ? "at least" : "up to"} ${days(step.daysBefore)} before`);
  return `${parts.join(". ")}. Nothing back after that. If the seller cancels, you get everything back. Your legal rights aren't affected.`;
}

export function readTerms(value: unknown, allowed: readonly string[] = BOOKING_TERMS): BookingTerms {
  if (typeof value !== "string" || !BOOKING_TERMS.includes(value as BookingTerms)) throw new AppError("Choose cancellation terms", 400);
  if (!allowed.includes(value)) throw new AppError("These cancellation terms aren't allowed where you sell", 400, undefined, "TERMS_NOT_ALLOWED");
  return value as BookingTerms;
}

/** How much of what the buyer paid comes back if they cancel now, as a percentage. */
export function buyerRefundPercent(terms: string, eventStart: Date, now = new Date()): number {
  const steps = stepsFor(terms);
  const daysLeft = (eventStart.getTime() - now.getTime()) / 86_400_000;
  return steps.find((step) => daysLeft >= step.daysBefore)?.percent ?? 0;
}

/** Splits a refund across several payments, the latest first, to the penny. */
export function shareRefund(payments: { id: string; paidInCents: number }[], percent: number): { id: string; refundInCents: number }[] {
  const total = payments.reduce((sum, payment) => sum + payment.paidInCents, 0);
  let rest = Math.round((total * percent) / 100);
  return [...payments].reverse().map((payment) => {
    const refundInCents = Math.min(rest, payment.paidInCents);
    rest -= refundInCents;
    return { id: payment.id, refundInCents };
  });
}
