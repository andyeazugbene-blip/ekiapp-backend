import { Prisma, type HomeCookCheck, type HomeCookMethod, type HomeCookProfile, type SellingCategoryStatus } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { currencyFromCountry, resolveMarketCode } from "../../shared/currency";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { launchSettingsService } from "../admin/launch-settings.service";
import { resolveCurrencyForMarket, vendorMarketsService } from "../vendors/vendor-markets.service";
import { vendorsService } from "../vendors/vendors.service";
import { ALLERGEN_LISTS, HOME_COOK_COUNTRIES, HOME_COOK_METHODS, homeCookCountry, readRatingLink, requirePlace } from "./food-rules";
import { blockersFor, checksFor, daysLeft, EXPIRY_WARNING_DAYS, firstTradingDay, holdsUpKitchen, localDay, type EligibilityInput } from "./home-cook-eligibility";
import { evidenceKeysOf, removeUnusedEvidence } from "./home-cook-records";
import { marketFoodRulesService, type ResolvedFoodRules } from "./market-food-rules.service";

export const CUISINES = ["Nigerian", "Ghanaian", "Cameroonian", "Sierra Leonean", "Senegalese", "Congolese", "Ivorian", "Kenyan", "Ethiopian", "Eritrean", "Somali", "Caribbean", "Other"];
export const BUYER_CHANNELS = ["WHATSAPP", "INSTAGRAM", "TIKTOK", "MARKETS", "NOT_SELLING_YET"];
const REGISTRATION_ANSWERS = ["YES", "WAITING", "NOT_YET", "NOT_SURE"];
const PREMISES = ["HOME", "PERMITTED_KITCHEN"];
export const RENEWAL_SUFFIX = "_RENEWAL";

type Input = Record<string, unknown>;

function optional(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AppError(`${label} is not valid`, 400);
  const out = value.trim();
  if (out.length > max) throw new AppError(`${label} can have up to ${max} characters`, 400);
  return out || null;
}
function required(value: unknown, label: string, max: number): string {
  const out = optional(value, label, max);
  if (!out) throw new AppError(`${label} is required`, 400);
  return out;
}
function choice(value: unknown, label: string, allowed: readonly string[]): string {
  if (typeof value !== "string" || !allowed.includes(value)) throw new AppError(`Choose a valid ${label}`, 400);
  return value;
}
function choices(value: unknown, label: string, allowed: readonly string[], max: number): string[] {
  if (!Array.isArray(value)) throw new AppError(`Choose at least one ${label}`, 400);
  const out = [...new Set(value.map((entry) => choice(entry, label, allowed)))];
  if (out.length === 0) throw new AppError(`Choose at least one ${label}`, 400);
  if (out.length > max) throw new AppError(`Choose up to ${max}`, 400);
  return out;
}
/** A calendar day, kept at midnight UTC. */
function day(value: unknown, label: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const match = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  if (!match || Number.isNaN(match.getTime()) || match.toISOString().slice(0, 10) !== value) throw new AppError(`${label} is not a valid date`, 400);
  return match;
}

export async function assertHomeCookOn(): Promise<void> {
  if (!(await launchSettingsService.isOn("HOME_COOK"))) throw new AppError("Home Cook isn't open yet", 403, undefined, "HOME_COOK_OFF");
}

const VENDOR_INCLUDE = { sellingCategories: true, homeCookProfile: true, homeCookChecks: true, _count: { select: { products: true, orderItems: true, bankAccounts: true, payoutMethods: true } } } satisfies Prisma.VendorInclude;
type VendorWithSetup = Prisma.VendorGetPayload<{ include: typeof VENDOR_INCLUDE }>;

async function loadVendor(userId: string): Promise<VendorWithSetup | null> {
  return prisma.vendor.findUnique({ where: { userId }, include: VENDOR_INCLUDE });
}

export async function requireKitchen(userId: string): Promise<{ vendor: VendorWithSetup; profile: HomeCookProfile }> {
  await assertHomeCookOn();
  const vendor = await loadVendor(userId);
  if (!vendor?.homeCookProfile) throw new AppError("Set up your kitchen first", 409, undefined, "HOME_COOK_KITCHEN_NEEDED");
  if (vendor.isSuspended || vendor.closedAt) throw new AppError("This store is paused. Contact Eki support.", 403);
  return { vendor, profile: vendor.homeCookProfile };
}

