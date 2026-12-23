import type { Order } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { tellBuyer } from "./buyer-messages";
import { kitchenChangesService } from "./kitchen-changes.service";
import { LONGEST_TRANSIT_DAYS, OFF_MAINLAND, PACKAGING, courierDates, sitsOverSunday, waitsInDepot } from "./courier-rules";
import { localDay } from "./home-cook-eligibility";
import { requireKitchen, type Kitchen } from "./home-cook-setup.service";
import { asList, clockText, oneOf, optionalText, optionalWholeNumber, requiredText, someOf, wholeNumber, type Input } from "./input";
import { addDays, dateToDay, dayToDate } from "./kitchen-calendar";
import { loadDateRules, loadSchedule } from "./kitchen-use";
import { AWAITING_HANDOVER } from "./meal-handover";
import { marketFoodRulesService } from "./market-food-rules.service";

export const PARCEL_PROBLEMS = ["LATE", "LOST", "DAMAGED", "WARM", "RETURNED"] as const;
/** Food that may no longer be safe. The buyer is told not to eat it. */
const UNSAFE = ["DAMAGED", "WARM"];
const PROBLEM_WORDS: Record<(typeof PARCEL_PROBLEMS)[number], string> = {
  LATE: "Your parcel is late", LOST: "Your parcel is lost", DAMAGED: "Your parcel was damaged", WARM: "Your food may have got too warm", RETURNED: "Your parcel was sent back",
};

const postcodeList = (value: unknown, label: string) => [...new Set(asList(value, label, 200).map((code) => requiredText(code, "Postcode", 12).toUpperCase()))];
const longDay = (day: string, locale: string) => new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(dayToDate(day));

/** What buyers can choose now, or null when this kitchen doesn't send meals. */
export async function openCourier(kitchen: Kitchen, now = new Date()) {
  if (!kitchen.place.rules.mealCourier || !kitchen.profile.methods.includes("READY_MADE")) return null;
  const courier = await prisma.kitchenCourier.findUnique({ where: { vendorId: kitchen.vendor.id } });
  if (!courier?.active) return null;
  const today = localDay(now, kitchen.profile.timeZone);
  const rules = await loadDateRules(prisma, kitchen.vendor.id, today, addDays(today, 40));
  return { courier, dates: courierDates(courier, rules, now, kitchen.profile.timeZone) };
}

async function courierOrder(userId: string, orderId: string): Promise<{ order: Order & { items: { productTitle: string; mealSnapshot: unknown }[] }; kitchen: Awaited<ReturnType<typeof requireKitchen>> }> {
  const kitchen = await requireKitchen(userId);
  const order = await prisma.order.findFirst({ where: { id: orderId, vendorId: kitchen.vendor.id, fulfilment: "COURIER" }, include: { items: { select: { productTitle: true, mealSnapshot: true } } } });
  if (!order) throw new AppError("Order not found", 404);
  return { order, kitchen };
}

