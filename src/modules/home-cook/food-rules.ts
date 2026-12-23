import type { HomeCookMethod } from "@prisma/client";

import { LAUNCH_MARKET_COUNTRIES } from "../../shared/currency";
import { AppError } from "../../shared/errors/app-error";
import { BOOKING_TERMS, type BookingTerms } from "./booking-terms";

/**
 * Food rules per country. The values here are the handbook's starting values
 * (section 2, "Starting market values"). They let a cook set up and see the
 * right local words. They never open paid orders: that needs a version an
 * admin approved with a legal review reference (MarketFoodRule).
 */

export const HOME_COOK_METHODS = [
  "COOKING_DAY",
  "MADE_TO_ORDER",
  "PARTY_ORDER",
  "READY_MADE",
  "PRIVATE_CHEF",
  "DINING_EXPERIENCE",
] as const satisfies readonly HomeCookMethod[];

/** Countries whose food authority publishes ratings, and the only site a rating link may open. */
export const RATING_SITES: Record<string, string> = { GB: "ratings.food.gov.uk" };

export function readRatingLink(value: unknown, countryCode: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  const host = RATING_SITES[countryCode];
  let link: URL | null = null;
  try { link = new URL(String(value).trim()); } catch { link = null; }
  if (!host || !link || link.protocol !== "https:" || link.hostname !== host || link.username || link.port || link.href.length > 500) throw new AppError(host ? `Paste the link to your own page on ${host}.` : "Ratings aren't published where you cook.", 400, undefined, "BAD_RATING_LINK");
  return link.href;
}

export const ALLERGEN_LISTS = {
  UK_EU_14: {
    label: "14 allergens",
    items: ["Celery", "Cereals containing gluten", "Crustaceans", "Eggs", "Fish", "Lupin", "Milk", "Molluscs", "Mustard", "Peanuts", "Sesame", "Soya", "Sulphur dioxide and sulphites", "Tree nuts"],
  },
  US_9: {
    label: "9 major allergens",
    items: ["Milk", "Eggs", "Fish", "Crustacean shellfish", "Tree nuts", "Peanuts", "Wheat", "Soybeans", "Sesame"],
  },
  CA_PRIORITY: {
    label: "Canada's priority allergens",
    items: ["Crustaceans and molluscs", "Eggs", "Fish", "Milk", "Mustard", "Peanuts", "Sesame", "Soy", "Sulphites", "Tree nuts", "Wheat, triticale and other gluten sources"],
  },
  FSANZ: {
    label: "Australian allergen list",
    items: ["Barley, oats and rye (gluten)", "Crustaceans", "Eggs", "Fish", "Lupin", "Milk", "Molluscs", "Peanuts", "Sesame", "Soy", "Sulphites", "Tree nuts", "Wheat"],
  },
} as const;

export type AllergenListKey = keyof typeof ALLERGEN_LISTS;
export type MethodPermission = "ALLOWED" | "NEEDS_PERMIT" | "NOT_ALLOWED";
export type WaitingKind = "NONE" | "FIXED_DAYS" | "ON_NOTIFICATION" | "ON_APPROVAL" | "NOT_SET";

export interface FoodRules {
  /** Used in sentences: "Have you registered with {authority}?" */
  authority: string;
  registrationQuestion: string | null;
  registrationHelp: string | null;
  guidanceUrl: string | null;
  /** NOT_SET blocks approval: nobody has decided the local rule yet. */
  waiting: { kind: WaitingKind; days: number | null };
  training: { label: string | null; required: boolean };
  /** A chef or host needs these local service checks as well. */
  chefEvidence: string | null;
  hostEvidence: string | null;
  /** Chefs and hosts show public liability cover before they take bookings. */
  serviceInsurance: boolean;
  buyerAddressRequired: boolean;
  allergenList: AllergenListKey;
  units: { volume: "L" | "QT"; weight: "KG" | "LB"; distance: "KM" | "MI" };
  tax: { display: "INCLUDED" | "ADDED_AT_CHECKOUT"; label: string };
  words: { collection: string; takeaway: string; postcode: string };
  dateLocale: string;
  businessTip: string | null;
  /** May cooked, chilled or frozen meals be sent by courier here? */
  mealCourier: boolean;
  /** What local rules allow from a home kitchen. */
  fromHome: Record<HomeCookMethod, MethodPermission>;
  /** Cancellation terms sellers may offer here, and the largest deposit they may ask for. */
  bookings: { terms: BookingTerms[]; maxDepositPercent: number };
}

