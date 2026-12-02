import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({
  prisma: {
    communicationTemplate: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    communicationLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    notification: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock("../lib/email-queue", () => ({
  enqueueEmail: vi.fn().mockResolvedValue({ ok: true, id: "re_1" }),
}));

vi.mock("../lib/expo-push", () => ({
  sendPushToUser: vi.fn().mockResolvedValue({ tokens: 1, accepted: 1, rejected: 0, ticketIds: ["t1"] }),
}));

vi.mock("../modules/notifications/notifications.service", () => ({
  notificationsService: {
    create: vi.fn().mockResolvedValue(undefined),
  },
}));

import { enqueueEmail } from "../lib/email-queue";
import { sendPushToUser } from "../lib/expo-push";
import { notificationsService } from "../modules/notifications/notifications.service";
import { communicationService } from "../modules/communications/communication.service";

const mockEnqueueEmail = enqueueEmail as unknown as ReturnType<typeof vi.fn>;
const mockSendPush = sendPushToUser as unknown as ReturnType<typeof vi.fn>;
const mockNotificationCreate = notificationsService.create as unknown as ReturnType<typeof vi.fn>;

describe("communicationService.send — template variable interpolation", () => {
  beforeEach(() => {
    mockEnqueueEmail.mockClear();
  });

  it("interpolates a normal variable into title and body", async () => {
    await communicationService.send({
      eventKey: "welcome_buyer",
      recipientId: "buyer-1",
      recipientEmail: "buyer@example.com",
      variables: { name: "Amara" },
    });
    const html = mockEnqueueEmail.mock.calls[0][0].html as string;
    expect(html).toContain("Hi Amara,");
    expect(html).not.toContain("{{name}}");
  });

  it("never leaves a raw {{placeholder}} visible when a variable is missing", async () => {
    await communicationService.send({
      eventKey: "welcome_buyer",
      recipientId: "buyer-1",
      recipientEmail: "buyer@example.com",
      variables: {},
    });
    const html = mockEnqueueEmail.mock.calls[0][0].html as string;
    expect(html).not.toContain("{{");
    expect(html).not.toContain("}}");
  });

  it("escapes HTML special characters in a variable before embedding in the email body — a store/buyer name is real user input, not trusted markup", async () => {
    await communicationService.send({
      eventKey: "welcome_buyer",
      recipientId: "buyer-1",
      recipientEmail: "buyer@example.com",
      variables: { name: "<script>alert(1)</script>" },
    });
    const html = mockEnqueueEmail.mock.calls[0][0].html as string;
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("handles a very long variable value without truncation or crash", async () => {
    const longName = "A".repeat(5000);
    await communicationService.send({
      eventKey: "welcome_buyer",
      recipientId: "buyer-1",
      recipientEmail: "buyer@example.com",
      variables: { name: longName },
    });
    const html = mockEnqueueEmail.mock.calls[0][0].html as string;
    expect(html).toContain(longName);
  });

  it("treats an explicitly empty-string variable the same as missing — no raw placeholder, no literal 'null'/'undefined'", async () => {
    await communicationService.send({
      eventKey: "welcome_buyer",
      recipientId: "buyer-1",
      recipientEmail: "buyer@example.com",
      variables: { name: "" },
    });
    const html = mockEnqueueEmail.mock.calls[0][0].html as string;
    expect(html).not.toContain("{{name}}");
    expect(html).not.toContain("null");
    expect(html).not.toContain("undefined");
  });
});

/**
 * Status-truth regression: send() used to resolve void unconditionally —
 * "the promise didn't throw" was the only signal a caller had, which is
 * true even when the template is disabled/missing or every channel failed.
 * It now reports a real SendResult so callers like
 * automationService.scheduleAutomation() can record an honest
 * SENT/SUPPRESSED/FAILED outcome instead of always writing "SENT."
 */
describe("communicationService.send — real outcome reporting", () => {
  beforeEach(() => {
    mockEnqueueEmail.mockClear().mockResolvedValue({ ok: true, id: "re_1" });
    mockSendPush.mockClear().mockResolvedValue({ tokens: 1, accepted: 1, rejected: 0, ticketIds: ["t1"] });
    mockNotificationCreate.mockClear().mockResolvedValue({ id: "notif-1" });
  });

  it("reports SUPPRESSED for a disabled/missing template — no channel is attempted", async () => {
    const result = await communicationService.send({
      eventKey: "no_such_template_key",
      recipientId: "buyer-1",
      variables: {},
    });
    expect(result).toEqual({ outcome: "SUPPRESSED", reason: expect.stringContaining("disabled or does not exist") });
    expect(mockEnqueueEmail).not.toHaveBeenCalled();
    expect(mockSendPush).not.toHaveBeenCalled();
    expect(mockNotificationCreate).not.toHaveBeenCalled();
  });

  it("skips the email channel gracefully when there's no recipientEmail, and still reports SENT via in_app", async () => {
    const result = await communicationService.send({
      eventKey: "welcome_buyer", // channels: ["email", "in_app"]
      recipientId: "buyer-1",
      variables: { name: "Test" },
    });
    expect(result.outcome).toBe("SENT");
    expect(mockEnqueueEmail).not.toHaveBeenCalled();
    expect(mockNotificationCreate).toHaveBeenCalled();
  });

  it("reports SUPPRESSED when an email-only template has no recipientEmail — no channel was structurally eligible to attempt", async () => {
    const { prisma } = await import("../lib/prisma");
    vi.mocked(prisma.communicationTemplate.findUnique).mockResolvedValueOnce({
      key: "email_only_test",
      title: "Test",
      body: "Test body",
      channels: ["email"],
      enabled: true,
      recipientType: "BUYER",
    } as never);

    const result = await communicationService.send({
      eventKey: "email_only_test",
      recipientId: "buyer-1",
      // no recipientEmail
      variables: {},
    });

    expect(result).toEqual({ outcome: "SUPPRESSED", reason: expect.stringContaining("No eligible channel") });
    expect(mockEnqueueEmail).not.toHaveBeenCalled();
  });

  it("reports SENT when at least one channel actually dispatches", async () => {
    const result = await communicationService.send({
      eventKey: "vendor_verification_approved", // channels: ["email", "push", "in_app"]
      recipientId: "vendor-user-1",
      recipientEmail: "vendor@example.com",
      variables: { store_name: "Test Store" },
    });
    expect(result).toEqual({ outcome: "SENT" });
  });

  it("reports FAILED (not SENT) when every channel actually fails to dispatch", async () => {
    mockEnqueueEmail.mockRejectedValue(new Error("SMTP down"));
    mockSendPush.mockRejectedValue(new Error("Expo unreachable"));
    mockNotificationCreate.mockRejectedValue(new Error("DB unavailable"));

    const result = await communicationService.send({
      eventKey: "vendor_verification_approved",
      recipientId: "vendor-user-1",
      recipientEmail: "vendor@example.com",
      variables: { store_name: "Test Store" },
    });

    expect(result).toEqual({ outcome: "FAILED", reason: expect.stringContaining("Every channel failed") });
  });

  it("still reports SENT when the in_app write is a benign dedupe (created === null), since the recipient is genuinely notified via the other write", async () => {
    mockNotificationCreate.mockResolvedValue(null); // dedupeKey collision — not an error
    const result = await communicationService.send({
      eventKey: "welcome_buyer",
      recipientId: "buyer-1",
      variables: { name: "Test" },
      dedupeKey: "already-used-key",
    });
    expect(result.outcome).toBe("SENT");
  });
});

/**
 * P0-3 regression guard: the push payload used to be ONLY `{ type: eventKey }`
 * — no entity id at all — so even a recognized event had nothing for the
 * frontend's tap router to route WITH. `data` is the new passthrough that
 * fixes this; these tests lock the actual payload shape in place so this
 * can't silently regress back to id-less pushes.
 */
describe("communicationService.send — data payload → deep-link contract (P0-3)", () => {
  beforeEach(() => {
    mockEnqueueEmail.mockClear().mockResolvedValue({ ok: true, id: "re_1" });
    mockSendPush.mockClear().mockResolvedValue({ tokens: 1, accepted: 1, rejected: 0, ticketIds: ["t1"] });
    mockNotificationCreate.mockClear().mockResolvedValue({ id: "notif-1" });
  });

  it("merges caller-supplied data into the push payload alongside type", async () => {
    await communicationService.send({
      eventKey: "buyer_order_shipped",
      recipientId: "buyer-1",
      recipientEmail: "buyer@example.com",
      variables: { name: "Amara", order_number: "ORD-1" },
      data: { orderId: "order-123" },
    });
    expect(mockSendPush).toHaveBeenCalledWith(
      "buyer-1",
      expect.objectContaining({ data: { type: "buyer_order_shipped", orderId: "order-123" } }),
    );
  });

  it("merges caller-supplied data into the in-app notification payload alongside eventKey", async () => {
    await communicationService.send({
      eventKey: "buyer_order_delivered",
      recipientId: "buyer-1",
      variables: { name: "Amara", order_number: "ORD-1" },
      data: { orderId: "order-456" },
    });
    expect(mockNotificationCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: { eventKey: "buyer_order_delivered", orderId: "order-456" } }),
    );
  });

  it("push payload is still well-formed (just { type }) when no extra data is supplied — e.g. vendor verification, which needs no entity id", async () => {
    await communicationService.send({
      eventKey: "vendor_verification_approved",
      recipientId: "vendor-user-1",
      recipientEmail: "vendor@example.com",
      variables: { store_name: "Test Store" },
    });
    expect(mockSendPush).toHaveBeenCalledWith(
      "vendor-user-1",
      expect.objectContaining({ data: { type: "vendor_verification_approved" } }),
    );
  });

  it("vendor_first_order push carries the real order id", async () => {
    await communicationService.send({
      eventKey: "vendor_first_order",
      recipientId: "vendor-user-1",
      variables: { store_name: "Test Store", order_number: "order-789" },
      data: { orderId: "order-789" },
    });
    expect(mockSendPush).toHaveBeenCalledWith(
      "vendor-user-1",
      expect.objectContaining({ data: { type: "vendor_first_order", orderId: "order-789" } }),
    );
  });
});

/**
 * NOTIF-DUP-01 regression guard: RENEWAL_REMINDER / PRICE_APPROVAL_REMINDER
 * (renewals.service.ts) call notificationsService.enqueue() directly with a
 * real dedupeKey, THEN call automationService.scheduleAutomation() with the
 * SAME dedupeKey. Before this fix, that shared key correctly deduped the
 * in_app row (via Notification.dedupeKey's DB unique constraint) but did
 * nothing to stop the push channel below from firing again — a genuine
 * second push for one already-delivered event. This guard must activate
 * ONLY when a caller supplies a dedupeKey for a template that includes
 * in_app, and must be a complete no-op for every other call (the vast
 * majority, which pass no dedupeKey at all).
 */
describe("communicationService.send — NOTIF-DUP-01: push must not re-fire when dedupeKey was already delivered", () => {
  beforeEach(async () => {
    mockEnqueueEmail.mockClear().mockResolvedValue({ ok: true, id: "re_1" });
    mockSendPush.mockClear().mockResolvedValue({ tokens: 1, accepted: 1, rejected: 0, ticketIds: ["t1"] });
    mockNotificationCreate.mockClear().mockResolvedValue({ id: "notif-1" });
    const { prisma } = await import("../lib/prisma");
    vi.mocked(prisma.notification.findUnique).mockReset().mockResolvedValue(null);
  });

  it("skips every channel (push, email, in_app) when the dedupeKey was already used by another writer", async () => {
    const { prisma } = await import("../lib/prisma");
    vi.mocked(prisma.notification.findUnique).mockResolvedValueOnce({ id: "already-there" } as never);

    const result = await communicationService.send({
      eventKey: "vendor_verification_approved", // channels: ["email", "push", "in_app"]
      recipientId: "vendor-user-1",
      recipientEmail: "vendor@example.com",
      variables: { store_name: "Test Store" },
      dedupeKey: "RENEWAL_REMINDER:sub-1:2026-09-15",
    });

    expect(result).toEqual({ outcome: "SENT" });
    expect(mockSendPush).not.toHaveBeenCalled();
    expect(mockEnqueueEmail).not.toHaveBeenCalled();
    expect(mockNotificationCreate).not.toHaveBeenCalled();
  });

  it("proceeds normally (all channels attempted) when the dedupeKey has not been used yet", async () => {
    const result = await communicationService.send({
      eventKey: "vendor_verification_approved",
      recipientId: "vendor-user-1",
      recipientEmail: "vendor@example.com",
      variables: { store_name: "Test Store" },
      dedupeKey: "RENEWAL_REMINDER:sub-2:2026-09-15",
    });

    expect(result).toEqual({ outcome: "SENT" });
    expect(mockSendPush).toHaveBeenCalled();
  });

  it("is a complete no-op for calls with no dedupeKey at all (every non-renewal-reminder call site today)", async () => {
    const { prisma } = await import("../lib/prisma");

    await communicationService.send({
      eventKey: "vendor_verification_approved",
      recipientId: "vendor-user-1",
      recipientEmail: "vendor@example.com",
      variables: { store_name: "Test Store" },
    });

    expect(prisma.notification.findUnique).not.toHaveBeenCalled();
    expect(mockSendPush).toHaveBeenCalled();
  });
});

// ─── Canonical message events ───────────────────────────────────────────────
import { eventsService as commEvents } from "../modules/events/events.service";

describe("communicationService.send -> canonical message events", () => {
  const emit = vi.spyOn(commEvents, "emit").mockImplementation(() => undefined);
  const byName = (n: string) => emit.mock.calls.map((c) => c[0]).filter((e) => e.name === n);

  beforeEach(async () => {
    emit.mockClear();
    mockEnqueueEmail.mockClear().mockResolvedValue({ ok: true, id: "re_1" });
    mockSendPush.mockClear().mockResolvedValue({ tokens: 1, accepted: 1, rejected: 0, ticketIds: ["t1"] });
    mockNotificationCreate.mockClear().mockResolvedValue({ id: "notif-1" });
    const { prisma } = await import("../lib/prisma");
    vi.mocked(prisma.communicationLog.create).mockReset().mockResolvedValue({ id: "log-9" } as never);
  });

  it("an email the provider refused is recorded as failed, never as queued", async () => {
    mockEnqueueEmail.mockResolvedValueOnce({ ok: false, error: "timeout_unconfirmed" });
    const { prisma } = await import("../lib/prisma");
    await communicationService.send({ eventKey: "welcome_buyer", recipientId: "buyer-1", recipientEmail: "b@example.com", variables: { name: "A" } });
    const emailRow = vi.mocked(prisma.communicationLog.create).mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data).find((d) => d.channel === "email");
    expect(emailRow).toMatchObject({ status: "FAILED", statusDetail: "timeout_unconfirmed" });
    expect(byName("message_failed").some((e) => (e.payload as { channel?: string }).channel === "email")).toBe(true);
  });

  it("an accepted email keeps the provider's id", async () => {
    const { prisma } = await import("../lib/prisma");
    await communicationService.send({ eventKey: "welcome_buyer", recipientId: "buyer-1", recipientEmail: "b@example.com", variables: { name: "A" } });
    const emailRow = vi.mocked(prisma.communicationLog.create).mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data).find((d) => d.channel === "email");
    expect(emailRow).toMatchObject({ status: "SENT", providerRef: "re_1" });
  });

  it("push to someone with no registered phone is recorded as failed, not sent", async () => {
    mockSendPush.mockResolvedValueOnce({ tokens: 0, accepted: 0, rejected: 0, ticketIds: [] });
    const { prisma } = await import("../lib/prisma");
    await communicationService.send({ eventKey: "vendor_verification_approved", recipientId: "vendor-user-1", recipientEmail: "v@example.com", variables: { store_name: "S" } });
    const pushRow = vi.mocked(prisma.communicationLog.create).mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data).find((d) => d.channel === "push");
    expect(pushRow).toMatchObject({ status: "FAILED", statusDetail: "no_push_tokens" });
  });

  it("email accepted -> message_queued; in-app stored -> message_delivered; both carry the log id as a dedupe key", async () => {
    await communicationService.send({ eventKey: "welcome_buyer", recipientId: "buyer-1", recipientEmail: "b@example.com", variables: { name: "A" } });
    expect(byName("message_queued")).toHaveLength(1);
    expect(byName("message_queued")[0]).toMatchObject({ entityType: "CommunicationLog", entityId: "log-9", payload: { channel: "email", eventKey: "message_queued:log-9" } });
    expect(byName("message_delivered")).toHaveLength(1);
    expect(byName("message_delivered")[0].payload).toMatchObject({ channel: "in_app" });
    expect(byName("message_failed")).toHaveLength(0);
    // opened / clicked are never emitted: there is no tracking path.
    expect(emit.mock.calls.some((c) => ["message_opened", "message_clicked"].includes(c[0].name))).toBe(false);
  });

  it("a failing channel emits message_failed with the reason and never message_delivered", async () => {
    mockEnqueueEmail.mockRejectedValue(new Error("SMTP down"));
    mockNotificationCreate.mockRejectedValue(new Error("DB unavailable"));
    await communicationService.send({ eventKey: "welcome_buyer", recipientId: "buyer-1", recipientEmail: "b@example.com", variables: { name: "A" } });
    expect(byName("message_failed").length).toBeGreaterThanOrEqual(1);
    expect(byName("message_failed")[0].payload).toMatchObject({ reason: expect.stringContaining("SMTP down") });
    expect(byName("message_delivered")).toHaveLength(0);
  });

  it("a disabled template / suppressed send emits nothing", async () => {
    await communicationService.send({ eventKey: "no_such_template_key", recipientId: "buyer-1", variables: {} });
    expect(emit).not.toHaveBeenCalled();
  });

  it("an event-layer failure never breaks the send", async () => {
    emit.mockImplementation(() => { throw new Error("events down"); });
    await expect(communicationService.send({ eventKey: "welcome_buyer", recipientId: "buyer-1", variables: { name: "A" } })).resolves.toMatchObject({ outcome: "SENT" });
    emit.mockImplementation(() => undefined);
  });
});
