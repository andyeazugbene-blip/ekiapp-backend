import type { HomeCookCheckStatus, Prisma } from "@prisma/client";
import type { Request } from "express";

import { prisma } from "../../lib/prisma";
import { generatePresignedRead } from "../../lib/storage";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { notifyUserInAppAndEmail } from "../community-buy/community-buy-notices";
import { homeCookCountry } from "./food-rules";
import { checksFor, holdsUpKitchen, type CheckKey } from "./home-cook-eligibility";
import { removeUnusedEvidence } from "./home-cook-records";
import { RENEWAL_SUFFIX, placeSummary } from "./home-cook-setup.service";
import { kitchenChangesService } from "./kitchen-changes.service";
import { marketFoodRulesService } from "./market-food-rules.service";

const STATUSES = ["SETTING_UP", "IN_REVIEW", "CHANGES_NEEDED", "APPROVED", "DECLINED", "PAUSED"] as const;
type Status = (typeof STATUSES)[number];

/** What each admin action does to the kitchen, and where it is allowed from. */
const DECISIONS = {
  approve: { to: "APPROVED", from: ["IN_REVIEW"], title: "Your kitchen is approved", body: "Your kitchen is approved. Open your setup to see when you can take paid orders." },
  request_changes: { to: "CHANGES_NEEDED", from: ["IN_REVIEW"], title: "We need a little more information", body: "" },
  decline: { to: "DECLINED", from: ["IN_REVIEW", "CHANGES_NEEDED"], title: "About your kitchen", body: "" },
  pause: { to: "PAUSED", from: ["APPROVED"], title: "New orders are paused", body: "" },
  resume: { to: "APPROVED", from: ["PAUSED"], title: "Your kitchen is open again", body: "Your kitchen can take new orders again." },
  reopen: { to: "CHANGES_NEEDED", from: ["DECLINED"], title: "You can send your kitchen again", body: "" },
} as const satisfies Record<string, { to: Status; from: readonly Status[]; title: string; body: string }>;
type Decision = keyof typeof DECISIONS;

function sellerNote(value: unknown, needed: boolean): string | null {
  const note = typeof value === "string" ? value.trim() : "";
  if (needed && note.length < 5) throw new AppError("Write a short note so the seller knows what to do", 400, undefined, "SELLER_NOTE_REQUIRED");
  if (note.length > 1000) throw new AppError("The note can have up to 1000 characters", 400);
  return note || null;
}

async function loadSeller(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    include: { homeCookProfile: true, homeCookChecks: true, sellingCategories: true, user: { select: { id: true, name: true, email: true } } },
  });
  if (!vendor?.homeCookProfile) throw new AppError("This seller has no kitchen", 404);
  return { ...vendor, homeCookProfile: vendor.homeCookProfile };
}

function assertNotOwnKitchen(ownerId: string, adminId: string): void {
  if (ownerId === adminId) throw new AppError("Another admin has to review your own kitchen", 403, undefined, "OWN_KITCHEN_REVIEW");
}

