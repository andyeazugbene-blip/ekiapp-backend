/** The two timers behind local payments: rows that can never be settled must not hold up the ones that can. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/nomba", () => ({ nomba: { findPayment: vi.fn(async () => { throw new Error("unknown order"); }), isConfigured: () => true } }));
vi.mock("../lib/prisma", () => ({
  prisma: {
    paystackTransaction: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    refund: { groupBy: vi.fn(), findMany: vi.fn() },
  },
}));

import { prisma } from "../lib/prisma";
import { closeStaleLocalOrders } from "../modules/local-payments/local-payment.service";
import { retryOwedRefunds } from "../modules/local-payments/local-refund.service";

const db = vi.mocked(prisma, true) as any;

beforeEach(() => vi.resetAllMocks());

it("goes through the whole queue in one run, and puts what it can't settle at the back", async () => {
  const stuck = [1, 2].map((n) => ({ id: `p${n}`, orderId: `o${n}`, reference: `r${n}`, provider: "nomba", status: "PENDING", providerOrderId: null, createdAt: new Date(Date.now() - 2 * 36e5) }));
  db.paystackTransaction.findMany.mockResolvedValueOnce(stuck).mockResolvedValueOnce(stuck.slice(0, 1)).mockResolvedValue([]);
  db.paystackTransaction.findUnique.mockRejectedValue(new Error("unknown order"));

  expect(await closeStaleLocalOrders()).toEqual({ closed: 0, paid: 0 });

  expect(db.paystackTransaction.findMany).toHaveBeenCalledTimes(3);
  expect(db.paystackTransaction.findMany.mock.calls[0][0]).toMatchObject({ where: { updatedAt: { lt: expect.any(Date) } }, orderBy: { updatedAt: "asc" } });
  expect(db.paystackTransaction.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["p1", "p2"] }, status: "PENDING" }, data: { updatedAt: expect.any(Date) } });
});

describe("retryOwedRefunds", () => {
  it("never lists orders already left to a person or with a refund on its way", async () => {
    db.refund.groupBy.mockResolvedValue([{ orderId: "given-up" }]);
    db.refund.findMany.mockResolvedValueOnce([{ orderId: "on-its-way" }]).mockResolvedValue([]);
    db.paystackTransaction.findMany.mockResolvedValue([]);

    expect(await retryOwedRefunds()).toEqual({ sent: 0, failed: 0 });

    expect(db.paystackTransaction.findMany.mock.calls[0][0].where.orderId).toEqual({ notIn: ["given-up", "on-its-way"] });
    expect(db.refund.groupBy.mock.calls[0][0].having).toEqual({ orderId: { _count: { gte: 3 } } });
  });
});
