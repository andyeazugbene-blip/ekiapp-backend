import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { lostRace, retryLostRace, settleOnce } from "../lib/lost-race";

const dbError = (code: string, meta: Record<string, unknown> = {}) => new Prisma.PrismaClientKnownRequestError("refused", { code, clientVersion: "test", meta });

describe("losing a race for the same rows", () => {
  it("tries again when an order number we made up is taken, but not for the same product name", () => {
    expect(lostRace(dbError("P2002", { target: ["orderNumber"] }))).toBe(true);
    expect(lostRace(dbError("P2002", { target: "ServiceBooking_reference_key" }))).toBe(true);
    expect(lostRace(dbError("P2002", { target: ["vendorId", "title"] }))).toBe(false);
    expect(lostRace(dbError("P2002"))).toBe(false);
  });

  it("saves a payment that lost its first tries", async () => {
    const work = vi.fn().mockRejectedValueOnce(dbError("P2034")).mockRejectedValueOnce(dbError("P2010", { code: "40001" })).mockResolvedValue("paid");
    expect(await settleOnce(work)).toBe("paid");
    expect(work).toHaveBeenCalledTimes(3);
  });

  it("looks again when both wanted to add the same row first", async () => {
    const work = vi.fn().mockRejectedValueOnce(dbError("P2002", { target: ["vendorId"] })).mockResolvedValue("paid");
    expect(await settleOnce(work)).toBe("paid");
  });

  it("hands a true duplicate back to the caller, and never repeats any other error", async () => {
    const twice = vi.fn().mockRejectedValue(dbError("P2002", { target: ["paymentIntentId", "type"] }));
    await expect(settleOnce(twice)).rejects.toMatchObject({ code: "P2002" });
    expect(twice).toHaveBeenCalledTimes(3);
    const broken = vi.fn().mockRejectedValue(new Error("amount is wrong"));
    await expect(settleOnce(broken)).rejects.toThrow("amount is wrong");
    await expect(retryLostRace(broken)).rejects.toThrow("amount is wrong");
    expect(broken).toHaveBeenCalledTimes(2);
  });
});
