import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  order: { findMany: vi.fn() },
  checkout: { findMany: vi.fn() },
  vendor: { findMany: vi.fn() },
}));
vi.mock("../lib/prisma", () => ({ prisma: db }));

import { ordersService } from "../modules/orders/orders.service";

const order = (id: string, vendorId: string | null) => ({ id, vendorId, checkoutId: null, totalAmount: 1200, currency: "gbp", items: [], payment: null });

describe("a buyer's orders say who they bought from", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.checkout.findMany.mockResolvedValue([]);
  });

  it("sends the store name with each order, asking for each store once", async () => {
    db.order.findMany.mockResolvedValue([order("a", "v1"), order("b", "v1"), order("c", null)]);
    db.vendor.findMany.mockResolvedValue([{ id: "v1", storeName: "Mama T's Kitchen" }]);
    const { items } = await ordersService.listBuyerOrders("buyer", { limit: 20 } as never);
    expect(items.map((item) => (item as unknown as { vendorName: string | null }).vendorName)).toEqual(["Mama T's Kitchen", "Mama T's Kitchen", null]);
    expect(db.vendor.findMany).toHaveBeenCalledTimes(1);
    expect(db.vendor.findMany.mock.calls[0]?.[0].where).toEqual({ id: { in: ["v1"] } });
  });

  it("does not ask for stores when there are no orders", async () => {
    db.order.findMany.mockResolvedValue([]);
    expect((await ordersService.listBuyerOrders("buyer", { limit: 20 } as never)).items).toEqual([]);
    expect(db.vendor.findMany).not.toHaveBeenCalled();
  });
});