const allMethods = (permission: MethodPermission): Record<HomeCookMethod, MethodPermission> => ({
  COOKING_DAY: permission,
  MADE_TO_ORDER: permission,
  PARTY_ORDER: permission,
  READY_MADE: permission,
  PRIVATE_CHEF: "ALLOWED",
  DINING_EXPERIENCE: permission,
});

const UK: FoodRules = {
  authority: "your local council",
  registrationQuestion: "Have you registered your kitchen with your local council?",
  registrationHelp: "Registration is free and can't be refused. Register at least 28 days before you start trading.",
  guidanceUrl: "https://register.food.gov.uk/new",
  waiting: { kind: "FIXED_DAYS", days: 28 },
  training: { label: "Food hygiene training (Level 2)", required: false },
  chefEvidence: null,
  hostEvidence: null,
  serviceInsurance: true,
  buyerAddressRequired: true,
  allergenList: "UK_EU_14",
  units: { volume: "L", weight: "KG", distance: "MI" },
  tax: { display: "INCLUDED", label: "VAT" },
  words: { collection: "Collection", takeaway: "Takeaway", postcode: "Postcode" },
  dateLocale: "en-GB",
  businessTip: "Selling food counts as a business. Tell HMRC you're self-employed.",
  mealCourier: true,
  fromHome: allMethods("ALLOWED"),
  bookings: { terms: [...BOOKING_TERMS], maxDepositPercent: 50 },
};

const IRELAND: FoodRules = {
  ...UK,
  authority: "the HSE",
  registrationQuestion: "Have you notified the HSE about your food business?",
  registrationHelp: "Notifying the HSE is free and online. Do it before you start, including from home.",
  guidanceUrl: "https://www.hse.ie",
  waiting: { kind: "ON_NOTIFICATION", days: null },
  training: { label: "Food safety training", required: false },
  units: { volume: "L", weight: "KG", distance: "KM" },
  words: { collection: "Collection", takeaway: "Takeaway", postcode: "Eircode" },
  dateLocale: "en-IE",
  businessTip: "Selling food counts as a business. Tell Revenue you're self-employed.",
};

const EU: FoodRules = {
  ...IRELAND,
  authority: "your local food authority",
  registrationQuestion: "Have you registered your food business with your local food authority?",
  registrationHelp: "Every food business in the EU registers before it starts. Your town or region can tell you how.",
  guidanceUrl: null,
  waiting: { kind: "NOT_SET", days: null },
  training: { label: null, required: false },
  words: { collection: "Collection", takeaway: "Takeaway", postcode: "Postal code" },
  dateLocale: "en-150",
  businessTip: null,
};

const US: FoodRules = {
  authority: "your county health department",
  registrationQuestion: "Do you have a permit or registration to sell food from home?",
  registrationHelp: "Rules depend on your state and county. Some places allow home-cooked meals with a permit, and some need a commercial or shared kitchen.",
  guidanceUrl: "https://www.fda.gov/food/food-industry/how-start-food-business",
  waiting: { kind: "ON_APPROVAL", days: null },
  training: { label: "Food manager or food handler certificate", required: true },
  chefEvidence: null,
  hostEvidence: null,
  serviceInsurance: true,
  buyerAddressRequired: false,
  allergenList: "US_9",
  units: { volume: "QT", weight: "LB", distance: "MI" },
  tax: { display: "ADDED_AT_CHECKOUT", label: "Sales tax" },
  words: { collection: "Pickup", takeaway: "Takeout", postcode: "ZIP code" },
  dateLocale: "en-US",
  mealCourier: false,
  businessTip: null,
  fromHome: allMethods("NEEDS_PERMIT"),
  bookings: { terms: [...BOOKING_TERMS], maxDepositPercent: 50 },
};

