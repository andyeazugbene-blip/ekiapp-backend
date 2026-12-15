import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  demoEnvironment: { findUnique: vi.fn(), update: vi.fn() },
  demoRecord: { findMany: vi.fn() },
  user: { findUnique: vi.fn() },
  product: { findMany: vi.fn(), update: vi.fn(), create: vi.fn() },
}));
vi.mock("../lib/prisma", () => ({ prisma: db }));

import { DEFAULT_DEMO_CATALOGUE } from "../modules/demo/demo-catalogue";
import { demoEnvironmentService } from "../modules/demo/demo-environment.service";

const photo = "https://photos.example/egusi.png";
const listing = (over: Record<string, unknown> = {}) => ({
  id: "p-egusi", title: "Ground Egusi 1kg", description: "Finely ground melon seeds for egusi soup.", priceInCents: 1199, costAmount: 720,
  weightGrams: 1000, category: "Grains & Seeds", stock: 3, images: [photo], isActive: true, ...over,
});

describe("populate on a store whose listings were edited in the app", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.demoEnvironment.findUnique.mockResolvedValue({ id: "env", ownerUserId: "owner", seed: 1, historyDays: 90, includeStatusGallery: false, catalogue: structuredClone(DEFAULT_DEMO_CATALOGUE) });
    db.user.findUnique.mockResolvedValue({ id: "owner", name: "Demo", country: "GB", isTest: true, vendor: { id: "v", storeName: "Demo", currency: "GBP", country: "GB", isTest: true } });
    db.demoRecord.findMany.mockResolvedValue([{ key: "product:egusi-1kg", recordId: "p-egusi", model: "Product" }]);
  });

  it("saves photos into the catalogue before any listing is written", async () => {
    db.product.findMany.mockResolvedValue([listing()]);
    // Later steps have no database here. Only the save that comes first matters.
    await demoEnvironmentService.populate("env", "admin").catch(() => undefined);
    const saved = db.demoEnvironment.update.mock.calls[0]?.[0].data.catalogue;
    const egusi = saved.products.find((p: { key: string }) => p.key === "egusi-1kg");
    expect(egusi.images).toEqual([photo]);
    expect(egusi.stock).toBe(64);
  });

  it("doesn't add a listing it doesn't know, which would duplicate it", async () => {
    db.product.findMany.mockResolvedValue([listing(), listing({ id: "p-own", title: "My own listing" })]);
    await demoEnvironmentService.populate("env", "admin").catch(() => undefined);
    const saved = db.demoEnvironment.update.mock.calls[0]?.[0].data.catalogue;
    expect(saved.products).toHaveLength(DEFAULT_DEMO_CATALOGUE.products.length);
  });

  it("stops without writing listings if the edits can't be saved", async () => {
    db.product.findMany.mockResolvedValue([listing()]);
    db.demoEnvironment.update.mockRejectedValue(new Error("database down"));
    await expect(demoEnvironmentService.populate("env", "admin")).rejects.toThrow("database down");
    expect(db.product.update).not.toHaveBeenCalled();
    expect(db.product.create).not.toHaveBeenCalled();
  });
});
