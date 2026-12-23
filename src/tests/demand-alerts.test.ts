/**
 * Waitlists and polls (Home Cook handbook, sections 7 and 9): a one-time alert
 * is asked for with an unticked box and its own wording, never ongoing offers.
 */
import { describe, expect, it } from "vitest";

import { pollWording, waitlistWording } from "../modules/home-cook/demand.service";
import { renderAlertWidget } from "../modules/public-stores/page-widgets";

describe("one-time alert permission", () => {
  it("says it is one email, for one thing, from one store", () => {
    expect(waitlistWording("Mama T's Kitchen", "Egusi")).toBe("Email me once when Egusi from Mama T's Kitchen is available again. Just this one email.");
    expect(pollWording("Mama T's Kitchen")).toBe("Email me once when Mama T's Kitchen cooks the winning dish. Just this one email.");
  });

  it("renders an unticked box and escapes seller text", () => {
    const html = renderAlertWidget({ slug: "mama-t", kind: "WAITLIST", id: "meal123456", heading: "Tell me when it's back", wording: waitlistWording("<b>Mama</b>", "Egusi"), button: "Email me once", done: "You're on the list." });
    expect(html).toContain('<input type="checkbox" name="ok" />');
    expect(html).not.toMatch(/name="ok"[^>]*checked/);
    expect(html).not.toContain("<b>Mama</b>");
    expect(html).toContain("&lt;b&gt;Mama&lt;/b&gt;");
  });
});