const CANADA: FoodRules = {
  ...US,
  authority: "your public health unit",
  registrationQuestion: "Have you told your public health unit about your home food business?",
  registrationHelp: "Tell your public health unit before you open. An inspector may follow up. Your town may also have rules about working from home.",
  guidanceUrl: "https://inspection.canada.ca/en/making-trading-food/food-safety-industry/opening-expanding-food-business",
  waiting: { kind: "ON_NOTIFICATION", days: null },
  training: { label: "Certified food handler", required: true },
  allergenList: "CA_PRIORITY",
  units: { volume: "L", weight: "KG", distance: "KM" },
  words: { collection: "Pickup", takeaway: "Takeout", postcode: "Postal code" },
  tax: { display: "ADDED_AT_CHECKOUT", label: "Tax" },
  dateLocale: "en-CA",
  fromHome: allMethods("ALLOWED"),
};

const AUSTRALIA: FoodRules = {
  ...UK,
  authority: "your local council",
  registrationQuestion: "Have you registered or notified your council about your food business?",
  registrationHelp: "Rules depend on your state. Your council can tell you if you need to register, notify or get a licence.",
  guidanceUrl: "https://www.foodstandards.gov.au/business/food-safety/home-based-industry",
  waiting: { kind: "ON_APPROVAL", days: null },
  training: { label: "Food Safety Supervisor", required: false },
  buyerAddressRequired: false,
  allergenList: "FSANZ",
  units: { volume: "L", weight: "KG", distance: "KM" },
  tax: { display: "INCLUDED", label: "GST" },
  words: { collection: "Pick-up", takeaway: "Takeaway", postcode: "Postcode" },
  dateLocale: "en-AU",
  mealCourier: false,
  businessTip: null,
};

const EU_CODES = ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"];

const STARTING_RULES: Record<string, FoodRules> = {
  GB: UK,
  IE: IRELAND,
  US,
  CA: CANADA,
  AU: AUSTRALIA,
  "US/CA": {
    ...US,
    registrationQuestion: "Do you have a home kitchen permit (MEHKO) from your county?",
    registrationHelp: "In California, home-cooked meals need a MEHKO permit, and only some counties offer it. It includes an inspection and a food manager certificate.",
    guidanceUrl: null,
  },
  "AU/NSW": {
    ...AUSTRALIA,
    registrationQuestion: "Have you notified your council about your food business?",
    registrationHelp: "In New South Wales you notify your council before you start.",
    waiting: { kind: "ON_NOTIFICATION", days: null },
    training: { label: "Food Safety Supervisor", required: true },
  },
  ...Object.fromEntries(EU_CODES.map((code) => [code, EU])),
};

/** Shown to a cook in a country nobody has looked at yet, so setup still works. */
const UNKNOWN_COUNTRY: FoodRules = {
  ...EU,
  registrationQuestion: null,
  registrationHelp: null,
};

export function startingRulesFor(countryCode: string, regionCode = ""): { rules: FoodRules; known: boolean; regionSpecific: boolean } {
  const regional = regionCode ? STARTING_RULES[`${countryCode}/${regionCode}`] : undefined;
  if (regional) return { rules: regional, known: true, regionSpecific: true };
  const national = STARTING_RULES[countryCode];
  return { rules: national ?? UNKNOWN_COUNTRY, known: Boolean(national), regionSpecific: false };
}

export interface HomeCookRegion { code: string; name: string; timeZone: string }
export interface HomeCookCountry { code: string; name: string; timeZone: string; regionLabel: string | null; regions: HomeCookRegion[] }

const region = (code: string, name: string, timeZone: string): HomeCookRegion => ({ code, name, timeZone });
const regions = (timeZone: string, entries: string): HomeCookRegion[] =>
  entries.split("|").map((entry) => region(entry.slice(0, entry.indexOf(":")), entry.slice(entry.indexOf(":") + 1), timeZone));
const byName = (list: HomeCookRegion[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));

