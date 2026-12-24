import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ findMany: vi.fn(), count: vi.fn(), orders: vi.fn(), isOn: vi.fn() }));

vi.mock("../lib/prisma", () => ({ prisma: { vendorFollow: { findMany: m.findMany, count: m.count }, order: { findMany: m.orders }, orderItem: { findMany: m.orders } } }));
vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn: m.isOn } }));

import { followsService } from "../modules/follows/follows.service";
import { yourKitchens } from "../modules/follows/your-kitchens.service";

const store = (id: string, cook: boolean) => ({
  createdAt: new Date("2026-12-24T10:00:00Z"),
  vendor: { id, storeName: id, storeSlug: id, avatar: null, coverImage: null, city: null, country: "UK", homeCookProfile: cook ? { vendorId: id } : null },
});

describe("your kitchens is a space of its own", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.isOn.mockResolvedValue(true);
    m.orders.mockResolvedValue([]);
  });

  it("marks which followed stores are kitchens, without leaking the cook's profile", async () => {
    m.findMany.mockResolvedValue([store("cook", true), store("shop", false)]);
    const list = await followsService.list("buyer");
    expect(list.map((s) => [s.vendorId, s.kitchen])).toEqual([["cook", true], ["shop", false]]);
    expect(list[0]).not.toHaveProperty("homeCookProfile");
  });

  it("counts only kitchens, so a buyer who follows shops still sees the empty screen", async () => {
    m.findMany.mockResolvedValue([]);
    m.count.mockResolvedValue(0);
    const home = await yourKitchens("buyer");
    expect(home).toMatchObject({ on: true, following: 0, upcoming: [] });
    expect(m.count).toHaveBeenCalledWith({ where: { userId: "buyer", vendor: { isSuspended: false, homeCookProfile: { isNot: null } } } });
  });

  it("lists the kitchens a buyer follows, also when none of them has planned anything", async () => {
    m.findMany.mockResolvedValue([store("Mama T", true)]);
    m.count.mockResolvedValue(1);
    const home = await yourKitchens("buyer");
    expect(home).toMatchObject({ following: 1, upcoming: [], kitchens: [{ vendorId: "Mama T", storeName: "Mama T", image: null }] });
  });
});
