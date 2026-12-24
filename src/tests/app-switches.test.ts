import { beforeEach, describe, expect, it, vi } from "vitest";

const saved = vi.hoisted(() => new Map<string, number>());

vi.mock("../lib/prisma", () => ({
  prisma: {
    adminPlatformSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => (saved.has(where.key) ? { value: saved.get(where.key) } : null),
      findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.filter((key) => saved.has(key)).map((key) => ({ key, value: saved.get(key) })),
    },
    escrowProviderConfig: { findMany: async () => [] },
  },
}));

import { requireAppFeature } from "../middlewares/require-app-feature";
import { launchSettingsService } from "../modules/admin/launch-settings.service";

const run = async (key: Parameters<typeof requireAppFeature>[0]) => {
  const next = vi.fn();
  await requireAppFeature(key)({} as never, {} as never, next);
  return next.mock.calls[0][0];
};

beforeEach(() => saved.clear());

describe("the phone app's switches", () => {
  it("changes nothing until Admin changes something", async () => {
    expect(await launchSettingsService.appView()).toMatchObject({
      giftCards: true, communityBuy: true, subscriptions: true, deals: true, referFriend: true, closed: false, oldestBuild: { ios: 0, android: 0 },
    });
  });

  it("shows each saved choice to the phone", async () => {
    for (const key of ["APP_GIFT_CARDS", "APP_COMMUNITY_BUY", "APP_SUBSCRIPTIONS", "APP_DEALS", "APP_REFER_FRIEND"]) saved.set(key, 0);
    saved.set("APP_CLOSED", 1);
    saved.set("APP_OLDEST_IPHONE", 128);
    expect(await launchSettingsService.appView()).toMatchObject({
      giftCards: false, communityBuy: false, subscriptions: false, deals: false, referFriend: false, closed: true, oldestBuild: { ios: 128, android: 0 },
    });
  });

  it.each(["APP_GIFT_CARDS", "APP_COMMUNITY_BUY", "APP_SUBSCRIPTIONS"] as const)("%s off also stops an older app that still shows the button", async (key) => {
    expect(await run(key)).toBeUndefined();
    saved.set(key, 0);
    expect(await run(key)).toMatchObject({ statusCode: 409, code: "FEATURE_OFF" });
  });
});