const REGIONS: Record<string, { label: string; list: HomeCookRegion[] }> = {
  GB: { label: "Nation", list: regions("Europe/London", "ENG:England|NIR:Northern Ireland|SCT:Scotland|WLS:Wales") },
  US: {
    label: "State",
    list: byName([
      ...regions("America/New_York", "CT:Connecticut|DE:Delaware|DC:District of Columbia|FL:Florida|GA:Georgia|IN:Indiana|KY:Kentucky|ME:Maine|MD:Maryland|MA:Massachusetts|MI:Michigan|NH:New Hampshire|NJ:New Jersey|NY:New York|NC:North Carolina|OH:Ohio|PA:Pennsylvania|RI:Rhode Island|SC:South Carolina|VT:Vermont|VA:Virginia|WV:West Virginia"),
      ...regions("America/Chicago", "AL:Alabama|AR:Arkansas|IL:Illinois|IA:Iowa|KS:Kansas|LA:Louisiana|MN:Minnesota|MS:Mississippi|MO:Missouri|NE:Nebraska|ND:North Dakota|OK:Oklahoma|SD:South Dakota|TN:Tennessee|TX:Texas|WI:Wisconsin"),
      ...regions("America/Denver", "CO:Colorado|ID:Idaho|MT:Montana|NM:New Mexico|UT:Utah|WY:Wyoming"),
      ...regions("America/Los_Angeles", "CA:California|NV:Nevada|OR:Oregon|WA:Washington"),
      region("AZ", "Arizona", "America/Phoenix"),
      region("AK", "Alaska", "America/Anchorage"),
      region("HI", "Hawaii", "Pacific/Honolulu"),
    ]),
  },
  CA: {
    label: "Province or territory",
    list: byName([
      ...regions("America/Toronto", "ON:Ontario|QC:Quebec|NU:Nunavut"),
      ...regions("America/Halifax", "NB:New Brunswick|NS:Nova Scotia|PE:Prince Edward Island"),
      ...regions("America/Edmonton", "AB:Alberta|NT:Northwest Territories"),
      region("NL", "Newfoundland and Labrador", "America/St_Johns"),
      region("MB", "Manitoba", "America/Winnipeg"),
      region("SK", "Saskatchewan", "America/Regina"),
      region("BC", "British Columbia", "America/Vancouver"),
      region("YT", "Yukon", "America/Whitehorse"),
    ]),
  },
  AU: {
    label: "State or territory",
    list: byName([
      region("NSW", "New South Wales", "Australia/Sydney"),
      region("ACT", "Australian Capital Territory", "Australia/Sydney"),
      region("VIC", "Victoria", "Australia/Melbourne"),
      region("QLD", "Queensland", "Australia/Brisbane"),
      region("SA", "South Australia", "Australia/Adelaide"),
      region("NT", "Northern Territory", "Australia/Darwin"),
      region("TAS", "Tasmania", "Australia/Hobart"),
      region("WA", "Western Australia", "Australia/Perth"),
    ]),
  },
};

const TIME_ZONES: Record<string, string> = {
  GB: "Europe/London", IE: "Europe/Dublin", PT: "Europe/Lisbon", IS: "Atlantic/Reykjavik", FR: "Europe/Paris", ES: "Europe/Madrid",
  CH: "Europe/Zurich", BE: "Europe/Brussels", IT: "Europe/Rome", HR: "Europe/Zagreb", DE: "Europe/Berlin", NL: "Europe/Amsterdam",
  AT: "Europe/Vienna", LU: "Europe/Luxembourg", GR: "Europe/Athens", CY: "Asia/Nicosia", MT: "Europe/Malta", SI: "Europe/Ljubljana",
  SK: "Europe/Bratislava", EE: "Europe/Tallinn", LV: "Europe/Riga", LT: "Europe/Vilnius", FI: "Europe/Helsinki", PL: "Europe/Warsaw",
  CZ: "Europe/Prague", HU: "Europe/Budapest", RO: "Europe/Bucharest", BG: "Europe/Sofia", DK: "Europe/Copenhagen", SE: "Europe/Stockholm",
  NO: "Europe/Oslo", LI: "Europe/Vaduz", MC: "Europe/Monaco", AD: "Europe/Andorra", SM: "Europe/San_Marino", BA: "Europe/Sarajevo",
  RS: "Europe/Belgrade", ME: "Europe/Podgorica", MK: "Europe/Skopje", AL: "Europe/Tirane", MD: "Europe/Chisinau",
  US: "America/New_York", CA: "America/Toronto", AU: "Australia/Sydney", NG: "Africa/Lagos", GH: "Africa/Accra", KE: "Africa/Nairobi", ZA: "Africa/Johannesburg",
};

