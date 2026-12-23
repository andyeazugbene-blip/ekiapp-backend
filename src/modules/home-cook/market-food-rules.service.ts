import type { MarketFoodRule, Prisma } from "@prisma/client";
import type { Request } from "express";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { notifyUserInAppAndEmail } from "../community-buy/community-buy-notices";
import { HOME_COOK_COUNTRIES, homeCookCountry, parseFoodRules, requirePlace, startingRulesFor, type FoodRules } from "./food-rules";

/** Food law is set by state or province here, so a country-wide review can't open orders. */
const REVIEWED_BY_REGION = new Set(["US", "CA", "AU"]);

export interface ResolvedFoodRules {
  countryCode: string;
  regionCode: string;
  rules: FoodRules;
  /** True only for a version an admin approved with a legal review. */
  reviewed: boolean;
  ordersOpen: boolean;
  ruleId: string | null;
  version: number | null;
}

function currentVersion(rows: MarketFoodRule[], regionCode: string): MarketFoodRule | null {
  const now = Date.now();
  return rows
    .filter((row) => row.regionCode === regionCode && row.status === "APPROVED" && row.effectiveFrom !== null && row.effectiveFrom.getTime() <= now)
    .sort((a, b) => b.version - a.version)[0] ?? null;
}

export function resolveFromRows(countryCode: string, regionCode: string, rows: MarketFoodRule[]): ResolvedFoodRules {
  const regional = regionCode ? currentVersion(rows, regionCode) : null;
  const national = currentVersion(rows, "");
  const starting = startingRulesFor(countryCode, regionCode);
  // A region with its own starting rule keeps its local words until that region is reviewed.
  const row = regional ?? (starting.regionSpecific ? null : national);
  if (!row) {
    return { countryCode, regionCode, rules: starting.rules, reviewed: false, ordersOpen: false, ruleId: null, version: null };
  }
  const coversPlace = row.regionCode !== "" || !REVIEWED_BY_REGION.has(countryCode);
  return {
    countryCode,
    regionCode,
    rules: parseFoodRules(row.rules),
    reviewed: coversPlace,
    ordersOpen: coversPlace && row.ordersOpen,
    ruleId: row.id,
    version: row.version,
  };
}

async function findRow(id: string): Promise<MarketFoodRule> {
  const row = await prisma.marketFoodRule.findUnique({ where: { id } });
  if (!row) throw new AppError("Food rule not found", 404);
  return row;
}

const placeName = (countryCode: string, regionCode: string): string => {
  const country = homeCookCountry(countryCode);
  const region = country?.regions.find((entry) => entry.code === regionCode);
  return region ? `${region.name}, ${country!.name}` : country?.name ?? countryCode;
};

const requiredText = (value: unknown, label: string, max: number): string => {
  const out = typeof value === "string" ? value.trim() : "";
  if (out.length < 3 || out.length > max) throw new AppError(`${label} must have 3 to ${max} characters`, 400, undefined, "INVALID_FOOD_RULE");
  return out;
};

function effectiveDate(value: unknown): Date {
  if (value === undefined || value === null || value === "") return new Date();
  const date = typeof value === "string" ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) throw new AppError("Start date is not valid", 400, undefined, "INVALID_FOOD_RULE");
  return date.getTime() < Date.now() ? new Date() : date;
}