export const homeCookReviewService = {
  async list(query: { status?: unknown; q?: unknown; country?: unknown; cursor?: unknown }) {
    const status = STATUSES.includes(query.status as Status) ? (query.status as Status) : "IN_REVIEW";
    const q = typeof query.q === "string" ? query.q.trim().slice(0, 80) : "";
    const country = homeCookCountry(query.country)?.code;
    const where: Prisma.VendorSellingCategoryWhereInput = {
      category: "HOME_COOK",
      status,
      vendor: {
        ...(q ? { OR: [{ storeName: { contains: q, mode: "insensitive" } }, { contactEmail: { contains: q, mode: "insensitive" } }] } : {}),
        ...(country ? { homeCookProfile: { countryCode: country } } : {}),
      },
    };
    const take = 25;
    const [stuckRefunds, rows, counts, renewals] = await Promise.all([
      kitchenChangesService.stuckRefunds(),
      prisma.vendorSellingCategory.findMany({
        where,
        orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
        take: take + 1,
        ...(typeof query.cursor === "string" && query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        include: { vendor: { select: { id: true, storeName: true, isTest: true, homeCookProfile: { select: { countryCode: true, regionCode: true, city: true, methods: true } } } } },
      }),
      prisma.vendorSellingCategory.groupBy({ by: ["status"], where: { category: "HOME_COOK" }, _count: { _all: true } }),
      prisma.homeCookCheck.findMany({
        where: { status: "SUBMITTED", vendor: { sellingCategories: { some: { category: "HOME_COOK", status: { in: ["APPROVED", "PAUSED"] } } } } },
        select: { vendorId: true, key: true, submittedAt: true, vendor: { select: { storeName: true } } },
        orderBy: { submittedAt: "asc" },
        take: 50,
      }),
    ]);
    const page = rows.slice(0, take);
    return {
      status,
      counts: Object.fromEntries(STATUSES.map((entry) => [entry, counts.find((count) => count.status === entry)?._count._all ?? 0])),
      items: page.map((row) => ({
        vendorId: row.vendorId, storeName: row.vendor.storeName, isTest: row.vendor.isTest, status: row.status, submittedAt: row.submittedAt,
        city: row.vendor.homeCookProfile?.city ?? null,
        country: homeCookCountry(row.vendor.homeCookProfile?.countryCode)?.name ?? null,
        methods: row.vendor.homeCookProfile?.methods ?? [],
      })),
      nextCursor: rows.length > take ? page[page.length - 1].id : null,
      stuckRefunds,
      newDocuments: renewals.map((row) => ({ vendorId: row.vendorId, storeName: row.vendor.storeName, key: row.key, submittedAt: row.submittedAt })),
    };
  },

  async detail(vendorId: string) {
    const seller = await loadSeller(vendorId);
    const profile = seller.homeCookProfile;
    const place = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const definitions = checksFor(place.rules, profile);
    const country = homeCookCountry(profile.countryCode);
    const category = seller.sellingCategories.find((entry) => entry.category === "HOME_COOK") ?? null;
    const rows = seller.homeCookChecks;
    const meals = await prisma.meal.findMany({ where: { vendorId }, include: { product: { select: { title: true, priceInCents: true, currency: true } } }, orderBy: { updatedAt: "desc" }, take: 200 });
    const checks = await Promise.all(
      definitions.flatMap((definition) =>
        [definition.key, `${definition.key}${RENEWAL_SUFFIX}`].map(async (key) => {
          const row = rows.find((check) => check.key === key);
          if (!row && key !== definition.key) return null;
          return {
            ...definition,
            key,
            renewal: key !== definition.key,
            status: row?.status ?? "NOT_STARTED",
            reference: row?.reference ?? null,
            effectiveOn: row?.effectiveOn ?? null,
            expiresOn: row?.expiresOn ?? null,
            sellerNote: row?.sellerNote ?? null,
            submittedAt: row?.submittedAt ?? null,
            reviewedAt: row?.reviewedAt ?? null,
            documentUrl: row?.evidenceKey ? await generatePresignedRead(row.evidenceKey) : null,
          };
        }),
      ),
    );
    return {
      vendorId: seller.id,
      storeName: seller.storeName,
      isTest: seller.isTest,
      owner: { name: seller.user.name, email: seller.user.email },
      status: category?.status ?? "SETTING_UP",
      submittedAt: category?.submittedAt ?? null,
      sellerNote: category?.sellerNote ?? null,
      identityStatus: seller.verificationStatus,
      kitchen: { ...profile, countryName: country?.name ?? profile.countryCode, regionName: country?.regions.find((entry) => entry.code === profile.regionCode)?.name ?? null },
      place: placeSummary(place),
      checks: checks.filter((check) => check !== null),
      meals: meals.map((meal) => ({ id: meal.productId, title: meal.product.title, status: meal.status, fromPriceInCents: meal.product.priceInCents, currency: meal.product.currency, soldBy: meal.soldBy, allergens: meal.allergens, mayContain: meal.mayContain })),
    };
  },

  async decideCheck(vendorId: string, key: string, input: { decision?: unknown; note?: unknown; submittedAt?: unknown }, adminId: string, request?: Request) {
    const seller = await loadSeller(vendorId);
    assertNotOwnKitchen(seller.userId, adminId);
    if (input.decision !== "APPROVED" && input.decision !== "CHANGES_NEEDED" && input.decision !== "DECLINED") throw new AppError("Choose a decision", 400);
    const decision: Extract<HomeCookCheckStatus, "APPROVED" | "CHANGES_NEEDED" | "DECLINED"> = input.decision;
    const note = sellerNote(input.note, decision !== "APPROVED");
    const row = seller.homeCookChecks.find((check) => check.key === key);
    if (!row) throw new AppError("Check not found", 404);
    // The seller may have sent another document since the admin opened this page.
    if (typeof input.submittedAt !== "string" || row.submittedAt?.toISOString() !== input.submittedAt) {
      throw new AppError("The seller sent something newer. Open the kitchen again.", 409, undefined, "CHECK_CHANGED");
    }
    const renewal = key.endsWith(RENEWAL_SUFFIX);
    const mainKey = (renewal ? key.slice(0, -RENEWAL_SUFFIX.length) : key) as CheckKey;
    const review = { status: decision, reviewedAt: new Date(), reviewedById: adminId, sellerNote: note };

    await prisma.$transaction(async (tx) => {
      const changed = await tx.homeCookCheck.updateMany({ where: { id: row.id, status: "SUBMITTED", submittedAt: row.submittedAt }, data: review });
      if (changed.count === 0) throw new AppError("This check was already reviewed", 409, undefined, "CHECK_CHANGED");
      if (renewal && decision === "APPROVED") {
        await tx.homeCookCheck.update({
          where: { vendorId_key: { vendorId, key: mainKey } },
          data: { ...review, reference: row.reference, authority: row.authority, expiresOn: row.expiresOn, evidenceKey: row.evidenceKey, ruleId: row.ruleId, submittedAt: row.submittedAt, expiryNotice: null, ...(row.effectiveOn ? { effectiveOn: row.effectiveOn } : {}) },
        });
        await tx.homeCookCheck.delete({ where: { id: row.id } });
      }
    });
    if (renewal && decision === "APPROVED") {
      await removeUnusedEvidence([seller.homeCookChecks.find((check) => check.key === mainKey)?.evidenceKey]);
    }
    await recordAudit({ actorId: adminId, action: `home_cook.check.${decision.toLowerCase()}`, entityType: "Vendor", entityId: vendorId, reason: note ?? undefined, metadata: { key, ruleId: row.ruleId }, request, failClosed: true });
    return this.detail(vendorId);
  },

  async decide(vendorId: string, input: { decision?: unknown; note?: unknown }, adminId: string, request?: Request) {
    const seller = await loadSeller(vendorId);
    assertNotOwnKitchen(seller.userId, adminId);
    if (typeof input.decision !== "string" || !Object.hasOwn(DECISIONS, input.decision)) throw new AppError("Choose a decision", 400);
    const action = DECISIONS[input.decision as Decision];
    const note = sellerNote(input.note, action.body === "");

    if (action.to === "APPROVED") {
      const place = await marketFoodRulesService.resolve(seller.homeCookProfile.countryCode, seller.homeCookProfile.regionCode);
      const open = checksFor(place.rules, seller.homeCookProfile).filter(
        (definition) => holdsUpKitchen(definition, seller.homeCookProfile.methods) && seller.homeCookChecks.find((check) => check.key === definition.key)?.status !== "APPROVED",
      );
      if (open.length > 0) throw new AppError(`Review these checks first: ${open.map((entry) => entry.title).join(", ")}`, 409, undefined, "CHECKS_OPEN");
    }
    const changed = await prisma.vendorSellingCategory.updateMany({
      where: { vendorId, category: "HOME_COOK", status: { in: [...action.from] } },
      data: { status: action.to, decidedAt: new Date(), decidedById: adminId, sellerNote: note },
    });
    if (changed.count === 0) throw new AppError("This isn't possible from the kitchen's current state. Open it again.", 409, undefined, "KITCHEN_CHANGED");
    await recordAudit({ actorId: adminId, action: `home_cook.kitchen.${input.decision}`, entityType: "Vendor", entityId: vendorId, reason: note ?? undefined, request, failClosed: true });
    await notifyUserInAppAndEmail({ userId: seller.userId, title: action.title, body: note ?? action.body, event: `home_cook_${input.decision}`, data: { vendorId } });
    return this.detail(vendorId);
  },
};
