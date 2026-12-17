/**
 * Every address we give Stripe to send someone back to must be a real page.
 * /verification-callback and /organiser/stripe-connect were 404s, so vendors
 * finished the identity check and landed on an error.
 */
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../app";

describe("pages Stripe sends people back to", () => {
  it.each([
    ["/verification-callback", "ekiapp://pending"],
    ["/vendor/stripe-connect?success=true", "ekiapp://payout-account"],
    ["/organiser/stripe-connect?success=true", "ekiapp://"],
    ["/supplier/stripe-connect?refresh=true", "ekiapp://"],
  ])("%s opens and links back to the app", async (path, link) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="${link}"`);
  });
});
