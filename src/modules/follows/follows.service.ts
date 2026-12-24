import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { readSignedId, signId } from "../../shared/utils/signed-id";
import { launchSettingsService } from "../admin/launch-settings.service";
import { otpService } from "../auth/otp.service";
import { ensureEmailAccount } from "../public-stores/guest-account";

const PURPOSE = "store-follow";

export interface FollowedStore {
  vendorId: string;
  storeName: string;
  storeSlug: string;
  avatar: string | null;
  coverImage: string | null;
  city: string | null;
  country: string | null;
  followedAt: Date;
  /** Sells home cooked food, so it belongs in "Your kitchens". */
  kitchen: boolean;
}

async function assertOn(): Promise<void> {
  if (!(await launchSettingsService.isOn("STORE_FOLLOW"))) throw new AppError("Following stores isn't available right now.", 403, undefined, "STORE_FOLLOW_OFF");
}

async function openVendor(where: { id: string } | { storeSlug: string }) {
  const vendor = await prisma.vendor.findUnique({ where, select: { id: true, userId: true, storeName: true, isTest: true, isSuspended: true } });
  if (!vendor || vendor.isSuspended) throw new AppError("Store not found", 404);
  return vendor;
}

/** Following is a bookmark on the account. It gives no permission to send marketing. */
export const followsService = {
  async list(userId: string): Promise<FollowedStore[]> {
    const rows = await prisma.vendorFollow.findMany({
      where: { userId, vendor: { isSuspended: false } },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { createdAt: true, vendor: { select: { id: true, storeName: true, storeSlug: true, avatar: true, coverImage: true, city: true, country: true, homeCookProfile: { select: { vendorId: true } } } } },
    });
    return rows.map(({ createdAt, vendor: { id, homeCookProfile, ...store } }) => ({ vendorId: id, ...store, followedAt: createdAt, kitchen: homeCookProfile !== null }));
  },

  async status(userId: string, vendorId: string): Promise<{ following: boolean; available: boolean }> {
    const [row, available] = await Promise.all([
      prisma.vendorFollow.findUnique({ where: { vendorId_userId: { vendorId, userId } }, select: { id: true } }),
      launchSettingsService.isOn("STORE_FOLLOW"),
    ]);
    return { following: !!row, available };
  },

  async follow(userId: string, vendorId: string): Promise<{ following: true }> {
    await assertOn();
    const [vendor, user] = await Promise.all([
      openVendor({ id: vendorId }),
      prisma.user.findUnique({ where: { id: userId }, select: { isTest: true } }),
    ]);
    if (vendor.userId === userId) throw new AppError("This is your own store.", 400);
    if (!user || user.isTest !== vendor.isTest) throw new AppError("Demo and real accounts can't be mixed.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    await this.save(userId, vendor.id, "app");
    return { following: true };
  },

  async unfollow(userId: string, vendorId: string): Promise<{ following: false }> {
    await prisma.vendorFollow.deleteMany({ where: { userId, vendorId } });
    return { following: false };
  },

  /** Web visitors have no session, so a code sent to their email stands in for signing in. */
  async requestWebCode(slug: string, email: string): Promise<void> {
    await assertOn();
    const vendor = await openVendor({ storeSlug: slug });
    if (vendor.isTest) throw new AppError("This is a demo store and can't be followed from the web.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    await otpService.sendOtp(email, "store_follow");
  },

  async confirmWebCode(slug: string, email: string, code: string): Promise<{ following: true; storeName: string; followToken: string }> {
    await assertOn();
    const vendor = await openVendor({ storeSlug: slug });
    if (vendor.isTest) throw new AppError("This is a demo store and can't be followed from the web.", 403, undefined, "TEST_ACCOUNT_ISOLATION");
    await otpService.verifyOtp(email, code, "store_follow");
    const account = await ensureEmailAccount(email);
    if (account.id === vendor.userId) throw new AppError("This is your own store.", 400);
    const followId = await this.save(account.id, vendor.id, "web");
    return { following: true, storeName: vendor.storeName, followToken: signId(PURPOSE, followId) };
  },

  async unfollowByToken(token: string): Promise<{ following: false }> {
    const id = readSignedId(PURPOSE, token);
    if (!id) throw new AppError("This link isn't valid.", 400);
    await prisma.vendorFollow.deleteMany({ where: { id } });
    return { following: false };
  },

  async save(userId: string, vendorId: string, source: "app" | "web"): Promise<string> {
    const row = await prisma.vendorFollow.upsert({
      where: { vendorId_userId: { vendorId, userId } },
      create: { vendorId, userId, source },
      update: {},
      select: { id: true },
    });
    return row.id;
  },
};
