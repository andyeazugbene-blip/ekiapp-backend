import { describe, expect, it } from "vitest";

import { docsOpen } from "../routes";

describe("API documentation page", () => {
  it("is closed on the live site", () => expect(docsOpen({ NODE_ENV: "production" })).toBe(false));
  it("opens on the live site only when asked for", () => expect(docsOpen({ NODE_ENV: "production", ENABLE_DOCS: "true" })).toBe(true));
  it("is open while developing", () => expect(docsOpen({ NODE_ENV: "development" })).toBe(true));
  it("DISABLE_DOCS always wins", () => {
    expect(docsOpen({ NODE_ENV: "development", DISABLE_DOCS: "true" })).toBe(false);
    expect(docsOpen({ NODE_ENV: "production", ENABLE_DOCS: "true", DISABLE_DOCS: "true" })).toBe(false);
  });
});
