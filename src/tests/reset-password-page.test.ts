/** The page behind the "Reset your password" email. */
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import app from "../app";
import { prisma } from "../lib/prisma";

const TOKEN = "a".repeat(64);
const HOUR = 60 * 60 * 1000;
const open = (query: string) => request(app).get(`/reset-password${query}`);
const row = (over: object) => vi.spyOn(prisma.passwordResetToken, "findUnique").mockResolvedValue({ usedAt: null, expiresAt: new Date(Date.now() + HOUR), ...over } as never);
const shows = (html: string, id: string) => new RegExp(`id="${id}">`).test(html);

beforeEach(() => vi.restoreAllMocks());

describe("GET /reset-password", () => {
  it("asks for a new password when the link is good, and doesn't use the link up", async () => {
    row({});
    const update = vi.spyOn(prisma.passwordResetToken, "update");
    const answer = await open(`?token=${TOKEN}&role=vendor`);
    expect(answer.status).toBe(200);
    expect(shows(answer.text, "rp-choose")).toBe(true);
    expect(shows(answer.text, "rp-again-box")).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps the link private and lets its own script run", async () => {
    row({});
    const answer = await open(`?token=${TOKEN}`);
    expect(answer.text).not.toContain(TOKEN);
    expect(answer.headers["referrer-policy"]).toBe("no-referrer");
    expect(answer.headers["cache-control"]).toContain("no-store");
    expect(answer.headers["x-robots-tag"]).toBe("noindex");
    expect(answer.headers["content-security-policy"]).toContain("script-src 'self' 'unsafe-inline'");
  });

  it.each([
    ["used", { usedAt: new Date() }, "This link was already used"],
    ["old", { expiresAt: new Date(Date.now() - 1000) }, "This link is too old"],
  ])("offers a new link when this one is %s", async (_name, over, heading) => {
    row(over);
    const answer = await open(`?token=${TOKEN}`);
    expect(answer.text).toContain(heading);
    expect(shows(answer.text, "rp-again-box")).toBe(true);
    expect(shows(answer.text, "rp-choose")).toBe(false);
  });

  it("never looks up or repeats something that isn't a link", async () => {
    const find = row({});
    const answer = await open("?token=%3Cscript%3Ealert(1)%3C/script%3E");
    expect(find).not.toHaveBeenCalled();
    expect(answer.text).not.toContain("alert(1)");
    expect(shows(answer.text, "rp-again-box")).toBe(true);
    expect((await open("")).status).toBe(200);
  });
});
