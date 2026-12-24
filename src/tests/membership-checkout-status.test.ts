/** The page a seller returns to after paying for membership says only what really happened. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { subscriptionFindUnique, retrieve } = vi.hoisted(() => ({ subscriptionFindUnique: vi.fn(), retrieve: vi.fn() }));
vi.mock("../lib/prisma", () => ({ prisma: { vendor: { findUnique: vi.fn(async () => ({ id: "v1" })) }, vendorSubscription: { findUnique: subscriptionFindUnique } } }));
vi.mock("../lib/stripe", () => ({ stripe: { checkout: { sessions: { retrieve } } } }));

import { subscriptionsService } from "../modules/subscriptions/subscriptions.service";

const SESSION = "cs_test_12345678";
const paid = { status: "complete", payment_status: "paid", subscription: "sub_1", metadata: { vendorId: "v1" } };
const state = async (id: unknown = SESSION) => (await subscriptionsService.checkoutStatus("u1", id)).state;

describe("membership payment result", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    subscriptionFindUnique.mockResolvedValue({ status: "ACTIVE", stripeSubscriptionId: "sub_1" });
    retrieve.mockResolvedValue(paid);
  });

  it("is active once our record holds this payment", async () => {
    expect(await state()).toBe("ACTIVE");
  });

  it("is active for a free trial, where nothing is charged yet", async () => {
    retrieve.mockResolvedValue({ ...paid, payment_status: "no_payment_required" });
    expect(await state()).toBe("ACTIVE");
  });

  it("is pending while our record is not updated, or the bank has not paid", async () => {
    subscriptionFindUnique.mockResolvedValue({ status: "ACTIVE", stripeSubscriptionId: null });
    expect(await state()).toBe("PENDING");
    subscriptionFindUnique.mockResolvedValue({ status: "ACTIVE", stripeSubscriptionId: "sub_1" });
    retrieve.mockResolvedValue({ ...paid, payment_status: "unpaid" });
    expect(await state()).toBe("PENDING");
  });

  it("does not count an older membership as this payment", async () => {
    subscriptionFindUnique.mockResolvedValue({ status: "ACTIVE", stripeSubscriptionId: "sub_old" });
    expect(await state()).toBe("PENDING");
  });

  it("says not paid when the payment page was left open or ran out", async () => {
    for (const status of ["open", "expired"]) {
      retrieve.mockResolvedValue({ ...paid, status, payment_status: "unpaid" });
      expect(await state()).toBe("NOT_PAID");
    }
  });

  it("never answers about another seller's payment", async () => {
    retrieve.mockResolvedValue({ ...paid, metadata: { vendorId: "v2" } });
    await expect(state()).rejects.toMatchObject({ statusCode: 404 });
  });

  it("does not trust a link without a payment reference", async () => {
    subscriptionFindUnique.mockResolvedValue({ status: "ACTIVE", stripeSubscriptionId: null });
    expect(await state(null)).toBe("PENDING");
    expect(await state("../../customers")).toBe("PENDING");
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("says the payment service can't be reached rather than guessing", async () => {
    retrieve.mockRejectedValue(new Error("network"));
    await expect(state()).rejects.toMatchObject({ statusCode: 503 });
  });
});
