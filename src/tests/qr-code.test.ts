import { describe, expect, it } from "vitest";

import { qrPath, qrSquares } from "../modules/public-stores/qr-code";

const rows = (text: string) => qrSquares(text).map((row) => row.map((on) => (on ? "1" : "0")).join(""));

describe("QR codes for store links", () => {
  it("grows with the address and has its three corner marks", () => {
    for (const length of [10, 60, 100, 150, 213]) {
      const squares = rows("a".repeat(length));
      expect((squares.length - 17) % 4).toBe(0);
      for (const [row, column] of [[0, 0], [0, squares.length - 7], [squares.length - 7, 0]]) {
        expect(squares.slice(row, row + 7).map((line) => line.slice(column, column + 7))).toEqual(["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"]);
      }
    }
  });

  it("refuses an address that doesn't fit instead of drawing a broken code", () => {
    expect(() => qrSquares("a".repeat(214))).toThrow("too long");
  });

  it("draws only inside its box", () => {
    const numbers = [...qrPath("https://www.culinarytales.app/store/mama-t?source=qr", 100, 200, 500).matchAll(/M([\d.]+) ([\d.]+)/g)];
    expect(numbers.length).toBeGreaterThan(200);
    expect(numbers.every(([, x, y]) => Number(x) >= 100 && Number(x) < 600 && Number(y) >= 200 && Number(y) < 700)).toBe(true);
  });
});
