import { describe, expect, it } from "vitest";

import { inTurn } from "../lib/lost-race";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("inTurn", () => {
  it("runs the same key one at a time, in order, and other keys at once", async () => {
    const log: string[] = [];
    const work = (name: string, ms: number) => async () => { log.push(`${name}+`); await pause(ms); log.push(`${name}-`); return name; };
    const done = await Promise.all([inTurn("a", work("a1", 20)), inTurn("a", work("a2", 1)), inTurn("b", work("b1", 1))]);
    expect(done).toEqual(["a1", "a2", "b1"]);
    expect(log.indexOf("a1-")).toBeLessThan(log.indexOf("a2+"));
    expect(log.indexOf("b1+")).toBeLessThan(log.indexOf("a1-"));
  });

  it("one failure reaches only its own caller", async () => {
    const results = await Promise.allSettled([inTurn("c", async () => { throw new Error("no"); }), inTurn("c", async () => "yes")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
  });

  it("work that already has the turn does not wait for itself", async () => {
    expect(await inTurn("d", () => inTurn("d", async () => "inner"))).toBe("inner");
    expect(await inTurn("d", async () => "next")).toBe("next");
  });
});
