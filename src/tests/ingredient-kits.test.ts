import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../modules/products/product-stock-events", () => ({ enqueueProductStockDepleted: vi.fn() }));

import { retryLostRace } from "../lib/lost-race";
import { packsPerServing } from "../modules/home-cook/kits.service";
import type { RecipeLine } from "../modules/home-cook/recipes.service";
import { readKitParts, returnStock, takeStock } from "../modules/products/kit-stock";

const line = (over: Partial<RecipeLine>): RecipeLine => ({ id: "l", kind: "INGREDIENT", name: "Rice", amount: 1, unit: "kg", loss: 0, optionId: null, productId: null, ...over }) as RecipeLine;
const rice = { id: "rice", title: "Long grain rice", weightGrams: 1000, weightUnit: "kg" };
const oil = { id: "oil", title: "Palm oil", weightGrams: 500, weightUnit: "ml" };

describe("suggesting a kit from a recipe", () => {
  it("counts packs for one serving", () => {
    expect(packsPerServing({ portions: 5, lines: [line({ productId: "rice", amount: 2 })] }, [rice, oil]).get("rice")).toBeCloseTo(0.4);
  });
  it("matches by name when the line isn't linked, and only whole words", () => {
    expect(packsPerServing({ portions: 1, lines: [line({ name: "rice" })] }, [rice]).has("rice")).toBe(true);
    expect(packsPerServing({ portions: 1, lines: [line({ name: "ice" })] }, [rice]).size).toBe(0);
  });
  it("leaves out packaging and a buyer's optional extras", () => {
    expect(packsPerServing({ portions: 1, lines: [line({ kind: "PACKAGING", productId: "rice" }), line({ optionId: "goat", productId: "oil" })] }, [rice, oil]).size).toBe(0);
  });
  it("starts with one pack when the sizes can't be compared", () => {
    const need = packsPerServing({ portions: 1, lines: [line({ name: "Palm oil", productId: "oil", amount: 1, unit: "kg" })] }, [oil]).get("oil") as number;
    expect(Math.ceil(need * 100)).toBe(1);
  });
});

/** Just enough of the database to hold stock. */
function shop(stock: Record<string, number>, parts: { productId: string; quantity: number }[]) {
  const tx = {
    product: {
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; stock: { gte: number } }; data: { stock: { decrement: number } } }) => {
        if ((stock[where.id] ?? 0) < where.stock.gte) return { count: 0 };
        stock[where.id] -= data.stock.decrement;
        return { count: 1 };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { stock: { increment: number } } }) => { stock[where.id] += data.stock.increment; }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, stock: stock[where.id] })),
    },
    kit: { findFirst: vi.fn(async () => ({ parts: parts.map((part) => ({ ...part, product: { title: part.productId, description: null, weightGrams: 500, weightUnit: "g" } })) })) },
  };
  return { stock, tx: tx as unknown as Prisma.TransactionClient };
}
const actor = { id: null, type: "system" } as const;

describe("stock of a kit", () => {
  it("comes off every part and is remembered on the order", async () => {
    const { stock, tx } = shop({ rice: 10, oil: 5 }, [{ productId: "oil", quantity: 1 }, { productId: "rice", quantity: 2 }]);
    const taken = await takeStock(tx, { productId: "kit", quantity: 3, isKit: true }, actor);
    expect(taken.ok).toBe(true);
    expect(stock).toEqual({ rice: 4, oil: 2 });
    expect(taken.kitParts?.map((part) => [part.productId, part.quantity])).toEqual([["oil", 1], ["rice", 2]]);
  });
  it("takes nothing when one part is short", async () => {
    const { stock, tx } = shop({ rice: 3, oil: 5 }, [{ productId: "oil", quantity: 1 }, { productId: "rice", quantity: 2 }]);
    expect((await takeStock(tx, { productId: "kit", quantity: 2, isKit: true }, actor)).ok).toBe(false);
    expect(stock).toEqual({ rice: 3, oil: 5 });
  });
  it("goes back to the parts that were sold, not to the kit", async () => {
    const { stock, tx } = shop({ rice: 0, kit: 0 }, []);
    await returnStock(tx, { productId: "kit", quantity: 2, kitParts: [{ productId: "rice", title: "Rice", quantity: 3, size: null, about: null }] });
    expect(stock).toEqual({ rice: 6, kit: 0 });
  });
  it("goes back to an ordinary listing as before", async () => {
    const { stock, tx } = shop({ rice: 1 }, []);
    await returnStock(tx, { productId: "rice", quantity: 2, kitParts: null });
    expect(stock.rice).toBe(3);
  });
  it("ignores parts that can't be read", () => {
    expect(readKitParts([{ productId: "a", quantity: 0 }, { quantity: 2 }, null, { productId: "b", quantity: 1 }])).toEqual([{ productId: "b", quantity: 1 }]);
  });
});

describe("two buyers paying at once", () => {
  const lost = () => new Prisma.PrismaClientKnownRequestError("busy", { code: "P2034", clientVersion: "test" });
  it("tries again after losing", async () => {
    const work = vi.fn().mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost()).mockResolvedValue("ok");
    await expect(retryLostRace(work)).resolves.toBe("ok");
    expect(work).toHaveBeenCalledTimes(3);
  });
  it("gives up in the end, and never repeats another error", async () => {
    const busy = vi.fn().mockImplementation(async () => { throw lost(); });
    await expect(retryLostRace(busy, 2)).rejects.toMatchObject({ code: "P2034" });
    expect(busy).toHaveBeenCalledTimes(3);
    const broken = vi.fn().mockRejectedValue(new Error("card refused"));
    await expect(retryLostRace(broken)).rejects.toThrow("card refused");
    expect(broken).toHaveBeenCalledTimes(1);
  });
});
