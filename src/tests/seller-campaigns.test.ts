import type { NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  jobTick: { updateMany: vi.fn(), createMany: vi.fn() },
  notification: { create: vi.fn() },
  demandSearch: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
}));
const push = vi.hoisted(() => vi.fn());
vi.mock("../lib/prisma", () => ({ prisma: db }));
vi.mock("../lib/expo-push", () => ({ sendPushToUser: push }));
vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn: vi.fn(async () => false), get: vi.fn(async () => 0) } }));

import { LINK_IN_TEXT } from "../modules/growth/link-in-text";
import { cleanTerm, demandSearches } from "../modules/home-cook/demand-searches";
import { claimTick, trafficClock } from "../modules/internal/home-cook-tick";
import { notificationsService } from "../modules/notifications/notifications.service";

beforeEach(() => vi.clearAllMocks());

describe("web addresses in a seller's message", () => {
  it.each(["Pay at my-shop.com", "see WWW.jollof.food", "https://x.y", "order on eats.co.uk today", "bit.ly/abc"])("refuses %s", (text) => expect(LINK_IN_TEXT.test(text)).toBe(true));
  it.each(["Jollof is back. Come hungry!", "Only £8.50 a portion, 5.30pm", "No. 1 suya in Leeds"])("allows %s", (text) => expect(LINK_IN_TEXT.test(text)).toBe(false));
});

describe("searches kept as demand", () => {
  it("keeps one spelling", () => expect(cleanTerm("  JÓLLOF   Rice! ")).toBe("jollof rice"));
  it.each(["me@example.test", "07000 000001", "ab", "12 High Street"])("drops %s", (raw) => expect(cleanTerm(raw)).toBeNull());

  const rows = (count: number, day: string, place = "leeds", from = 0) => Array.from({ length: count }, (_, i) => ({ term: "ofada", place, day: new Date(day), visitorKey: `${day.slice(0, 7)}-${i + from}` }));
  it("shows a word only once five different people searched for it", async () => {
    db.demandSearch.findMany.mockResolvedValueOnce([...rows(4, "2026-12-10"), ...rows(4, "2026-12-11")]);
    expect((await demandSearches.top("GB", "Leeds", 30)).items).toEqual([]);
    db.demandSearch.findMany.mockResolvedValueOnce(rows(5, "2026-12-10"));
    expect(await demandSearches.top("GB", "Leeds", 30)).toEqual({ area: "TOWN", items: [{ term: "ofada", people: 5 }] });
  });
  it("doesn't add up two months, where one person has two codes", async () => {
    db.demandSearch.findMany.mockResolvedValueOnce([...rows(3, "2026-11-28"), ...rows(3, "2026-12-02")]);
    expect((await demandSearches.top("GB", null, 30)).items).toEqual([]);
  });
});

describe("the shared clock", () => {
  const context = Symbol.for("@vercel/request-context");
  const holder = globalThis as unknown as Record<symbol, unknown>;
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); delete holder[context]; });
  const visit = (path = "/store/x") => {
    let closed = () => undefined as void;
    const next = vi.fn();
    trafficClock({ path } as Request, { once: (_: string, done: () => void) => { closed = done; } } as unknown as Response, next as NextFunction);
    expect(next).toHaveBeenCalledOnce();
    return () => closed();
  };

  it("lets one server run it every five minutes", async () => {
    db.jobTick.updateMany.mockResolvedValue({ count: 0 });
    db.jobTick.createMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await claimTick()).toBe(true);
    expect(await claimTick()).toBe(false);
  });
  it("starts nothing on Vercel when work can't outlive the response", () => {
    vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("VERCEL", "1");
    visit()();
    expect(db.jobTick.updateMany).not.toHaveBeenCalled();
  });
  it("runs after the response, at most once a minute per server, and not for the jobs themselves", async () => {
    vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("VERCEL", "1");
    const work: Promise<unknown>[] = [];
    holder[context] = { get: () => ({ waitUntil: (job: Promise<unknown>) => work.push(job) }) };
    db.jobTick.updateMany.mockResolvedValue({ count: 1 });
    visit("/api/internal/jobs/home-cook-tick");
    expect(work).toHaveLength(0);
    const close = visit(); visit();
    expect(work).toHaveLength(1);
    expect(db.jobTick.updateMany).not.toHaveBeenCalled();
    close(); await Promise.all(work);
    expect(db.jobTick.updateMany).toHaveBeenCalledOnce();
  });
});

it("a push carries the type the app opens it by", async () => {
  db.notification.create.mockResolvedValue({ id: "n1" });
  push.mockResolvedValue({ tokens: 1, accepted: 1, rejected: 0, ticketIds: [] });
  await notificationsService.enqueue({ userId: "u", type: "AUTOMATION_MESSAGE", title: "t", body: "b", data: { eventKey: "cooking_day_published", storeSlug: "s" } });
  expect(push).toHaveBeenCalledWith("u", expect.objectContaining({ data: expect.objectContaining({ type: "cooking_day_published", storeSlug: "s" }) }));
  await notificationsService.enqueue({ userId: "u", type: "ORDER_PAID", title: "t", body: "b", data: { type: "booking", eventKey: "other" } });
  expect(push).toHaveBeenLastCalledWith("u", expect.objectContaining({ data: expect.objectContaining({ type: "booking" }) }));
});
