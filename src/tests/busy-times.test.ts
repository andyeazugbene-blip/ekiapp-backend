import type { Request } from "express";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { env } from "../config/env";
import { createRateLimiter, signInRateLimiter } from "../middlewares/rate-limit";
import { uploadsRouter } from "../modules/uploads/uploads.routes";
import { kept } from "../shared/utils/kept";

// The live settings refuse a short secret, and these tests load them.
vi.hoisted(() => { process.env.JWT_SECRET = "a-long-secret-used-only-by-this-test-file"; });

const from = (address: string) => ({ "x-forwarded-for": address });

function app(...handlers: express.RequestHandler[]) {
  const server = express();
  server.set("trust proxy", 1);
  server.get("/", ...handlers, (req, res) => { res.status(req.query.wrong ? 401 : 200).json({}); });
  return server;
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("signing in on a shared network", () => {
  it("still stops an address after ten wrong tries", async () => {
    const server = app(...signInRateLimiter);
    for (let i = 0; i < 10; i++) expect((await request(server).get("/?wrong=1").set(from("10.0.0.1"))).status).toBe(401);
    expect((await request(server).get("/?wrong=1").set(from("10.0.0.1"))).status).toBe(429);
    expect((await request(server).get("/").set(from("10.0.0.1"))).status).toBe(429);
    expect((await request(server).get("/").set(from("10.0.0.2"))).status).toBe(200);
  });

  it("gains nothing by sending many wrong tries at once", async () => {
    const server = app(...signInRateLimiter, (_req, _res, next) => { setTimeout(next, 100); });
    const answers = await Promise.all(Array.from({ length: 25 }, () => request(server).get("/?wrong=1").set(from("10.0.0.3"))));
    expect(answers.filter((answer) => answer.status === 401)).toHaveLength(10);
  });

  it("lets many people sign in from one address, up to a ceiling", async () => {
    const server = app(...signInRateLimiter);
    for (let i = 0; i < 150; i++) expect((await request(server).get("/").set(from("10.0.0.4"))).status).toBe(200);
    expect((await request(server).get("/").set(from("10.0.0.4"))).status).toBe(429);
  });
});

describe("the everyday limit", () => {
  it("counts each signed-in person apart, and a made-up token by its network", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    const { generalRateLimiter } = await import("../middlewares/rate-limit");
    const token = (id: string) => ({ authorization: `Bearer ${jwt.sign({ sub: id, role: "BUYER", email: `${id}@example.test` }, env.jwtSecret, { algorithm: "HS256" })}` });
    const left = async (headers: Record<string, string>) => Number((await request(server).get("/").set({ ...from("10.0.0.5"), ...headers })).headers["ratelimit-remaining"]);
    const server = app(generalRateLimiter);
    expect(await left(token("one"))).toBe(299);
    expect(await left(token("one"))).toBe(298);
    expect(await left(token("two"))).toBe(299);
    expect(await left({ authorization: "Bearer made-up" })).toBe(299);
    expect(await left({ authorization: "Bearer another-made-up" })).toBe(298);
    expect(await left({})).toBe(297);
  });

  it("never turns away a payment company's signed messages", async () => {
    const seen: string[] = [];
    const { generalRateLimiter } = await import("../middlewares/rate-limit");
    const server = express();
    server.use(generalRateLimiter, (req: Request, res) => { seen.push(req.path); res.json({}); });
    expect((await request(server).post("/api/stripe/webhook")).headers["ratelimit-limit"]).toBeUndefined();
    expect((await request(server).post("/api/stripe/webhook-other")).headers["ratelimit-limit"]).toBeDefined();
    expect(seen).toHaveLength(2);
  });

  it("counts by whatever the limit says it belongs to", async () => {
    const server = app(createRateLimiter({ windowMs: 1000, max: 1, message: { error: "wait" }, who: (req) => String(req.query.who) }));
    expect((await request(server).get("/?who=a")).status).toBe(200);
    expect((await request(server).get("/?who=b")).status).toBe(200);
    expect((await request(server).get("/?who=a")).status).toBe(429);
  });
});

describe("answers kept for a moment", () => {
  it("asks once for many people, again when time is up, and never keeps a failure", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async (key: string) => `${key}:${load.mock.calls.length}`);
    const list = kept(15, load);
    expect(await Promise.all([list("a"), list("a"), list("b")])).toEqual(["a:1", "a:1", "b:2"]);
    vi.advanceTimersByTime(15_000);
    expect(await list("a")).toBe("a:3");
    load.mockRejectedValueOnce(new Error("down"));
    await expect(list("c")).rejects.toThrow("down");
    expect(await list("c")).toBe("c:5");
  });

  it("forgets the oldest key when there are too many", async () => {
    const load = vi.fn(async (key: string) => key);
    const list = kept(60, load, 2);
    for (const key of ["a", "b", "c", "c", "a"]) await list(key);
    expect(load.mock.calls.map(([key]) => key)).toEqual(["a", "b", "c", "a"]);
  });
});

describe("stand-in storage", () => {
  it("is there for local work and gone on the live site", async () => {
    const server = express();
    server.use(uploadsRouter);
    server.use(((error, _req, res, _next) => { res.status(error.statusCode ?? 500).json({}); }) as express.ErrorRequestHandler);
    expect((await request(server).get("/mock-download")).status).toBe(200);
    vi.stubEnv("NODE_ENV", "production");
    expect((await request(server).get("/mock-download")).status).toBe(404);
    expect((await request(server).put("/mock-upload")).status).toBe(404);
  });
});