/**
 * Countries a cook can set up in. Kept apart from LAUNCH_MARKET_COUNTRIES on
 * purpose: adding a country there also opens it for Community Buy.
 */
export const HOME_COOK_COUNTRIES: HomeCookCountry[] = [
  ...LAUNCH_MARKET_COUNTRIES,
  { code: "AU", name: "Australia" },
  { code: "GH", name: "Ghana" },
  { code: "KE", name: "Kenya" },
  { code: "NG", name: "Nigeria" },
  { code: "ZA", name: "South Africa" },
]
  .map(({ code, name }) => ({
    code,
    name,
    timeZone: TIME_ZONES[code] ?? "UTC",
    regionLabel: REGIONS[code]?.label ?? null,
    regions: REGIONS[code]?.list ?? [],
  }))
  .sort((a, b) => a.name.localeCompare(b.name));

export function homeCookCountry(code: unknown): HomeCookCountry | null {
  if (typeof code !== "string") return null;
  const wanted = code.trim().toUpperCase();
  return HOME_COOK_COUNTRIES.find((country) => country.code === wanted) ?? null;
}

/** Checks a place a seller or admin typed. Region is required where rules differ inside the country. */
export function requirePlace(countryCode: unknown, regionCode: unknown, options: { regionOptional?: boolean } = {}): { country: HomeCookCountry; region: HomeCookRegion | null } {
  const country = homeCookCountry(countryCode);
  if (!country) throw new AppError("Choose your country from the list", 400, undefined, "HOME_COOK_COUNTRY_UNKNOWN");
  if (country.regions.length === 0) return { country, region: null };
  const wanted = typeof regionCode === "string" ? regionCode.trim().toUpperCase() : "";
  const found = country.regions.find((entry) => entry.code === wanted) ?? null;
  if (!found && (wanted || !options.regionOptional)) {
    throw new AppError(`Choose your ${country.regionLabel!.toLowerCase()} from the list`, 400, undefined, "HOME_COOK_REGION_UNKNOWN");
  }
  return { country, region: found };
}

const text = (value: unknown, field: string, max: number): string => {
  const out = typeof value === "string" ? value.trim() : "";
  if (!out || out.length > max) throw new AppError(`${field} is required and can have up to ${max} characters`, 400, undefined, "INVALID_FOOD_RULE");
  return out;
};
const optionalText = (value: unknown, field: string, max: number): string | null =>
  value === null || value === undefined || value === "" ? null : text(value, field, max);
const oneOf = <T extends string>(value: unknown, field: string, allowed: readonly T[]): T => {
  if (!allowed.includes(value as T)) throw new AppError(`${field} must be one of: ${allowed.join(", ")}`, 400, undefined, "INVALID_FOOD_RULE");
  return value as T;
};
const yesNo = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw new AppError(`${field} must be yes or no`, 400, undefined, "INVALID_FOOD_RULE");
  return value;
};
const object = (value: unknown, field: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError(`${field} is missing`, 400, undefined, "INVALID_FOOD_RULE");
  return value as Record<string, unknown>;
};

