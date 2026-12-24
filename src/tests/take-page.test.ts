import { describe, expect, it } from "vitest";
import { takePage } from "../shared/constants";

const all = Array.from({ length: 23 }, (_, i) => ({ id: `row-${i}` }));

/** Reads like the database does: from the cursor, skipping the cursor row. */
const read = (cursor: string | null, take: number) => {
  const start = cursor ? all.findIndex((row) => row.id === cursor) + 1 : 0;
  return all.slice(start, start + take);
};

describe("takePage", () => {
  it.each([1, 2, 5, 11, 22, 23, 24])("shows every row once with %i to a page", (limit) => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const rows = read(cursor, limit + 1);
      cursor = takePage(rows, limit);
      expect(rows.length).toBeLessThanOrEqual(limit);
      seen.push(...rows.map((row) => row.id));
    } while (cursor);
    expect(seen).toEqual(all.map((row) => row.id));
  });

  it("has no next page for an empty or exactly full list", () => {
    expect(takePage([], 5)).toBeNull();
    expect(takePage([{ id: "a" }, { id: "b" }], 2)).toBeNull();
  });
});
