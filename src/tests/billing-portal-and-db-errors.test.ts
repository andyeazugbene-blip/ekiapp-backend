import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express, { type Request, type Response } from "express";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { errorHandler } from "../middlewares/error-handler";
import { subscriptionsRouter } from "../modules/subscriptions/subscriptions.routes";

const databaseError = (code: string) => new Prisma.PrismaClientKnownRequestError("internal detail about a table", { code, clientVersion: "test" });

describe("billing portal and database errors", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use("/subscriptions", subscriptionsRouter);
    app.get("/fail/:code", (request: Request, _response: Response) => { throw databaseError(String(request.params.code)); });
    app.use(errorHandler);
    server = await new Promise<Server>((resolve) => { const started = app.listen(0, () => resolve(started)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("never opens a billing page for an email typed by someone who isn't signed in", async () => {
    const response = await fetch(`${base}/subscriptions/billing-portal`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "seller@example.test" }),
    });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("portalUrl");
  });

  it.each([["P2025", 404], ["P2002", 409], ["P2010", 500]])("answers database error %s with %i and no internal detail", async (code, status) => {
    const response = await fetch(`${base}/fail/${code}`);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("internal detail");
  });
});
