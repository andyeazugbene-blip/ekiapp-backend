import type { ChefPackage, ChefProfile, Product } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { nextProductCode } from "../products/products.service";
import { subscriptionsService } from "../subscriptions/subscriptions.service";
import { readTerms, termsInWords, type BookingTerms } from "./booking-terms";
import { hasOpenIncident } from "./food-incidents.service";
import { ALLERGEN_LISTS } from "./food-rules";
import { requireKitchen } from "./home-cook-setup.service";
import { asList, optionalText, requiredText, someOf, wholeNumber, type Input } from "./input";
import { marketFoodRulesService } from "./market-food-rules.service";

export const DIETARY = ["VEGETARIAN", "VEGAN", "HALAL", "KOSHER", "GLUTEN_FREE", "DAIRY_FREE", "NUT_FREE", "PESCATARIAN"] as const;

type PackageRow = ChefPackage & { product: Product };

export function readPhotos(value: unknown, most = 8): string[] {
  return asList(value ?? [], "Photos", most).map((entry) => {
    const url = requiredText(entry, "Photo", 1000);
    if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) throw new AppError("That photo can't be used. Add it again.", 400);
    return url;
  });
}

function profileView(row: ChefProfile | null) {
  if (!row) return null;
  return {
    headline: row.headline, bio: row.bio, experience: row.experience, languages: row.languages, photos: row.photos, serviceArea: row.serviceArea,
    travelFeeInCents: row.travelFeeInCents, leadDays: row.leadDays, weekdays: row.weekdays, maxPartiesPerDay: row.maxPartiesPerDay,
    bufferBeforeMinutes: row.bufferBeforeMinutes, bufferAfterMinutes: row.bufferAfterMinutes,
  };
}

export function packageMissing(row: Pick<ChefPackage, "allergensCheckedAt" | "menu">, images: string[], hasProfile: boolean): string[] {
  const missing: string[] = [];
  if (!hasProfile) missing.push("Fill in your chef profile");
  if (images.length === 0) missing.push("Add a photo");
  if (!row.menu.trim()) missing.push("Write the menu");
  if (!row.allergensCheckedAt) missing.push("Check the allergens");
  return missing;
}

function packageView(row: PackageRow, hasProfile: boolean) {
  return {
    id: row.productId, title: row.product.title, description: row.product.description, images: row.product.images,
    priceInCents: row.product.priceInCents, currency: row.product.currency, status: row.status,
    menu: row.menu, perPerson: row.perPerson, minGuests: row.minGuests, maxGuests: row.maxGuests, durationMinutes: row.durationMinutes,
    includes: row.includes, ingredientsIncluded: row.ingredientsIncluded, dietary: row.dietary, allergens: row.allergens, mayContain: row.mayContain,
    allergensChecked: row.allergensCheckedAt !== null, terms: row.terms, termsInWords: termsInWords(row.terms as BookingTerms),
    instantBook: row.instantBook, depositPercent: row.depositPercent,
    missing: packageMissing(row, row.product.images, hasProfile),
  };
}

async function ownPackage(vendorId: string, productId: string): Promise<PackageRow> {
  const row = await prisma.chefPackage.findFirst({ where: { productId, vendorId }, include: { product: true } });
  if (!row) throw new AppError("Package not found", 404);
  return row;
}

const nameTaken = (error: unknown): boolean => (error as { code?: string })?.code === "P2002" && String((error as { meta?: { target?: unknown } }).meta?.target ?? "").includes("title");

