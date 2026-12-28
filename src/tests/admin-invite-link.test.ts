/** The link in an admin invitation has to open the Admin site, not the shop site. */
import request from "supertest";
import { describe, expect, it } from "vitest";

import app from "../app";
import { env, resolveAdminWebUrl } from "../config/env";

const SHOP = "https://culinarytales.app";
const ADMIN = "https://admin-web-gray-six.vercel.app";
const TOKEN = "a1".repeat(32);

describe("the Admin site address", () => {
  it.each([
    ["nothing is set", undefined],
    ["it is empty", " "],
    ["it is the shop site", SHOP],
    ["it is the shop site with www", "https://www.culinarytales.app/"],
    ["it is not https", "http://admin.example.com"],
  ])("falls back to the live Admin site when %s", (_name, value) => {
    expect(resolveAdminWebUrl(value, SHOP, true)).toBe(ADMIN);
  });

  it("uses a proper setting, without a trailing slash", () => {
    expect(resolveAdminWebUrl("https://admin.example.com/", SHOP, true)).toBe("https://admin.example.com");
  });

  it("never sends a test invitation to the live Admin site", () => {
    expect(resolveAdminWebUrl(undefined, "http://localhost:4177", false)).toBe("http://localhost:4177");
    expect(resolveAdminWebUrl("http://localhost:3050", "http://localhost:4177", false)).toBe("http://localhost:3050");
  });
});

describe("GET /set-password on the shop site", () => {
  it("passes an invitation that was already sent on to the Admin site, privately", async () => {
    const answer = await request(app).get(`/set-password?token=${TOKEN}`);
    expect(answer.status).toBe(302);
    expect(answer.headers.location).toBe(`${env.adminWebUrl}/set-password?token=${TOKEN}`);
    expect(answer.headers["cache-control"]).toContain("no-store");
    expect(answer.headers["referrer-policy"]).toBe("no-referrer");
  });

  it.each(["?token=https://evil.example", "?token=a&token=b", ""])("drops anything that isn't a link token (%s)", async (query) => {
    const answer = await request(app).get(`/set-password${query}`);
    expect(answer.headers.location).toBe(`${env.adminWebUrl}/set-password`);
  });
});