/** Rebuilds the object field by field, so nothing unexpected is stored or shown to sellers. */
export function parseFoodRules(raw: unknown): FoodRules {
  const input = object(raw, "Rules");
  const waiting = object(input.waiting, "Waiting rule");
  const training = object(input.training, "Training");
  const units = object(input.units, "Units");
  const tax = object(input.tax, "Tax");
  const words = object(input.words, "Local words");
  const fromHome = object(input.fromHome, "Selling methods");

  const kind = oneOf(waiting.kind, "Waiting rule", ["NONE", "FIXED_DAYS", "ON_NOTIFICATION", "ON_APPROVAL", "NOT_SET"] as const);
  const days = kind === "FIXED_DAYS" ? Number(waiting.days) : null;
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) {
    throw new AppError("Waiting days must be a whole number from 1 to 365", 400, undefined, "INVALID_FOOD_RULE");
  }
  const guidanceUrl = optionalText(input.guidanceUrl, "Guidance link", 300);
  if (guidanceUrl && !/^https:\/\/[^\s"'<>]+$/i.test(guidanceUrl)) {
    throw new AppError("Guidance link must start with https://", 400, undefined, "INVALID_FOOD_RULE");
  }
  const dateLocale = text(input.dateLocale, "Date format", 20);
  try {
    new Intl.DateTimeFormat(dateLocale);
  } catch {
    throw new AppError("Date format must be a language tag such as en-GB", 400, undefined, "INVALID_FOOD_RULE");
  }
  const trainingLabel = optionalText(training.label, "Training name", 120);
  const trainingRequired = yesNo(training.required, "Training required");
  if (trainingRequired && !trainingLabel) throw new AppError("Name the training a cook needs", 400, undefined, "INVALID_FOOD_RULE");

  return {
    authority: text(input.authority, "Authority", 120),
    registrationQuestion: optionalText(input.registrationQuestion, "Registration question", 200),
    registrationHelp: optionalText(input.registrationHelp, "Registration help", 400),
    guidanceUrl,
    waiting: { kind, days },
    training: { label: trainingLabel, required: trainingRequired },
    chefEvidence: optionalText(input.chefEvidence, "Private chef evidence", 200),
    hostEvidence: optionalText(input.hostEvidence, "Dining host evidence", 200),
    // Rules saved before this choice existed ask for it, which is Eki's policy.
    serviceInsurance: input.serviceInsurance !== false,
    buyerAddressRequired: yesNo(input.buyerAddressRequired, "Business address for buyers"),
    allergenList: oneOf(input.allergenList, "Allergen list", Object.keys(ALLERGEN_LISTS) as AllergenListKey[]),
    units: {
      volume: oneOf(units.volume, "Volume unit", ["L", "QT"] as const),
      weight: oneOf(units.weight, "Weight unit", ["KG", "LB"] as const),
      distance: oneOf(units.distance, "Distance unit", ["KM", "MI"] as const),
    },
    tax: { display: oneOf(tax.display, "Tax display", ["INCLUDED", "ADDED_AT_CHECKOUT"] as const), label: text(tax.label, "Tax name", 40) },
    words: {
      collection: text(words.collection, "Word for collection", 40),
      takeaway: text(words.takeaway, "Word for takeaway", 40),
      postcode: text(words.postcode, "Word for postcode", 40),
    },
    dateLocale,
    businessTip: optionalText(input.businessTip, "Business tip", 200),
    // Rules saved before this choice existed keep courier off.
    mealCourier: input.mealCourier === true,
    fromHome: Object.fromEntries(
      HOME_COOK_METHODS.map((method) => [method, oneOf(fromHome[method], `Rule for ${method}`, ["ALLOWED", "NEEDS_PERMIT", "NOT_ALLOWED"] as const)]),
    ) as Record<HomeCookMethod, MethodPermission>,
    bookings: parseBookingRules(input.bookings),
  };
}

/** Rules saved before bookings existed get the starting values. */
function parseBookingRules(raw: unknown): FoodRules["bookings"] {
  if (raw === undefined || raw === null) return { terms: [...BOOKING_TERMS], maxDepositPercent: 50 };
  const input = object(raw, "Booking rules");
  const terms = [...new Set((Array.isArray(input.terms) ? input.terms : []).map((entry) => oneOf(entry, "Cancellation terms", BOOKING_TERMS)))];
  if (terms.length === 0) throw new AppError("Allow at least one kind of cancellation terms", 400, undefined, "INVALID_FOOD_RULE");
  const maxDepositPercent = Number(input.maxDepositPercent);
  if (!Number.isInteger(maxDepositPercent) || maxDepositPercent < 0 || maxDepositPercent > 100) throw new AppError("Largest deposit must be a whole percentage from 0 to 100", 400, undefined, "INVALID_FOOD_RULE");
  return { terms, maxDepositPercent };
}
