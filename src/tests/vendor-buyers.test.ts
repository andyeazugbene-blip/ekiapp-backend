/**
 * Tests for GET /api/vendors/me/buyers — vendor isolation, pagination, safe fields.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

vi.mock("../lib/prisma", () => ({
  prisma: {
    vendor: { findUnique: vi.fn() },
    vendorFollow: { findMany: async () => [{ userId: "b2" }, { userId: "never-bought" }] },
    demandAlert: { findMany: async () => [] },
    order: { findMany: vi.fn(), groupBy: vi.fn() },
  },
}));

import { prisma } from "../lib/prisma";
import { listVendorBuyers } from "../modules/vendors/vendors-buyers.controller";

const m = vi.mocked(prisma, true);

function createMockReq(opts: { user?: { id: string; role: "BUYER" | "VENDOR" | "ADMIN"; email: string }; query?: Record<string, unknown> } = {}): Request {
  return {
    user: opts.user,
    query: opts.query ?? {},
  } as unknown as Request;
}

function createMockRes(): Response & { statusCode: number; data: unknown } {
  const res = {
    statusCode: 0,
    data: null as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.data = data;
      return res;
    },
  };
  return res as unknown as Response & { statusCode: number; data: unknown };
}

type Row = { buyerId: string; totalAmount: number; createdAt: Date };

/** The store's orders, answered both ways the database is asked: added up per buyer, then the last one each. */
function setOrders(orders: Row[]) {
  m.order.findMany.mockResolvedValue([...orders].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()) as never);
  m.order.groupBy.mockResolvedValue([...new Set(orders.map((order) => order.buyerId))].map((buyerId) => {
    const own = orders.filter((order) => order.buyerId === buyerId);
    return {
      buyerId,
      _count: { _all: own.length },
      _sum: { totalAmount: own.reduce((sum, order) => sum + order.totalAmount, 0) },
      _max: { createdAt: new Date(Math.max(...own.map((order) => order.createdAt.getTime()))) },
    };
  }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listVendorBuyers", () => {
  it("401 when unauthenticated", async () => {
    const req = createMockReq({}); // no user
    const res = createMockRes();
    await expect(listVendorBuyers(req, res as unknown as Response)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("403 when authenticated user has no vendor profile", async () => {
    m.vendor.findUnique.mockResolvedValue(null);
    const req = createMockReq({ user: { id: "buyer-only", role: "BUYER", email: "b@b.com" } });
    const res = createMockRes();
    await expect(listVendorBuyers(req, res as unknown as Response)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("returns empty list when vendor has no buyers", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1" } as never);
    setOrders([]);

    const req = createMockReq({ user: { id: "u1", role: "VENDOR", email: "v@v.com" } });
    const res = createMockRes();
    await listVendorBuyers(req, res as unknown as Response);

    expect(res.statusCode).toBe(200);
    expect((res.data as { items: unknown[] }).items).toEqual([]);
  });

  it("filters by regulars, new, quiet and following, and never names a follower who hasn't bought", async () => {
    const order = (buyerId: string, daysAgo: number) => ({ id: `${buyerId}-${daysAgo}`, buyerId, totalAmount: 1000, createdAt: new Date(Date.now() - daysAgo * 86_400_000), buyer: { id: buyerId, name: buyerId, country: "GB", avatar: null } });
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1" } as never);
    setOrders([order("b1", 1), order("b1", 50), order("b2", 5), order("b3", 40)]);
    const ids = async (filter?: string) => {
      const res = createMockRes();
      await listVendorBuyers(createMockReq({ user: { id: "u1", role: "VENDOR", email: "v@v.com" }, query: filter ? { filter } : {} }), res as unknown as Response);
      const data = res.data as { items: { buyerId: string }[]; followers: number };
      expect(data.followers).toBe(2);
      return data.items.map((item) => item.buyerId).sort();
    };
    expect(await ids()).toEqual(["b1", "b2", "b3"]);
    expect(await ids("regulars")).toEqual(["b1"]);
    expect(await ids("new")).toEqual(["b2", "b3"]);
    expect(await ids("quiet")).toEqual(["b3"]);
    expect(await ids("following")).toEqual(["b2"]);
    expect(await ids("waitlist")).toEqual([]);
    await expect(ids("everyone")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("aggregates buyers and exposes only safe fields", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1" } as never);
    setOrders([
      {
        buyerId: "b1",
        totalAmount: 5000,
        createdAt: new Date("2026-05-01"),
        buyer: { id: "b1", name: "Alice", country: "IT" },
      },
      {
        buyerId: "b1",
        totalAmount: 3000,
        createdAt: new Date("2026-05-10"),
        buyer: { id: "b1", name: "Alice", country: "IT" },
      },
      {
        buyerId: "b2",
        totalAmount: 1000,
        createdAt: new Date("2026-04-15"),
        buyer: { id: "b2", name: "Bob", country: null },
      },
    ]);

    const req = createMockReq({ user: { id: "u1", role: "VENDOR", email: "v@v.com" } });
    const res = createMockRes();
    await listVendorBuyers(req, res as unknown as Response);

    const items = (res.data as { items: Record<string, unknown>[] }).items;
    expect(items).toHaveLength(2);

    // Sorted by totalSpent desc
    expect(items[0].buyerId).toBe("b1");
    expect(items[0].totalOrders).toBe(2);
    expect(items[0].totalSpent).toBe(8000);
    expect(items[0].lastOrderAt).toEqual(new Date("2026-05-10"));

    expect(items[1].buyerId).toBe("b2");
    expect(items[1].totalOrders).toBe(1);
    expect(items[1].totalSpent).toBe(1000);

    // Safe fields only — no email, no phone
    expect(items[0]).not.toHaveProperty("email");
    expect(items[0]).not.toHaveProperty("phone");
    expect(items[0]).toHaveProperty("name");
  });

  it("filters orders to this vendor only (no cross-vendor leak)", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1" } as never);
    setOrders([{ buyerId: "b1", totalAmount: 100, createdAt: new Date(), buyer: { name: "Alice", country: "IT", avatar: null } } as Row]);

    const req = createMockReq({ user: { id: "u1", role: "VENDOR", email: "v@v.com" } });
    const res = createMockRes();
    await listVendorBuyers(req, res as unknown as Response);

    for (const [args] of [m.order.groupBy.mock.calls[0], m.order.findMany.mock.calls[0]]) {
      expect((args as { where: { vendorId: string } }).where.vendorId).toBe("vendor-1");
    }
  });

  it("respects limit query param", async () => {
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-1" } as never);
    const orders = Array.from({ length: 5 }, (_, i) => ({
      buyerId: `b${i}`,
      totalAmount: 1000 * (5 - i),
      createdAt: new Date(),
      buyer: { id: `b${i}`, name: `Buyer ${i}`, country: null },
    }));
    setOrders(orders);

    const req = createMockReq({ user: { id: "u1", role: "VENDOR", email: "v@v.com" }, query: { limit: "3" } });
    const res = createMockRes();
    await listVendorBuyers(req, res as unknown as Response);

    const items = (res.data as { items: unknown[] }).items;
    expect(items).toHaveLength(3);
  });
});
