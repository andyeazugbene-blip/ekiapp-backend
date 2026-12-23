import type { CollectionPoint, CookingDay } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { emailTemplates } from "../lib/email-templates";
import { isPointOpen, pointUrl } from "../modules/home-cook/collection-points.service";
import { assertGroupOpen, groupTitle, isGroupOpen, joinUrl, organiserUrl, readJoinToken, readOrganiserToken, type GroupRow } from "../modules/home-cook/group-orders.service";
import { clockAt } from "../modules/home-cook/kitchen-calendar";

const now = new Date("2027-01-10T12:00:00Z");
const later = new Date("2027-01-11T12:00:00Z");
const before = new Date("2027-01-09T12:00:00Z");
const day = (over: Partial<CookingDay> = {}) => ({ id: "d1", status: "OPEN", orderBy: later, ...over }) as CookingDay;
const point = (over: Partial<CollectionPoint> = {}) => ({ id: "p1", status: "OPEN", orderBy: later, ...over }) as CollectionPoint;
const group = (over: Partial<GroupRow> = {}) => ({ id: "g1", organiserName: "Ada", status: "OPEN", joinBy: later, cookingDay: null, collectionPoint: null, ...over }) as GroupRow;
const last = (url: string) => url.split("/").pop() ?? "";

describe("the two links of a group order", () => {
  it("open only the page they were made for", () => {
    expect(readJoinToken(last(joinUrl("g1")))).toBe("g1");
    expect(readOrganiserToken(last(organiserUrl("g1")))).toBe("g1");
    expect(readOrganiserToken(last(joinUrl("g1")))).toBeNull();
    expect(readJoinToken(last(organiserUrl("g1")))).toBeNull();
  });
  it("can't be guessed or changed", () => {
    const token = last(joinUrl("g1"));
    expect(readJoinToken("g1")).toBeNull();
    expect(readJoinToken(`${token.slice(0, -2)}xx`)).toBeNull();
    expect(readJoinToken(`${Buffer.from("g2").toString("base64url")}.${token.split(".")[1]}`)).toBeNull();
  });
});

describe("when a collection point takes orders", () => {
  it("needs both the point and its cooking day to be open", () => {
    expect(isPointOpen(point(), day(), now)).toBe(true);
    expect(isPointOpen(point({ status: "CLOSED" }), day(), now)).toBe(false);
    expect(isPointOpen(point({ orderBy: before }), day(), now)).toBe(false);
    expect(isPointOpen(point(), day({ status: "DRAFT" }), now)).toBe(false);
    expect(isPointOpen(point(), day({ orderBy: before }), now)).toBe(false);
  });
  it("has a link that names the store and the point only", () => expect(pointUrl("ada kitchen", "p1")).toMatch(/\/store\/ada%20kitchen\/collect\/p1$/));
});

describe("when people can join a group", () => {
  it("stops at the join deadline or when the organiser stops it", () => {
    expect(isGroupOpen(group(), now)).toBe(true);
    expect(isGroupOpen(group({ joinBy: now }), now)).toBe(false);
    expect(isGroupOpen(group({ status: "CLOSED" }), now)).toBe(false);
  });
  it("stops with the cooking day or the collection point behind it", () => {
    expect(isGroupOpen(group({ cookingDay: day({ status: "CANCELLED" }) }), now)).toBe(false);
    expect(isGroupOpen(group({ cookingDay: day({ orderBy: before }) }), now)).toBe(false);
    expect(isGroupOpen(group({ cookingDay: day(), collectionPoint: point({ status: "CLOSED" }) }), now)).toBe(false);
    expect(isGroupOpen(group({ cookingDay: day(), collectionPoint: point() }), now)).toBe(true);
  });
  it("says whose group it was", () => {
    expect(groupTitle(group())).toBe("Ada's group order");
    expect(() => assertGroupOpen(group({ status: "CLOSED" }), now)).toThrow(/Ada's group order has closed/);
  });
});

describe("a deadline on the kitchen's own clock", () => {
  it("follows summer time", () => {
    expect(clockAt(new Date("2027-01-10T18:00:00Z"), "Europe/London")).toBe("18:00");
    expect(clockAt(new Date("2027-07-10T18:00:00Z"), "Europe/London")).toBe("19:00");
  });
});

describe("the receipt", () => {
  const mail = (handover: Parameters<typeof emailTemplates.paymentConfirmation>[0]["handover"]) =>
    emailTemplates.paymentConfirmation({ name: "Bisi", email: "b@example.test", orderNumber: "Eki-1", totalAmount: 1350, currency: "gbp", itemCount: 1, storeName: "Ada's Kitchen", handover } as Parameters<typeof emailTemplates.paymentConfirmation>[0]).html;
  it("names the place and the group, as text", () => {
    const html = mail({ label: "Collection", when: "Sunday, 14:00 to 15:00", address: "5 Church Lane", place: "St <b>Mary</b>", group: "Ada's group order", note: null });
    expect(html).toContain("St &lt;b&gt;Mary&lt;/b&gt;");
    expect(html).toContain("5 Church Lane");
    expect(html).toMatch(/Part of Ada(&#39;|')s group order/);
  });
  it("is unchanged for an ordinary order", () => expect(mail({ label: "Collection", when: "Sunday", address: "1 Kitchen Row", note: null })).not.toMatch(/Part of|undefined|null/));
});
