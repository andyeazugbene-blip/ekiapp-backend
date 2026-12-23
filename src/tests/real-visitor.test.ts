import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { isCloudflare, realVisitor } from "../middlewares/real-visitor";

const app = express();
app.set("trust proxy", 1);
app.use(realVisitor);
app.get("/", (req, res) => void res.json({ ip: req.ip }));

const ipFor = async (from: string, visitor?: string) => {
  const call = request(app).get("/").set("x-forwarded-for", from);
  if (visitor !== undefined) call.set("cf-connecting-ip", visitor);
  return (await call).body.ip as string;
};

describe("the visitor's address behind Cloudflare", () => {
  it("uses the visitor's own address when Cloudflare is calling", async () => {
    expect(await ipFor("172.68.10.4", "81.2.69.142")).toBe("81.2.69.142");
    expect(await ipFor("2606:4700::1", "2a02:c7f::9")).toBe("2a02:c7f::9");
  });

  it("ignores the header from anyone else, so nobody can pretend to be another visitor", async () => {
    expect(await ipFor("81.2.69.142", "1.1.1.1")).toBe("81.2.69.142");
  });

  it("keeps the caller's address when the header is missing or nonsense", async () => {
    expect(await ipFor("172.68.10.4")).toBe("172.68.10.4");
    expect(await ipFor("172.68.10.4", "not an address")).toBe("172.68.10.4");
    expect(await ipFor("172.68.10.4", "81.2.69.142, 9.9.9.9")).toBe("172.68.10.4");
  });

  it("knows the edges of Cloudflare's ranges", () => {
    expect(isCloudflare("104.16.0.0")).toBe(true);
    expect(isCloudflare("104.27.255.255")).toBe(true);
    expect(isCloudflare("104.28.0.0")).toBe(false);
    expect(isCloudflare("::ffff:172.64.0.1")).toBe(true);
    expect(isCloudflare("")).toBe(false);
  });
});
