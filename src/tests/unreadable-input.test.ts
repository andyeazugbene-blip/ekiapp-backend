import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/sentry", () => ({ captureException: vi.fn() }));

import { captureException } from "../lib/sentry";
import { errorHandler } from "../middlewares/error-handler";
import { validateInputLength } from "../middlewares/validate-input-length";

function answer(error: unknown) {
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  errorHandler(error, { method: "POST", path: "/x", headers: {} } as never, response as never, vi.fn());
  return { status: response.status.mock.calls[0][0], body: response.json.mock.calls[0][0] };
}

function check(body: unknown, originalUrl = "/x", query: Record<string, unknown> = {}) {
  const next = vi.fn();
  validateInputLength({ body, originalUrl, query } as never, {} as never, next);
  return next.mock.calls[0][0] as { statusCode?: number } | undefined;
}

describe("requests that cannot be read or saved", () => {
  it("answers broken or oversized bodies as the sender's mistake, with no alarm", () => {
    vi.mocked(captureException).mockClear();
    expect(answer(Object.assign(new SyntaxError("Unexpected token"), { status: 400, type: "entity.parse.failed" })).status).toBe(400);
    expect(answer(Object.assign(new Error("too large"), { status: 413, type: "entity.too.large" })).status).toBe(413);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("still answers 500 and raises an alarm for a crash of our own", () => {
    vi.mocked(captureException).mockClear();
    expect(answer(new SyntaxError("bad json from a partner")).status).toBe(500);
    expect(answer(Object.assign(new Error("card service"), { status: 400 })).status).toBe(500);
    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it("answers 400 when a value does not fit, without showing the query", () => {
    const wrong = answer(new Prisma.PrismaClientValidationError("Invalid `prisma.x()` C:\\secret", { clientVersion: "x" }));
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.body)).not.toContain("prisma");
    expect(answer(new Prisma.PrismaClientKnownRequestError("too big", { code: "P2020", clientVersion: "x" })).status).toBe(400);
  });

  it("refuses text the database cannot keep and lets normal text and emoji through", () => {
    expect(check({ name: "a\u0000b" })?.statusCode).toBe(400);
    expect(check({ list: [{ deep: "\ud83c" }] })?.statusCode).toBe(400);
    expect(check({}, "/products/%00")?.statusCode).toBe(400);
    expect(check({}, "/x", { q: "a\u0000" })?.statusCode).toBe(400);
    expect(check({ name: "Ẹ̀bà 🍲👩🏾‍🍳 £5" }, "/x", { q: "🍲" })).toBeUndefined();
  });
});
