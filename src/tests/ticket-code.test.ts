import { describe, expect, it } from "vitest";

import { ticketCodeOf, ticketSquareText } from "../modules/home-cook/ticket-code";

describe("ticket codes at the door", () => {
  it("reads the same code from the square and from typing", () => {
    expect(ticketCodeOf(ticketSquareText("K7P2QX"))).toBe("K7P2QX");
    expect(ticketCodeOf(" k7p-2qx ")).toBe("K7P2QX");
    expect(ticketCodeOf("eki-ticket:k7p2qx")).toBe("K7P2QX");
  });

  it("puts nothing private in the square", () => {
    expect(ticketSquareText("K7P2QX")).toBe("EKI-TICKET:K7P2QX");
  });

  it("doesn't turn another square into a ticket", () => {
    expect(ticketCodeOf("https://example.test/a")).not.toHaveLength(6);
    expect(ticketCodeOf("")).toBe("");
  });
});
