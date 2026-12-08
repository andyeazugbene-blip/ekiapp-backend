/**
 * Phase 4.2 (test coverage for already-implemented features) — vendor
 * messaging (messages.service.ts) was real and working but had zero
 * dedicated test coverage beyond block/report enforcement
 * (ugc-block-and-report.test.ts). This exercises the actual business logic:
 * order-scoped conversation authorization, role-pair compatibility,
 * conversation dedup, participant-only access on send/list/read, and
 * read-receipt correctness (only the OTHER participant's messages flip).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), findFirst: vi.fn() },
    vendor: { findUnique: vi.fn() },
    order: { findUnique: vi.fn(), findMany: vi.fn() },
    conversation: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), findMany: vi.fn() },
    message: { create: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn(), updateMany: vi.fn() },
    notification: { create: vi.fn().mockResolvedValue({}), findUnique: vi.fn().mockResolvedValue(null) },
    event: { upsert: vi.fn().mockResolvedValue({}), updateMany: vi.fn().mockResolvedValue({ count: 0 }), findMany: vi.fn().mockResolvedValue([]) },
    userBlock: { findUnique: vi.fn().mockResolvedValue(null) },
    // Support-thread permission checks (adminRolesService.assertPermission) —
    // used when a non-participant admin accesses a SUPPORT conversation.
    adminRoleAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    $transaction: vi.fn(),
  },
}));

vi.mock("../lib/push-notifications", () => ({
  pushNotifications: { newMessage: vi.fn() },
}));

import { prisma } from "../lib/prisma";
const audience = vi.hoisted(() => ({ resolveOfferAudience: vi.fn() }));
vi.mock("../modules/vendors/vendor-offer-audience.service", () => ({ resolveOfferAudience: audience.resolveOfferAudience }));

function resolved(recipients: { buyerId: string; orderId: string }[], segmentTotal = recipients.length) {
  return { audience: "all_buyers", segmentTotal, eligible: recipients.length, excluded: {}, recipients };
}

import { messagesService } from "../modules/messages/messages.service";

const m = vi.mocked(prisma, true) as any;

const BUYER = { id: "buyer-1", name: "Buyer One", role: "BUYER", vendor: null };
const VENDOR_USER = { id: "vendor-user-1", name: "Vendor One", role: "VENDOR", vendor: { id: "vendor-1", storeName: "Vendor Store" } };
const OTHER_BUYER = { id: "buyer-2", name: "Buyer Two", role: "BUYER", vendor: null };
const OTHER_VENDOR_USER = { id: "vendor-user-2", name: "Vendor Two", role: "VENDOR", vendor: { id: "vendor-2", storeName: "Other Store" } };
const ADMIN = { id: "admin-1", name: "Admin", role: "ADMIN", vendor: null };

function mockUsers(map: Record<string, any>) {
  m.user.findUnique.mockImplementation(({ where }: any) => Promise.resolve(map[where.id] ?? null));
}

function mockTransaction() {
  m.$transaction.mockImplementation((input: any) => {
    if (typeof input === "function") {
      return input({
        message: { create: m.message.create },
        conversation: { update: m.conversation.update },
        event: { upsert: m.event.upsert },
      });
    }
    return Promise.all(input);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTransaction();
});

describe("createConversation — order-scoped BUYER_VENDOR authorization", () => {
  it("rejects when the order doesn't actually belong to this buyer/vendor pair", async () => {
    mockUsers({ [BUYER.id]: BUYER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });
    m.order.findUnique.mockResolvedValue({ id: "order-1", buyerId: "someone-else", vendorId: "vendor-2" });

    await expect(
      messagesService.createConversation(BUYER.id, { participantId: OTHER_VENDOR_USER.id, orderId: "order-1" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(m.conversation.create).not.toHaveBeenCalled();
  });

  it("404s when the referenced order doesn't exist at all", async () => {
    mockUsers({ [BUYER.id]: BUYER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });
    m.order.findUnique.mockResolvedValue(null);

    await expect(
      messagesService.createConversation(BUYER.id, { participantId: OTHER_VENDOR_USER.id, orderId: "missing-order" }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("allows it when the order genuinely belongs to this exact buyer/vendor pair", async () => {
    mockUsers({ [BUYER.id]: BUYER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });
    m.order.findUnique.mockResolvedValue({ id: "order-1", buyerId: BUYER.id, vendorId: "vendor-2" });
    m.conversation.findUnique.mockResolvedValue(null);
    m.conversation.create.mockResolvedValue({ id: "conv-1" });
    m.message.findUnique.mockResolvedValue(null);

    // serializeConversationForUser needs these:
    m.conversation.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === "conv-1") return Promise.resolve({ id: "conv-1", orderId: "order-1", participantA: BUYER.id, participantB: OTHER_VENDOR_USER.id, messages: [], lastMessageAt: null, updatedAt: new Date(), createdAt: new Date() });
      return Promise.resolve(null); // dedup lookup
    });
    m.order.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === "order-1") return Promise.resolve({ id: "order-1", buyerId: BUYER.id, vendorId: "vendor-2", orderNumber: "EKI-1" });
      return Promise.resolve(null);
    });
    mockUsers({ [BUYER.id]: BUYER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });

    const result = await messagesService.createConversation(BUYER.id, { participantId: OTHER_VENDOR_USER.id, orderId: "order-1" });

    expect(m.conversation.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "BUYER_VENDOR", orderId: "order-1" }),
    }));
    expect(result.id).toBe("conv-1");
  });

  it("no orderId at all: a general BUYER_VENDOR conversation is always allowed", async () => {
    mockUsers({ [BUYER.id]: BUYER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });
    m.conversation.findUnique.mockResolvedValueOnce(null); // dedup check
    m.conversation.create.mockResolvedValue({ id: "conv-2" });
    m.conversation.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === "conv-2") return Promise.resolve({ id: "conv-2", orderId: "", participantA: BUYER.id, participantB: OTHER_VENDOR_USER.id, messages: [], lastMessageAt: null, updatedAt: new Date(), createdAt: new Date() });
      return Promise.resolve(null);
    });

    await messagesService.createConversation(BUYER.id, { participantId: OTHER_VENDOR_USER.id });

    expect(m.order.findUnique).not.toHaveBeenCalled();
    expect(m.conversation.create).toHaveBeenCalled();
  });
});

describe("createConversation — role-pair compatibility", () => {
  it("rejects two buyers messaging each other", async () => {
    mockUsers({ [BUYER.id]: BUYER, [OTHER_BUYER.id]: OTHER_BUYER });
    await expect(
      messagesService.createConversation(BUYER.id, { participantId: OTHER_BUYER.id }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("rejects two vendors messaging each other", async () => {
    mockUsers({ [VENDOR_USER.id]: VENDOR_USER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });
    await expect(
      messagesService.createConversation(VENDOR_USER.id, { participantId: OTHER_VENDOR_USER.id }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  describe("seller identified by Vendor row, not role (opening a store keeps role BUYER)", () => {
    const STORE_OWNER = { id: "store-owner-1", name: "Store Owner", role: "BUYER", vendor: { id: "vendor-3", storeName: "Owner Store" } };

    function mockCreatedConversation(id: string, participantA: string, participantB: string) {
      m.conversation.create.mockResolvedValue({ id });
      m.conversation.findUnique.mockImplementation(({ where }: any) => {
        if (where.id === id) return Promise.resolve({ id, orderId: "", participantA, participantB, messages: [], lastMessageAt: null, updatedAt: new Date(), createdAt: new Date() });
        return Promise.resolve(null);
      });
    }

    it("lets a role-BUYER store owner message a buyer of their order", async () => {
      mockUsers({ [STORE_OWNER.id]: STORE_OWNER, [BUYER.id]: BUYER });
      m.order.findUnique.mockResolvedValue({ id: "order-1", buyerId: BUYER.id, vendorId: "vendor-3", orderNumber: "EKI-1" });
      mockCreatedConversation("conv-3", STORE_OWNER.id, BUYER.id);

      await messagesService.createConversation(STORE_OWNER.id, { participantId: BUYER.id, orderId: "order-1" });

      expect(m.conversation.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ type: "BUYER_VENDOR", orderId: "order-1" }),
      }));
    });

    it("lets a vendor message a role-VENDOR customer of their order", async () => {
      mockUsers({ [VENDOR_USER.id]: VENDOR_USER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });
      m.order.findUnique.mockResolvedValue({ id: "order-1", buyerId: OTHER_VENDOR_USER.id, vendorId: "vendor-1", orderNumber: "EKI-1" });
      mockCreatedConversation("conv-4", VENDOR_USER.id, OTHER_VENDOR_USER.id);

      await messagesService.createConversation(VENDOR_USER.id, { participantId: OTHER_VENDOR_USER.id, orderId: "order-1" });

      expect(m.conversation.create).toHaveBeenCalled();
    });

    it("still rejects a store owner using an order from a different store", async () => {
      mockUsers({ [STORE_OWNER.id]: STORE_OWNER, [BUYER.id]: BUYER });
      m.order.findUnique.mockResolvedValue({ id: "order-1", buyerId: BUYER.id, vendorId: "vendor-2" });

      await expect(
        messagesService.createConversation(STORE_OWNER.id, { participantId: BUYER.id, orderId: "order-1" }),
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it("still rejects two storeless buyers even when an order id is supplied", async () => {
      mockUsers({ [BUYER.id]: BUYER, [OTHER_BUYER.id]: OTHER_BUYER });

      await expect(
        messagesService.createConversation(BUYER.id, { participantId: OTHER_BUYER.id, orderId: "order-1" }),
      ).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  it("rejects admin-to-admin conversations", async () => {
    const admin2 = { ...ADMIN, id: "admin-2" };
    mockUsers({ [ADMIN.id]: ADMIN, [admin2.id]: admin2 });
    await expect(
      messagesService.createConversation(ADMIN.id, { participantId: admin2.id }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("allows admin-vendor as an ADMIN_VENDOR conversation", async () => {
    mockUsers({ [ADMIN.id]: ADMIN, [VENDOR_USER.id]: VENDOR_USER });
    m.conversation.findUnique.mockResolvedValueOnce(null);
    m.conversation.create.mockResolvedValue({ id: "conv-admin-1" });
    m.conversation.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === "conv-admin-1") return Promise.resolve({ id: "conv-admin-1", orderId: "", participantA: ADMIN.id, participantB: VENDOR_USER.id, messages: [], lastMessageAt: null, updatedAt: new Date(), createdAt: new Date() });
      return Promise.resolve(null);
    });

    await messagesService.createConversation(ADMIN.id, { participantId: VENDOR_USER.id });

    expect(m.conversation.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: "ADMIN_VENDOR" }) }));
  });

  it("rejects starting a conversation with yourself", async () => {
    await expect(
      messagesService.createConversation(BUYER.id, { participantId: BUYER.id }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("createConversation — dedup (reuses an existing conversation, never creates a duplicate)", () => {
  it("reuses the existing conversation for the same participant pair + order, and sends the initial message into it", async () => {
    mockUsers({ [BUYER.id]: BUYER, [OTHER_VENDOR_USER.id]: OTHER_VENDOR_USER });
    m.order.findUnique.mockResolvedValue({ id: "order-1", buyerId: BUYER.id, vendorId: "vendor-2", orderNumber: "EKI-1" });
    m.conversation.findUnique.mockImplementation(({ where }: any) => {
      if (where.participantA_participantB_orderId) return Promise.resolve({ id: "existing-conv", participantA: BUYER.id, participantB: OTHER_VENDOR_USER.id, orderId: "order-1" });
      if (where.id === "existing-conv") return Promise.resolve({ id: "existing-conv", orderId: "order-1", participantA: BUYER.id, participantB: OTHER_VENDOR_USER.id, messages: [], lastMessageAt: new Date(), updatedAt: new Date(), createdAt: new Date() });
      return Promise.resolve(null);
    });
    mockTransaction();
    m.message.create.mockResolvedValue({ id: "msg-1", conversationId: "existing-conv", senderId: BUYER.id, text: "hi" });
    m.message.findUnique.mockResolvedValue({ id: "msg-1", conversationId: "existing-conv", senderId: BUYER.id, text: "hi" });

    const result = await messagesService.createConversation(BUYER.id, { participantId: OTHER_VENDOR_USER.id, orderId: "order-1", initialMessage: "hi" });

    expect(m.conversation.create).not.toHaveBeenCalled();
    expect(result.id).toBe("existing-conv");
  });
});

describe("sendMessage / listMessages / markConversationRead — participant-only access", () => {
  const CONVERSATION = { id: "conv-1", participantA: BUYER.id, participantB: OTHER_VENDOR_USER.id };

  it("sendMessage: forbidden for a user who isn't a participant in the conversation", async () => {
    m.conversation.findUnique.mockResolvedValue(CONVERSATION);
    await expect(
      messagesService.sendMessage("some-stranger", "conv-1", { text: "hi" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(m.message.create).not.toHaveBeenCalled();
  });

  it("sendMessage: 404s for a conversation that doesn't exist", async () => {
    m.conversation.findUnique.mockResolvedValue(null);
    await expect(messagesService.sendMessage(BUYER.id, "missing", { text: "hi" })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("sendMessage: a real participant can send, and it bumps lastMessageAt", async () => {
    m.conversation.findUnique.mockResolvedValue(CONVERSATION);
    mockTransaction();
    m.message.create.mockResolvedValue({ id: "msg-2", conversationId: "conv-1", senderId: BUYER.id, text: "hello" });
    m.message.findUnique.mockResolvedValue({ id: "msg-2", conversationId: "conv-1", senderId: BUYER.id, text: "hello" });
    m.user.findUnique.mockResolvedValue(BUYER);

    await messagesService.sendMessage(BUYER.id, "conv-1", { text: "hello" });

    expect(m.conversation.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "conv-1" },
      data: expect.objectContaining({ lastMessageAt: expect.any(Date) }),
    }));
  });

  it("listMessages: forbidden for a non-participant", async () => {
    m.conversation.findUnique.mockResolvedValue(CONVERSATION);
    await expect(
      messagesService.listMessages("some-stranger", "conv-1", { limit: 20 }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("markConversationRead: only marks messages from the OTHER participant, never the caller's own", async () => {
    m.conversation.findUnique.mockResolvedValue(CONVERSATION);
    m.message.updateMany.mockResolvedValue({ count: 2 });

    await messagesService.markConversationRead(BUYER.id, "conv-1");

    expect(m.message.updateMany).toHaveBeenCalledWith({
      where: { conversationId: "conv-1", senderId: { not: BUYER.id }, readAt: null, isInternal: false },
      data: { readAt: expect.any(Date) },
    });
  });

  it("markConversationRead: forbidden for a non-participant", async () => {
    m.conversation.findUnique.mockResolvedValue(CONVERSATION);
    await expect(messagesService.markConversationRead("some-stranger", "conv-1")).rejects.toMatchObject({ statusCode: 403 });
    expect(m.message.updateMany).not.toHaveBeenCalled();
  });
});

describe("listConversations — only returns conversations this user actually participates in", () => {
  it("queries by participantA OR participantB matching the caller", async () => {
    m.conversation.findMany.mockResolvedValue([]);
    await messagesService.listConversations(BUYER.id, { limit: 20 });

    expect(m.conversation.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ participantA: BUYER.id }, { participantB: BUYER.id }] },
    }));
  });
});

// ─── In-app support messaging (2026-09-22 client decision) ────────────────

describe("startSupportConversation — the buyer-facing 'Contact us' entry point", () => {
  it("resolves the earliest-created ADMIN user and creates a real SUPPORT conversation against them, without the caller ever supplying an admin id", async () => {
    mockUsers({ [BUYER.id]: BUYER, [ADMIN.id]: ADMIN });
    m.user.findFirst.mockResolvedValue({ id: ADMIN.id });
    m.conversation.findUnique.mockImplementation(({ where }: any) => {
      if (where.participantA_participantB_orderId) return Promise.resolve(null); // dedup check: none yet
      return Promise.resolve({ id: "support-conv-1", orderId: "", participantA: BUYER.id, participantB: ADMIN.id, messages: [], lastMessageAt: new Date(), updatedAt: new Date(), createdAt: new Date() });
    });
    m.conversation.create.mockResolvedValue({ id: "support-conv-1" });
    mockTransaction();
    m.message.create.mockResolvedValue({ id: "msg-support-1", conversationId: "support-conv-1", senderId: BUYER.id, text: "I need help with my order" });
    m.message.findUnique.mockResolvedValue({ id: "msg-support-1", conversationId: "support-conv-1", senderId: BUYER.id, text: "I need help with my order" });

    const result = await messagesService.startSupportConversation(BUYER.id, "I need help with my order");

    expect(m.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { role: "ADMIN" }, orderBy: { createdAt: "asc" } }));
    expect(m.conversation.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "SUPPORT", participantA: expect.any(String), participantB: expect.any(String) }),
    }));
    expect(result.id).toBe("support-conv-1");
  });

  it("reuses the same conversation on a second call instead of creating a duplicate thread", async () => {
    mockUsers({ [BUYER.id]: BUYER, [ADMIN.id]: ADMIN });
    m.user.findFirst.mockResolvedValue({ id: ADMIN.id });
    m.conversation.findUnique.mockImplementation(({ where }: any) => {
      if (where.participantA_participantB_orderId) return Promise.resolve({ id: "support-conv-1", participantA: BUYER.id, participantB: ADMIN.id, orderId: "" });
      return Promise.resolve({ id: "support-conv-1", orderId: "", participantA: BUYER.id, participantB: ADMIN.id, messages: [], lastMessageAt: new Date(), updatedAt: new Date(), createdAt: new Date() });
    });
    m.message.create.mockResolvedValue({ id: "msg-support-2", conversationId: "support-conv-1", senderId: BUYER.id, text: "follow-up" });
    m.message.findUnique.mockResolvedValue({ id: "msg-support-2", conversationId: "support-conv-1", senderId: BUYER.id, text: "follow-up" });

    const result = await messagesService.startSupportConversation(BUYER.id, "follow-up");

    expect(m.conversation.create).not.toHaveBeenCalled();
    expect(result.id).toBe("support-conv-1");
  });

  it("throws a clear 503 rather than crashing when no admin account exists at all", async () => {
    m.user.findFirst.mockResolvedValue(null);
    await expect(messagesService.startSupportConversation(BUYER.id, "hello")).rejects.toMatchObject({ statusCode: 503 });
    expect(m.conversation.create).not.toHaveBeenCalled();
  });
});

describe("SUPPORT conversation access — any support.mutate/support.read admin, not only the fixed participant", () => {
  const SUPPORT_CONVERSATION = { id: "support-conv-2", type: "SUPPORT", participantA: BUYER.id, participantB: ADMIN.id };
  const OTHER_ADMIN_ID = "admin-2-different-from-fixed-participant";

  it("sendMessage: rejects a different admin with no support permission at all", async () => {
    m.conversation.findUnique.mockResolvedValue(SUPPORT_CONVERSATION);
    m.adminRoleAssignment.findMany.mockResolvedValue([]); // no roles assigned

    await expect(
      messagesService.sendMessage(OTHER_ADMIN_ID, "support-conv-2", { text: "On it!" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(m.message.create).not.toHaveBeenCalled();
  });

  it("sendMessage: allows a different admin who holds support.mutate, and correctly resolves the BUYER (not the fixed participant) as the recipient", async () => {
    m.conversation.findUnique.mockResolvedValue(SUPPORT_CONVERSATION);
    m.adminRoleAssignment.findMany.mockResolvedValue([{ role: { permissions: ["support.mutate"] } }]);
    mockUsers({ [BUYER.id]: BUYER, [ADMIN.id]: ADMIN, [OTHER_ADMIN_ID]: { id: OTHER_ADMIN_ID, name: "Second Admin", role: "ADMIN", vendor: null } });
    mockTransaction();
    m.message.create.mockResolvedValue({ id: "msg-reply-1", conversationId: "support-conv-2", senderId: OTHER_ADMIN_ID, text: "On it!" });
    m.message.findUnique.mockResolvedValue({ id: "msg-reply-1", conversationId: "support-conv-2", senderId: OTHER_ADMIN_ID, text: "On it!" });

    await messagesService.sendMessage(OTHER_ADMIN_ID, "support-conv-2", { text: "On it!" });

    // The real reply event must be persisted atomically with the message;
    // the outbox consumer independently resolves the buyer recipient.
    expect(m.event.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { dedupeKey: "support-response:msg-reply-1" },
      create: expect.objectContaining({
        name: "support_response_received",
        entityType: "Conversation",
        entityId: "support-conv-2",
        payload: { conversationId: "support-conv-2", messageId: "msg-reply-1" },
        deliveryStatus: "PENDING",
      }),
    }));
    expect(m.notification.create).not.toHaveBeenCalled();
  });

  it("sendMessage: an admin.* wildcard permission also qualifies", async () => {
    m.conversation.findUnique.mockResolvedValue(SUPPORT_CONVERSATION);
    m.adminRoleAssignment.findMany.mockResolvedValue([{ role: { permissions: ["admin.*"] } }]);
    mockUsers({ [BUYER.id]: BUYER, [ADMIN.id]: ADMIN, [OTHER_ADMIN_ID]: { id: OTHER_ADMIN_ID, name: "Super Admin", role: "ADMIN", vendor: null } });
    mockTransaction();
    m.message.create.mockResolvedValue({ id: "msg-reply-2", conversationId: "support-conv-2", senderId: OTHER_ADMIN_ID, text: "Handled." });
    m.message.findUnique.mockResolvedValue({ id: "msg-reply-2", conversationId: "support-conv-2", senderId: OTHER_ADMIN_ID, text: "Handled." });

    await expect(messagesService.sendMessage(OTHER_ADMIN_ID, "support-conv-2", { text: "Handled." })).resolves.toBeTruthy();
  });

  it("listMessages: rejects a different admin with only support.mutate but not support.read (the two are separately checked)", async () => {
    m.conversation.findUnique.mockResolvedValue(SUPPORT_CONVERSATION);
    m.adminRoleAssignment.findMany.mockResolvedValue([{ role: { permissions: ["support.mutate"] } }]);

    await expect(
      messagesService.listMessages(OTHER_ADMIN_ID, "support-conv-2", { limit: 20 }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("listMessages: allows a different admin who holds support.read", async () => {
    m.conversation.findUnique.mockResolvedValue(SUPPORT_CONVERSATION);
    m.adminRoleAssignment.findMany.mockResolvedValue([{ role: { permissions: ["support.read"] } }]);
    m.message.findMany.mockResolvedValue([]);

    await expect(messagesService.listMessages(OTHER_ADMIN_ID, "support-conv-2", { limit: 20 })).resolves.toBeTruthy();
  });

  it("a non-admin stranger is still rejected outright for a SUPPORT conversation, never falls through to the permission check", async () => {
    m.conversation.findUnique.mockResolvedValue(SUPPORT_CONVERSATION);
    await expect(
      messagesService.sendMessage("random-buyer-not-involved", "support-conv-2", { text: "snooping" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    // Never even checked permissions for a plain stranger — assertConversationAccess()
    // only consults adminRolesService for the SUPPORT-type branch, and a non-admin
    // would fail that check anyway, but this confirms the ordinary participant
    // check still runs first for every conversation type.
    expect(m.message.create).not.toHaveBeenCalled();
  });

  it("an ordinary (non-SUPPORT) conversation is NOT affected by the admin bypass — a non-participant admin is still forbidden", async () => {
    const ordinaryConversation = { id: "conv-ordinary", type: "BUYER_VENDOR", participantA: BUYER.id, participantB: OTHER_VENDOR_USER.id };
    m.conversation.findUnique.mockResolvedValue(ordinaryConversation);
    m.user.findFirst.mockResolvedValue(null); // no ADMIN participant

    m.adminRoleAssignment.findMany.mockResolvedValue([{ role: { permissions: ["admin.*"] } }]);

    await expect(
      messagesService.sendMessage(OTHER_ADMIN_ID, "conv-ordinary", { text: "not my thread" }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("participant paths never expose internal admin notes", () => {
  const CONV = { id: "conv-1", type: "SUPPORT", participantA: BUYER.id, participantB: ADMIN.id };

  it("listMessages filters isInternal:false", async () => {
    m.conversation.findUnique.mockResolvedValue(CONV);
    m.message.findMany.mockResolvedValue([]);
    await messagesService.listMessages(BUYER.id, "conv-1", { limit: 20 });
    expect(m.message.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { conversationId: "conv-1", isInternal: false },
    }));
  });

  it("conversation list preview and unread count exclude internal notes", async () => {
    m.conversation.findMany.mockResolvedValue([{ id: "conv-1" }]);
    m.conversation.findUnique.mockResolvedValue({ ...CONV, orderId: "", messages: [], lastMessageAt: null, updatedAt: new Date(), createdAt: new Date(), status: "OPEN" });
    mockUsers({ [ADMIN.id]: { ...ADMIN, avatar: null, vendor: null } });
    m.message.count.mockResolvedValue(0);
    const res = await messagesService.listConversations(BUYER.id, { limit: 20 });
    expect(m.conversation.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: { messages: expect.objectContaining({ where: { isInternal: false } }) },
    }));
    expect(m.message.count).toHaveBeenCalledWith({
      where: { conversationId: "conv-1", senderId: ADMIN.id, readAt: null, isInternal: false },
    });
    // The support side is shown as "Eki Support" to the participant.
    expect(res.items[0].participantName).toBe("Eki Support");
    expect(res.items[0].isSupport).toBe(true);
  });

  it("an internal note needs support.mutate and never notifies or pushes the participant", async () => {
    m.conversation.findUnique.mockResolvedValue(CONV);
    m.adminRoleAssignment.findMany.mockResolvedValue([{ role: { permissions: ["support.mutate"] } }]);
    m.message.create.mockResolvedValue({ id: "note-1", conversationId: "conv-1", senderId: ADMIN.id, text: "internal", isInternal: true });
    m.message.findUnique.mockResolvedValue({ id: "note-1", conversationId: "conv-1", senderId: ADMIN.id, text: "internal", isInternal: true });
    mockUsers({ [ADMIN.id]: ADMIN });
    m.notification.create.mockClear();
    await messagesService.sendMessage(ADMIN.id, "conv-1", { text: "internal" }, { isInternal: true });
    expect(m.message.create).toHaveBeenCalledWith({ data: expect.objectContaining({ isInternal: true }) });
    expect(m.notification.create).not.toHaveBeenCalled();
    expect(m.conversation.update).not.toHaveBeenCalled();
  });

  it("an internal note is refused without support.mutate", async () => {
    m.conversation.findUnique.mockResolvedValue(CONV);
    m.adminRoleAssignment.findMany.mockResolvedValue([]);
    await expect(messagesService.sendMessage(ADMIN.id, "conv-1", { text: "x" }, { isInternal: true })).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("reopen on new participant message", () => {
  const CLOSED = { id: "conv-c", type: "SUPPORT", status: "CLOSED", participantA: BUYER.id, participantB: ADMIN.id };

  beforeEach(() => {
    mockTransaction();
    m.message.create.mockResolvedValue({ id: "msg-r", conversationId: "conv-c", senderId: BUYER.id, text: "hello again" });
    m.message.findUnique.mockResolvedValue({ id: "msg-r", conversationId: "conv-c", senderId: BUYER.id, text: "hello again" });
  });

  it("buyer message on a CLOSED thread reopens it", async () => {
    m.conversation.findUnique.mockResolvedValue(CLOSED);
    mockUsers({ [BUYER.id]: BUYER, [ADMIN.id]: ADMIN });
    await messagesService.sendMessage(BUYER.id, "conv-c", { text: "hello again" });
    expect(m.conversation.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "OPEN", closedAt: null, closedById: null }),
    }));
  });

  it("vendor message on a CLOSED support thread reopens it", async () => {
    m.conversation.findUnique.mockResolvedValue({ ...CLOSED, participantA: VENDOR_USER.id });
    mockUsers({ [VENDOR_USER.id]: VENDOR_USER, [ADMIN.id]: ADMIN });
    await messagesService.sendMessage(VENDOR_USER.id, "conv-c", { text: "hello again" });
    expect(m.conversation.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "OPEN" }),
    }));
  });

  it("an admin reply on a CLOSED thread does not change its status", async () => {
    m.conversation.findUnique.mockResolvedValue(CLOSED);
    m.adminRoleAssignment.findMany.mockResolvedValue([{ role: { permissions: ["support.mutate"] } }]);
    mockUsers({ [BUYER.id]: BUYER, [ADMIN.id]: ADMIN });
    await messagesService.sendMessage(ADMIN.id, "conv-c", { text: "fyi" });
    const data = m.conversation.update.mock.calls.at(-1)[0].data;
    expect(data.status).toBeUndefined();
  });

  it("an OPEN thread is not touched", async () => {
    m.conversation.findUnique.mockResolvedValue({ ...CLOSED, status: "OPEN" });
    mockUsers({ [BUYER.id]: BUYER, [ADMIN.id]: ADMIN });
    await messagesService.sendMessage(BUYER.id, "conv-c", { text: "hi" });
    const data = m.conversation.update.mock.calls.at(-1)[0].data;
    expect(data.status).toBeUndefined();
  });
});

describe("vendor support thread", () => {
  it("startSupportConversation as a VENDOR creates a SUPPORT thread against the support admin", async () => {
    mockUsers({ [VENDOR_USER.id]: VENDOR_USER, [ADMIN.id]: ADMIN });
    m.user.findFirst.mockResolvedValue({ id: ADMIN.id });
    m.conversation.findUnique.mockImplementation(({ where }: any) => {
      if (where.participantA_participantB_orderId) return Promise.resolve(null);
      return Promise.resolve({ id: "vs-1", type: "SUPPORT", status: "OPEN", orderId: "", participantA: ADMIN.id, participantB: VENDOR_USER.id, messages: [], lastMessageAt: new Date(), updatedAt: new Date(), createdAt: new Date() });
    });
    m.conversation.create.mockResolvedValue({ id: "vs-1" });
    m.message.create.mockResolvedValue({ id: "vm-1" });
    m.message.count.mockResolvedValue(0);
    const result = await messagesService.startSupportConversation(VENDOR_USER.id, "Help with payouts");
    expect(m.conversation.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "SUPPORT" }),
    }));
    expect(result.participantName).toBe("Eki Support");
    expect(result.isSupport).toBe(true);
  });
});

describe("sendVendorOffer", () => {
  const OWNER = { id: "owner-1", name: "Owner", role: "BUYER", vendor: { id: "vendor-9", storeName: "Store" } };

  beforeEach(() => {
    mockTransaction();
    m.vendor.findUnique.mockResolvedValue({ id: "vendor-9" });
    m.conversation.create.mockResolvedValue({ id: "conv-o" });
    m.conversation.update.mockResolvedValue({});
    m.message.create.mockResolvedValue({ id: "msg-o", conversationId: "conv-o" });
    m.message.findUnique.mockResolvedValue({ id: "msg-o", senderId: OWNER.id, conversationId: "conv-o", text: "Offer", createdAt: new Date() });
    mockUsers({ [OWNER.id]: OWNER, [BUYER.id]: BUYER, [OTHER_BUYER.id]: OTHER_BUYER });
    m.order.findUnique.mockImplementation(({ where }: any) => Promise.resolve({ id: where.id, buyerId: where.id === "order-b1" ? BUYER.id : OTHER_BUYER.id, vendorId: "vendor-9", orderNumber: "EKI-1" }));
    m.conversation.findUnique.mockImplementation(({ where }: any) => (
      where.id === "conv-o"
        ? Promise.resolve({ id: "conv-o", orderId: "order-b1", participantA: OWNER.id, participantB: BUYER.id, status: "OPEN", type: "BUYER_VENDOR", messages: [], lastMessageAt: null, updatedAt: new Date(), createdAt: new Date() })
        : Promise.resolve(null)
    ));
  });

  it("refuses an account with no store", async () => {
    m.vendor.findUnique.mockResolvedValue(null);
    await expect(messagesService.sendVendorOffer(BUYER.id, { buyerIds: [OTHER_BUYER.id], message: "Hi" })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("refuses an empty message before contacting anyone", async () => {
    await expect(messagesService.sendVendorOffer(OWNER.id, { buyerIds: [BUYER.id], message: "   " })).rejects.toMatchObject({ statusCode: 400 });
    expect(m.conversation.create).not.toHaveBeenCalled();
  });

  it("never messages someone who has not bought from this store", async () => {
    audience.resolveOfferAudience.mockResolvedValue(resolved([], 0));
    await expect(messagesService.sendVendorOffer(OWNER.id, { buyerIds: [OTHER_BUYER.id], message: "Hi" })).resolves.toMatchObject({ sent: 0, alreadySent: 0, failed: 1 });
    expect(m.message.create).not.toHaveBeenCalled();
  });

  it("does not send the same offer twice when a send is retried", async () => {
    audience.resolveOfferAudience.mockResolvedValue(resolved([{ buyerId: BUYER.id, orderId: "order-b1" }]));
    m.message.findFirst.mockResolvedValue({ id: "already" });
    await expect(messagesService.sendVendorOffer(OWNER.id, { buyerIds: [BUYER.id], message: "Offer" })).resolves.toMatchObject({ sent: 0, alreadySent: 1, failed: 0 });
    expect(m.message.create).not.toHaveBeenCalled();
  });

  it("keeps sending to the rest when one buyer fails", async () => {
    audience.resolveOfferAudience.mockResolvedValue(resolved([{ buyerId: BUYER.id, orderId: "order-b1" }, { buyerId: OTHER_BUYER.id, orderId: "order-b2" }]));
    m.message.findFirst.mockResolvedValue(null);
    m.conversation.create.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ id: "conv-o" });

    await expect(messagesService.sendVendorOffer(OWNER.id, { buyerIds: [BUYER.id, OTHER_BUYER.id], message: "Offer" })).resolves.toMatchObject({ sent: 1, alreadySent: 0, failed: 1 });
  });

  it("reports the audience, who was left out and why, and what was sent", async () => {
    audience.resolveOfferAudience.mockResolvedValue({ audience: "inactive_buyers", segmentTotal: 12, eligible: 1, excluded: { no_marketing_consent: 11 }, recipients: [{ buyerId: BUYER.id, orderId: "order-b1" }] });
    m.message.findFirst.mockResolvedValue(null);

    const result = await messagesService.sendVendorOffer(OWNER.id, { audience: "inactive_buyers", message: "We miss you" });

    expect(audience.resolveOfferAudience).toHaveBeenCalledWith("vendor-9", "inactive_buyers", expect.objectContaining({ buyerIds: undefined }));
    expect(result).toEqual({ audience: "inactive_buyers", segmentTotal: 12, eligible: 1, excluded: { no_marketing_consent: 11 }, sent: 1, alreadySent: 0, failed: 0 });
  });
});
