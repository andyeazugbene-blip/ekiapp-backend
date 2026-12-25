import type { Request } from "express";

import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { recordAudit } from "../../shared/utils/audit";
import { openLocalCountries } from "../local-payments/local-provider";

/**
 * Owner instruction (2026-11-06): where the client documents leave a decision
 * open, ship a sensible default that an admin can change. Each entry states
 * where its default comes from, so the source is visible in the admin panel.
 *
 * A row exists only once an admin has changed a value, so a default can still
 * be corrected in code until then, and "changed from default" is always known.
 */
type SettingDefinition = {
  group: string;
  label: string;
  help: string;
  default: number;
  min: number;
  max: number;
  /** yes/no settings are stored as 1 and 0. */
  kind: "number" | "toggle";
  unit?: string;
  /** Changes what the phone app shows, so it is also on Admin's App control page. */
  app?: boolean;
  source: string;
};

export const LAUNCH_SETTINGS = {
  UK_LAUNCH_MODE: {
    group: "Launch",
    label: "UK launch mode",
    help: "Hides country choices in Community Buy and Foodstuff Subscription and uses the United Kingdom. Other markets stay in the system, ready to switch on later.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Phase 1 specification; Handbook 14.9 (rollout setting)",
  },
  VENDOR_TRIAL_DAYS: {
    group: "Vendor plan",
    label: "Vendor free trial",
    help: "Applies to new sign-ups only. Vendors already on a trial keep the end date they were given. Set to 0 for no trial.",
    default: 30,
    min: 0,
    max: 365,
    kind: "number",
    unit: "days",
    source: "Handbook: 30-day full-access trial",
  },
  CARD_FREE_TRIAL: {
    group: "Vendor plan",
    label: "Free trial without a card",
    help: "Sellers can start the free trial from the app with no card and are never charged. Offered only while Home Cook is on. One trial per business; a seller who had one gets no trial at card checkout.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Home Cook handbook, section 10: never require a card to start",
  },
  FREE_COOKING_DROPS_PER_MONTH: {
    group: "Vendor plan",
    label: "Free cooking days a month",
    help: "Cooking days a seller without a membership or trial can open each month. Days already open keep running.",
    default: 2,
    min: 0,
    max: 100,
    kind: "number",
    unit: "cooking days",
    source: "Home Cook handbook, section 10",
  },
  REFERRALS_FOR_FREE_MONTH: {
    group: "Vendor plan",
    label: "Referrals needed for a credit",
    help: "Qualified paying vendor referrals needed before a credit can be released.",
    default: 3,
    min: 1,
    max: 100,
    kind: "number",
    unit: "referrals",
    source: "Handbook 8.6",
  },
  COOK_INVITE_MONTHS_PER_YEAR: {
    group: "Vendor plan",
    label: "Free months a year for inviting cooks",
    help: "When a cook someone invited opens their kitchen, both get one free month of membership. This is the most months the inviting seller can earn in a year. 0 turns the reward off.",
    default: 6,
    min: 0,
    max: 24,
    kind: "number",
    unit: "months",
    source: "Home Cook handbook 9b",
  },
  FIRST_SALE_ENGINE_ENABLED: {
    group: "First Sale Campaign",
    label: "First Sale Campaigns",
    help: "When off, no new campaign can start and no introductions are sent. Campaigns already running stay visible.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner decisions: kill switch",
  },
  FIRST_SALE_MAX_BUYERS: {
    group: "First Sale Campaign",
    label: "Buyers introduced per campaign",
    help: "The most buyers one campaign can message. Only buyers who agreed to marketing are ever included.",
    default: 50,
    min: 0,
    max: 1000,
    kind: "number",
    unit: "buyers",
    source: "Engineering default",
  },
  NEW_VENDOR_BOOST_DAYS: {
    group: "Discovery",
    label: "New vendor boost",
    help: "Days a new store with foodstuff but no orders ranks higher in discovery. Set to 0 to turn off.",
    default: 30,
    min: 0,
    max: 365,
    kind: "number",
    unit: "days",
    source: "App architecture document, modules 15 and 16",
  },
  DEMAND_REQUEST_THRESHOLD: {
    group: "Community Buy",
    label: "Requests before suppliers hear about demand",
    help: "Organiser requests for one foodstuff in 7 days before suppliers of it are told.",
    default: 3,
    min: 1,
    max: 1000,
    kind: "number",
    unit: "requests",
    source: "App architecture document, module 15",
  },
  REVIEW_HOURS_SUPPLIER_ELIGIBILITY: {
    group: "Approvals",
    label: "Review target: supplier application",
    help: "Requests past this target show as overdue in Approvals.",
    default: 72,
    min: 1,
    max: 720,
    kind: "number",
    unit: "hours",
    source: "Phase 1 specification",
  },
  REVIEW_HOURS_SUPPLIER_OFFER: {
    group: "Approvals",
    label: "Review target: supplier offer",
    help: "Requests past this target show as overdue in Approvals.",
    default: 24,
    min: 1,
    max: 720,
    kind: "number",
    unit: "hours",
    source: "Phase 1 specification",
  },
  REVIEW_HOURS_CAMPAIGN: {
    group: "Approvals",
    label: "Review target: first Community Buy",
    help: "Requests past this target show as overdue in Approvals.",
    default: 24,
    min: 1,
    max: 720,
    kind: "number",
    unit: "hours",
    source: "Phase 1 specification",
  },
  REVIEW_HOURS_EXTENSION: {
    group: "Approvals",
    label: "Review target: deadline extension",
    help: "Requests past this target show as overdue in Approvals.",
    default: 24,
    min: 1,
    max: 720,
    kind: "number",
    unit: "hours",
    source: "Phase 1 specification",
  },
  HOLD_HOURS_BEFORE_DEADLINE: {
    group: "Community Buy payments",
    label: "Place card holds before the deadline",
    help: "Only used in markets on the card hold payment mode. New Community Buys only. Holds and the decision together must stay inside a card hold's seven days.",
    default: 48,
    min: 24,
    max: 96,
    kind: "number",
    unit: "hours",
    source: "Community Buy workflow",
  },
  DECISION_HOURS_AFTER_DEADLINE: {
    group: "Community Buy payments",
    label: "Organiser decision time after the deadline",
    help: "Time to choose whether to go ahead below the minimum. New Community Buys only.",
    default: 24,
    min: 24,
    max: 48,
    kind: "number",
    unit: "hours",
    source: "Community Buy workflow",
  },
  UNVERIFIED_VENDORS_CAN_SELL: {
    group: "Vendors",
    label: "Unverified vendors can sell",
    help: "On: a new vendor sells straight away and verifies before withdrawing. Off: only verified vendors with payments set up are listed and can take orders.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Owner decision, 19 October 2026. The client brief asks for verification first",
  },
  SHIPPING_MINIMUM_FEE_FORMULA: {
    group: "Delivery",
    label: "Charge delivery as weight cost with a minimum fee",
    help: "Off: base fee plus cost per kg. On: the higher of weight × cost per kg and the base fee, as in the App Architecture. Changes delivery prices for new checkouts.",
    default: 0,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Off keeps today's prices. App Architecture Module 6 describes the other formula",
  },
  HIDE_PHONE_NUMBERS_IN_MESSAGES: {
    group: "Messages",
    label: "Hide phone numbers typed in buyer and vendor chat",
    help: "Replaces anything that looks like a phone number, so conversations stay on Eki. Support conversations aren't affected.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "App Architecture Module 7",
  },
  INCREMENTAL_HOLDOUT_PERCENT: {
    group: "Results",
    label: "Comparison group for marketing automations",
    help: "This share of buyers doesn't receive marketing automations, so Results can estimate the revenue automations really added. 0 turns it off. Service messages are never held back.",
    default: 0,
    min: 0,
    max: 50,
    kind: "number",
    unit: "%",
    source: "Handbook 12.1 needs a comparison group for incremental revenue. Off until chosen",
  },
  ATTRIBUTION_WINDOW_DAYS: {
    group: "Results",
    label: "Automation-assisted window",
    help: "An order counts as assisted if it follows an automation reaching the buyer within this time. Changes the report straight away, for past and future orders.",
    default: 7,
    min: 1,
    max: 30,
    kind: "number",
    unit: "days",
    source: "Handbook 12.1 asks for a configured window; 7 days is the engineering default",
  },
  ABANDONED_CHECKOUT_MINUTES: {
    group: "Community Buy payments",
    label: "Release an unfinished card save after",
    help: "A buyer's place goes back on sale if they don't finish saving their card in this time.",
    default: 30,
    min: 5,
    max: 1440,
    kind: "number",
    unit: "minutes",
    source: "Engineering default",
  },
  WEB_QUESTIONS: {
    group: "Web store",
    label: "Message a seller from the web",
    help: "Shows Message on web stores. A buyer proves their email with a code, the seller answers in the app, and the answer is emailed. Turning it off hides the button and stops new messages from the web.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Home Cook handbook, 19 Dec 2026: ask a seller a question before ordering",
  },
  STORE_FOLLOW: {
    group: "Web store",
    label: "Follow this seller",
    help: "Shows the Follow button on web stores and in the app. Turning it off hides the button and keeps every follow already saved.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Home Cook handbook, 19 Dec 2026: follow a seller from web and app",
  },
  SELLER_EMAIL_PERMISSION: {
    group: "Web store",
    label: "Seller email box at web checkout",
    help: "Shows an unticked box asking to get emails from that seller. Turning it off stops new permissions and stops sellers' offers being emailed.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Home Cook handbook, 19 Dec 2026: seller-specific, unticked permission",
  },
  WEB_APP_PROMPTS: {
    group: "Web store",
    label: "Get the app prompts",
    help: "Shows a small bar on web stores and a card after payment. Neither stops anyone buying on the web.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Home Cook handbook, 19 Dec 2026: AD01 and AD02, without the discount",
  },
  APP_WELCOME_OFFER: {
    group: "Web store",
    label: "App welcome offer",
    help: "On: web buyers who save their order to the app get the seller's welcome offer (10% off by default) on their next order with that seller. Sellers pay for it and can change it or turn it off. Off: no new offers are given or used.",
    default: 0,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Home Cook handbook, 19 Dec 2026: app download incentive. Starts off because it changes prices",
  },
  CAMPAIGNS_PER_30_DAYS: {
    group: "Home Cook",
    label: "Seller campaigns in 30 days",
    help: "How many messages one seller can send to groups of buyers in 30 days. Planned messages count. Email and app messages are free for sellers.",
    default: 12,
    min: 1,
    max: 100,
    kind: "number",
    unit: "campaigns",
    source: "Home Cook handbook, 19 Dec 2026: fair-use limits instead of unlimited. 12 is the engineering default",
  },
  SELLER_WHATSAPP: {
    group: "Home Cook",
    label: "WhatsApp messages from sellers",
    help: "On: web checkout shows a separate, unticked WhatsApp box, and sellers can send a campaign by WhatsApp to buyers who ticked it. It works only once Eki's WhatsApp Business number, keys and approved message are set up on the server; until then nothing is shown or sent. Meta charges Eki for each message.",
    default: 0,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Home Cook handbook, 19 Dec 2026: WhatsApp with its own permission, approved templates and a cost limit",
  },
  WHATSAPP_FREE_MESSAGES: {
    group: "Home Cook",
    label: "WhatsApp messages in 30 days, free plan",
    help: "How many WhatsApp messages a seller without a membership can send in 30 days. One message to one person counts as one.",
    default: 20,
    min: 0,
    max: 5000,
    kind: "number",
    unit: "messages",
    source: "Home Cook handbook, 19 Dec 2026: 20 on Free, to test",
  },
  WHATSAPP_MEMBER_MESSAGES: {
    group: "Home Cook",
    label: "WhatsApp messages in 30 days, members",
    help: "The same limit for sellers with a membership or a free trial of it.",
    default: 100,
    min: 0,
    max: 5000,
    kind: "number",
    unit: "messages",
    source: "Home Cook handbook, 19 Dec 2026: 100 on membership or trial, to test",
  },
  WHATSAPP_PRICE_CENTS: {
    group: "Home Cook",
    label: "What one WhatsApp message costs Eki",
    help: "Used to keep spending under the limit below. Set it to the highest marketing price on Meta's price list for the countries you send to.",
    default: 15,
    min: 1,
    max: 100,
    kind: "number",
    unit: "euro cents",
    source: "Engineering default, set on the safe side. Meta's price list decides the real one",
  },
  WHATSAPP_MOST_EUR: {
    group: "Home Cook",
    label: "Most Eki spends on WhatsApp in 30 days",
    help: "Once all sellers together reach this, WhatsApp campaigns stop until older messages are more than 30 days old. App and email still work.",
    default: 50,
    min: 0,
    max: 100000,
    kind: "number",
    unit: "euros",
    source: "Home Cook handbook, 19 Dec 2026: maximum spend in currency. 50 is the engineering default",
  },
  CAMPAIGN_GAP_DAYS: {
    group: "Home Cook",
    label: "Days between messages to the same buyer",
    help: "A buyer who got a campaign or marketing reminder from a store in this time is left out of that store's next campaign. 0 turns the gap off.",
    default: 2,
    min: 0,
    max: 30,
    kind: "number",
    unit: "days",
    source: "Home Cook handbook, 19 Dec 2026: avoid repeated messages with configurable cooldowns",
  },
  HOME_COOK: {
    group: "Home Cook",
    label: "Home Cook",
    help: "On: sellers can set up Home Cook. Paid orders still need the seller approved and their country's food rules reviewed. Off: Home Cook is hidden everywhere and nothing already saved is lost.",
    default: 0,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Home Cook handbook, 19 Dec 2026. Starts off until the whole build is accepted",
  },
  STALL_TAP_TO_PAY: {
    group: "Home Cook",
    label: "Tap a card on the cook's phone",
    help: "On: a cook at a market stall can take a contactless card on their own phone. Turn it on only after Tap to Pay is approved for Eki's Stripe account, and by Apple for iPhones. It works only for kitchens in the same country as Eki's Stripe account. Off: cooks still have payment links, cash and their own card machine.",
    default: 0,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Home Cook handbook, 19 Dec 2026, U07: only after account, device and region approval",
  },
  COOK_TOGETHER: {
    group: "Home Cook",
    label: "Two kitchens cooking together",
    help: "On: two kitchens can share one cooking day page. The buyer pays once and each kitchen is paid for the food it makes. Off: no new invites, and shared pages stop taking orders. Orders already paid stay on.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Home Cook handbook, 19 Dec 2026, GL11 and GL12. One order per kitchen is the payment split; confirm with Andy",
  },
  GIFT_CARD_AT_CHECKOUT: {
    group: "Home Cook",
    label: "Gift cards for meals",
    help: "On: buyers can buy an Eki gift card on the web and use it to pay for meals, bookings and tickets. Off: both stop. Gift cards can still be added to an Eki wallet in the app, and refunds to a gift card still work.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    source: "Home Cook handbook, 19 Dec 2026, F07: gift cards for eligible meals and bookings only",
  },
  SELLER_SUGGESTIONS: {
    group: "Growth",
    label: "Suggest stores on the shop home",
    help: "On: the shop's home shows featured stores, best sellers and new vendors. Off: it keeps search, deals, foodstuff and Community Buy only. Kitchens are never suggested: \"Your kitchens\" always shows only the ones a buyer follows.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner's decision, 24 Dec 2026: the shop stays as it was and \"Your kitchens\" is a space of its own",
  },
  SHARE_RESULTS: {
    group: "Growth",
    label: "Share results for sellers",
    help: "On: sellers see how many visits and orders each shared link brought, by place (WhatsApp, Instagram, QR code). The page keeps the place, not the person, until the browser is closed. Off: nothing is counted.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Home Cook handbook, 19 Dec 2026, section 8: link and QR analytics that show which shares bring orders",
  },
  BOOKING_TIPS: {
    group: "Growth",
    label: "Tips after a booking",
    help: "On: once a chef or party food booking is done, the buyer can add one tip from their booking page. It is a card payment and reaches the seller like any other. Off: nobody is asked.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "App screenbook C10: Add a tip",
  },
  TIP_FEE_PERCENT: {
    group: "Growth",
    label: "Eki's share of a tip",
    help: "How much of each tip Eki keeps. 0 means the seller gets all of it. Stripe's own card costs are paid by Eki. Applies to new tips only.",
    default: 0,
    min: 0,
    max: 30,
    kind: "number",
    unit: "%",
    source: "Default until Andy decides. The screenbook doesn't mention a fee",
  },
  APP_GIFT_CARDS: {
    group: "Phone app",
    label: "Gift cards in the app",
    help: "On: buyers can buy an Eki gift card in the app. Off: nobody can buy one there. Cards already bought still work and can still be added to a wallet. The web shop has its own switch, Gift cards for meals.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
  APP_COMMUNITY_BUY: {
    group: "Phone app",
    label: "Community Buy",
    help: "On: buyers can start and join group orders in the countries opened in Community Buy, Markets. Off: nobody can start or join one anywhere. Groups already running carry on, and people still see the ones they joined.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
  APP_SUBSCRIPTIONS: {
    group: "Phone app",
    label: "Foodstuff Subscriptions",
    help: "On: buyers can subscribe to a seller's regular basket. Off: no new subscriptions. Running ones keep renewing, and buyers can still pause or cancel them.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
  APP_DEALS: {
    group: "Phone app",
    label: "Hot Deals and Deals page",
    help: "On: the shop shows Hot Deals and the Deals and bundles page. Off: both are hidden. Prices don't change: end a deal in Offers, or a seller's own offer in the store, to stop the discount.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
  APP_REFER_FRIEND: {
    group: "Phone app",
    label: "Refer a friend",
    help: "On: buyers see their invite code and link. Off: both are hidden. Codes already shared still count.",
    default: 1,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
  APP_CLOSED: {
    group: "Phone app",
    label: "Close the app for maintenance",
    help: "On: everyone who opens the phone app sees that Eki is closed for a short while, and nothing else. Orders, payments and the website carry on. Use it only for real maintenance.",
    default: 0,
    min: 0,
    max: 1,
    kind: "toggle",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
  APP_OLDEST_IPHONE: {
    group: "Phone app",
    label: "Oldest iPhone build allowed",
    help: "Phones with an older build than this are asked to update from the App Store before they can go on. 0 asks nobody. Set it only once that build is live in the store, or people will be stuck.",
    default: 0,
    min: 0,
    max: 100000,
    kind: "number",
    unit: "build",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
  APP_OLDEST_ANDROID: {
    group: "Phone app",
    label: "Oldest Android build allowed",
    help: "Phones with an older build than this are asked to update from the Play Store before they can go on. 0 asks nobody. Set it only once that build is live in the store, or people will be stuck.",
    default: 0,
    min: 0,
    max: 100000,
    kind: "number",
    unit: "build",
    app: true,
    source: "Owner's decision, 24 Dec 2026: Admin turns parts of the phone app on and off without a new store version",
  },
} as const satisfies Record<string, SettingDefinition>;

export type LaunchSettingKey = keyof typeof LAUNCH_SETTINGS;

const KEYS = Object.keys(LAUNCH_SETTINGS) as LaunchSettingKey[];
const APP_KEYS = ["HOME_COOK", "SELLER_SUGGESTIONS", "APP_GIFT_CARDS", "APP_COMMUNITY_BUY", "APP_SUBSCRIPTIONS", "APP_DEALS", "APP_REFER_FRIEND", "APP_CLOSED", "APP_OLDEST_IPHONE", "APP_OLDEST_ANDROID"] as const;

function isLaunchSettingKey(key: string): key is LaunchSettingKey {
  return (KEYS as string[]).includes(key);
}

function validate(key: LaunchSettingKey, raw: unknown): number {
  const definition: SettingDefinition = LAUNCH_SETTINGS[key];
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value)) throw new AppError("value must be a whole number", 400, undefined, "INVALID_SETTING_VALUE");
  if (value < definition.min || value > definition.max) {
    throw new AppError(`value must be between ${definition.min} and ${definition.max}`, 400, undefined, "INVALID_SETTING_VALUE");
  }
  return value;
}

export const launchSettingsService = {
  /**
   * A live read, so a change applies to the next request. A failed read falls
   * back to the documented default: these settings tune flows, and being
   * unable to read one must not stop a checkout or a review.
   */
  async get(key: LaunchSettingKey): Promise<number> {
    try {
      const row = await prisma.adminPlatformSetting.findUnique({ where: { key } });
      return row?.value ?? LAUNCH_SETTINGS[key].default;
    } catch (error) {
      logger.warn("Could not read launch setting, using its default", { key, error: error instanceof Error ? error.message : String(error) });
      return LAUNCH_SETTINGS[key].default;
    }
  },

  async isOn(key: LaunchSettingKey): Promise<boolean> {
    return (await this.get(key)) === 1;
  },

  /** Several at once, in one read. */
  async read<K extends LaunchSettingKey>(keys: readonly K[]): Promise<Record<K, number>> {
    let saved = new Map<string, number>();
    try {
      const rows = await prisma.adminPlatformSetting.findMany({ where: { key: { in: [...keys] } }, select: { key: true, value: true } });
      saved = new Map(rows.map((row) => [row.key, row.value]));
    } catch (error) {
      logger.warn("Could not read launch settings, using their defaults", { error: error instanceof Error ? error.message : String(error) });
    }
    return Object.fromEntries(keys.map((key) => [key, saved.get(key) ?? LAUNCH_SETTINGS[key].default])) as Record<K, number>;
  },

  /** What the phone app shows and hides. Read by every phone when it opens and when it comes back to the front. */
  async appView() {
    const [value, localCountries] = await Promise.all([this.read(APP_KEYS), openLocalCountries()]);
    const homeCook = value.HOME_COOK === 1;
    return {
      homeCook,
      sellerSuggestions: !homeCook || value.SELLER_SUGGESTIONS === 1,
      giftCards: value.APP_GIFT_CARDS === 1,
      communityBuy: value.APP_COMMUNITY_BUY === 1,
      subscriptions: value.APP_SUBSCRIPTIONS === 1,
      deals: value.APP_DEALS === 1,
      referFriend: value.APP_REFER_FRIEND === 1,
      closed: value.APP_CLOSED === 1,
      oldestBuild: { ios: value.APP_OLDEST_IPHONE, android: value.APP_OLDEST_ANDROID },
      localCountries,
    };
  },

  async list() {
    const rows = await prisma.adminPlatformSetting.findMany({ where: { key: { in: KEYS } } });
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return KEYS.map((key) => {
      const definition: SettingDefinition = LAUNCH_SETTINGS[key];
      const row = byKey.get(key);
      return {
        key,
        group: definition.group,
        label: definition.label,
        help: definition.help,
        kind: definition.kind,
        unit: definition.unit ?? null,
        app: definition.app ?? false,
        min: definition.min,
        max: definition.max,
        source: definition.source,
        defaultValue: definition.default,
        value: row?.value ?? definition.default,
        changedFromDefault: !!row && row.value !== definition.default,
        updatedById: row?.updatedById ?? null,
        updatedAt: row?.updatedAt ?? null,
      };
    });
  },

  async set(key: string, rawValue: unknown, adminId: string, reason: string, request?: Request) {
    if (!isLaunchSettingKey(key)) throw new AppError(`Unknown setting key: ${key}`, 400, undefined, "UNKNOWN_SETTING_KEY");
    const value = validate(key, rawValue);
    const before = await prisma.adminPlatformSetting.findUnique({ where: { key } });
    const updated = await prisma.adminPlatformSetting.upsert({
      where: { key },
      update: { value, updatedById: adminId },
      create: { key, value, updatedById: adminId },
    });
    await recordAudit({
      actorId: adminId,
      action: "admin_platform_setting.updated",
      entityType: "AdminPlatformSetting",
      entityId: updated.id,
      beforeState: { key, value: before?.value ?? LAUNCH_SETTINGS[key].default },
      afterState: { key, value },
      metadata: { key },
      reason,
      request,
      failClosed: true,
    });
    return { key, value, updatedAt: updated.updatedAt };
  },

  /** What the apps need. Holds no admin detail. */
  async publicView() {
    const [ukLaunchMode, vendorTrialDays, offerReviewHours, campaignReviewHours, localCountries] = await Promise.all([
      this.isOn("UK_LAUNCH_MODE"),
      this.get("VENDOR_TRIAL_DAYS"),
      this.get("REVIEW_HOURS_SUPPLIER_OFFER"),
      this.get("REVIEW_HOURS_CAMPAIGN"),
      openLocalCountries(),
    ]);
    return { ukLaunchMode, launchMarket: "GB", vendorTrialDays, offerReviewHours, campaignReviewHours, localCountries };
  },
};
