/**
 * The square on an event ticket holds this mark and the ticket's code. It never
 * holds the buyer's private page, so a photo of it can't open or cancel a booking.
 */
const MARK = "EKI-TICKET:";

export const ticketSquareText = (code: string): string => `${MARK}${code}`;

/** The code itself, whether it was typed by hand or read from the square. */
export function ticketCodeOf(text: string): string {
  const upper = text.trim().toUpperCase();
  return (upper.startsWith(MARK) ? upper.slice(MARK.length) : upper).replace(/[^A-Z0-9]/g, "");
}
