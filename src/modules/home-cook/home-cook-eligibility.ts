import type { HomeCookCheck, HomeCookMethod, HomeCookProfile, SellingCategoryStatus } from "@prisma/client";

import type { FoodRules } from "./food-rules";
import type { ResolvedFoodRules } from "./market-food-rules.service";

export const CHECK_KEYS = ["FOOD_REGISTRATION", "KITCHEN_PERMIT", "FOOD_TRAINING", "SERVICE_INSURANCE", "CHEF_SERVICE", "HOST_VENUE", "SERVICE_LICENCE"] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];

export interface CheckDefinition {
  key: CheckKey;
  title: string;
  why: string;
  authority: string;
  evidence: string;
  required: boolean;
  needsDate: boolean;
  needsDocument: boolean;
  needsExpiry: boolean;
  /** Empty means every selling method. */
  methods: HomeCookMethod[];
}

type ProfileInput = Pick<HomeCookProfile, "premisesType" | "methods" | "timeZone" | "buyerFacingAddress" | "kitchenDeclaredAt" | "allergenDeclaredAt">;
type CheckInput = Pick<HomeCookCheck, "key" | "status" | "effectiveOn" | "expiresOn">;

const SERVICE_METHODS: HomeCookMethod[] = ["PRIVATE_CHEF", "DINING_EXPERIENCE"];

/** Only the checks this seller's place, kitchen and selling methods call for. */
export function checksFor(rules: FoodRules, profile: Pick<ProfileInput, "premisesType" | "methods">): CheckDefinition[] {
  const list: Array<Omit<CheckDefinition, "needsExpiry"> & { needsExpiry?: boolean }> = [];
  const service = SERVICE_METHODS.some((method) => profile.methods.includes(method));
  if (rules.registrationQuestion) {
    list.push({
      key: "FOOD_REGISTRATION",
      title: "Food business registration",
      why: "Food businesses must be known to the local food authority before they sell.",
      authority: rules.authority,
      evidence: "The date you registered or got your permit, and the reference number or a photo of the confirmation.",
      required: true,
      needsDate: true,
      needsDocument: false,
      methods: [],
    });
  }
  if (profile.premisesType === "PERMITTED_KITCHEN") {
    list.push({
      key: "KITCHEN_PERMIT",
      title: "Your shared or commercial kitchen",
      why: "You cook in a kitchen that already has its own permit.",
      authority: rules.authority,
      evidence: "The kitchen's name and permit number, with a photo or PDF of the permit or your agreement.",
      required: true,
      needsDate: false,
      needsDocument: true,
      methods: [],
    });
  }
  if (rules.training.label) {
    list.push({
      key: "FOOD_TRAINING",
      title: rules.training.label,
      why: rules.training.required ? "Cooks here need this certificate." : "Optional. Buyers see a training badge on your store.",
      authority: rules.authority,
      evidence: "A photo or PDF of your certificate.",
      required: rules.training.required,
      needsDate: false,
      needsDocument: true,
      methods: [],
    });
  }
  if (service && rules.serviceInsurance) {
    list.push({
      key: "SERVICE_INSURANCE",
      title: "Liability insurance",
      why: "Public liability cover for the services you offer.",
      authority: "your insurer",
      evidence: "A photo or PDF of your certificate, showing your name and the date it ends.",
      required: true,
      needsDate: false,
      needsDocument: true,
      needsExpiry: true,
      methods: SERVICE_METHODS,
    });
  }
  if (rules.chefEvidence && profile.methods.includes("PRIVATE_CHEF")) {
    list.push({
      key: "CHEF_SERVICE",
      title: "Private chef checks",
      why: "You cook in your buyers' homes or venues.",
      authority: rules.authority,
      evidence: rules.chefEvidence,
      required: true,
      needsDate: false,
      needsDocument: true,
      methods: ["PRIVATE_CHEF"],
    });
  }
  if (rules.hostEvidence && profile.methods.includes("DINING_EXPERIENCE")) {
    list.push({
      key: "HOST_VENUE",
      title: "Dining venue checks",
      why: "Guests eat at a place you choose.",
      authority: rules.authority,
      evidence: rules.hostEvidence,
      required: true,
      needsDate: false,
      needsDocument: true,
      methods: ["DINING_EXPERIENCE"],
    });
  }
  if (service) {
    list.push({
      key: "SERVICE_LICENCE",
      title: "Licences",
      why: "Only if you serve alcohol or offer something else that needs a licence.",
      authority: rules.authority,
      evidence: "A photo or PDF of the licence.",
      required: false,
      needsDate: false,
      needsDocument: true,
      methods: SERVICE_METHODS,
    });
  }
  return list.map((entry) => ({ needsExpiry: false, ...entry }));
}

/** A chef's insurance must not hold up a kitchen that can already sell meals another way. */
export const holdsUpKitchen = (check: CheckDefinition, methods: HomeCookMethod[]): boolean =>
  check.required && (check.methods.length === 0 || methods.every((method) => check.methods.includes(method)));