/** A vendor with no category rows is an existing Foodstuffs seller. */
export function sellsFoodstuffs(categories: Array<{ category: string }>): boolean {
  return categories.length === 0 || categories.some((entry) => entry.category === "FOODSTUFFS");
}

const countryCodeOf = (raw: string | null): string | null =>
  resolveMarketCode(raw) ?? HOME_COOK_COUNTRIES.find((country) => country.name.toLowerCase() === raw?.trim().toLowerCase())?.code ?? null;

const isExpired = (check: Pick<HomeCookCheck, "expiresOn">, timeZone: string): boolean =>
  check.expiresOn !== null && daysLeft(check.expiresOn, timeZone) < 0;

/** What the seller should be told about an approved document's end date. */
function expiryOf(check: Pick<HomeCookCheck, "status" | "expiresOn"> | undefined, timeZone: string): "SOON" | "EXPIRED" | null {
  if (check?.status !== "APPROVED" || !check.expiresOn) return null;
  const left = daysLeft(check.expiresOn, timeZone);
  return left < 0 ? "EXPIRED" : left <= EXPIRY_WARNING_DAYS ? "SOON" : null;
}

export function placeSummary(place: ResolvedFoodRules) {
  const { rules } = place;
  return {
    countryCode: place.countryCode,
    regionCode: place.regionCode,
    reviewed: place.reviewed,
    ordersOpen: place.ordersOpen,
    authority: rules.authority,
    registrationQuestion: rules.registrationQuestion,
    registrationHelp: rules.registrationHelp,
    guidanceUrl: rules.guidanceUrl,
    waiting: rules.waiting,
    training: rules.training,
    buyerAddressRequired: rules.buyerAddressRequired,
    allergens: ALLERGEN_LISTS[rules.allergenList],
    units: rules.units,
    tax: rules.tax,
    words: rules.words,
    dateLocale: rules.dateLocale,
    businessTip: rules.businessTip,
    mealCourier: rules.mealCourier,
    fromHome: rules.fromHome,
  };
}

/** What blockersFor needs, gathered the same way for the setup screen and for checkout. */
function eligibilityOf(
  vendor: Prisma.VendorGetPayload<{ include: { sellingCategories: true; homeCookChecks: true } }>,
  profile: HomeCookProfile,
  place: ResolvedFoodRules,
  flags: { featureOn: boolean; unverifiedCanSell: boolean },
): EligibilityInput {
  return {
    featureOn: flags.featureOn,
    sellerActive: !vendor.isSuspended && !vendor.closedAt,
    categoryStatus: vendor.sellingCategories.find((entry) => entry.category === "HOME_COOK")?.status ?? null,
    identityOk: vendor.verificationStatus === "VERIFIED" || flags.unverifiedCanSell,
    place,
    profile,
    checks: vendor.homeCookChecks,
  };
}

/** A kitchen as checkout and the public pages see it, or null when this store has none. */
export async function loadKitchen(vendorId: string) {
  const [vendor, featureOn, unverifiedCanSell] = await Promise.all([
    prisma.vendor.findUnique({ where: { id: vendorId }, include: { sellingCategories: true, homeCookProfile: true, homeCookChecks: true } }),
    launchSettingsService.isOn("HOME_COOK"),
    launchSettingsService.isOn("UNVERIFIED_VENDORS_CAN_SELL"),
  ]);
  const profile = vendor?.homeCookProfile;
  if (!vendor || !profile) return null;
  const place = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
  return { vendor, profile, place, eligibility: eligibilityOf(vendor, profile, place, { featureOn, unverifiedCanSell }) };
}
export type Kitchen = NonNullable<Awaited<ReturnType<typeof loadKitchen>>>;

const publicCheck = (row: HomeCookCheck | undefined) =>
  row
    ? {
        status: row.status,
        reference: row.reference,
        effectiveOn: row.effectiveOn?.toISOString().slice(0, 10) ?? null,
        expiresOn: row.expiresOn?.toISOString().slice(0, 10) ?? null,
        hasDocument: Boolean(row.evidenceKey),
        sellerNote: row.sellerNote,
        submittedAt: row.submittedAt,
      }
    : { status: "NOT_STARTED" as const, reference: null, effectiveOn: null, expiresOn: null, hasDocument: false, sellerNote: null, submittedAt: null };

