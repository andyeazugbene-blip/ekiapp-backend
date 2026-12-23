import { beforeEach, describe, expect, it, vi } from "vitest";

const on = vi.hoisted(() => ({ switches: new Set<string>() }));
vi.mock("../lib/prisma", () => ({
  prisma: {
    vendorAutomationSetting: { findMany: vi.fn().mockResolvedValue([]) },
    automationRun: { groupBy: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("../modules/admin/launch-settings.service", () => ({
  launchSettingsService: { isOn: async (key: string) => on.switches.has(key), get: async () => 0 },
}));

import { automationService } from "../modules/automation/automation.service";
import { isDaytime, listOf, shortStockText } from "../modules/home-cook/kitchen-reminders";
import { directionsLink, directionsUrl } from "../modules/public-stores/order-actions";

beforeEach(() => on.switches.clear());

describe("kitchen reminders", () => {
  it("only writes between 9 am and 8 pm on the kitchen's own clock", () => {
    const at = new Date("2027-01-15T08:30:00Z");
    expect(isDaytime(at, "Europe/London")).toBe(false);
    expect(isDaytime(at, "Europe/Rome")).toBe(true);
    expect(isDaytime(at, "America/Toronto")).toBe(false);
    expect(isDaytime(new Date("2027-01-15T20:00:00Z"), "Europe/London")).toBe(false);
  });

  it("names what may run out", () => {
    expect(listOf(["Crayfish"])).toBe("Crayfish");
    expect(shortStockText({ date: "2027-01-16", meal: "Egusi soup", names: ["Crayfish", "Palm oil"] })).toBe("You're cooking Egusi soup on Saturday. You may need more Crayfish and Palm oil.");
  });
});

describe("new follower welcome", () => {
  const listed = async () => (await automationService.listVendorAutomations("v1")).find((item) => item.type === "NEW_FOLLOWER_WELCOME");
  it("is hidden while Home Cook is off, so older apps never meet it", async () => {
    expect(await listed()).toBeUndefined();
  });
  it("starts off once it shows", async () => {
    on.switches.add("HOME_COOK");
    expect(await listed()).toMatchObject({ enabled: false, managedByEki: false, message: null });
  });
});

describe("directions", () => {
  const handover = (over: object) => ({ kind: "COLLECTION", address: "1 Test Row & Yard, Leeds", done: false, ...over }) as Parameters<typeof directionsLink>[0];
  it("puts the whole address in one safe link", () => {
    expect(directionsUrl("1 Row & Yard")).toBe("https://www.google.com/maps/dir/?api=1&destination=1%20Row%20%26%20Yard");
    expect(directionsLink(handover({}))).toContain('rel="noopener noreferrer"');
    expect(directionsLink(handover({ address: '"><script>x</script>' }))).not.toContain("<script>");
  });
  it("shows only while a buyer still has something to collect", () => {
    expect(directionsLink(handover({ kind: "LOCAL_DELIVERY" }))).toBe("");
    expect(directionsLink(handover({ address: null }))).toBe("");
    expect(directionsLink(handover({ done: true }))).toBe("");
  });
});