/** Calendar day where the seller is, as YYYY-MM-DD. */
export function localDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** Dates without a time are stored at midnight UTC. */
const storedDay = (date: Date): string => date.toISOString().slice(0, 10);

export const EXPIRY_WARNING_DAYS = 30;
/** Whole days a document still counts for. Today is 0, and below that it has run out. */
export const daysLeft = (expiresOn: Date, timeZone: string, now = new Date()): number =>
  Math.round((Date.parse(storedDay(expiresOn)) - Date.parse(localDay(now, timeZone))) / 86_400_000);

const addDays = (day: string, count: number): string => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
};

/** First local day a cook may take a paid order under the waiting rule, or null when no date is known yet. */
export function firstTradingDay(rules: FoodRules, registration: CheckInput | undefined): string | null {
  if (!registration?.effectiveOn) return null;
  const from = storedDay(registration.effectiveOn);
  return rules.waiting.kind === "FIXED_DAYS" ? addDays(from, rules.waiting.days ?? 0) : from;
}

export type BlockerCode =
  | "HOME_COOK_OFF" | "SELLER_PAUSED" | "NOT_APPROVED" | "RULES_NOT_REVIEWED" | "ORDERS_CLOSED_HERE" | "NOT_ALLOWED_FROM_HOME"
  | "CHECK_MISSING" | "CHECK_EXPIRED" | "WAITING_PERIOD" | "DECLARATION_MISSING" | "BUYER_ADDRESS_MISSING" | "METHOD_NOT_CHOSEN" | "IDENTITY_NOT_VERIFIED";

export interface Blocker { code: BlockerCode; message: string; check?: CheckKey; availableFrom?: string }

export interface EligibilityInput {
  featureOn: boolean;
  sellerActive: boolean;
  categoryStatus: SellingCategoryStatus | null;
  /** False only while an admin requires the ID check before selling. */
  identityOk: boolean;
  place: ResolvedFoodRules;
  profile: ProfileInput;
  checks: CheckInput[];
  now?: Date;
}

/**
 * The one answer to "can this seller take money for this method today?".
 * Every checkout asks it again on the server, so an expired permit or a closed
 * market stops new orders without anyone editing the seller.
 */
export function blockersFor(method: HomeCookMethod, input: EligibilityInput): Blocker[] {
  const { place, profile } = input;
  const { rules } = place;
  const today = localDay(input.now ?? new Date(), profile.timeZone);
  const blockers: Blocker[] = [];
  const add = (code: BlockerCode, message: string, extra: Partial<Blocker> = {}) => blockers.push({ code, message, ...extra });

  if (!input.featureOn) add("HOME_COOK_OFF", "Home Cook isn't open yet.");
  if (!input.sellerActive) add("SELLER_PAUSED", "This store is paused.");
  if (!profile.methods.includes(method)) add("METHOD_NOT_CHOSEN", "Add this way of selling to your kitchen first.");
  if (input.categoryStatus !== "APPROVED") add("NOT_APPROVED", "Your kitchen needs to be approved first.");
  if (!input.identityOk) add("IDENTITY_NOT_VERIFIED", "Verify your identity to receive orders.");
  if (!place.reviewed) add("RULES_NOT_REVIEWED", "Eki isn't taking paid home-cooked orders in your area yet. You can build your store and menu now.");
  else if (!place.ordersOpen) add("ORDERS_CLOSED_HERE", "Paid home-cooked orders aren't open in your area right now. Your menu is saved.");
  if (profile.premisesType === "HOME" && rules.fromHome[method] === "NOT_ALLOWED") {
    add("NOT_ALLOWED_FROM_HOME", "Local rules don't allow this from a home kitchen.");
  }

  for (const definition of checksFor(rules, profile)) {
    if (!definition.required || (definition.methods.length > 0 && !definition.methods.includes(method))) continue;
    const check = input.checks.find((entry) => entry.key === definition.key);
    if (check?.status !== "APPROVED") add("CHECK_MISSING", `${definition.title} isn't approved yet.`, { check: definition.key });
    else if (check.expiresOn && storedDay(check.expiresOn) < today) add("CHECK_EXPIRED", `${definition.title} has expired. Send the new one.`, { check: definition.key });
  }

  if (rules.registrationQuestion && rules.waiting.kind !== "NONE") {
    const registration = input.checks.find((entry) => entry.key === "FOOD_REGISTRATION");
    const from = firstTradingDay(rules, registration);
    if (registration?.status === "APPROVED" && (!from || from > today)) {
      add("WAITING_PERIOD", from ? `You can take paid orders from ${from}.` : "Add the date you registered.", { check: "FOOD_REGISTRATION", ...(from ? { availableFrom: from } : {}) });
    }
  }
  if (!profile.kitchenDeclaredAt || !profile.allergenDeclaredAt) add("DECLARATION_MISSING", "Confirm your kitchen and allergen statements.");
  if (rules.buyerAddressRequired && !profile.buyerFacingAddress) add("BUYER_ADDRESS_MISSING", "Add the business address buyers can write to.");
  return blockers;
}
