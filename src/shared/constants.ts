/**
 * Centralized constants used across the codebase.
 * Import from here instead of defining locally per module.
 */

// Pagination
export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

// Stable cursor-based orderBy (tie-break on id for deterministic pagination)
export const CURSOR_ORDER_BY = [{ createdAt: "desc" as const }, { id: "desc" as const }];

// Shipping
export const MAX_VENDOR_WEIGHT_GRAMS = 30_000; // 30 kg per vendor group

/**
 * For lists that read one row more than a page to know if another page exists.
 * Takes that extra row off and returns where the next page starts: after the
 * last row shown. (Starting after the extra row would skip it, because the
 * next read begins with `skip: 1`.)
 */
export function takePage(rows: Array<{ id: string }>, limit: number): string | null {
  if (rows.length <= limit) return null;
  rows.length = limit;
  return rows[limit - 1]?.id ?? null;
}
