/**
 * Growth loops (Home Cook handbook 9b): share cards, Kitchen Wrapped and the
 * public profit calculator. Pure parts only; the journeys cover the pages.
 */
import { afterEach, describe, expect, it } from "vitest";

import { estimateProfit } from "../shared/profit-estimate";
import { outwardCode, wrappedRange } from "../modules/home-cook/kitchen-wrapped";
import { ESTIMATE_JS, renderProfitCalculatorPage } from "../modules/public-site/profit-calculator.page";
import { cardPhoto, cardState, cardSvg } from "../modules/public-stores/share-cards";

const base = { open: true, left: 20, max: 20, minimum: null, ordered: 0, goAhead: null, ordersClosed: false, cookingToday: false };

describe("cooking-day card state", () => {
  it("only says last few at 25% or less", () => {
    expect(cardState({ ...base, left: 6 })).toBe("OPEN");
    expect(cardState({ ...base, left: 5 })).toBe("LAST_FEW");
    expect(cardState({ ...base, left: 0 })).toBe("SOLD_OUT");
    expect(cardState({ ...base, left: null, max: null })).toBe("OPEN");
  });

  it("follows the minimum, then the cooking day itself", () => {
    expect(cardState({ ...base, minimum: 10, ordered: 4 })).toBe("NEEDS_MORE");
    expect(cardState({ ...base, minimum: 10, ordered: 10 })).toBe("HAPPENING");
    expect(cardState({ ...base, ordersClosed: true, cookingToday: true })).toBe("COOKING");
    expect(cardState({ ...base, minimum: 10, ordered: 3, goAhead: false, ordersClosed: true })).toBe("CANCELLED");
    expect(cardState({ ...base, open: false })).toBe("CLOSED");
  });
});

describe("card drawing", () => {
  it("escapes seller text", () => {
    const { svg } = cardSvg({ storeName: "<script>x</script>", title: "Jollof & chicken", dayLabel: "Saturday 2 January", headline: "Taking orders", detail: "4 of 20 left", asAt: "as at 10:00", url: "https://example.test/store/a?src=card" }, "story");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("Jollof &amp; chicken");
  });
});

describe("card photo", () => {
  const before = { s3: process.env.S3_PUBLIC_URL, up: process.env.UPLOAD_BASE_URL };
  afterEach(() => {
    process.env.S3_PUBLIC_URL = before.s3;
    process.env.UPLOAD_BASE_URL = before.up;
  });

  it("uses only photos from Eki's own upload store", () => {
    process.env.S3_PUBLIC_URL = "https://cdn.eki.test/uploads";
    expect(cardPhoto(["https://cdn.eki.test/uploads/a.jpg"])).toBe("https://cdn.eki.test/uploads/a.jpg");
    expect(cardPhoto(["https://evil.test/a.jpg"])).toBeNull();
    expect(cardPhoto(["javascript:alert(1)"])).toBeNull();
    expect(cardPhoto([])).toBeNull();
  });
});

describe("Kitchen Wrapped", () => {
  it("reads a month or a year", () => {
    const month = wrappedRange("month", "2026-02");
    expect(month.from.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(month.to.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(month.label).toBe("February 2026");
    expect(wrappedRange("year", "2026").to.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(() => wrappedRange("month", "2026-13")).toThrow();
    expect(() => wrappedRange("month", "x")).toThrow();
  });

  it("counts places by postcode area only", () => {
    expect(outwardCode("12 High St, Leeds LS1 4AB")).toBe("LS1");
    expect(outwardCode("Flat 2, sw1a1aa")).toBe("SW1A");
    expect(outwardCode("Somewhere without a postcode")).toBeNull();
    expect(outwardCode(null)).toBeNull();
  });
});

describe("public profit calculator", () => {
  // The page's own script text, run here against the app's 10a formula.
  const pageEstimate = new Function(`${ESTIMATE_JS}; return estimateProfit;`)() as typeof estimateProfit;

  it("gives the same result as the app's calculator", () => {
    const cases = [
      { fixedCosts: 4000, perPortionCost: 0, portions: 20, pricePerPortion: 600 },
      { fixedCosts: 0, perPortionCost: 0, portions: 10, pricePerPortion: 500 },
      { fixedCosts: 9000, perPortionCost: 0, portions: 5, pricePerPortion: 700 },
      { fixedCosts: 2500, perPortionCost: 120, portions: 0, pricePerPortion: 0 },
      { fixedCosts: 1999, perPortionCost: 50, portions: 7, pricePerPortion: 50 },
    ];
    for (let seed = 1; seed <= 200; seed += 1) {
      cases.push({ fixedCosts: (seed * 7919) % 50000, perPortionCost: (seed * 31) % 400, portions: (seed * 13) % 60, pricePerPortion: (seed * 977) % 2000 });
    }
    for (const input of cases) expect(pageEstimate(input)).toEqual(estimateProfit(input));
  });

  it("labels the result as an estimate and stores nothing", () => {
    const html = renderProfitCalculatorPage();
    expect(html).toContain("estimate before tax");
    const script = html.slice(html.indexOf("function estimateProfit"));
    expect(script).not.toMatch(/fetch\(|XMLHttpRequest|localStorage|sendBeacon|document\.cookie/);
    expect(html).toContain('href="/sell/start?src=profit-calculator"');
  });
});
