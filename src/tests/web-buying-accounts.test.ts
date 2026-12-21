/** Web checkout attempts, guest orders on existing accounts, follows and store email permission. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  vendorFind: vi.fn(), checkoutFind: vi.fn(), orderCount: vi.fn(), orderFindFirst: vi.fn(), orderFindUnique: vi.fn(), orderFindMany: vi.fn(), orderUpdateMany: vi.fn(),
  userFind: vi.fn(), userCreate: vi.fn(), userUpdateMany: vi.fn(), followUpsert: vi.fn(), followDeleteMany: vi.fn(),
  permissionFind: vi.fn(), permissionUpdateMany: vi.fn(), transaction: vi.fn(),
  sessionRetrieve: vi.fn(), sessionExpire: vi.fn(), sessionCreate: vi.fn(),
  sendOtp: vi.fn(), verifyOtp: vi.fn(), isOn: vi.fn(), release: vi.fn(),
}));
vi.mock("../lib/prisma", () => ({
  prisma: {
    vendor: { findUnique: m.vendorFind },
    checkout: { findUnique: m.checkoutFind },
    order: { count: m.orderCount, findFirst: m.orderFindFirst, findUnique: m.orderFindUnique, findMany: m.orderFindMany, updateMany: m.orderUpdateMany },
    user: { findUnique: m.userFind, create: m.userCreate, updateMany: m.userUpdateMany },
    vendorFollow: { upsert: m.followUpsert, deleteMany: m.followDeleteMany },
    sellerPermission: { findUnique: m.permissionFind, updateMany: m.permissionUpdateMany },
    $transaction: m.transaction,
  },
}));
vi.mock("../lib/stripe", () => ({ stripe: { checkout: { sessions: { retrieve: m.sessionRetrieve, expire: m.sessionExpire, create: m.sessionCreate } } } }));
vi.mock("../modules/auth/otp.service", () => ({ otpService: { sendOtp: m.sendOtp, verifyOtp: m.verifyOtp } }));
vi.mock("../modules/admin/launch-settings.service", () => ({ launchSettingsService: { isOn: m.isOn, value: vi.fn() } }));
vi.mock("../modules/orders/pending-order-stock.service", () => ({ failPendingOrderAndReleaseStock: m.release }));

import { sellerPermissionService } from "../modules/communications/seller-permission.service";
import { followsService } from "../modules/follows/follows.service";
import { guestOrderLinkService } from "../modules/orders/guest-order-link.service";
import { reviewsService } from "../modules/reviews/reviews.service";
import { publicStoresService } from "../modules/public-stores/public-stores.service";

const KEY = "0123456789abcdef0123456789abcdef";
const vendor = { id: "v1", userId: "seller", storeName: "Mama Chi", storeSlug: "mama-chi", isSuspended: false, isTest: false };

beforeEach(() => {
  vi.resetAllMocks();
  m.vendorFind.mockResolvedValue(vendor);
  m.isOn.mockResolvedValue(true);
  m.sessionExpire.mockResolvedValue({});
  m.transaction.mockImplementation((run: (tx: unknown) => unknown) => run({}));
});

describe("tapping Pay again", () => {
  const input = {
    email: "a@example.com", firstName: "A", lastName: "B", phone: "1", addressLine1: "1 Road", city: "Leeds", postcode: "LS1", country: "GB",
    items: [{ productId: "p1", quantity: 1 }], attemptKey: KEY,
  } as unknown as Parameters<typeof publicStoresService.createGuestCheckoutSession>[1];
  const attempt = (extra: object = {}, status = "PENDING") => ({
    id: "c1", stripeSessionId: "cs_1", createdAt: new Date(), orders: [{ orderNumber: "EKI-1", vendorId: "v1", status }], ...extra,
  });
  const pay = () => publicStoresService.createGuestCheckoutSession("mama-chi", input);

  it("opens the same payment page and makes no second order", async () => {
    m.checkoutFind.mockResolvedValue(attempt());
    m.sessionRetrieve.mockResolvedValue({ id: "cs_1", status: "open", url: "https://pay.example/cs_1" });
    await expect(pay()).resolves.toEqual({ checkoutUrl: "https://pay.example/cs_1", orderNumber: "EKI-1", checkoutId: "c1" });
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.sessionCreate).not.toHaveBeenCalled();
  });

  it("shows the order when it is already paid", async () => {
    m.checkoutFind.mockResolvedValue(attempt({}, "CONFIRMED"));
    m.sessionRetrieve.mockResolvedValue({ id: "cs_1", status: "complete", url: null });
    const result = await pay();
    expect(result.checkoutUrl).toMatch(/\/store\/mama-chi\/confirmed\?session_id=cs_1$/);
    expect(m.sessionCreate).not.toHaveBeenCalled();
  });

  it("waits for the first tap's payment page instead of starting another", async () => {
    m.checkoutFind.mockResolvedValueOnce(attempt({ stripeSessionId: null })).mockResolvedValue(attempt());
    m.sessionRetrieve.mockResolvedValue({ id: "cs_1", status: "open", url: "https://pay.example/cs_1" });
    await expect(pay()).resolves.toMatchObject({ checkoutUrl: "https://pay.example/cs_1" });
    expect(m.sessionCreate).not.toHaveBeenCalled();
  });

  it("closes an old payment page whose order was let go, and asks for a fresh attempt", async () => {
    m.checkoutFind.mockResolvedValue(attempt({}, "FAILED"));
    m.sessionRetrieve.mockResolvedValue({ id: "cs_1", status: "open", url: "https://pay.example/cs_1" });
    await expect(pay()).rejects.toMatchObject({ statusCode: 409, code: "CHECKOUT_ATTEMPT_CLOSED" });
    expect(m.sessionExpire).toHaveBeenCalledWith("cs_1");
  });

  it("a cut-off attempt gives its stock back", async () => {
    m.checkoutFind.mockResolvedValue(attempt({ stripeSessionId: null, createdAt: new Date(Date.now() - 120_000) }));
    m.orderFindMany.mockResolvedValue([{ id: "o1", items: [{ productId: "p1", quantity: 1 }], payment: { id: "pay1" } }]);
    await expect(pay()).rejects.toMatchObject({ code: "CHECKOUT_ATTEMPT_CLOSED" });
    expect(m.release).toHaveBeenCalledWith(expect.anything(), { orderId: "o1", paymentId: "pay1", items: [{ productId: "p1", quantity: 1 }] });
  });

  it("another store's key opens nothing", async () => {
    m.checkoutFind.mockResolvedValue(attempt({ orders: [{ orderNumber: "EKI-9", vendorId: "other", status: "PENDING" }] }));
    await expect(pay()).rejects.toMatchObject({ code: "CHECKOUT_ATTEMPT_CLOSED" });
    expect(m.sessionRetrieve).not.toHaveBeenCalled();
  });
});

describe("web orders on an account that never proved its email", () => {
  it("stay closed to that account until it is proved", async () => {
    m.orderFindFirst.mockResolvedValue({ id: "o1" });
    await expect(guestOrderLinkService.assertLinked("o1", "u1")).rejects.toMatchObject({ statusCode: 403, code: "GUEST_ORDER_NOT_CONFIRMED" });
    m.orderFindFirst.mockResolvedValue(null);
    await expect(guestOrderLinkService.assertLinked("o1", "u1")).resolves.toBeUndefined();
  });

  it("join it after the right code, sent to the account's own email", async () => {
    m.userFind.mockResolvedValue({ email: "a@example.com" });
    m.orderUpdateMany.mockResolvedValue({ count: 2 });
    await expect(guestOrderLinkService.confirm("u1", "123456")).resolves.toEqual({ linked: 2 });
    expect(m.verifyOtp).toHaveBeenCalledWith("a@example.com", "123456", "guest_order_link");
    expect(m.orderUpdateMany).toHaveBeenCalledWith({ where: { buyerId: "u1", guestLinkPending: true }, data: { guestLinkPending: false } });
  });

  it("a wrong code links nothing", async () => {
    m.userFind.mockResolvedValue({ email: "a@example.com" });
    m.verifyOtp.mockRejectedValue(new Error("Invalid"));
    await expect(guestOrderLinkService.confirm("u1", "000000")).rejects.toThrow();
    expect(m.orderUpdateMany).not.toHaveBeenCalled();
    expect(m.userUpdateMany).not.toHaveBeenCalled();
  });

  it("can't be reviewed from that account either", async () => {
    m.orderFindUnique.mockResolvedValue({ id: "o1", buyerId: "u1", vendorId: "v1", status: "DELIVERED", guestLinkPending: true });
    await expect(reviewsService.createReview("u1", { orderId: "o1", vendorId: "v1", rating: 5 } as never)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("no code is sent when nothing is waiting", async () => {
    m.orderCount.mockResolvedValue(0);
    await guestOrderLinkService.sendCode("u1");
    expect(m.sendOtp).not.toHaveBeenCalled();
  });
});

describe("following a store", () => {
  it("the web needs the emailed code before anything is saved", async () => {
    m.verifyOtp.mockRejectedValue(new Error("Invalid"));
    await expect(followsService.confirmWebCode("mama-chi", "a@example.com", "000000")).rejects.toThrow();
    expect(m.followUpsert).not.toHaveBeenCalled();
    expect(m.userCreate).not.toHaveBeenCalled();
  });

  it("saves to the account, and the browser's token can only undo that one follow", async () => {
    m.userFind.mockResolvedValue({ id: "u1", email: "a@example.com" });
    m.followUpsert.mockResolvedValue({ id: "f1" });
    const { followToken } = await followsService.confirmWebCode("mama-chi", "a@example.com", "123456");
    expect(m.followUpsert).toHaveBeenCalledWith(expect.objectContaining({ create: { vendorId: "v1", userId: "u1", source: "web" } }));
    await followsService.unfollowByToken(followToken);
    expect(m.followDeleteMany).toHaveBeenCalledWith({ where: { id: "f1" } });
    await expect(followsService.unfollowByToken(`${followToken}x`)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("refuses your own store, a demo store for a real buyer, and everything while switched off", async () => {
    m.userFind.mockResolvedValue({ isTest: false });
    await expect(followsService.follow("seller", "v1")).rejects.toMatchObject({ statusCode: 400 });
    m.vendorFind.mockResolvedValue({ ...vendor, isTest: true });
    await expect(followsService.follow("u1", "v1")).rejects.toMatchObject({ code: "TEST_ACCOUNT_ISOLATION" });
    m.isOn.mockResolvedValue(false);
    await expect(followsService.follow("u1", "v1")).rejects.toMatchObject({ code: "STORE_FOLLOW_OFF" });
    expect(m.followUpsert).not.toHaveBeenCalled();
  });
});

describe("unsubscribing from one store", () => {
  it("one tap stops it, and a changed link does nothing", async () => {
    m.permissionFind.mockResolvedValue({ vendor: { storeName: "Mama Chi" } });
    const token = new URL(sellerPermissionService.unsubscribeUrl("perm-1")).searchParams.get("token") as string;
    await expect(sellerPermissionService.withdrawByToken(token)).resolves.toEqual({ storeName: "Mama Chi" });
    expect(m.permissionUpdateMany).toHaveBeenCalledWith({ where: { id: "perm-1", status: "GRANTED" }, data: { status: "WITHDRAWN", withdrawnAt: expect.any(Date) } });
    m.permissionUpdateMany.mockClear();
    await expect(sellerPermissionService.withdrawByToken(`${token}x`)).resolves.toBeNull();
    expect(m.permissionUpdateMany).not.toHaveBeenCalled();
  });
});