export const courierService = {
  async get(userId: string) {
    const { vendor, profile } = await requireKitchen(userId);
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const [row, meals] = await Promise.all([
      prisma.kitchenCourier.findUnique({ where: { vendorId: vendor.id } }),
      prisma.meal.findMany({ where: { vendorId: vendor.id, soldBy: { has: "READY_MADE" } }, select: { productId: true, storage: true, courierGrams: true, status: true, product: { select: { title: true } } }, orderBy: { createdAt: "asc" }, take: 200 }),
    ]);
    return {
      allowed: rules.mealCourier && profile.methods.includes("READY_MADE"),
      reason: !rules.mealCourier ? "Sending cooked meals by courier isn't open in your area yet." : !profile.methods.includes("READY_MADE") ? "Only ready-made meals can be sent. Add ready-made meals to your kitchen first." : null,
      saved: row !== null,
      active: row?.active ?? false,
      carrier: row?.carrier ?? "",
      packaging: row?.packaging ?? [],
      sendDays: row?.sendDays ?? [1, 2, 3, 4],
      cutoffDays: row?.cutoffDays ?? 1,
      cutoffTime: row?.cutoffTime ?? "12:00",
      transitDays: row?.transitDays ?? 1,
      postcodes: row?.postcodes ?? [],
      notPostcodes: row ? row.notPostcodes : OFF_MAINLAND[profile.countryCode] ?? [],
      feeInCents: row?.feeInCents ?? null,
      perKgInCents: row?.perKgInCents ?? 0,
      packagingFeeInCents: row?.packagingFeeInCents ?? 0,
      minOrderInCents: row?.minOrderInCents ?? 0,
      maxGrams: row?.maxGrams ?? 5000,
      currency: vendor.currency,
      // Room-temperature food goes with the foodstuffs, not in a cold parcel.
      meals: meals.map((meal) => ({ id: meal.productId, title: meal.product.title, status: meal.status, storage: meal.storage, courierGrams: meal.courierGrams, canSend: meal.storage === "CHILLED" || meal.storage === "FROZEN" })),
    };
  },

  /** F01. The cook says which packaging and route they have tested; Eki never assumes a parcel is safe. */
  async save(userId: string, input: Input) {
    const { vendor, profile } = await requireKitchen(userId);
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    if (input.active !== true) {
      await prisma.kitchenCourier.updateMany({ where: { vendorId: vendor.id }, data: { active: false } });
      return this.get(userId);
    }
    if (!rules.mealCourier) throw new AppError("Sending cooked meals by courier isn't open in your area yet.", 409, undefined, "COURIER_NOT_ALLOWED");
    if (!profile.methods.includes("READY_MADE")) throw new AppError("Only ready-made meals can be sent. Add ready-made meals to your kitchen first.", 409, undefined, "METHOD_NOT_CHOSEN");
    if (!(await loadSchedule(prisma, vendor.id))) throw new AppError("Set up collection or delivery first", 409, undefined, "SCHEDULE_NEEDED");
    if (input.safe !== true) throw new AppError("Tick that you've tested this packaging for the whole journey", 400, undefined, "SAFETY_NEEDED");
    const packaging = someOf(input.packaging, "packaging", PACKAGING);
    if (packaging.length === 0) throw new AppError("Choose how you keep the food cold", 400);
    const transitDays = wholeNumber(input.transitDays, "Days on the way", 1, LONGEST_TRANSIT_DAYS);
    const sendDays = [...new Set(asList(input.sendDays, "Sending days", 7).map((entry) => wholeNumber(entry, "Day", 0, 6)))].sort();
    if (sendDays.length === 0) throw new AppError("Choose the days you send parcels", 400);
    if (sendDays.every((day) => sitsOverSunday(day, transitDays))) throw new AppError("On those days food would sit in a depot over Sunday. Choose earlier days.", 400);
    const cutoffTime = clockText(input.cutoffTime, "Order-by time");
    const weights = asList(input.meals, "Meals", 200).map((entry) => {
      const meal = (entry ?? {}) as Input;
      return { productId: requiredText(meal.id, "Meal", 60), courierGrams: optionalWholeNumber(meal.courierGrams, "Packed weight", 10, 30_000) };
    });
    if (!weights.some((meal) => meal.courierGrams !== null)) throw new AppError("Choose at least one meal you send, with its packed weight", 400);
    const own = await prisma.meal.findMany({ where: { vendorId: vendor.id, productId: { in: weights.map((meal) => meal.productId) } }, select: { productId: true, soldBy: true, storage: true, product: { select: { title: true } } } });
    for (const meal of weights) {
      const row = own.find((entry) => entry.productId === meal.productId);
      if (!row) throw new AppError("Meal not found", 404);
      if (meal.courierGrams !== null && (!row.soldBy.includes("READY_MADE") || (row.storage !== "CHILLED" && row.storage !== "FROZEN"))) throw new AppError(`${row.product.title} has to be a chilled or frozen ready-made meal to go by courier.`, 400);
    }
    const data = {
      active: true,
      carrier: requiredText(input.carrier, "Courier name", 60),
      packaging, safeCheckedAt: new Date(), sendDays, transitDays, cutoffTime,
      cutoffDays: wholeNumber(input.cutoffDays, "Order-by day", 0, 7),
      postcodes: postcodeList(input.postcodes, "Postcodes you send to"),
      notPostcodes: postcodeList(input.notPostcodes, "Postcodes you don't send to"),
      feeInCents: wholeNumber(input.feeInCents, "Delivery price", 0, 10_000_000),
      perKgInCents: optionalWholeNumber(input.perKgInCents, "Price per extra kg", 0, 10_000_000) ?? 0,
      packagingFeeInCents: optionalWholeNumber(input.packagingFeeInCents, "Packaging fee", 0, 10_000_000) ?? 0,
      minOrderInCents: optionalWholeNumber(input.minOrderInCents, "Smallest order", 0, 100_000_000) ?? 0,
      maxGrams: wholeNumber(input.maxGrams, "Heaviest parcel", 100, 30_000),
    };
    await prisma.$transaction([
      prisma.kitchenCourier.upsert({ where: { vendorId: vendor.id }, create: { vendorId: vendor.id, ...data }, update: data }),
      ...weights.map((meal) => prisma.meal.updateMany({ where: { productId: meal.productId, vendorId: vendor.id }, data: { courierGrams: meal.courierGrams } })),
    ]);
    return this.get(userId);
  },

  /** "I've sent it." Also used for the replacement after a parcel went wrong. */
  async send(userId: string, orderId: string, input: Input) {
    const { order, kitchen: { vendor, profile } } = await courierOrder(userId, orderId);
    if (order.status === "PENDING") throw new AppError("This order hasn't been paid yet.", 409, undefined, "PAYMENT_NOT_CONFIRMED");
    if (!AWAITING_HANDOVER.includes(order.status)) throw new AppError("This order is no longer on.", 409, undefined, "ORDER_ENDED");
    if (input.packedCold !== true) throw new AppError("Tick that the food was cold when you packed it", 400, undefined, "SAFETY_NEEDED");
    const packedTemp = input.packedTemp === undefined || input.packedTemp === null ? null : input.packedTemp;
    if (packedTemp !== null && (typeof packedTemp !== "number" || !Number.isFinite(packedTemp) || packedTemp < -40 || packedTemp > 60)) throw new AppError("Check the temperature", 400);
    const { rules } = await marketFoodRulesService.resolve(profile.countryCode, profile.regionCode);
    const courier = await prisma.kitchenCourier.findUnique({ where: { vendorId: vendor.id }, select: { transitDays: true } });
    const today = localDay(new Date(), profile.timeZone);
    if (order.fulfilOn && today < dateToDay(order.fulfilOn)) throw new AppError(`This parcel goes on ${longDay(dateToDay(order.fulfilOn), rules.dateLocale)}, so it doesn't arrive before the buyer is home.`, 409, undefined, "TOO_EARLY");
    const arriveOn = addDays(today, courier?.transitDays ?? 1);
    if (waitsInDepot(today, courier?.transitDays ?? 1)) throw new AppError("Sent today, the food would sit in a depot over a Sunday or holiday. Send it on your next sending day, or refund the buyer.", 409, undefined, "DEPOT_WEEKEND");
    const stale = order.items.find((item) => { const useBy = (item.mealSnapshot as { useBy?: string | null } | null)?.useBy; return Boolean(useBy && useBy < arriveOn); });
    // A replacement is packed fresh, so the first parcel's date doesn't hold it back.
    const latest = await prisma.mealParcel.findFirst({ where: { orderId: order.id }, orderBy: { sentAt: "desc" } });
    if (stale && !latest) throw new AppError(`${stale.productTitle} would arrive after its use-by date. Refund the buyer instead.`, 409, undefined, "PAST_USE_BY");
    const carrier = requiredText(input.carrier, "Courier name", 60);
    const tracking = optionalText(input.tracking, "Tracking number", 60);
    if (tracking && !/^[A-Za-z0-9 -]+$/.test(tracking)) throw new AppError("Check the tracking number. It has only letters and numbers.", 400);

    const sent = await prisma.$transaction(async (tx) => {
      // The first parcel moves the order on; a replacement needs the last one closed as "send again".
      const moved = latest
        ? await tx.mealParcel.updateMany({ where: { id: latest.id, outcome: "SEND_AGAIN" }, data: { outcome: "REPLACED" } })
        : await tx.order.updateMany({ where: { id: order.id, status: { in: ["PAID", "CONFIRMED", "PROCESSING"] } }, data: { status: "DISPATCHED", ...(order.vendorConfirmedAt ? {} : { vendorConfirmedAt: new Date() }) } });
      if (moved.count === 0) return false;
      await tx.order.update({ where: { id: order.id }, data: { arriveOn: dayToDate(arriveOn) } });
      await tx.mealParcel.create({ data: { orderId: order.id, vendorId: vendor.id, carrier, tracking, packedCold: true, packedTemp, arriveOn: dayToDate(arriveOn) } });
      return true;
    });
    if (!sent) throw new AppError("This parcel is already marked as sent.", 409, undefined, "ALREADY_SENT");
    await tellBuyer(order.id, {
      title: latest ? "Your new parcel is on its way" : "Your food is on its way", status: "DISPATCHED",
      body: `${carrier} is bringing it. It should arrive on ${longDay(arriveOn, rules.dateLocale)}.${tracking ? `\nTracking number: ${tracking}` : ""}\n\nPut it in the fridge or freezer as soon as it comes. If it's warm or damaged, don't eat it. Tell us from your order page.`,
      button: "See my order",
    });
    return { sent: true, arriveOn };
  },

  /** A parcel that is late, lost or no longer safe. The cook chooses what happens; the money stays held until it is settled. */
  async problem(userId: string, orderId: string, input: Input) {
    const { order } = await courierOrder(userId, orderId);
    if (order.status !== "DISPATCHED") throw new AppError("This parcel isn't on its way.", 409, undefined, "ORDER_ENDED");
    const problem = oneOf(input.problem, "problem", PARCEL_PROBLEMS);
    const next = oneOf(input.next, "next step", ["WAIT", "SEND_AGAIN", "REFUND"] as const);
    if (next === "WAIT" && problem !== "LATE") throw new AppError("Send it again or refund the buyer.", 400);
    const latest = await prisma.mealParcel.findFirst({ where: { orderId: order.id }, orderBy: { sentAt: "desc" } });
    if (!latest) throw new AppError("This parcel isn't on its way.", 409, undefined, "ORDER_ENDED");
    const marked = await prisma.mealParcel.updateMany({ where: { id: latest.id, OR: [{ outcome: null }, { outcome: "WAIT" }, ...(next === "REFUND" ? [{ outcome: "SEND_AGAIN" }] : [])] }, data: { problem, problemNote: optionalText(input.note, "What happened", 300), problemAt: new Date(), outcome: next } });
    if (marked.count === 0) throw new AppError("You already told us about this parcel.", 409, undefined, "ALREADY_SENT");
    const warning = UNSAFE.includes(problem) ? "Please don't eat this food if it reaches you." : "";
    if (next === "REFUND") {
      await kitchenChangesService.refundParcel(userId, order, `${PROBLEM_WORDS[problem]}. ${warning}`.trim());
      return { next };
    }
    await tellBuyer(order.id, {
      title: PROBLEM_WORDS[problem],
      body: `${warning ? `${warning}\n\n` : ""}${next === "WAIT" ? "The kitchen is checking with the courier and will keep you posted." : "The kitchen is sending you a new parcel. You don't pay anything more."}`,
      button: "See my order",
    });
    return { next };
  },
};
