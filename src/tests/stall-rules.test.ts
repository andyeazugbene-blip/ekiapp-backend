import { describe, expect, it } from "vitest";

import { stallPhase, stallTimes, timeKey } from "../modules/home-cook/stall-rules";

const stall = {
  status: "OPEN" as const, date: new Date("2026-07-11T00:00:00Z"), fromTime: "11:00", toTime: "16:00",
  // London is one hour ahead of UTC in July.
  preorderBy: new Date("2026-07-10T17:00:00Z"),
  slots: [{ from: "11:00", to: "13:00", maxOrders: 2 }, { from: "13:00", to: "16:00", maxOrders: null }],
};
const at = (iso: string) => new Date(iso);
const LONDON = "Europe/London";

describe("market stall rules", () => {
  it("moves through its day on the kitchen's own clock", () => {
    expect(stallPhase(stall, at("2026-07-10T16:59:00Z"), LONDON)).toBe("PREORDER");
    expect(stallPhase(stall, at("2026-07-10T17:00:00Z"), LONDON)).toBe("WAITING");
    expect(stallPhase(stall, at("2026-07-11T09:59:00Z"), LONDON)).toBe("WAITING");
    expect(stallPhase(stall, at("2026-07-11T10:00:00Z"), LONDON)).toBe("OPEN");
    expect(stallPhase(stall, at("2026-07-11T15:00:00Z"), LONDON)).toBe("ENDED");
  });

  it("says draft, closed and cancelled whatever the time", () => {
    for (const status of ["DRAFT", "CLOSED", "CANCELLED"] as const) expect(stallPhase({ ...stall, status }, at("2026-07-11T12:00:00Z"), LONDON)).toBe(status);
  });

  it("offers only collection times with room before the day", () => {
    const now = at("2026-07-10T12:00:00Z");
    expect(stallTimes(stall, {}, now, LONDON)).toEqual([{ from: "11:00", to: "13:00", now: false, left: 2 }, { from: "13:00", to: "16:00", now: false, left: null }]);
    expect(stallTimes(stall, { [timeKey("11:00", "13:00")]: 2 }, now, LONDON).map((time) => time.from)).toEqual(["13:00"]);
  });

  it("uses the whole opening time when there are no collection times", () => {
    expect(stallTimes({ ...stall, slots: [] }, {}, at("2026-07-10T12:00:00Z"), LONDON)).toEqual([{ from: "11:00", to: "16:00", now: false, left: null }]);
  });

  it("sells only for now once pre-orders have closed and the stall is open", () => {
    expect(stallTimes(stall, {}, at("2026-07-11T12:00:00Z"), LONDON)).toEqual([{ from: "11:00", to: "16:00", now: true, left: null }]);
  });

  it("keeps later times when pre-orders stay open on the day", () => {
    const sameDay = { ...stall, preorderBy: at("2026-07-11T13:00:00Z") };
    expect(stallTimes(sameDay, {}, at("2026-07-11T10:30:00Z"), LONDON).map((time) => [time.from, time.now])).toEqual([["11:00", true], ["13:00", false]]);
  });

  it("sells nothing between pre-orders closing and opening, or without pre-orders before the day", () => {
    expect(stallTimes(stall, {}, at("2026-07-10T20:00:00Z"), LONDON)).toEqual([]);
    expect(stallTimes({ ...stall, preorderBy: null }, {}, at("2026-07-10T12:00:00Z"), LONDON)).toEqual([]);
  });
});
