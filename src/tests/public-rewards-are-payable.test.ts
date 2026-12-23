/** The invite screen lists only rewards Eki really pays: staff notes and one buyer's own grants stay out. */
import { expect, it, vi } from "vitest";

const row = (name: string, more = {}) => ({ id: name, name, description: null, type: "WALLET_BONUS", value: 500, currency: "GBP", minOrderAmount: null, isActive: true, maxClaims: null, claimedCount: 0, expiresAt: null, archivedAt: null, createdAt: new Date(), ...more });
const findMany = vi.hoisted(() => vi.fn());
vi.mock("../lib/prisma", () => ({ prisma: { reward: { findMany } } }));

import { rewardsService } from "../modules/rewards/rewards.service";

it("asks only for payable rewards and drops finished ones", async () => {
  findMany.mockResolvedValue([row("Welcome Gift"), row("Referral Bonus", { maxClaims: 1, claimedCount: 1 }), row("Referral Bonus", { id: "old", expiresAt: new Date(0) })]);
  expect((await rewardsService.listActive()).map((r) => r.name)).toEqual(["Welcome Gift"]);
  expect(findMany.mock.calls[0][0].where).toMatchObject({ isActive: true, name: { in: ["Welcome Gift", "Referral Bonus"] } });
});