/** Tells sellers waiting for a place, once each. Never blocks the admin's change. */
async function notifyWaitingSellers(countryCode: string, regionCode: string): Promise<void> {
  try {
    const waiting = await prisma.homeCookMarketWaitlist.findMany({
      where: { countryCode, notifiedAt: null, ...(regionCode ? { regionCode } : {}) },
      select: { id: true, vendorId: true, vendor: { select: { userId: true } } },
      take: 500,
    });
    for (const entry of waiting) {
      await notifyUserInAppAndEmail({
        userId: entry.vendor.userId,
        title: "Home Cook news for your area",
        body: `Eki can now take paid home-cooked orders in ${placeName(countryCode, regionCode)}. Open your kitchen setup to see what's left.`,
        event: "home_cook_market_opened",
        data: { market: countryCode },
        dedupeKey: `home_cook_market_opened:${countryCode}:${regionCode}:${entry.vendorId}`,
      });
      await prisma.homeCookMarketWaitlist.update({ where: { id: entry.id }, data: { notifiedAt: new Date() } });
    }
  } catch (error) {
    logger.error("Could not tell sellers a Home Cook market opened", { countryCode, regionCode, errorMessage: error instanceof Error ? error.message : String(error) });
  }
}

export const marketFoodRulesService = {
  async resolve(countryCode: string, regionCode = ""): Promise<ResolvedFoodRules> {
    const rows = await prisma.marketFoodRule.findMany({ where: { countryCode, regionCode: { in: ["", regionCode] }, status: "APPROVED" } });
    return resolveFromRows(countryCode, regionCode, rows);
  },

  async adminList() {
    const [rows, sellers] = await Promise.all([
      prisma.marketFoodRule.findMany({ where: { status: { not: "RETIRED" } }, orderBy: [{ countryCode: "asc" }, { regionCode: "asc" }, { version: "desc" }] }),
      prisma.homeCookProfile.groupBy({ by: ["countryCode"], _count: { _all: true } }),
    ]);
    const sellerCount = new Map(sellers.map((entry) => [entry.countryCode, entry._count._all]));
    return HOME_COOK_COUNTRIES.map((country) => {
      const own = rows.filter((row) => row.countryCode === country.code);
      const national = resolveFromRows(country.code, "", own);
      return {
        code: country.code,
        name: country.name,
        regionLabel: country.regionLabel,
        regions: country.regions.map(({ code, name }) => ({ code, name })),
        reviewedByRegion: REVIEWED_BY_REGION.has(country.code),
        hasStartingValues: startingRulesFor(country.code).known,
        sellers: sellerCount.get(country.code) ?? 0,
        current: national,
        versions: own.map((row) => ({ ...row, placeName: placeName(row.countryCode, row.regionCode), current: currentVersion(own, row.regionCode)?.id === row.id })),
      };
    });
  },

  /** A new draft starts from what applies today, so an admin changes only what the review changed. */
  async createDraft(input: { countryCode?: unknown; regionCode?: unknown }, adminId: string, request?: Request): Promise<MarketFoodRule> {
    const place = requirePlace(input.countryCode, input.regionCode, { regionOptional: true });
    const countryCode = place.country.code;
    const regionCode = place.region?.code ?? "";
    const existing = await prisma.marketFoodRule.findFirst({ where: { countryCode, regionCode, status: "DRAFT" } });
    if (existing) return existing;
    const { rules } = await this.resolve(countryCode, regionCode);
    const latest = await prisma.marketFoodRule.aggregate({ where: { countryCode, regionCode }, _max: { version: true } });
    const row = await prisma.marketFoodRule.create({
      data: { countryCode, regionCode, version: (latest._max.version ?? 0) + 1, rules: rules as unknown as Prisma.InputJsonValue, createdById: adminId },
    });
    await recordAudit({ actorId: adminId, action: "home_cook.food_rule.drafted", entityType: "MarketFoodRule", entityId: row.id, metadata: { countryCode, regionCode, version: row.version }, request });
    return row;
  },

  async updateDraft(id: string, input: { rules?: unknown }, adminId: string, request?: Request): Promise<MarketFoodRule> {
    const row = await findRow(id);
    const rules = parseFoodRules(input.rules);
    const changed = await prisma.marketFoodRule.updateMany({ where: { id, status: "DRAFT" }, data: { rules: rules as unknown as Prisma.InputJsonValue } });
    if (changed.count === 0) throw new AppError("Only a draft can be edited. Start a new version instead.", 409, undefined, "FOOD_RULE_NOT_DRAFT");
    await recordAudit({
      actorId: adminId, action: "home_cook.food_rule.edited", entityType: "MarketFoodRule", entityId: id,
      beforeState: { rules: row.rules }, afterState: { rules }, request,
    });
    return findRow(id);
  },

  async discardDraft(id: string, adminId: string, request?: Request): Promise<void> {
    await findRow(id);
    const changed = await prisma.marketFoodRule.updateMany({ where: { id, status: "DRAFT" }, data: { status: "RETIRED", retiredAt: new Date() } });
    if (changed.count === 0) throw new AppError("Only a draft can be discarded", 409, undefined, "FOOD_RULE_NOT_DRAFT");
    await recordAudit({ actorId: adminId, action: "home_cook.food_rule.discarded", entityType: "MarketFoodRule", entityId: id, request });
  },

  /** Approving records who did the legal review. Paid orders stay closed until opened on their own. */
  async approve(id: string, input: { legalReviewer?: unknown; legalReviewRef?: unknown; effectiveFrom?: unknown }, adminId: string, reason: string, request?: Request): Promise<MarketFoodRule> {
    const row = await findRow(id);
    const rules = parseFoodRules(row.rules);
    if (rules.waiting.kind === "NOT_SET") {
      throw new AppError("Choose when a cook here can start taking paid orders before you approve", 400, undefined, "FOOD_RULE_WAITING_NOT_SET");
    }
    const legalReviewer = requiredText(input.legalReviewer, "Legal reviewer", 120);
    const legalReviewRef = requiredText(input.legalReviewRef, "Review reference", 300);
    const effectiveFrom = effectiveDate(input.effectiveFrom);
    // A place that is already taking orders keeps taking them under the new version.
    const before = await this.resolve(row.countryCode, row.regionCode);
    await prisma.$transaction(async (tx) => {
      const changed = await tx.marketFoodRule.updateMany({
        where: { id, status: "DRAFT" },
        data: { status: "APPROVED", approvedAt: new Date(), approvedById: adminId, legalReviewer, legalReviewRef, effectiveFrom, ordersOpen: before.ordersOpen },
      });
      if (changed.count === 0) throw new AppError("This version is no longer a draft", 409, undefined, "FOOD_RULE_NOT_DRAFT");
    });
    await recordAudit({
      actorId: adminId, action: "home_cook.food_rule.approved", entityType: "MarketFoodRule", entityId: id, reason,
      metadata: { countryCode: row.countryCode, regionCode: row.regionCode, version: row.version, legalReviewer, legalReviewRef, effectiveFrom: effectiveFrom.toISOString() }, request, failClosed: true,
    });
    return findRow(id);
  },

  async setOrdersOpen(id: string, open: unknown, adminId: string, reason: string, request?: Request): Promise<MarketFoodRule> {
    if (typeof open !== "boolean") throw new AppError("open must be yes or no", 400);
    const row = await findRow(id);
    const current = await this.resolve(row.countryCode, row.regionCode);
    if (current.ruleId !== id) throw new AppError("Only the version in use can open or close orders", 409, undefined, "FOOD_RULE_NOT_CURRENT");
    if (open && !current.reviewed) {
      throw new AppError("Food rules differ by region here. Review and open each region on its own.", 409, undefined, "FOOD_RULE_REGION_NEEDED");
    }
    await prisma.marketFoodRule.update({ where: { id }, data: { ordersOpen: open } });
    await recordAudit({
      actorId: adminId, action: open ? "home_cook.orders.opened" : "home_cook.orders.closed", entityType: "MarketFoodRule", entityId: id, reason,
      metadata: { countryCode: row.countryCode, regionCode: row.regionCode }, request, failClosed: true,
    });
    if (open && !row.ordersOpen) await notifyWaitingSellers(row.countryCode, row.regionCode);
    return findRow(id);
  },
};