/** What still has to be done before an admin can look at the kitchen. */
function missingForReview(profile: HomeCookProfile, checks: HomeCookCheck[], place: ResolvedFoodRules): string[] {
  const missing: string[] = [];
  if (profile.methods.length === 0) missing.push("Choose how you want to sell");
  for (const definition of checksFor(place.rules, profile)) {
    const status = checks.find((check) => check.key === definition.key)?.status;
    if (holdsUpKitchen(definition, profile.methods) && status !== "SUBMITTED" && status !== "APPROVED") missing.push(definition.title);
  }
  if (place.rules.buyerAddressRequired && !profile.buyerFacingAddress) missing.push("Business address for buyers");
  if (!profile.kitchenDeclaredAt || !profile.allergenDeclaredAt) missing.push("Confirm the two statements");
  return missing;
}

export const homeCookSetupService = {
  options() {
    return { countries: HOME_COOK_COUNTRIES, cuisines: CUISINES, methods: HOME_COOK_METHODS, buyerChannels: BUYER_CHANNELS };
  },

  async placeInfo(countryCode: unknown, regionCode: unknown) {
    await assertHomeCookOn();
    const place = requirePlace(countryCode, regionCode, { regionOptional: true });
    const resolved = await marketFoodRulesService.resolve(place.country.code, place.region?.code ?? "");
    return { ...placeSummary(resolved), currency: await resolveCurrencyForMarket(place.country.name) };
  },

  async getState(userId: string) {
    const enabled = await launchSettingsService.isOn("HOME_COOK");
    if (!enabled) return { enabled, store: null, categories: null, kitchen: null };
    const [vendor, unverifiedCanSell] = await Promise.all([loadVendor(userId), launchSettingsService.isOn("UNVERIFIED_VENDORS_CAN_SELL")]);
    if (!vendor) return { enabled, store: null, categories: null, kitchen: null };

    const category = vendor.sellingCategories.find((entry) => entry.category === "HOME_COOK") ?? null;
    const base = {
      enabled,
      store: { id: vendor.id, name: vendor.storeName, slug: vendor.storeSlug, currency: vendor.currency, countryCode: countryCodeOf(vendor.country), description: vendor.description, avatar: vendor.avatar },
      categories: {
        foodstuffs: sellsFoodstuffs(vendor.sellingCategories),
        homeCook: category ? { status: category.status, sellerNote: category.sellerNote, submittedAt: category.submittedAt } : null,
      },
    };
    const profile = vendor.homeCookProfile;
    if (!profile) return { ...base, kitchen: null };

    const place = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const definitions = checksFor(place.rules, profile);
    const identityVerified = vendor.verificationStatus === "VERIFIED";
    const payoutReady = vendor.stripePayoutsEnabled || vendor._count.bankAccounts > 0 || vendor._count.payoutMethods > 0;
    const eligibility = eligibilityOf(vendor, profile, place, { featureOn: enabled, unverifiedCanSell });
    const missing = missingForReview(profile, vendor.homeCookChecks, place);
    const checksDone = definitions.filter((entry) => entry.required).every((entry) => ["SUBMITTED", "APPROVED"].includes(vendor.homeCookChecks.find((check) => check.key === entry.key)?.status ?? ""));
    const status = category?.status ?? "SETTING_UP";
    const [offerings, signUps, handover] = await Promise.all([
      prisma.product.count({ where: { vendorId: vendor.id, OR: [{ meal: { isNot: null } }, { chefPackage: { isNot: null } }, { experience: { isNot: null } }] } }),
      prisma.vendorFollow.count({ where: { vendorId: vendor.id } }),
      prisma.kitchenSchedule.findUnique({ where: { vendorId: vendor.id }, select: { collectionOn: true, deliveryOn: true } }),
    ]);
    const country = homeCookCountry(profile.countryCode)!;

    return {
      ...base,
      kitchen: {
        ...profile,
        countryName: country.name,
        regionName: country.regions.find((entry) => entry.code === profile.regionCode)?.name ?? null,
      },
      place: placeSummary(place),
      methods: profile.methods.map((method) => {
        const blockers = blockersFor(method, eligibility);
        return { method, fromHome: place.rules.fromHome[method], canTakeOrders: blockers.length === 0, blockers };
      }),
      checks: definitions.map((definition) => ({
        ...definition,
        ...publicCheck(vendor.homeCookChecks.find((check) => check.key === definition.key)),
        expiry: expiryOf(vendor.homeCookChecks.find((check) => check.key === definition.key), profile.timeZone),
        renewal: (() => {
          const renewal = vendor.homeCookChecks.find((check) => check.key === `${definition.key}${RENEWAL_SUFFIX}`);
          return renewal ? publicCheck(renewal) : null;
        })(),
      })),
      firstTradingDay: firstTradingDay(place.rules, vendor.homeCookChecks.find((check) => check.key === "FOOD_REGISTRATION")),
      identity: { verified: identityVerified, neededBeforeOrders: !unverifiedCanSell },
      payoutReady,
      checklist: [
        { key: "KITCHEN", title: "Set up your kitchen", minutes: 3, done: true },
        { key: "METHODS", title: "Choose how you want to sell", minutes: 1, done: profile.methods.length > 0 },
        { key: "CHECKS", title: "Your setup requirements", minutes: 5, done: checksDone && !missing.includes("Business address for buyers") && !missing.includes("Confirm the two statements") },
        { key: "IDENTITY", title: "Verify your identity", minutes: 3, done: identityVerified },
        { key: "PAYOUT", title: "Choose how to receive your earnings", minutes: 4, done: payoutReady },
        { key: "SUBMIT", title: "Check and submit", minutes: 1, done: ["IN_REVIEW", "APPROVED", "PAUSED"].includes(status) },
      ],
      missingForReview: missing,
      // Kept apart from the checklist, because older apps can't open a step they don't know.
      hasOffering: offerings > 0,
      // Null when nothing this kitchen sells is collected or delivered.
      hasHandover: profile.methods.some((method) => method !== "PRIVATE_CHEF" && method !== "DINING_EXPERIENCE") ? Boolean(handover?.collectionOn || handover?.deliveryOn) : null,
      signUps,
    };
  },

  /** O02. Creates the store for someone who doesn't have one, otherwise adds a kitchen to theirs. */
  async saveKitchen(userId: string, input: Input) {
    await assertHomeCookOn();
    const place = requirePlace(input.countryCode, input.regionCode);
    const countryCode = place.country.code;
    const regionCode = place.region?.code ?? "";
    const premisesType = choice(input.premisesType ?? "HOME", "kitchen type", PREMISES);
    const cuisines = choices(input.cuisines, "cuisine", CUISINES, 3);
    const data = {
      countryCode,
      regionCode,
      premisesType,
      cuisines,
      city: required(input.city, "Town or city", 100),
      postalCode: optional(input.postalCode, "Postcode", 16),
      timeZone: place.region?.timeZone ?? place.country.timeZone,
      businessForm: optional(input.businessForm, "Business type", 60),
      cookingStyle: optional(input.cookingStyle, "Region or style", 80),
      serviceArea: optional(input.serviceArea, "Service area", 160),
      sellerLanguage: optional(input.sellerLanguage, "Language", 10) ?? "en",
      registrationAnswer: input.registrationAnswer === undefined || input.registrationAnswer === null ? null : choice(input.registrationAnswer, "answer", REGISTRATION_ANSWERS),
    };
    const description = optional(input.description, "Description", 1000);

    let vendor = await loadVendor(userId);
    if (vendor && (vendor.isSuspended || vendor.closedAt)) throw new AppError("This store is paused. Contact Eki support.", 403);
    if (!vendor) {
      const storeName = required(input.storeName, "Kitchen name", 80);
      if (storeName.length < 2) throw new AppError("Kitchen name is too short", 400);
      const taken = await prisma.vendor.findFirst({
        where: { storeName: { equals: storeName, mode: "insensitive" }, city: { equals: data.city, mode: "insensitive" }, country: place.country.name, closedAt: null, isTest: false },
        select: { id: true },
      });
      if (taken) throw new AppError("Another store already uses this name in your area. Add your town or a word to make it yours.", 409, undefined, "KITCHEN_NAME_IN_USE");
      await vendorsService.createVendor(userId, { storeName, description: description ?? undefined, country: place.country.name }, { category: "HOME_COOK" });
      vendor = (await loadVendor(userId))!;
    }

    const current = vendor.homeCookProfile;
    const storeCountry = countryCodeOf(vendor.country);
    if (vendor.country && storeCountry !== countryCode && (vendor._count.products > 0 || vendor._count.orderItems > 0)) {
      throw new AppError(`Your store is set up in ${vendor.country} and already has listings. Contact Eki support to move it.`, 409, undefined, "HOME_COOK_COUNTRY_DIFFERENT");
    }
    const placeChanged = Boolean(current) && (current!.countryCode !== countryCode || current!.regionCode !== regionCode || current!.premisesType !== premisesType);
    const category = vendor.sellingCategories.find((entry) => entry.category === "HOME_COOK");
    const reviewed = category !== undefined && category.status !== "SETTING_UP" && category.status !== "CHANGES_NEEDED";
    if (placeChanged && reviewed && input.confirmNewReview !== true) {
      throw new AppError("Changing where you cook means Eki checks your kitchen again. New orders stop until that's done.", 409, undefined, "HOME_COOK_NEW_REVIEW_NEEDED");
    }
    const vendorId = vendor.id;
    // An existing store keeps Foodstuffs, unless it is empty and moves somewhere Foodstuffs doesn't serve.
    const keepsFoodstuffs = vendor.sellingCategories.length === 0 && (storeCountry === countryCode || resolveMarketCode(countryCode) !== null);
    const oldEvidence = placeChanged ? await evidenceKeysOf(vendorId) : [];
    const currency = storeCountry === countryCode ? vendor.currency : await resolveCurrencyForMarket(place.country.name);

    await prisma.$transaction(async (tx) => {
      await tx.homeCookProfile.upsert({ where: { vendorId }, create: { vendorId, ...data }, update: data });
      if (keepsFoodstuffs) {
        await tx.vendorSellingCategory.upsert({ where: { vendorId_category: { vendorId, category: "FOODSTUFFS" } }, create: { vendorId, category: "FOODSTUFFS", status: "APPROVED" }, update: {} });
      }
      await tx.vendorSellingCategory.upsert({ where: { vendorId_category: { vendorId, category: "HOME_COOK" } }, create: { vendorId, category: "HOME_COOK" }, update: {} });
      await tx.vendor.update({
        where: { id: vendorId },
        data: {
          city: data.city,
          ...(description !== null ? { description } : {}),
          ...(storeCountry !== countryCode ? { country: place.country.name, currency: currency || currencyFromCountry(place.country.name) } : {}),
        },
      });
      if (storeCountry !== countryCode && resolveMarketCode(countryCode)) {
        await vendorMarketsService.ensureInitialAssignment(vendorId, place.country.name, tx);
      }
      if (placeChanged) {
        // Evidence for one place or kitchen says nothing about another.
        await tx.homeCookCheck.deleteMany({ where: { vendorId } });
        await tx.homeCookProfile.update({ where: { vendorId }, data: { kitchenDeclaredAt: null, allergenDeclaredAt: null, buyerFacingAddress: null, hygieneRatingUrl: null } });
        // A decline or pause is Eki's decision, so moving can't undo it.
        await tx.vendorSellingCategory.updateMany({
          where: { vendorId, category: "HOME_COOK", status: { in: ["IN_REVIEW", "APPROVED", "CHANGES_NEEDED"] } },
          data: { status: "SETTING_UP", submittedAt: null, sellerNote: null },
        });
      }
    });
    if (placeChanged) {
      await removeUnusedEvidence(oldEvidence);
      await recordAudit({
        actorId: userId, action: "home_cook.kitchen.moved", entityType: "Vendor", entityId: vendorId,
        metadata: { from: `${current!.countryCode}/${current!.regionCode}/${current!.premisesType}`, to: `${countryCode}/${regionCode}/${premisesType}` },
      });
    }
    return this.getState(userId);
  },

  /** O03. */
  async saveMethods(userId: string, input: Input) {
    const { vendor } = await requireKitchen(userId);
    const methods = choices(input.methods, "way to sell", HOME_COOK_METHODS, HOME_COOK_METHODS.length) as HomeCookMethod[];
    const buyerChannels = input.buyerChannels === undefined ? undefined : choices(input.buyerChannels, "answer", BUYER_CHANNELS, BUYER_CHANNELS.length);
    await prisma.homeCookProfile.update({ where: { vendorId: vendor.id }, data: { methods, ...(buyerChannels ? { buyerChannels } : {}) } });
    return this.getState(userId);
  },

  /** O07. While an approved check is still valid, its replacement waits next to it and selling goes on. */
  async submitCheck(userId: string, key: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const place = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const definition = checksFor(place.rules, profile).find((entry) => entry.key === key);
    if (!definition) throw new AppError("This check doesn't apply to your kitchen", 404);

    const reference = optional(input.reference, "Reference", 120);
    const effectiveOn = day(input.effectiveOn, "Date");
    const expiresOn = day(input.expiresOn, "Expiry date");
    const documentId = optional(input.documentId, "Document", 60);
    const asset = documentId ? await prisma.uploadAsset.findFirst({ where: { id: documentId, ownerId: userId, category: "verification", status: "COMPLETED" }, select: { key: true } }) : null;
    if (documentId && !asset) throw new AppError("Your document didn't finish uploading. Add it again.", 400);
    const evidenceKey = asset?.key ?? null;
    const today = localDay(new Date(), profile.timeZone);
    if (definition.needsDate && !effectiveOn) throw new AppError("Add the date you registered or got your permit", 400);
    if (effectiveOn && effectiveOn.toISOString().slice(0, 10) > today) throw new AppError("The date can't be in the future", 400);
    if (definition.needsExpiry && !expiresOn) throw new AppError("Add the date it ends", 400);
    if (expiresOn && expiresOn.toISOString().slice(0, 10) < today) throw new AppError("This document has already expired", 400);

    const current = vendor.homeCookChecks.find((check) => check.key === key);
    const renewing = current?.status === "APPROVED" && !isExpired(current, profile.timeZone);
    const targetKey = renewing ? `${key}${RENEWAL_SUFFIX}` : key;
    const existing = renewing ? vendor.homeCookChecks.find((check) => check.key === targetKey) : current;
    const document = evidenceKey ?? existing?.evidenceKey ?? null;
    if (definition.needsDocument && !document) throw new AppError("Add a photo or PDF of the document", 400);
    if (!document && !reference) throw new AppError("Add the reference number, or a photo of the confirmation", 400);

    const data = {
      status: "SUBMITTED" as const,
      reference,
      authority: definition.authority,
      effectiveOn,
      expiresOn,
      evidenceKey: document,
      submittedAt: new Date(),
      sellerNote: null,
      reviewedAt: null,
      reviewedById: null,
      ruleId: place.ruleId,
      expiryNotice: null,
    };
    await prisma.homeCookCheck.upsert({ where: { vendorId_key: { vendorId: vendor.id, key: targetKey } }, create: { vendorId: vendor.id, key: targetKey, ...data }, update: data });
    if (existing?.evidenceKey && existing.evidenceKey !== document) await removeUnusedEvidence([existing.evidenceKey]);
    return this.getState(userId);
  },

  async saveDeclarations(userId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const address = optional(input.buyerFacingAddress, "Business address", 300);
    if (input.kitchen !== true || input.allergens !== true) throw new AppError("Tick both statements to continue", 400);
    const place = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    if (place.rules.buyerAddressRequired && !address) throw new AppError("Add the business address buyers can write to", 400);
    const rating = input.hygieneRatingUrl === undefined ? {} : { hygieneRatingUrl: readRatingLink(input.hygieneRatingUrl, profile.countryCode) };
    await prisma.homeCookProfile.update({
      where: { vendorId: vendor.id },
      data: { ...rating, buyerFacingAddress: address, kitchenDeclaredAt: profile.kitchenDeclaredAt ?? new Date(), allergenDeclaredAt: profile.allergenDeclaredAt ?? new Date() },
    });
    return this.getState(userId);
  },

  /** O09. */
  async submitForReview(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const place = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const missing = missingForReview(profile, vendor.homeCookChecks, place);
    if (missing.length > 0) throw new AppError(`Finish these first: ${missing.join(", ")}`, 409, { missing }, "HOME_COOK_NOT_READY");
    const from: SellingCategoryStatus[] = ["SETTING_UP", "CHANGES_NEEDED"];
    const changed = await prisma.vendorSellingCategory.updateMany({
      where: { vendorId: vendor.id, category: "HOME_COOK", status: { in: from } },
      data: { status: "IN_REVIEW", submittedAt: new Date(), sellerNote: null },
    });
    if (changed.count > 0) await recordAudit({ actorId: userId, action: "home_cook.submitted", entityType: "Vendor", entityId: vendor.id });
    return this.getState(userId);
  },

  async joinWaitlist(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const place = { countryCode: profile.countryCode, regionCode: profile.regionCode };
    await prisma.homeCookMarketWaitlist.upsert({ where: { vendorId_countryCode_regionCode: { vendorId: vendor.id, ...place } }, create: { vendorId: vendor.id, ...place }, update: { notifiedAt: null } });
    return { waiting: true };
  },
};