export const chefService = {
  async getProfile(userId: string) {
    const { vendor } = await requireKitchen(userId);
    return { profile: profileView(await prisma.chefProfile.findUnique({ where: { vendorId: vendor.id } })) };
  },

  /** C01 and C03. */
  async saveProfile(userId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    if (!profile.methods.includes("PRIVATE_CHEF")) throw new AppError("Add private chef to your kitchen first", 409, undefined, "METHOD_NOT_CHOSEN");
    const weekdays = [...new Set(asList(input.weekdays, "Days", 7).map((entry) => wholeNumber(entry, "Day", 0, 6)))].sort();
    if (weekdays.length === 0) throw new AppError("Choose at least one day you cook for guests", 400);
    const data = {
      headline: requiredText(input.headline, "Headline", 120),
      bio: optionalText(input.bio, "About you", 2000),
      experience: optionalText(input.experience, "Experience", 1000),
      languages: asList(input.languages ?? [], "Languages", 8).map((entry) => requiredText(entry, "Language", 40)),
      photos: readPhotos(input.photos, 6),
      serviceArea: requiredText(input.serviceArea, "Where you travel", 200),
      travelFeeInCents: wholeNumber(input.travelFeeInCents ?? 0, "Travel fee", 0, 1_000_000),
      leadDays: wholeNumber(input.leadDays ?? 3, "Notice", 1, 90),
      weekdays,
      maxPartiesPerDay: wholeNumber(input.maxPartiesPerDay ?? 1, "Bookings a day", 1, 3),
      bufferBeforeMinutes: wholeNumber(input.bufferBeforeMinutes ?? 120, "Time before", 0, 600),
      bufferAfterMinutes: wholeNumber(input.bufferAfterMinutes ?? 60, "Time after", 0, 600),
    };
    await prisma.chefProfile.upsert({ where: { vendorId: vendor.id }, create: { ...data, vendorId: vendor.id }, update: data });
    return this.getProfile(userId);
  },

  async listPackages(userId: string) {
    const { vendor } = await requireKitchen(userId);
    const [rows, profile] = await Promise.all([
      prisma.chefPackage.findMany({ where: { vendorId: vendor.id }, include: { product: true }, orderBy: [{ status: "asc" }, { updatedAt: "desc" }], take: 50 }),
      prisma.chefProfile.findUnique({ where: { vendorId: vendor.id }, select: { vendorId: true } }),
    ]);
    return { items: rows.map((row) => packageView(row, profile !== null)) };
  },

  async getPackage(userId: string, productId: string) {
    const { vendor } = await requireKitchen(userId);
    const profile = await prisma.chefProfile.findUnique({ where: { vendorId: vendor.id }, select: { vendorId: true } });
    return packageView(await ownPackage(vendor.id, productId), profile !== null);
  },

  /** C02. Saves a draft at any point; only going live needs everything. */
  async savePackage(userId: string, productId: string | null, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    if (!profile.methods.includes("PRIVATE_CHEF")) throw new AppError("Add private chef to your kitchen first", 409, undefined, "METHOD_NOT_CHOSEN");
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const allergenKeys: readonly string[] = ALLERGEN_LISTS[rules.allergenList].items;
    const existing = productId ? await ownPackage(vendor.id, productId) : null;
    const title = requiredText(input.title, "Package name", 80);
    const images = readPhotos(input.images);
    const minGuests = wholeNumber(input.minGuests ?? 2, "Fewest guests", 1, 200);
    const maxGuests = wholeNumber(input.maxGuests ?? 12, "Most guests", minGuests, 200);
    const allergens = someOf(input.allergens ?? [], "allergen", allergenKeys);
    const data = {
      menu: optionalText(input.menu, "Menu", 3000) ?? "",
      perPerson: input.perPerson !== false,
      minGuests, maxGuests,
      durationMinutes: wholeNumber(input.durationMinutes ?? 180, "How long", 30, 720),
      includes: optionalText(input.includes, "What's included", 1000),
      ingredientsIncluded: input.ingredientsIncluded !== false,
      dietary: someOf(input.dietary ?? [], "dietary option", DIETARY),
      allergens,
      mayContain: someOf(input.mayContain ?? [], "allergen", allergenKeys).filter((entry) => !allergens.includes(entry)),
      allergensCheckedAt: input.allergensChecked === true ? existing?.allergensCheckedAt ?? new Date() : null,
      terms: readTerms(input.terms ?? "STANDARD", rules.bookings.terms),
      instantBook: input.instantBook === true,
      depositPercent: wholeNumber(input.depositPercent ?? Math.min(30, rules.bookings.maxDepositPercent), "Deposit", 0, rules.bookings.maxDepositPercent),
    };
    const product = { title, description: optionalText(input.description, "Description", 1000), images, priceInCents: wholeNumber(input.priceInCents, "Price", 1, 100_000_000), currency: vendor.currency };
    if (existing?.status === "LIVE") {
      const hasProfile = (await prisma.chefProfile.count({ where: { vendorId: vendor.id } })) > 0;
      const missing = packageMissing(data, images, hasProfile);
      if (missing.length > 0) throw new AppError(`This package is live. ${missing[0]}, or pause it first.`, 409, { missing }, "PACKAGE_NOT_READY");
    }
    try {
      if (existing) {
        await prisma.$transaction([prisma.product.update({ where: { id: existing.productId }, data: product }), prisma.chefPackage.update({ where: { productId: existing.productId }, data })]);
        return this.getPackage(userId, existing.productId);
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const created = await prisma.product.create({
            data: { ...product, vendorId: vendor.id, productCode: await nextProductCode(), offerType: "SERVICE", isActive: false, status: "DRAFT", stock: 0, category: "Home Cook", chefPackage: { create: { ...data, vendorId: vendor.id } } },
          });
          return this.getPackage(userId, created.id);
        } catch (error) {
          if ((error as { code?: string })?.code !== "P2002" || nameTaken(error)) throw error;
        }
      }
      throw new AppError("We couldn't save this package. Try again.", 409);
    } catch (error) {
      if (nameTaken(error)) throw new AppError(`You already have an item called "${title}"`, 409, undefined, "NAME_TAKEN");
      throw error;
    }
  },

  async setPackageStatus(userId: string, productId: string, value: unknown) {
    const { vendor } = await requireKitchen(userId);
    const row = await ownPackage(vendor.id, productId);
    const status = value === "LIVE" ? "LIVE" : value === "PAUSED" ? "PAUSED" : null;
    if (!status) throw new AppError("Choose live or paused", 400);
    if (status === "LIVE") {
      if (await hasOpenIncident(productId)) throw new AppError("Eki is looking into a safety report about this package. You can put it back once that's closed.", 409, undefined, "MEAL_UNDER_REVIEW");
      const hasProfile = (await prisma.chefProfile.count({ where: { vendorId: vendor.id } })) > 0;
      const missing = packageMissing(row, row.product.images, hasProfile);
      if (missing.length > 0) throw new AppError(`Finish these first: ${missing.join(", ")}`, 409, { missing }, "PACKAGE_NOT_READY");
      if (row.status !== "LIVE") await subscriptionsService.enforceProductLimit(vendor.id);
    }
    if (status === "PAUSED" && row.status === "DRAFT") throw new AppError("This package isn't live yet", 409);
    await prisma.chefPackage.update({ where: { productId }, data: { status } });
    return this.getPackage(userId, productId);
  },

  async removePackage(userId: string, productId: string): Promise<void> {
    const { vendor } = await requireKitchen(userId);
    await ownPackage(vendor.id, productId);
    const [orders, bookings] = await Promise.all([
      prisma.orderItem.count({ where: { productId } }),
      prisma.serviceBooking.count({ where: { packageId: productId } }),
    ]);
    if (orders > 0 || bookings > 0) throw new AppError("This package has bookings, so it can't be deleted. Pause it to hide it from buyers.", 409, undefined, "PACKAGE_HAS_BOOKINGS");
    await prisma.product.delete({ where: { id: productId } });
  },

  /** What the public store page shows: the chef, live packages and booking rules. Never the address or contact details. */
  async publicChef(vendorId: string) {
    const [profile, packages] = await Promise.all([
      prisma.chefProfile.findUnique({ where: { vendorId } }),
      prisma.chefPackage.findMany({ where: { vendorId, status: "LIVE" }, include: { product: true }, orderBy: { createdAt: "asc" }, take: 20 }),
    ]);
    if (!profile) return null;
    return {
      headline: profile.headline, bio: profile.bio, experience: profile.experience, languages: profile.languages, photos: profile.photos,
      serviceArea: profile.serviceArea, leadDays: profile.leadDays, weekdays: profile.weekdays,
      packages: packages.map((row) => ({
        id: row.productId, title: row.product.title, description: row.product.description, image: row.product.images[0] ?? null,
        priceInCents: row.product.priceInCents, currency: row.product.currency, perPerson: row.perPerson, minGuests: row.minGuests, maxGuests: row.maxGuests,
        durationMinutes: row.durationMinutes, menu: row.menu, includes: row.includes, ingredientsIncluded: row.ingredientsIncluded,
        dietary: row.dietary, allergens: row.allergens, mayContain: row.mayContain, instantBook: row.instantBook, termsInWords: termsInWords(row.terms as BookingTerms),
      })),
    };
  },
};
