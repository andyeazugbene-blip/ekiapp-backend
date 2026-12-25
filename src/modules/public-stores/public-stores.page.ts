import { pageFailure } from "./page-failure";
import type { Request, Response } from "express";

import { APP_STORE_URL, PLAY_STORE_URL } from "./app-links";
import { prisma } from "../../lib/prisma";
import { bookingPath } from "../home-cook/bookings.service";
import { experiencesService } from "../home-cook/experiences.service";
import { homeCookPageData, moreEvents, renderServicesSection, renderTicketPage, type StoreServices } from "./booking-pages";
import type { PublicMenu } from "../home-cook/meal-basket.service";
import { renderMealBody } from "./meal-page";
import { kitForDish, type DishKit } from "../home-cook/kits.service";
import { partLine } from "../products/kit-contents";
import { renderFillThePot } from "./share-cards";
import { renderSameKitchen } from "./same-kitchen";
import { MENU_STYLES, mealPath, renderMealBasketScript, renderMenuSection, renderStalls, renderTogether, renderSectionTabs, type MenuMeal } from "./menu-widgets";
import { readOrderTrackToken } from "./order-track-link";
import type { PublicTogether } from "../home-cook/cook-together.service";
import type { PublicStall } from "../home-cook/stalls.service";
import type { OpenDateChange } from "../home-cook/kitchen-changes.service";
import { ORDER_ACTION_STYLES, renderOrderActions } from "./order-actions";
import { APP_INVITE_STYLES, renderConfirmationInvite, renderTrackInvite } from "./app-invite";
import { giftCardBox } from "./gift-card-box";
import { GIFT_JS, payerGiftSection, renderGiftFields } from "./gift-page";
import { mealLock, type MealLock } from "./group-pages";
import { renderReviewSection } from "./review-widget";
import { APP_PASS_JS, loadWebStoreFeatures, renderMadeWithEki, renderAppBar, renderFollow, renderNewBuyerBanner, renderNewBuyerCard, renderSellerPermission, WIDGET_STYLES, type WebStoreFeatures } from "./page-widgets";
import { renderAsk, renderOrderHelp, renderStoreActions } from "./ask-seller";
import { canOrderAgain } from "./order-again";
import { renderReviewList } from "./review-list";
import { countrySpellings, deliveryRegion } from "../../shared/delivery-eligibility";
import { NO_INDEX, productHead, publicOrigin, scriptJson, storeHead } from "./public-seo";
import { publicStoresService, type PlacedOrder } from "./public-stores.service";
import type { PublicProduct, PublicStore, PublicStoreTrackedOrder } from "./public-stores.types";
import { getExchangeRates } from "../../shared/exchange-rates";
import { photoSrc, SMALL_PHOTO_JS, USE_ORIGINAL, type PhotoSize } from "./small-photo";

const PAGE_PRODUCTS_LIMIT = 48;
const MENU_CACHE = "public, max-age=0, s-maxage=20";
/** While a cooking day is in its early access window, followers and everyone else see different pages: never share one. */
const inEarlyWindow = (menu: { earlyAccess: unknown; cookingDays: { earlyUntil: Date | null }[] } | null) =>
  Boolean(menu && (menu.earlyAccess || menu.cookingDays.some((day) => day.earlyUntil)));

function escape(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatPrice(priceInCents: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(priceInCents / 100);
  } catch {
    return `${(priceInCents / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

export function formatMoney(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency.toUpperCase()}`;
  }
}

function formatWeight(weightGrams: number | null | undefined): string {
  if (!weightGrams || weightGrams <= 0) return "500g pack";
  if (weightGrams >= 1000 && weightGrams % 1000 === 0) return `${weightGrams / 1000}kg`;
  if (weightGrams >= 1000) return `${(weightGrams / 1000).toFixed(1)}kg`;
  return `${weightGrams}g`;
}

function productCode(title: string): string {
  const code = title
    .split(/\s+/)
    .map((part) => part.trim().charAt(0))
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return code || "EK";
}

/** Photos in view at first load at once; the rest wait until the buyer scrolls near them. */
function productImage(product: PublicProduct, size: PhotoSize = "list", first = false): string {
  const image = product.images[0];
  if (image) {
    return `<img ${photoSrc(image, size)} alt="${escape(product.title)}" decoding="async" ${first ? 'fetchpriority="high"' : 'loading="lazy"'} />`;
  }
  return `<div class="placeholder-pill">${escape(productCode(product.title))}</div>`;
}

function statusSteps({ status, handover }: PublicStoreTrackedOrder) {
  const steps = handover ? [
    { key: "placed", label: "Order placed", helper: "The kitchen has your order" },
    { key: "accepted", label: "Kitchen confirmed", helper: `Planned for ${handover.when}` },
    { key: "preparing", label: "Cooking", helper: "Your food is being made" },
    { key: "dispatched", label: handover.kind === "COLLECTION" ? "Ready for you" : "On its way", helper: handover.parcel ? [handover.parcel.carrier, handover.parcel.tracking ? `tracking ${handover.parcel.tracking}` : null].filter(Boolean).join(", ") : handover.when },
    { key: "delivered", label: handover.kind === "COLLECTION" ? "Collected" : "Delivered", helper: "Enjoy your meal" },
  ] : [
    { key: "placed", label: "Order placed", helper: "Order received" },
    { key: "accepted", label: "Vendor confirmed", helper: "Order approved" },
    { key: "preparing", label: "Preparing your order", helper: "In progress..." },
    { key: "dispatched", label: "Dispatched", helper: "On its way" },
    { key: "delivered", label: "Delivered", helper: "Your order has arrived" },
  ];

  const order = ["placed", "accepted", "preparing", "dispatched", "delivered"];
  const activeIndex = Math.max(order.indexOf(status), 0);

  return steps.map((step, index) => ({
    ...step,
    // The last step is finished as soon as it is reached.
    complete: index < activeIndex || (index === activeIndex && status === "delivered"),
    active: index === activeIndex,
  }));
}

export function baseStyles(title: string, description: string, extraHead = ""): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#134f3b" />
  <title>${escape(title)}</title>
  <meta name="description" content="${escape(description)}" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" />
  <script>/* A photo that can't load leaves its soft background, not a broken icon. */addEventListener('error',function(e){var t=e.target;if(t&&t.tagName==='IMG')t.style.visibility='hidden'},true)</script>
  ${extraHead}
  <style>
    *,*::before,*::after{box-sizing:border-box}
    html,body{margin:0;padding:0}
    body{
      font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
      background:#f6faf6;
      color:#111827;
      line-height:1.45;
      overflow-wrap:break-word;
      -webkit-font-smoothing:antialiased;
    }
    a{text-decoration:none;color:inherit}
    button,input{font:inherit}
    button{cursor:pointer}
    .shell{min-height:100vh;background:#fff}
    .topbar{
      background:#134f3b;
      color:#fff;
      min-height:28px;
      border-bottom:1px solid rgba(255,255,255,.12);
    }
    .topbar-inner{
      max-width:1200px;
      margin:0 auto;
      padding:4px 10px;
      display:flex;
      align-items:center;
      justify-content:space-between;
      gap:12px;
    }
    .brand{
      display:inline-flex;
      align-items:center;
      min-width:44px;
      height:20px;
      padding:0 10px;
      border-radius:4px;
      background:rgba(255,255,255,.12);
      font-weight:800;
      font-size:12px;
      letter-spacing:-0.02em;
    }
    .mini-copy{
      flex:1;
      text-align:center;
      font-size:8px;
      color:rgba(255,255,255,.85);
      font-weight:600;
    }
    .top-btn{
      display:inline-flex;
      align-items:center;
      justify-content:center;
      min-width:96px;
      min-height:24px;
      padding:0 12px;
      border-radius:6px;
      border:1px solid rgba(255,255,255,.45);
      background:rgba(255,255,255,.08);
      color:#fff;
      font-size:11px;
      font-weight:600;
    }
    .container{max-width:1200px;margin:0 auto;padding:0 10px}
    .store-band{padding:12px 0 10px}
    .store-card{
      display:flex;
      gap:14px;
      align-items:flex-start;
      padding:12px 14px;
      border:1px solid #dbe7dd;
      border-radius:10px;
      background:#fff;
    }
    .avatar{
      width:40px;height:40px;border-radius:8px;background:#134f3b;color:#fff;
      display:flex;align-items:center;justify-content:center;font-weight:800;font-size:12px;overflow:hidden;flex-shrink:0;
    }
    .avatar img{width:100%;height:100%;object-fit:cover}
    .store-meta h1{margin:0;font-size:21px;line-height:1.1;font-weight:800}
    .badge{
      display:inline-flex;align-items:center;gap:4px;
      padding:2px 7px;border-radius:999px;background:#e4f2e8;color:#16513b;font-size:10px;font-weight:700;
      margin-left:8px;vertical-align:middle;
    }
    .store-meta .sub{
      margin:4px 0 0;color:#6b7280;font-size:11px;
    }
    .store-meta .copy{
      margin:4px 0 0;color:#6b7280;font-size:11px;max-width:780px;
    }
    .trust-strip{
      margin:10px 0 0;
      border:1px solid #d5ead7;
      border-radius:4px;
      padding:6px 10px;
      color:#2d6a4f;
      font-size:10px;
      display:flex;
      justify-content:center;
      gap:28px;
      flex-wrap:wrap;
      background:#f4fbf5;
    }
    .section-head{
      display:flex;justify-content:space-between;align-items:center;
      margin:10px 0 8px;
    }
    .store-search{
      width:100%;
      min-height:40px;
      border:1px solid #dbe7dd;
      border-radius:8px;
      padding:0 14px;
      background:#fff;
      color:#111827;
      font-size:13px;
      outline:none;
      margin:4px 0 10px;
    }
    .store-search:focus{
      border-color:#134f3b;
      box-shadow:0 0 0 3px rgba(19,79,59,.08);
    }
    .section-head h2{margin:0;font-size:13px;font-weight:800}
    .muted{color:#6b7280;font-size:10px}
    .products{
      display:grid;
      grid-template-columns:repeat(4,minmax(0,1fr));
      gap:10px;
      list-style:none;
      padding:0;
      margin:0;
    }
    .product-card{
      border:1px solid #dbe7dd;
      border-radius:0;
      overflow:hidden;
      background:#fff;
    }
    .product-top{
      display:block;
      position:relative;
      min-height:118px;
      padding:14px;
      background:#eef8ee;
      border:0;
      width:100%;
      text-align:left;
    }
    .product-top img{
      width:100%;
      height:180px;
      object-fit:cover;
      border-radius:12px;
      display:block;
    }
    .placeholder-pill{
      margin:28px auto 0;
      width:max-content;
      min-width:48px;
      padding:7px 12px;
      border-radius:8px;
      background:#d6ecd9;
      color:#2d6a4f;
      font-size:12px;
      font-weight:800;
      letter-spacing:.04em;
      text-align:center;
    }
    .stock-pill{
      position:absolute;
      top:8px;
      right:8px;
      padding:3px 8px;
      border-radius:999px;
      background:#2b7a4b;
      color:#fff;
      font-size:8px;
      font-weight:700;
    }
    .stock-pill.is-sold{background:#64748b}
    .product-body{padding:8px 8px 10px}
    .product-title{
      margin:0 0 2px;
      font-size:11px;
      font-weight:700;
      line-height:1.3;
    }
    .product-meta{
      margin:0;
      font-size:9px;
      color:#6b7280;
    }
    .product-row{
      margin-top:8px;
      display:flex;
      align-items:center;
      justify-content:space-between;
      gap:10px;
    }
    .product-price{
      margin:0;
      font-size:12px;
      font-weight:800;
      color:#111827;
    }
    .icon-add{
      width:20px;height:20px;border-radius:4px;border:0;
      background:#134f3b;color:#fff;font-weight:800;font-size:14px;
      display:inline-flex;align-items:center;justify-content:center;
      transition:transform .18s ease, background .18s ease, box-shadow .18s ease;
    }
    .icon-add.is-added{
      transform:scale(1.18);
      background:#0b7a56;
      box-shadow:0 0 0 6px rgba(11,122,86,.14);
    }
    .sticky-cart{
      position:sticky;
      bottom:0;
      background:#fff;
      border-top:1px solid #dbe7dd;
      margin-top:18px;
    }
    .sticky-cart-inner{
      max-width:1200px;
      margin:0 auto;
      padding:12px 10px;
      display:flex;
      justify-content:space-between;
      align-items:flex-end;
      gap:12px;
    }
    .sticky-copy small{display:block;color:#6b7280;font-size:9px}
    .sticky-copy strong{display:block;font-size:18px;line-height:1.1}
    .cart-btn{
      display:inline-flex;align-items:center;justify-content:center;
      min-width:108px;min-height:32px;padding:0 16px;border:0;border-radius:999px;
      background:#134f3b;color:#fff;font-size:11px;font-weight:700;
      transition:transform .18s ease, box-shadow .18s ease;
    }
    .cart-btn.is-pulsing{
      transform:translateY(-1px) scale(1.02);
      box-shadow:0 10px 22px rgba(19,79,59,.22);
    }
    @keyframes cartBump{
      0%{transform:translateY(0) scale(1)}
      45%{transform:translateY(-2px) scale(1.03)}
      100%{transform:translateY(0) scale(1)}
    }
    .sticky-cart.is-pulsing{animation:cartBump .36s ease}
    .page-wrap{max-width:1200px;margin:0 auto;padding:0 10px}
    .split{
      display:grid;
      grid-template-columns:minmax(0,58%) minmax(340px,42%);
      min-height:calc(100vh - 28px);
      background:#fff;
    }
    .panel-media{
      background:#eef8ee;
      padding:16px;
      border-right:1px solid #dbe7dd;
      position:relative;
    }
    .back-link{
      width:24px;height:24px;border-radius:999px;border:0;background:#fff;color:#134f3b;
      display:inline-flex;align-items:center;justify-content:center;font-size:16px;font-weight:800;
      box-shadow:0 1px 4px rgba(0,0,0,.08);
    }
    .hero-image{
      height:100%;
      min-height:420px;
      display:flex;
      align-items:center;
      justify-content:center;
      padding:30px;
    }
    .hero-image img{max-width:100%;max-height:420px;border-radius:18px;object-fit:cover}
    .panel-copy{
      padding:18px 22px 22px;
    }
    .inline-badges{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    .pill{
      display:inline-flex;align-items:center;gap:6px;
      padding:4px 9px;border-radius:999px;background:#e4f2e8;color:#16513b;
      font-size:9px;font-weight:700;
    }
    .crumb{font-size:10px;color:#6b7280}
    .panel-copy h1{margin:8px 0 4px;font-size:21px;line-height:1.15;font-weight:800}
    .lead-row{display:flex;gap:16px;flex-wrap:wrap;color:#6b7280;font-size:10px}
    .desc{
      margin:16px 0 0;
      padding:14px;
      border-radius:4px;
      background:#f7faf7;
      color:#46505a;
      font-size:11px;
    }
    .qty-row{margin-top:16px}
    .qty-row label{display:block;font-size:10px;font-weight:600;margin-bottom:6px}
    .qty-control{
      display:inline-flex;align-items:center;gap:8px;border:1px solid #dbe7dd;border-radius:8px;padding:4px 6px;background:#fff;
    }
    .qty-control button{
      width:24px;height:24px;border:0;background:#f3f5f4;border-radius:6px;color:#134f3b;font-size:14px;font-weight:700;
    }
    .qty-control span{min-width:16px;text-align:center;font-size:12px;font-weight:700}
    .secure-strip{
      margin-top:12px;
      border:1px solid #cfe7d6;
      background:#f4fbf5;
      color:#2d6a4f;
      font-size:10px;
      border-radius:4px;
      padding:6px 10px;
      display:flex;justify-content:center;gap:18px;flex-wrap:wrap;
    }
    .primary-action{
      width:100%;
      min-height:40px;
      margin-top:10px;
      border:0;border-radius:6px;
      background:#134f3b;color:#fff;
      font-size:13px;font-weight:700;
    }
    .page-card{
      max-width:1140px;
      margin:22px auto;
      padding:0 10px;
    }
    .checkout-grid{
      display:grid;
      grid-template-columns:minmax(0,1fr) 320px;
      gap:20px;
      align-items:start;
    }
    .checkout-title{margin:0;font-size:18px;font-weight:800}
    .checkout-sub{margin:4px 0 16px;color:#6b7280;font-size:11px}
    .form-card{
      border:1px solid #e3ece5;
      border-radius:10px;
      background:#fff;
      padding:14px;
      margin-bottom:12px;
    }
    .section-label{
      font-size:9px;
      font-weight:800;
      letter-spacing:.08em;
      color:#6b7280;
      margin:0 0 10px;
      text-transform:uppercase;
    }
    .grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
    .field{display:flex;flex-direction:column;gap:5px}
    .field .delivery-problem{color:#b42318;font-size:14px;line-height:1.4}
    .field .delivery-problem:empty{display:none}
    .field input,.field select{
      width:100%;
      min-height:38px;
      border:1px solid #e3ece5;
      border-radius:6px;
      padding:0 12px;
      background:#fff;
    }
    .field-full{grid-column:1/-1}
    .payment-box{
      display:flex;align-items:center;gap:8px;
      min-height:40px;border:1px solid #c8dbce;border-radius:6px;padding:0 12px;margin-bottom:12px;
    }
    .summary{
      border:1px solid #e3ece5;border-radius:10px;background:#fff;padding:14px;position:sticky;top:44px;
    }
    .summary h3{margin:0 0 10px;font-size:12px;font-weight:800}
    .summary-line,.summary-total{
      display:flex;justify-content:space-between;gap:12px;font-size:11px;
    }
    .summary-line{margin:8px 0;color:#4b5563}
    .summary-total{
      margin-top:10px;padding-top:10px;border-top:1px solid #ecf1ed;
      font-size:18px;font-weight:800;color:#111827;
    }
    .summary-item{
      display:flex;justify-content:space-between;gap:10px;margin:8px 0;font-size:11px;
    }
    .summary-item-name{display:flex;gap:8px}
    .mini-code{
      width:18px;height:18px;border-radius:6px;background:#e4f2e8;color:#16513b;
      display:inline-flex;align-items:center;justify-content:center;font-size:8px;font-weight:800;flex-shrink:0;
    }
    .summary-pay{
      width:100%;min-height:38px;margin-top:14px;border:0;border-radius:8px;background:#134f3b;color:#fff;font-weight:700;
    }
    .foot-note{margin-top:8px;color:#6b7280;font-size:10px;text-align:center}
    .flash{
      margin-bottom:12px;padding:10px 12px;border-radius:8px;border:1px solid #f0d8b0;background:#fff9ef;color:#8a5a11;font-size:11px;
    }
    .confirm-shell{max-width:680px;margin:26px auto 0;padding:0 10px;text-align:center}
    .confirm-badge{
      display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;border-radius:999px;border:2px solid #9ad0ac;color:#134f3b;font-size:26px;font-weight:800;
    }
    .confirm-shell h1{margin:14px 0 6px;font-size:18px;font-weight:800}
    .confirm-sub{margin:0;color:#6b7280;font-size:11px}
    .order-chip{
      display:inline-flex;align-items:center;justify-content:center;margin-top:10px;padding:4px 10px;border-radius:999px;background:#edf7ef;color:#2d6a4f;font-size:10px;font-weight:700;
    }
    .confirm-card{
      margin:18px auto 0;max-width:400px;border-radius:16px;background:#134f3b;color:#fff;padding:14px;text-align:left;
    }
    .confirm-card h2{margin:6px 0;font-size:18px}
    .confirm-list{list-style:none;padding:0;margin:10px 0 0}
    .confirm-list li{display:flex;gap:8px;align-items:flex-start;font-size:11px;margin-top:8px}
    .confirm-list li::before{content:"✓";font-weight:700}
    .white-btn{
      width:100%;min-height:38px;margin-top:16px;border:0;border-radius:10px;background:#fff;color:#134f3b;font-weight:700;
    }
    .ghost-link{
      display:inline-flex;align-items:center;justify-content:center;min-width:200px;min-height:34px;margin-top:14px;border:1px solid #e3ece5;border-radius:999px;background:#fff;color:#6b7280;font-size:11px;font-weight:600;
    }
    .track-shell{max-width:1200px;margin:0 auto;padding:20px 10px 30px}
    .track-shell h1{margin:0;text-align:center;font-size:20px;font-weight:800}
    .track-chip{display:block;width:max-content;margin:10px auto 18px;padding:4px 10px;border-radius:999px;background:#edf7ef;color:#2d6a4f;font-size:10px;font-weight:700}
    .track-grid{
      display:grid;
      grid-template-columns:minmax(0,1fr) 240px;
      gap:16px;
      align-items:start;
    }
    .track-card,.side-card{
      border:1px solid #e3ece5;border-radius:10px;background:#fff;padding:16px;
    }
    .track-card h2,.side-card h2{margin:0 0 10px;font-size:12px;font-weight:800}
    .timeline{display:flex;flex-direction:column;gap:14px;margin-top:10px}
    .step{display:grid;grid-template-columns:20px 1fr;gap:10px;align-items:start}
    .step-dot{
      width:20px;height:20px;border-radius:999px;border:2px solid #d9e5dd;background:#fff;
      display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#134f3b;
    }
    .step.complete .step-dot{background:#2d6a4f;border-color:#2d6a4f;color:#fff}
    .step.active .step-dot{border-color:#2d6a4f}
    .step h3{margin:0;font-size:12px;font-weight:700}
    .step p{margin:2px 0 0;font-size:10px;color:#6b7280}
    .bottom-banner{
      margin-top:16px;padding:14px;border-radius:10px;background:#134f3b;color:#fff;display:flex;justify-content:space-between;align-items:center;gap:12px;
    }
    .bottom-banner p{margin:0;font-size:11px;color:rgba(255,255,255,.84)}
    .bottom-banner .open-app{
      min-width:110px;min-height:34px;border:0;border-radius:8px;background:#fff;color:#134f3b;font-weight:700;
    }
    .download-row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
    .download-btn{
      display:inline-flex;flex-direction:column;justify-content:center;
      min-width:116px;min-height:46px;padding:8px 14px;border-radius:8px;background:#2b7a4b;color:#fff;font-size:10px;font-weight:500;
    }
    .download-btn.is-light{background:#fff;color:#111827}
    .download-btn strong{font-size:18px;line-height:1.05}
    .hero{
      background:#134f3b;color:#fff;
    }
    .hero-inner{
      max-width:1200px;margin:0 auto;padding:48px 10px 30px;
      display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:26px;align-items:center;
    }
    .hero h1{margin:0 0 12px;font-size:34px;line-height:1.1;font-weight:800;max-width:520px}
    .hero p{margin:0 0 20px;color:rgba(255,255,255,.84);max-width:560px}
    .device{
      height:232px;border-radius:14px;background:#2b7a4b;display:flex;align-items:center;justify-content:center;
      box-shadow:inset 0 0 0 1px rgba(255,255,255,.1);
      font-size:28px;
    }
    .why{
      padding:18px 10px 0;max-width:1200px;margin:0 auto;text-align:center;
    }
    .why h2{margin:0 0 16px;font-size:20px;font-weight:800}
    .why-grid{
      display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;
    }
    .why-card{
      text-align:left;border:1px solid #dbe7dd;border-radius:12px;background:#eef8ee;padding:18px;
    }
    .why-card h3{margin:14px 0 8px;font-size:13px;font-weight:700}
    .why-card p{margin:0;color:#6b7280;font-size:11px}
    .find-strip{
      margin-top:24px;padding:14px 0 20px;background:#eef8ee;border-top:1px solid #dde8df;
    }
    .find-strip-inner{
      max-width:1200px;margin:0 auto;padding:0 10px;display:flex;justify-content:center;align-items:center;gap:18px;flex-wrap:wrap;
    }
    .find-link{
      min-width:180px;min-height:38px;border-radius:8px;border:1px solid #134f3b;background:#fff;color:#134f3b;font-weight:700;display:inline-flex;align-items:center;justify-content:center;
    }
    .empty-state{
      border:1px solid #dbe7dd;border-radius:12px;background:#fff;padding:30px;text-align:center;color:#6b7280;
    }
    @media (max-width: 980px){
      .products,.why-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
      .split,.checkout-grid,.track-grid,.hero-inner{grid-template-columns:1fr}
      .summary{position:static}
      .device{height:180px}
    }
    @media (max-width: 640px){
      body{background:#f5f6f5}
      .shell{background:#f5f6f5}
      .topbar{min-height:28px;background:#fff;color:#0b1720;border-bottom:1px solid #e8ece9}
      .topbar-inner{
        flex-direction:row;
        align-items:center;
        padding:3px 6px;
        gap:8px;
      }
      .brand{
        min-width:36px;
        height:22px;
        border-radius:5px;
        background:#134f3b;
        color:#fff;
        justify-content:center;
        padding:0 8px;
        font-size:10px;
      }
      .mini-copy{
        display:block;
        flex:1;
        text-align:left;
        color:#111827;
        font-size:10px;
        font-weight:800;
        overflow:hidden;
        white-space:nowrap;
        text-overflow:ellipsis;
      }
      .top-btn{
        width:auto;
        min-width:30px;
        min-height:24px;
        border:0;
        border-radius:999px;
        background:#e7f5ea;
        color:#134f3b;
        padding:0 9px;
        font-size:10px;
      }
      .header-row,.bottom-banner,.find-strip-inner{flex-direction:column;align-items:stretch}
      .mini-copy{text-align:left}
      .products{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
      .why-grid,.grid-2{grid-template-columns:1fr}
      .container{padding:0 8px}
      .store-band{padding:0;background:#134f3b;color:#fff}
      .store-card{
        flex-direction:row;
        align-items:center;
        gap:10px;
        border-radius:0;
        border:0;
        background:#134f3b;
        color:#fff;
        padding:14px 6px 16px;
      }
      .avatar{width:48px;height:48px;border-radius:999px;background:#2b7a4b;color:#fff}
      .store-meta h1{font-size:14px;color:#fff}
      .badge{
        display:block;
        width:max-content;
        margin:6px 0 0;
        background:#2b7a4b;
        color:#fff;
        border-radius:5px;
        font-size:8px;
      }
      .store-meta .sub,.store-meta .copy{color:rgba(255,255,255,.82);font-size:10px}
      .store-meta .copy{display:none}
      .trust-strip{
        margin:0 -8px;
        border-radius:0;
        border-left:0;
        border-right:0;
        background:#f2fbf4;
        font-size:9px;
        gap:10px;
      }
      .store-search{min-height:38px;border-radius:5px;margin:10px 0 8px;font-size:12px}
      .section-head{margin:8px 0}
      .section-head h2{font-size:11px}
      .product-top{min-height:118px;padding:8px}
      .product-body{padding:7px}
      .product-title{font-size:11px}
      .product-row{display:block}
      .icon-add{
        width:100%;
        height:31px;
        margin-top:8px;
        border-radius:5px;
        font-size:0;
      }
      .icon-add::after{content:"Add to cart";font-size:10px;font-weight:700}
      .icon-add.is-added::after{content:"Added"}
      .sticky-cart{background:#134f3b;color:#fff}
      .sticky-copy{display:none}
      .sticky-cart-inner{padding:8px;display:block}
      .cart-btn{width:100%;border-radius:6px;background:#134f3b;color:#fff;min-height:42px}
      .hero h1{font-size:28px}
      .store-meta h1,.panel-copy h1{font-size:24px}
      .cart-btn,.find-link,.download-btn{width:100%}
      .split{display:block;min-height:0;background:#fff}
      .page-wrap{padding:0;max-width:none}
      .panel-media{padding:0;border:0;background:#e5f6e8}
      .panel-media .back-link{position:absolute;top:8px;left:8px;z-index:2}
      .hero-image{height:380px;min-height:380px;padding:0}
      .hero-image img{width:100%;height:100%;max-height:none;border-radius:0;object-fit:cover}
      .hero-image .placeholder-pill{margin:auto}
      .panel-copy{padding:10px 8px 14px;background:#fff}
      .inline-badges{display:block}
      .crumb{display:none}
      .pill{font-size:9px;background:#e8f5eb}
      .panel-copy h1{font-size:16px;margin:6px 0 2px}
      .lead-row{gap:8px;font-size:10px}
      .desc{margin:10px 0 0;padding:0;background:#fff;border-top:1px solid #edf0ee;border-radius:0;font-size:11px}
      .qty-row{margin-top:12px}
      .secure-strip{margin:10px -8px 0;border-left:0;border-right:0;border-radius:0;font-size:9px}
      .primary-action{min-height:42px;border-radius:5px}
    }
    .currency-btn{display:inline-flex;align-items:center;gap:4px;min-height:22px;padding:0 10px;border-radius:6px;border:1px solid rgba(255,255,255,.35);background:rgba(255,255,255,.08);color:#fff;font-size:10px;font-weight:700;cursor:pointer}
    .currency-btn:hover{background:rgba(255,255,255,.16)}
    .currency-wrap{position:relative;display:inline-block}
    .currency-drop{position:absolute;top:calc(100% + 4px);right:0;z-index:50;min-width:120px;background:#fff;border:1px solid #dbe7dd;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);padding:4px;display:none}
    .currency-drop.open{display:block}
    .currency-drop button{display:block;width:100%;padding:6px 10px;border:0;border-radius:4px;background:transparent;color:#111827;font-size:12px;font-weight:600;cursor:pointer;text-align:left}
    .currency-drop button:hover{background:#e4f2e8;color:#134f3b}
    .currency-drop button.active{background:#134f3b;color:#fff}
  </style>
  <script>
    var EKI_RATES=null,EKI_STORE_CURRENCY=null;
    function ekiFormat(n,c){try{return new Intl.NumberFormat('en-GB',{style:'currency',currency:c}).format(n/100)}catch(e){return (n/100).toFixed(2)+' '+c}}
    function ekiConv(n,f,t){if(!EKI_RATES||f===t)return n;var g=n/(EKI_RATES[f]||1);return g*(EKI_RATES[t]||1)}
    function ekiRefresh(){var c=localStorage.getItem('eki_currency')||EKI_STORE_CURRENCY||'GBP';document.querySelectorAll('[data-base-price]').forEach(function(e){var b=parseFloat(e.getAttribute('data-base-price')),s=(e.getAttribute('data-currency')||EKI_STORE_CURRENCY||'GBP').toUpperCase();if(!b)return;e.textContent=ekiFormat(Math.round(ekiConv(b,s,c)),c)});document.querySelectorAll('.currency-drop button').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-code')===c)});var lb=document.querySelector('.currency-btn .cur-label');if(lb)lb.textContent=c}
    function ekiSetCur(c){localStorage.setItem('eki_currency',c);ekiRefresh();var dd=document.querySelector('.currency-drop');if(dd)dd.classList.remove('open')}
    document.addEventListener('click',function(e){var dd=document.querySelector('.currency-drop');if(!dd)return;if(e.target.closest('.currency-btn'))dd.classList.toggle('open');else if(!e.target.closest('.currency-drop'))dd.classList.remove('open')});
  </script>
</head>
<body>`;
}

function renderRatesInit(rates: Record<string, number> | null, storeCurrency: string): string {
  return `<script>EKI_RATES=${JSON.stringify(rates ?? {})};EKI_STORE_CURRENCY="${storeCurrency.toUpperCase()}";ekiRefresh();<\/script>`;
}

function renderCurrencySelector(): string {
  const codes = ["GBP","USD","EUR","NGN","GHS","KES","CAD","AUD"];
  return `<div class="currency-wrap">
    <button class="currency-btn" type="button"><span class="cur-label">GBP</span> ▾</button>
    <div class="currency-drop">${codes.map(c => `<button data-code="${c}" onclick="ekiSetCur('${c}')">${c}</button>`).join("")}</div>
  </div>`;
}

export function renderTopbar(right: string, line = "Pay securely, no app needed"): string {
  return `
  <div class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/">eki.</a>
      <div class="mini-copy">${line}</div>
      <div style="display:flex;align-items:center;gap:8px">${renderCurrencySelector()}${right}</div>
    </div>
  </div>`;
}

function renderStoreHeader(store: PublicStore, features: WebStoreFeatures, quotes = false): string {
  const avatar = store.avatar
    ? `<div class="avatar"><img ${photoSrc(store.avatar, "list")} alt="${escape(store.storeName)}" /></div>`
    : `<div class="avatar">${escape(store.storeName.slice(0, 2).toUpperCase())}</div>`;

  return `
    <div class="store-band">
      <div class="container">
        <div class="store-card">
          ${avatar}
          <div class="store-meta">
            <h1>${escape(store.storeName)}${store.verificationStatus === "VERIFIED" ? ` <span class="badge">Verified Vendor</span>` : ""}</h1>
            <p class="sub">${escape([[store.city, store.country].filter(Boolean).join(", "), store.rating === null ? "" : `${store.rating} ★ (${store.reviewCount} ${store.reviewCount === 1 ? "review" : "reviews"})`].filter(Boolean).join(" · "))}</p>
            <p class="copy">${escape(store.description || `Order from ${store.storeName} and pay securely.`)}</p>
            <div class="actions-row">${renderFollow(store, features)}${renderStoreActions(store, features, quotes)}</div>
          </div>
        </div>
        <div class="trust-strip">
          <span>Secure checkout</span>
          <span>Instant confirmation</span>
          <span>Track in Eki</span>
        </div>
      </div>
    </div>`;
}

/** Said before anyone fills a basket the seller can't take. */
function renderBreak(store: PublicStore): string {
  return store.awayText ? `<p role="status" style="margin:16px 0;padding:14px 16px;border-radius:14px;background:#FFF6D6;color:#6B5200;font-weight:600">${escape(store.awayText)}</p>` : "";
}

function renderStorePage(store: PublicStore, products: PublicProduct[], features: WebStoreFeatures, menu: PublicMenu | null, services: StoreServices | null = null, stalls: PublicStall[] = [], together: PublicTogether[] = [], reviews = ""): string {
  const both = menu !== null && products.length > 0;
  const newest = (dates: Date[]) => Math.max(0, ...dates.map((date) => date.getTime()));
  const newestFirst = store.firstSection === "meals" || store.firstSection === "foodstuffs" ? store.firstSection : menu && newest(menu.meals.map((meal) => meal.createdAt)) >= newest(products.map((product) => product.createdAt)) ? "meals" : "foodstuffs";
  const productsHtml = products.map((product, at) => {
    const productHref = `/store/${encodeURIComponent(store.storeSlug)}/product/${encodeURIComponent(product.id)}`;
    const stock = product.stock > 0 ? `${product.stock} in stock` : "No stock";
    return `
      <li class="product-card" data-product-card data-product-title="${escape(product.title.toLowerCase())}">
        <a class="product-top product-link" href="${productHref}">
          <span class="stock-pill${product.stock > 0 ? "" : " is-sold"}">${escape(stock)}</span>
          ${productImage(product, "list", at < 4)}
        </a>
        <div class="product-body">
          <a class="product-link" href="${productHref}">
            <h3 class="product-title">${escape(product.title)}</h3>
            <p class="product-meta">${escape([formatWeight(product.weightGrams), store.deliveryTime].filter(Boolean).join(" · "))}</p>
          </a>
          <div class="product-row">
            <p class="product-price" data-product-price="${escape(product.id)}" data-base-price="${product.priceInCents}" data-currency="${escape(product.currency)}">${escape(formatPrice(product.priceInCents, product.currency))}</p>
            <button class="icon-add add-to-cart" type="button" data-product-id="${escape(product.id)}" aria-label="Add ${escape(product.title)}">+</button>
          </div>
        </div>
      </li>`;
  }).join("");

  return `${baseStyles(`${store.storeName} | Eki`, store.description || store.storeName, storeHead(store, products) + WIDGET_STYLES + (menu || stalls.length + together.length > 0 ? MENU_STYLES : ""))}
  <div class="shell">
    ${renderAppBar(store, features)}
    ${renderTopbar(`<a class="top-btn" id="top-cart-button" href="/store/${encodeURIComponent(store.storeSlug)}/cart">View Cart (0)</a>`)}
    ${renderStoreHeader(store, features, services !== null && (services.chef !== null || services.party))}
    <div class="container">
      ${renderBreak(store)}
      ${renderNewBuyerBanner(features)}
      ${both ? renderSectionTabs(store, newestFirst) : ""}
      ${renderTogether(together)}
      ${renderStalls(stalls)}
      ${menu ? renderMenuSection(store, menu) : ""}
      ${services ? renderServicesSection(store.storeSlug, store.storeName, services) : ""}
      ${(menu || services) && !both && products.length === 0 ? "" : `<section id="foodstuffs">
      <input class="store-search" id="store-product-search" type="search" placeholder="Search products..." autocomplete="off" />
      <div class="section-head">
        <h2>All Products</h2>
        <span class="muted">${products.length} ${products.length === 1 ? "item" : "items"}</span>
      </div>
      <ul class="products">${productsHtml}</ul>
      </section>`}
      ${reviews}
    </div>
    <div class="sticky-cart" id="sticky-cart">
      <div class="sticky-cart-inner">
        <div class="sticky-copy">
          <small id="cart-copy">0 items in cart</small>
          <strong id="cart-total">${escape(formatPrice(0, menu?.currency ?? products[0]?.currency ?? "EUR"))}</strong>
        </div>
        <a class="cart-btn" id="bottom-cart-button" href="/store/${encodeURIComponent(store.storeSlug)}/cart">View Cart →</a>
      </div>
    </div>
  </div>
  ${renderMealBasketScript(store, menu)}
  <script>
    (function(){
      var storeSlug = ${scriptJson(store.storeSlug)};
      var cartKey = 'eki_public_store_cart_' + storeSlug;
      var params = new URLSearchParams(window.location.search);
      var promoCode = String(params.get('promo') || '').trim().toUpperCase();
      var source = String(params.get('source') || 'direct');
      var products = JSON.parse(${scriptJson(JSON.stringify(products.map((product) => ({
        id: product.id,
        title: product.title,
        priceInCents: product.priceInCents,
        currency: product.currency,
      }))))});
      function readCart(){
        try {
          var parsed = JSON.parse(localStorage.getItem(cartKey) || '[]');
          return Array.isArray(parsed) ? parsed : [];
        } catch (_error) {
          return [];
        }
      }
      function writeCart(cart){
        localStorage.setItem(cartKey, JSON.stringify(cart));
      }
      function formatPrice(amount, currency){
        try { return new Intl.NumberFormat('en-GB', { style:'currency', currency:String(currency || 'EUR').toUpperCase() }).format(amount / 100); }
        catch (_error) { return (amount / 100).toFixed(2) + ' ' + String(currency || 'EUR').toUpperCase(); }
      }
      function updateCartUi(){
        var cart = readCart();
        var count = cart.reduce(function(sum, item){ return sum + Number(item.quantity || 0); }, 0);
        var total = cart.reduce(function(sum, item){
          var product = products.find(function(entry){ return entry.id === item.productId; });
          return sum + (product ? product.priceInCents * Number(item.quantity || 0) : 0);
        }, 0);
        var meals = window.ekiMeals;
        if(meals){ count += meals.count(); total += meals.total(); }
        var currency = (meals && meals.data.currency) || (products[0] && products[0].currency) || 'EUR';
        var topBtn = document.getElementById('top-cart-button');
        var bottomBtn = document.getElementById('bottom-cart-button');
        var copy = document.getElementById('cart-copy');
        var totalEl = document.getElementById('cart-total');
        if(topBtn) topBtn.textContent = 'View Cart (' + count + ')';
        if(bottomBtn) bottomBtn.textContent = 'View Cart →';
        if(copy) copy.textContent = count + ' item' + (count === 1 ? '' : 's') + ' in cart';
        if(totalEl) totalEl.textContent = formatPrice(total, currency);
      }
      function addProduct(productId){
        var cart = readCart();
        var existing = cart.find(function(item){ return item.productId === productId; });
        if(existing){ existing.quantity += 1; } else { cart.push({ productId: productId, quantity: 1 }); }
        writeCart(cart);
        updateCartUi();
        var sticky = document.getElementById('sticky-cart');
        var bottomBtn = document.getElementById('bottom-cart-button');
        if(sticky){
          sticky.classList.remove('is-pulsing');
          void sticky.offsetWidth;
          sticky.classList.add('is-pulsing');
          window.setTimeout(function(){ sticky.classList.remove('is-pulsing'); }, 420);
        }
        if(bottomBtn){
          bottomBtn.classList.add('is-pulsing');
          window.setTimeout(function(){ bottomBtn.classList.remove('is-pulsing'); }, 420);
        }
        fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/events', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ event:'add_to_cart', source:source, productId:productId, quantity:1 }) }).catch(function(){});
      }
      document.querySelectorAll('.add-to-cart').forEach(function(button){
        button.addEventListener('click', function(event){
          event.preventDefault();
          event.stopPropagation();
          addProduct(String(button.getAttribute('data-product-id') || ''));
          button.classList.add('is-added');
          button.setAttribute('aria-live', 'polite');
          window.setTimeout(function(){ button.classList.remove('is-added'); }, 520);
        });
      });
      var searchInput = document.getElementById('store-product-search');
      if(searchInput){
        searchInput.addEventListener('input', function(){
          var query = String(searchInput.value || '').trim().toLowerCase();
          document.querySelectorAll('[data-product-card]').forEach(function(card){
            var title = String(card.getAttribute('data-product-title') || '');
            card.style.display = !query || title.indexOf(query) !== -1 ? '' : 'none';
          });
        });
      }
      document.querySelectorAll('.product-link').forEach(function(link){
        if(!promoCode) return;
        var href = new URL(link.getAttribute('href'), window.location.origin);
        href.searchParams.set('promo', promoCode);
        link.setAttribute('href', href.pathname + href.search);
      });
      document.querySelectorAll('#top-cart-button,#bottom-cart-button').forEach(function(link){
        if(!promoCode) return;
        var href = new URL(link.getAttribute('href'), window.location.origin);
        href.searchParams.set('promo', promoCode);
        link.setAttribute('href', href.pathname + href.search);
      });
      fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/events', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ event:'open', source:source }) }).catch(function(){});
      /** An offer on meals is worked out at checkout, so the page says it is waiting there. */
      function showMealOffer(promo){
        try { sessionStorage.setItem('eki_meal_code_' + storeSlug, promoCode); } catch (_error) {}
        var spot = document.querySelector('ul.meals');
        if(!spot) return;
        var box = document.createElement('p'), title = document.createElement('strong');
        box.id = 'meal-offer'; box.style.cssText = 'margin:12px 0;padding:14px 16px;border:1px solid #cfe5d8;border-radius:14px;background:#f1f9f4;font-size:14px;overflow-wrap:anywhere';
        title.textContent = promo.mealOffer.label;
        box.append(title, document.createTextNode(' from this kitchen. We add it when you pay.'));
        spot.parentNode.insertBefore(box, spot);
        // A store with both sides may have opened on foodstuffs.
        document.getElementById('tab-meals')?.click();
      }
      /** A bundle price needs every item, so the link offers them in one tap. */
      function showBundle(promo){
        var parts = promo.productIds.map(function(id){ return products.find(function(entry){ return entry.id === id; }); });
        var spot = document.querySelector('ul.products');
        if(!spot || !parts.length || parts.indexOf(undefined) !== -1) return;
        var full = parts.reduce(function(sum, part){ return sum + part.priceInCents; }, 0);
        var box = document.createElement('section'), title = document.createElement('strong'), what = document.createElement('p'), add = document.createElement('button');
        box.id = 'bundle-offer'; box.style.cssText = 'margin:12px 0;padding:16px;border:1px solid #cfe5d8;border-radius:14px;background:#f1f9f4;overflow-wrap:anywhere';
        title.textContent = promo.deal.name + ': ' + formatPrice(Math.max(0, full - promo.value), parts[0].currency) + ' instead of ' + formatPrice(full, parts[0].currency);
        what.textContent = parts.map(function(part){ return part.title; }).join(' + '); what.style.cssText = 'margin:6px 0 12px;font-size:13px;color:#4b5563';
        add.type = 'button'; add.textContent = 'Add all to basket'; add.style.cssText = 'min-height:44px;padding:0 18px;border:0;border-radius:10px;background:#134f3b;color:#fff;font-weight:700;font-size:14px';
        add.addEventListener('click', function(){
          var cart = readCart();
          parts.forEach(function(part){ if(!cart.some(function(item){ return item.productId === part.id && Number(item.quantity) > 0; })) addProduct(part.id); });
          add.textContent = 'All in your basket'; add.disabled = true;
        });
        box.append(title, what, add); spot.parentNode.insertBefore(box, spot);
      }
      if(promoCode){
        fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/promo/' + encodeURIComponent(promoCode))
          .then(function(response){ return response.ok ? response.json() : Promise.reject(new Error('invalid')); })
          .then(function(data){
            var promo = data && data.promo;
            if(!promo) return;
            if(promo.mealOffer){ showMealOffer(promo); return; }
            var allowed = new Set(Array.isArray(promo.productIds) ? promo.productIds : []);
            if(promo.deal && promo.deal.kind === 'BUNDLE'){ showBundle(promo); return; }
            products.forEach(function(product){
              if(!promo.appliesToAllProducts && !allowed.has(product.id)) return;
              var next = promo.type === 'PERCENTAGE'
                ? Math.max(0, product.priceInCents - Math.round(product.priceInCents * Number(promo.value || 0) / 100))
                : Math.max(0, product.priceInCents - Number(promo.value || 0));
              var node = document.querySelector('[data-product-price="' + product.id + '"]');
              if(node) node.innerHTML = '<span style="text-decoration:line-through;color:#8A8F94;font-weight:500;margin-right:6px">' + formatPrice(product.priceInCents, product.currency) + '</span>' + formatPrice(next, product.currency) + '<small style="display:block;color:#16704f;margin-top:3px">Coupon ' + promoCode + '</small>';
            });
          })
          .catch(function(){});
      }
      window.addEventListener('eki:meals', updateCartUi);
      window.addEventListener('pageshow', updateCartUi);
      updateCartUi();
    })();
  </script>
</body>
</html>`;
}

/** One meal, with its choices, dates and allergens. */
function renderMealPage(store: PublicStore, menu: PublicMenu, meal: MenuMeal, features: WebStoreFeatures, kit: DishKit | null, lock: MealLock | null, reviews = "", more = ""): string {
  const shared = { ...meal, priceInCents: meal.fromPriceInCents, currency: menu.currency, category: null, stock: meal.soldOut || menu.paused ? 0 : 1 };
  return `${baseStyles(`${meal.title} | ${store.storeName}`, meal.description || meal.title, productHead(store, shared, `${publicOrigin()}${mealPath(store.storeSlug, meal.id)}`) + WIDGET_STYLES + MENU_STYLES)}
  <div class="shell">
    ${renderAppBar(store, features)}
    ${renderTopbar(`<a class="top-btn" id="meal-cart-button" href="/store/${encodeURIComponent(store.storeSlug)}/cart">View Cart</a>`)}
    <div class="container">${renderNewBuyerBanner(features)}</div>
    ${renderMealBody(store, menu, meal, features.appPrompts, kit, lock, features.questions ? renderAsk(store) : "", reviews, more)}
  </div>
</body>
</html>`;
}

function renderStoreDirectoryPage({ stores, total, page, pages }: Awaited<ReturnType<typeof publicStoresService.listPublicStores>>): string {
  const at = (to: number) => (to === 1 ? "/store" : `/store?page=${to}`);
  const pager = pages > 1
    ? `<nav class="pager" aria-label="Pages">
        ${page > 1 ? `<a href="${at(page - 1)}" rel="prev">Previous</a>` : ""}
        <span>Page ${page} of ${pages}</span>
        ${page < pages ? `<a href="${at(page + 1)}" rel="next">Next</a>` : ""}
      </nav>`
    : "";
  const cards = stores.length > 0
    ? stores.map((store) => `
      <a class="store-card" href="/store/${encodeURIComponent(store.storeSlug)}">
        <div class="store-card-cover">
          ${store.coverImage
            ? `<img ${photoSrc(store.coverImage, "list")} alt="${escape(store.storeName)}" loading="lazy" />`
            : `<div class="store-card-placeholder">${escape(productCode(store.storeName))}</div>`}
        </div>
        <div class="store-card-body">
          <div class="store-card-top">
            <div>
              <h3>${escape(store.storeName)}</h3>
              <span class="store-card-location">${escape([store.city, store.country].filter(Boolean).join(", "))}</span>
            </div>
            <span class="store-card-count">${store.totalProducts === 0 ? "Opening soon" : `${escape(store.totalProducts)} ${store.totalProducts === 1 ? "item" : "items"}`}</span>
          </div>
          <p class="store-card-desc">${escape(store.description || "")}</p>
          <span class="store-card-cta">Visit store →</span>
        </div>
      </a>
    `).join("")
    : `<div class="empty-state">No vendor stores are live yet.</div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#134f3b" />
  <link rel="canonical" href="${publicOrigin()}${at(page)}" />
  <title>Vendors | Eki</title>
  <meta name="description" content="Browse Eki vendor storefronts" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" />
  <style>
    *,*::before,*::after{box-sizing:border-box}
    html,body{margin:0;padding:0}
    body{
      background:#f6faf6;
      color:#111827;
      font-family:'Inter',-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
      -webkit-font-smoothing:antialiased;
      -moz-osx-font-smoothing:grayscale;
      line-height:1.5;
    }
    a{color:inherit;text-decoration:none}
    img{display:block;max-width:100%}
    .shell{width:min(1200px,calc(100% - 48px));margin:0 auto}

    /* ─── Topbar ─── */
    .topbar{
      position:sticky;top:0;z-index:50;
      background:rgba(255,255,255,.98);
      backdrop-filter:saturate(180%) blur(16px);
      border-bottom:1px solid #e8f0eb;
    }
    .topbar-inner{
      display:flex;align-items:center;justify-content:space-between;
      min-height:64px;gap:20px;
    }
    .brand{
      display:inline-flex;align-items:center;gap:6px;
      font-weight:800;font-size:18px;color:#134f3b;
      letter-spacing:-0.02em;
    }
    .brand-dot{
      width:10px;height:10px;border-radius:999px;
      background:#4ade80;display:inline-block;
    }
    .topnav{display:flex;align-items:center;gap:28px}
    .topnav a{
      font-size:14px;font-weight:600;color:#374151;
      transition:color .15s ease;
    }
    .topnav a:hover{color:#134f3b}
    .topnav .nav-cta{
      display:inline-flex;align-items:center;justify-content:center;
      min-height:40px;padding:0 20px;border-radius:10px;
      background:#134f3b;color:#fff;font-weight:700;font-size:14px;
      transition:transform .2s cubic-bezier(.34,1.56,.64,1),box-shadow .2s ease,background .2s ease;
    }
    .topnav .nav-cta:hover{
      background:#0f4030;
      transform:translateY(-1px);
      box-shadow:0 8px 20px rgba(19,79,59,.2);
    }
    .topnav .nav-cta.home-link{background:transparent;color:#374151;padding:0}
    .topnav .nav-cta.home-link:hover{color:#134f3b;background:transparent;transform:none;box-shadow:none}

    /* ─── Hero ─── */
    .hero-wrap{
      background:linear-gradient(135deg,#134f3b 0%,#1a6b4f 50%,#134f3b 100%);
      color:#fff;overflow:hidden;
    }
    .hero{
      padding:56px 0 64px;
      display:grid;
      grid-template-columns:minmax(0,1fr) minmax(0,320px);
      gap:40px;
      align-items:center;
    }
    .hero-badge{
      display:inline-flex;align-items:center;gap:6px;
      padding:6px 16px;border-radius:999px;
      background:rgba(255,255,255,.12);
      color:rgba(255,255,255,.9);
      font-size:12px;font-weight:700;
      letter-spacing:0.04em;text-transform:uppercase;
      margin-bottom:20px;
      border:1px solid rgba(255,255,255,.15);
    }
    .hero h1{
      margin:0;font-size:clamp(30px,4vw,46px);
      line-height:1.08;letter-spacing:-0.04em;font-weight:800;
    }
    .hero p{
      margin:16px 0 24px;max-width:480px;
      color:rgba(255,255,255,.8);
      font-size:16px;line-height:1.55;
    }
    .hero-trust{
      display:flex;gap:24px;flex-wrap:wrap;
    }
    .hero-trust span{
      display:flex;align-items:center;gap:6px;
      font-size:13px;color:rgba(255,255,255,.7);
    }
    .hero-trust span::before{content:"✓";color:#4ade80;font-weight:800}
    .hero-visual{
      display:flex;align-items:center;justify-content:center;
    }
    .hero-icon{
      font-size:72px;opacity:.9;
    }

    /* ─── Store Grid ─── */
    .stores-band{padding:48px 0 64px;background:#fff}
    .stores-header{
      display:flex;justify-content:space-between;align-items:center;
      margin-bottom:28px;
    }
    .stores-header h2{
      margin:0;font-size:20px;font-weight:800;letter-spacing:-.02em;
    }
    .stores-header span{font-size:13px;color:#6b7280}
    .pager{display:flex;align-items:center;justify-content:center;gap:16px;margin-top:32px;font-size:14px;color:#4b5563}
    .pager a{display:inline-flex;align-items:center;height:44px;padding:0 20px;border-radius:10px;border:1px solid #134f3b;color:#134f3b;font-weight:700}
    .stores-grid{
      display:grid;
      grid-template-columns:repeat(3,minmax(0,1fr));
      gap:20px;
    }
    .store-card{
      display:flex;flex-direction:column;
      border:1px solid #e5e7eb;border-radius:16px;
      overflow:hidden;background:#fff;
      transition:transform .2s ease,box-shadow .2s ease,border-color .2s ease;
    }
    .store-card:hover{
      transform:translateY(-3px);
      box-shadow:0 14px 32px rgba(19,79,59,.08);
      border-color:#b8d4c3;
    }
    .store-card-cover{
      height:140px;overflow:hidden;
      background:linear-gradient(135deg,#eef8f2,#d4eddf);
      display:flex;align-items:center;justify-content:center;
    }
    .store-card-cover img{width:100%;height:100%;object-fit:cover}
    .store-card-placeholder{
      font-size:28px;font-weight:800;color:#134f3b;opacity:.5;
    }
    .store-card-body{padding:18px;min-width:0;overflow-wrap:anywhere;flex:1;display:flex;flex-direction:column}
    .store-card-top{
      display:flex;justify-content:space-between;align-items:flex-start;gap:10px;
    }
    .store-card-top>div{min-width:0}
    .store-card-top h3{margin:0;font-size:16px;font-weight:800;color:#111;line-height:1.2}
    .store-card-location{font-size:12px;color:#6b7280;margin-top:3px;display:block}
    .store-card-count{
      flex-shrink:0;padding:3px 10px;border-radius:999px;
      background:#eef8f2;color:#134f3b;
      font-size:11px;font-weight:700;
    }
    .store-card-desc{
      margin:10px 0 0;font-size:13px;color:#6b7280;
      line-height:1.5;flex:1;
    }
    .store-card-cta{
      display:inline-block;margin-top:14px;
      font-size:13px;font-weight:700;color:#134f3b;
      transition:gap .2s ease;
    }
    .store-card:hover .store-card-cta{text-decoration:underline}

    /* ─── Footer ─── */
    .footer{
      background:#0d2a20;color:rgba(255,255,255,.72);
      padding:48px 0 32px;
    }
    .footer-grid{
      display:grid;
      grid-template-columns:minmax(0,1.2fr) repeat(3,minmax(0,1fr));
      gap:32px;
      padding-bottom:32px;
      border-bottom:1px solid rgba(255,255,255,.08);
    }
    .footer-brand{
      display:inline-flex;align-items:center;gap:8px;margin-bottom:12px;
      font-weight:800;font-size:16px;color:#fff;
      letter-spacing:-.03em;
    }
    .footer-brand .brand-dot{
      width:10px;height:10px;border-radius:999px;
      background:#4ade80;display:inline-block;
    }
    .footer p{font-size:13px;line-height:1.55;margin:0;color:rgba(255,255,255,.6)}
    .footer h4{
      margin:0 0 12px;font-size:11px;font-weight:700;
      color:#fff;text-transform:uppercase;letter-spacing:.06em;
    }
    .footer-links{display:flex;flex-direction:column;gap:8px}
    .footer-links a{
      font-size:13px;color:rgba(255,255,255,.6);
      transition:color .15s ease;
    }
    .footer-links a:hover{color:#fff}
    .footer-bottom{
      padding-top:24px;
      display:flex;justify-content:space-between;align-items:center;
      flex-wrap:wrap;gap:12px;font-size:12px;
    }
    .footer-bottom a{color:rgba(255,255,255,.6);transition:color .15s ease}
    .footer-bottom a:hover{color:#fff}

    @media (max-width:1020px){
      .hero{grid-template-columns:1fr;padding:40px 0 36px}
      .hero-visual{display:none}
      .stores-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
      .footer-grid{grid-template-columns:1fr 1fr;gap:24px}
    }
    @media (max-width:600px){
      .shell{width:min(100% - 24px,1200px)}
      .topnav{gap:14px}
      .topnav a{white-space:nowrap;font-size:13px}
      .topnav .home-link{display:none}
      .topnav .nav-cta{padding:0 14px}
      .topnav a:not(.nav-cta):not(.always-visible){display:none}
      .stores-grid{grid-template-columns:1fr}
      .stores-header{flex-direction:column;align-items:flex-start;gap:6px}
      .footer-grid{grid-template-columns:1fr}
      .footer-bottom{flex-direction:column;text-align:center}
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="shell topbar-inner">
      <a class="brand" href="/">
        <span class="brand-dot"></span>eki.
      </a>
      <nav class="topnav" aria-label="Main">
        <a class="nav-cta home-link" href="/">Home</a>
        <a href="/find-order">Find order</a>
        <a href="/vendor" class="always-visible">Vendor Portal</a>
        <a class="nav-cta" href="/store">Browse stores</a>
      </nav>
    </div>
  </header>

  <section class="hero-wrap">
    <div class="shell hero">
      <div>
        <div class="hero-badge">
          <span class="hero-badge-dot" style="width:6px;height:6px;border-radius:999px;background:#4ade80;display:inline-block;margin-right:4px"></span> Open now on Eki
        </div>
        <h1>Browse vendor stores.</h1>
        <p>Open any Eki vendor storefront, add foodstuff to your cart, pay securely, and track the order on the web or in the app.</p>
        <div class="hero-trust">
          <span>Secure checkout</span>
          <span>Instant confirmation</span>
          <span>Track in Eki</span>
        </div>
      </div>
      <div class="hero-visual">
        <div class="hero-icon">🏪</div>
      </div>
    </div>
  </section>

  <section class="stores-band">
    <div class="shell">
      <div class="stores-header">
        <h2>All vendor stores</h2>
        <span>${total.toLocaleString("en-GB")} ${total === 1 ? "store" : "stores"}</span>
      </div>
      <div class="stores-grid">
        ${cards}
      </div>
      ${pager}
    </div>
  </section>

  <footer class="footer">
    <div class="shell">
      <div class="footer-grid">
        <div>
          <div class="footer-brand">
            <span class="brand-dot"></span>eki.
          </div>
          <p>Your favourite foodstuff vendors, all in one app. Buy, sell, and receive authentic African and Caribbean foodstuff.</p>
        </div>
        <div>
          <h4>Platform</h4>
          <div class="footer-links">
            <a href="/store">Browse vendors</a>
            <a href="/find-order">Find order</a>
          </div>
        </div>
        <div>
          <h4>Support</h4>
          <div class="footer-links">
            <a href="/help">Help centre</a>
            <a href="mailto:adminandy@eki.app">Contact support</a>
          </div>
        </div>
        <div>
          <h4>Legal</h4>
          <div class="footer-links">
            <a href="/privacy">Privacy policy</a>
            <a href="/terms">Terms of service</a>
            <a href="/account-deletion">Account deletion</a>
          </div>
        </div>
      </div>
      <div class="footer-bottom">
        <span>© ${new Date().getFullYear()} Eki. All rights reserved.</span>
        <span>Built for your favourite foodstuff vendors.</span>
      </div>
    </div>
  </footer>
</body>
</html>`;
}

/** What is in a kit, each part with its own food information. */
function renderKitContents(kit: NonNullable<PublicProduct["kit"]>): string {
  return `<div class="desc kit-contents"><strong>Serves ${kit.serves}. What's in the kit</strong>
            <ul style="margin:8px 0 0;padding-left:18px">${kit.parts.map((part) => `<li style="margin:6px 0">${escape(partLine(part))}${part.about ? `<br><small>${escape(part.about)}</small>` : ""}</li>`).join("")}</ul></div>`;
}

function renderProductPage(store: PublicStore, product: PublicProduct, features: WebStoreFeatures, more = ""): string {
  const cartHref = `/store/${encodeURIComponent(store.storeSlug)}/cart`;
  return `${baseStyles(`${product.title} | ${store.storeName}`, product.description || product.title, productHead(store, product) + WIDGET_STYLES)}
  <div class="shell">
    ${renderAppBar(store, features)}
    ${renderTopbar(`<a class="top-btn" id="product-cart-button" href="${cartHref}">View Cart (0)</a>`)}
    <div class="page-wrap">
      <div class="split">
        <div class="panel-media">
          <a class="back-link" href="/store/${encodeURIComponent(store.storeSlug)}">←</a>
          <div class="hero-image">${productImage(product, "full", true)}</div>
        </div>
        <div class="panel-copy">
          <div class="inline-badges">
            <span class="crumb">← Back to all products</span>
            <span class="pill">Sold by ${escape(store.storeName)}</span>
          </div>
          <h1>${escape(product.title)}</h1>
          <div class="lead-row">
            <span>${escape(formatWeight(product.weightGrams))}</span>
            ${store.city || store.country ? `<span>Ships from ${escape(store.city || store.country)}</span>` : ""}
            ${store.deliveryTime ? `<span>Delivery ${escape(store.deliveryTime)}</span>` : ""}
          </div>
          <p class="product-price" id="detail-price" style="font-size:34px;margin-top:12px" data-base-price="${product.priceInCents}" data-currency="${escape(product.currency)}">${escape(formatPrice(product.priceInCents, product.currency))}</p>
          ${product.description ? `<div class="desc">${escape(product.description)}</div>` : ""}
          ${product.kit ? renderKitContents(product.kit) : ""}
          <div class="qty-row">
            <label>Quantity</label>
            <div class="qty-control">
              <button type="button" id="qty-minus">−</button>
              <span id="qty-value">1</span>
              <button type="button" id="qty-plus">+</button>
            </div>
          </div>
          <div class="secure-strip">
            <span>Secure checkout</span>
            <span>Order recorded on Eki</span>
          </div>
          ${renderBreak(store)}
          <button class="primary-action" type="button" id="add-product-button"${store.awayText ? " disabled" : ""}>Add to Cart — <span id="detail-button-price">${escape(formatPrice(product.priceInCents, product.currency))}</span></button>
          ${renderFollow(store, features)}
          ${more}
        </div>
      </div>
    </div>
  </div>
  <script>
    (function(){
      var storeSlug = ${scriptJson(store.storeSlug)};
      var productId = ${scriptJson(product.id)};
      var basePrice = ${scriptJson(product.priceInCents)};
      var currency = ${scriptJson(product.currency)};
      var cartKey = 'eki_public_store_cart_' + storeSlug;
      var quantity = 1;
      var params = new URLSearchParams(window.location.search);
      var promoCode = String(params.get('promo') || '').trim().toUpperCase();
      function formatPrice(amount, currency){
        try { return new Intl.NumberFormat('en-GB', { style:'currency', currency:String(currency || 'EUR').toUpperCase() }).format(amount / 100); }
        catch (_error) { return (amount / 100).toFixed(2) + ' ' + String(currency || 'EUR').toUpperCase(); }
      }
      function readCart(){
        try { var parsed = JSON.parse(localStorage.getItem(cartKey) || '[]'); return Array.isArray(parsed) ? parsed : []; }
        catch (_error) { return []; }
      }
      function writeCart(cart){ localStorage.setItem(cartKey, JSON.stringify(cart)); }
      function updateQuantity(){
        var value = document.getElementById('qty-value');
        if(value) value.textContent = String(quantity);
      }
      function updateCartButton(){
        var count = readCart().reduce(function(sum, item){ return sum + Number(item.quantity || 0); }, 0);
        var button = document.getElementById('product-cart-button');
        if(button) button.textContent = 'View Cart (' + count + ')';
      }
      function addToCart(){
        var cart = readCart();
        var existing = cart.find(function(item){ return item.productId === productId; });
        if(existing){ existing.quantity += quantity; } else { cart.push({ productId: productId, quantity: quantity }); }
        writeCart(cart);
        updateCartButton();
        var action = document.getElementById('add-product-button');
        if(action){
          action.disabled = true;
          action.textContent = 'Added to cart';
          action.style.transform = 'scale(0.99)';
        }
        var next = '/store/' + encodeURIComponent(storeSlug) + '/cart';
        if(promoCode) next += '?promo=' + encodeURIComponent(promoCode);
        window.setTimeout(function(){ window.location.href = next; }, 420);
      }
      var back = document.querySelector('.back-link');
      if(back && promoCode) back.setAttribute('href', '/store/' + encodeURIComponent(storeSlug) + '?promo=' + encodeURIComponent(promoCode));
      var cartButton = document.getElementById('product-cart-button');
      if(cartButton && promoCode) cartButton.setAttribute('href', '/store/' + encodeURIComponent(storeSlug) + '/checkout?promo=' + encodeURIComponent(promoCode));
      if(promoCode){
        fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/promo/' + encodeURIComponent(promoCode))
          .then(function(response){ return response.ok ? response.json() : Promise.reject(new Error('invalid')); })
          .then(function(data){
            var promo = data && data.promo;
            if(!promo) return;
            var allowed = new Set(Array.isArray(promo.productIds) ? promo.productIds : []);
            if((!promo.appliesToAllProducts && !allowed.has(productId)) || (promo.deal && promo.deal.kind === 'BUNDLE')) return;
            var nextPrice = promo.type === 'PERCENTAGE'
              ? Math.max(0, basePrice - Math.round(basePrice * Number(promo.value || 0) / 100))
              : Math.max(0, basePrice - Number(promo.value || 0));
            var priceNode = document.getElementById('detail-price');
            var buttonPrice = document.getElementById('detail-button-price');
            if(priceNode) priceNode.innerHTML = '<span style="text-decoration:line-through;color:#8A8F94;font-size:20px;margin-right:8px">' + formatPrice(basePrice, currency) + '</span>' + formatPrice(nextPrice, currency) + '<small style="display:block;color:#16704f;font-size:12px;margin-top:4px">Coupon ' + promoCode + ' applied</small>';
            if(buttonPrice) buttonPrice.textContent = formatPrice(nextPrice, currency);
          })
          .catch(function(){});
      }
      document.getElementById('qty-minus')?.addEventListener('click', function(){ quantity = Math.max(1, quantity - 1); updateQuantity(); });
      document.getElementById('qty-plus')?.addEventListener('click', function(){ quantity += 1; updateQuantity(); });
      document.getElementById('add-product-button')?.addEventListener('click', addToCart);
      updateQuantity();
      updateCartButton();
    })();
  </script>
</body>
</html>`;
}

function renderCartPage(store: PublicStore, products: PublicProduct[], menu: PublicMenu | null): string {
  const serializedProducts = JSON.stringify(products.map((product) => ({
    id: product.id,
    title: product.title,
    priceInCents: product.priceInCents,
    currency: product.currency,
    image: product.images[0] ?? null,
    weightLabel: formatWeight(product.weightGrams),
    stock: product.stock,
  })));

  return `${baseStyles(`Your cart | ${store.storeName}`, `Cart review for ${store.storeName}`, NO_INDEX + (menu ? MENU_STYLES : ""))}
  <div class="shell">
    ${renderTopbar(`<span class="top-btn" style="min-width:100px">🛒 Cart</span>`)}
    <div class="page-card" style="padding:0 10px;border:0;background:transparent">
      <div style="padding:24px 0 8px">
        <a href="/store/${encodeURIComponent(store.storeSlug)}" style="display:inline-flex;align-items:center;gap:6px;color:#6b7280;font-size:12px;font-weight:600;text-decoration:none">← Back to store</a>
        <h1 style="margin:12px 0 4px;font-size:24px;font-weight:800;letter-spacing:-.03em">Your cart</h1>
        <p style="margin:0;color:#6b7280;font-size:13px">Review items before checking out.</p>
      </div>
      <div style="display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:20px;align-items:start;padding-bottom:48px" class="cart-layout">
        <div>
          <div id="cart-meals"></div>
          <div id="cart-items-list" style="display:flex;flex-direction:column;gap:10px">
            <div style="text-align:center;padding:48px 0;color:#6b7280;font-size:13px" id="cart-empty-msg">Your cart is empty. Browse products and add them to your cart.</div>
          </div>
        </div>
        <aside style="position:sticky;top:72px">
          <div style="border:1px solid #dbe7dd;border-radius:12px;background:#fff;padding:20px">
            <h3 style="margin:0 0 14px;font-size:14px;font-weight:800">Order summary</h3>
            <div id="cart-summary-items"></div>
            <div style="display:flex;justify-content:space-between;font-size:13px;color:#6b7280;margin:8px 0"><span>Subtotal</span><strong id="cart-subtotal" style="color:#111">—</strong></div>
            <div style="display:flex;justify-content:space-between;font-size:13px;color:#6b7280;margin:8px 0"><span>Delivery</span><strong id="cart-delivery" style="color:#111">Calculated at checkout</strong></div>
            <div style="border-top:1px solid #ecf1ed;margin:12px 0 16px"></div>
            <div style="display:flex;justify-content:space-between;font-size:18px;font-weight:800"><span>Total</span><strong id="cart-total">—</strong></div>
            <a id="cart-checkout-btn" href="/store/${encodeURIComponent(store.storeSlug)}/checkout" style="display:flex;align-items:center;justify-content:center;width:100%;min-height:48px;margin-top:16px;border:0;border-radius:10px;background:#134f3b;color:#fff;font-weight:700;font-size:14px;text-decoration:none;transition:transform .2s ease,box-shadow .2s ease">Proceed to Checkout →</a>
            <a href="/store/${encodeURIComponent(store.storeSlug)}" style="display:block;text-align:center;margin-top:12px;color:#6b7280;font-size:12px;text-decoration:none">Continue shopping</a>
          </div>
        </aside>
      </div>
    </div>
  </div>
  ${renderMealBasketScript(store, menu)}
  <script>
    (function(){
      var meals = window.ekiMeals;
      var storeSlug = ${scriptJson(store.storeSlug)};
      var cartKey = 'eki_public_store_cart_' + storeSlug;
      var products = JSON.parse(${scriptJson(serializedProducts)});
      var promoCode = String(new URLSearchParams(window.location.search).get('promo') || '').trim().toUpperCase();

      function readCart(){
        try { var p = JSON.parse(localStorage.getItem(cartKey) || '[]'); return Array.isArray(p) ? p : []; }
        catch(e) { return []; }
      }
      function writeCart(cart){ localStorage.setItem(cartKey, JSON.stringify(cart)); }
      ${SMALL_PHOTO_JS}
      function esc(v){ return String(v||'').replace(/[&<>"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]}) }
      function fmt(n,c){ try{return new Intl.NumberFormat('en-GB',{style:'currency',currency:(c||'EUR').toUpperCase()}).format(n/100)}catch(e){return (n/100).toFixed(2)+' '+c} }

      function renderCart(){
        var cart = readCart();
        var list = document.getElementById('cart-items-list');
        var subtotalEl = document.getElementById('cart-subtotal');
        var totalEl = document.getElementById('cart-total');
        var checkoutBtn = document.getElementById('cart-checkout-btn');
        var summaryItems = document.getElementById('cart-summary-items');

        var mealCount = meals ? meals.count() : 0;
        var mealTotal = meals ? meals.total() : 0;
        if(checkoutBtn) checkoutBtn.style.display = cart.length || mealCount ? 'flex' : 'none';
        if(!cart.length && mealCount){
          list.innerHTML = '';
          if(summaryItems) summaryItems.innerHTML = '';
          if(subtotalEl) subtotalEl.textContent = meals.money(mealTotal);
          if(totalEl) totalEl.textContent = meals.money(mealTotal);
          return;
        }
        if(!cart.length){
          list.innerHTML = '<div style="text-align:center;padding:48px 0;color:#6b7280;font-size:13px" id="cart-empty-msg">Your cart is empty. Browse products and add them to your cart.</div>';
          if(subtotalEl) subtotalEl.textContent = fmt(0, 'EUR');
          if(totalEl) totalEl.textContent = fmt(0, 'EUR');
          if(summaryItems) summaryItems.innerHTML = '';
          return;
        }
        var subtotal = 0;
        var currency = (products[0] && products[0].currency) || 'EUR';
        var itemsHtml = '';
        var summaryHtml = '';
        var itemCount = 0;

        cart.forEach(function(item, idx){
          var product = products.find(function(p){ return p.id === item.productId; });
          if(!product) return;
          var qty = Number(item.quantity || 0);
          if(qty < 1) return;
          subtotal += product.priceInCents * qty;
          itemCount += qty;

          var imgHtml = product.image
            ? '<img src="'+esc(smallPhoto(product.image))+'" data-full="'+esc(product.image)+'" onerror="${USE_ORIGINAL}" style="width:72px;height:72px;border-radius:10px;object-fit:cover;flex-shrink:0" />'
            : '<div style="width:72px;height:72px;border-radius:10px;background:#eef8f2;display:flex;align-items:center;justify-content:center;font-weight:800;color:#134f3b;font-size:16px;flex-shrink:0">'+esc(product.title.slice(0,2).toUpperCase())+'</div>';

          itemsHtml += '<div class="cart-item" data-index="'+idx+'" style="display:flex;gap:14px;padding:16px;border:1px solid #dbe7dd;border-radius:12px;background:#fff;align-items:center">'+
            imgHtml +
            '<div style="flex:1;min-width:0">'+
              '<div style="font-weight:700;font-size:14px;color:#111">'+esc(product.title)+'</div>'+
              '<div style="color:#6b7280;font-size:12px;margin-top:2px">'+esc(product.weightLabel||'')+'</div>'+
              '<div style="font-weight:800;font-size:16px;color:#134f3b;margin-top:4px">'+fmt(product.priceInCents * qty, currency)+'</div>'+
            '</div>'+
            '<div style="display:flex;flex-direction:column;align-items:center;gap:6px">'+
              '<div style="display:flex;align-items:center;gap:6px;border:1px solid #dbe7dd;border-radius:8px;padding:2px;background:#fff">'+
                '<button class="qty-btn" data-index="'+idx+'" data-action="minus" style="width:30px;height:30px;border:0;border-radius:6px;background:#f3f5f4;color:#134f3b;font-size:16px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center">−</button>'+
                '<span style="min-width:24px;text-align:center;font-size:13px;font-weight:700">'+qty+'</span>'+
                '<button class="qty-btn" data-index="'+idx+'" data-action="plus" style="width:30px;height:30px;border:0;border-radius:6px;background:#f3f5f4;color:#134f3b;font-size:16px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center">+</button>'+
              '</div>'+
              '<button class="remove-btn" data-index="'+idx+'" style="border:0;background:transparent;color:#ef4444;font-size:11px;font-weight:600;cursor:pointer;padding:2px 6px;border-radius:4px">Remove</button>'+
            '</div>'+
          '</div>';

          summaryHtml += '<div style="display:flex;justify-content:space-between;font-size:12px;margin:6px 0"><span>'+esc(product.title)+' × '+qty+'</span><strong>'+fmt(product.priceInCents * qty, currency)+'</strong></div>';
        });

        if(!itemsHtml){
          list.innerHTML = '<div style="text-align:center;padding:48px 0;color:#6b7280;font-size:13px">No matching products found in your cart.</div>';
          if(subtotalEl) subtotalEl.textContent = fmt(0, currency);
          if(totalEl) totalEl.textContent = fmt(0, currency);
          if(summaryItems) summaryItems.innerHTML = '';
          return;
        }

        list.innerHTML = itemsHtml;
        if(summaryItems) summaryItems.innerHTML = summaryHtml;
        if(subtotalEl) subtotalEl.textContent = fmt(subtotal + mealTotal, currency);
        if(totalEl) totalEl.textContent = fmt(subtotal + mealTotal, currency);

        var checkoutHref = '/store/'+encodeURIComponent(storeSlug)+'/checkout';
        if(promoCode) checkoutHref += '?promo='+encodeURIComponent(promoCode);
        if(checkoutBtn) checkoutBtn.href = checkoutHref;
      }

      // Event delegation on cart items (survives innerHTML replacement)
      document.getElementById('cart-items-list')?.addEventListener('click', function(evt){
        var target = evt.target;
        if(!target) return;

        if(target.classList.contains('qty-btn')){
          evt.preventDefault();
          var idx = parseInt(target.getAttribute('data-index'), 10);
          var action = target.getAttribute('data-action');
          if(isNaN(idx)) return;
          var c = readCart();
          if(idx < 0 || idx >= c.length) return;
          if(action === 'plus') c[idx].quantity = (c[idx].quantity || 1) + 1;
          else if(action === 'minus' && c[idx].quantity > 1) c[idx].quantity -= 1;
          else { c.splice(idx, 1); }
          writeCart(c);
          renderCart();
          return;
        }

        if(target.classList.contains('remove-btn')){
          evt.preventDefault();
          var idx = parseInt(target.getAttribute('data-index'), 10);
          if(isNaN(idx)) return;
          var c = readCart();
          if(idx >= 0 && idx < c.length) c.splice(idx, 1);
          writeCart(c);
          renderCart();
        }
      });

      if(meals){ meals.mount(document.getElementById('cart-meals')); window.addEventListener('eki:meals', renderCart); }
      renderCart();
    })();
  </script>
  <style>
    @media (max-width:768px){
      .cart-layout{grid-template-columns:1fr!important}
      .cart-item{flex-wrap:wrap!important}
    }
  </style>
</body>
</html>`;
}

/** Only countries this store delivers to, so nobody types one that is refused after pressing Pay. */
function renderCountryField(store: PublicStore, countries: string[]): string {
  const home = store.country?.trim() || "United Kingdom";
  if (countries.length === 0) return `<input name="country" autocomplete="country-name" value="${escape(home)}" required />`;
  const spellings = countrySpellings(home).map((name) => name.toLowerCase());
  const chosen = countries.find((name) => spellings.includes(name.toLowerCase())) ?? countries.find((name) => name === deliveryRegion(home)) ?? countries[0];
  return `<select name="country" autocomplete="country-name" required>${countries.map((name) => `<option${name === chosen ? " selected" : ""}>${escape(name)}</option>`).join("")}</select>`;
}

function renderCheckoutPage(store: PublicStore, products: PublicProduct[], cancelled: boolean, promoCodeRaw: string | undefined, features: WebStoreFeatures, menu: PublicMenu | null, giftCard = "", countries: string[] = []): string {
  const serializedProducts = JSON.stringify(products.map((product) => ({
    id: product.id,
    title: product.title,
    priceInCents: product.priceInCents,
    currency: product.currency,
    image: product.images[0] ?? null,
    weightLabel: formatWeight(product.weightGrams),
  })));

  return `${baseStyles(`Complete your order | ${store.storeName}`, store.description || store.storeName, NO_INDEX + WIDGET_STYLES + (menu ? MENU_STYLES : ""))}
  <div class="shell">
    ${renderTopbar(`<span class="top-btn" style="min-width:140px">🔒 Secure Checkout</span>`)}
    <div class="page-card">
      ${cancelled ? `<div class="flash">Your payment window was cancelled. Your cart is still here, so you can try again.</div>` : ""}
      <div class="checkout-grid">
        <div>
          <h1 class="checkout-title">Complete your order</h1>
          <p class="checkout-sub">No app required. Pay securely and receive confirmation instantly.</p>
          <form id="checkout-form">
            <div class="form-card">
              <p class="section-label">Your details</p>
              <div class="grid-2">
                <label class="field"><span>First name</span><input name="firstName" autocomplete="given-name" required /></label>
                <label class="field"><span>Last name</span><input name="lastName" autocomplete="family-name" required /></label>
                <label class="field field-full"><span>Phone number</span><input name="phone" type="tel" autocomplete="tel" required /></label>
                <label class="field field-full"><span>Email</span><input name="email" type="email" autocomplete="email" required /></label>
              </div>
            </div>
            ${features.gifts ? renderGiftFields() : ""}
            <div class="form-card" id="address-card">
              <p class="section-label" id="address-title">Delivery address</p>
              <div class="grid-2">
                <label class="field field-full"><span>Street address</span><input name="streetAddress" autocomplete="street-address" required /></label>
                <label class="field"><span>City</span><input name="city" autocomplete="address-level2" required /></label>
                <label class="field"><span>Postcode</span><input name="postcode" autocomplete="postal-code" required /></label>
                <label class="field field-full"><span>Country</span>${renderCountryField(store, countries)}<span class="delivery-problem" id="delivery-problem" role="alert"></span></label>
              </div>
            </div>
            <div class="form-card" id="promo-card">
              <p class="section-label">Promo code</p>
              <div style="display:flex;gap:8px;">
                <input id="promo-input" type="text" placeholder="Enter code" value="${escape(promoCodeRaw || "")}" style="flex:1;min-height:40px;border:1px solid #dbe7dd;border-radius:6px;padding:0 12px;font-size:13px;outline:none" />
                <button type="button" id="apply-promo" style="min-height:40px;padding:0 16px;border:0;border-radius:6px;background:#134f3b;color:#fff;font-weight:700;font-size:12px">Apply</button>
              </div>
              <div id="promo-message" style="margin-top:6px;font-size:11px;color:#6b7280"></div>
            </div>
            ${renderNewBuyerCard(features)}
            ${giftCard}
            ${renderSellerPermission(store, features)}
            <div class="form-card">
              <p class="section-label">Payment</p>
              <div class="payment-box">💳 Credit / Debit Card <span class="muted">Visa, Mastercard, Amex</span></div>
              ${menu ? `<label class="permission" id="allergen-row" hidden><input type="checkbox" id="allergen-check" /><span>I've checked the allergens for everyone eating this order.</span></label>` : ""}
              <p class="say" id="checkout-say" role="alert"></p>
              <button class="summary-pay" type="submit" id="checkout-submit">Pay Securely</button>
              <p class="foot-note">By paying you accept the <a href="/terms" style="text-decoration:underline">terms</a> and <a href="/refund-policy" style="text-decoration:underline">refund policy</a>.</p>
              <p class="foot-note">Secure checkout powered by Eki</p>
            </div>
          </form>
        </div>
        <aside class="summary">
          <h3>Order Summary</h3>
          <div id="checkout-meals"></div>
          <div id="checkout-items"></div>
          <p id="mixed-note" hidden style="margin:12px 0;padding:12px 14px;border-radius:12px;background:#FFF6E0;color:#282828;font-size:14px;line-height:1.5">Your foodstuff and meals arrive separately. Each part shows its own date and method.</p>
          <div class="summary-line" id="summary-discount-row" style="display:none"><span id="summary-discount-label">Coupon</span><span id="summary-discount">-</span></div>
          <div class="summary-line"><span>Subtotal</span><span id="summary-subtotal">—</span></div>
          <div class="summary-line"><span id="summary-delivery-label">Delivery</span><span id="summary-delivery">—</span></div>
          <div class="summary-total"><span>Total</span><span id="summary-total">—</span></div>
        </aside>
      </div>
    </div>
  </div>
  ${renderMealBasketScript(store, menu)}
  <script>
    (function(){
      var meals = window.ekiMeals;
      var quote = null, quoteRun = 0;
      var storeSlug = ${scriptJson(store.storeSlug)};
      var cartKey = 'eki_public_store_cart_' + storeSlug;
      var attemptStore = 'eki_checkout_attempt_' + storeSlug;
      var products = JSON.parse(${scriptJson(serializedProducts)});
      var params = new URLSearchParams(window.location.search);
      var promoCode = String(params.get('promo') || '').trim().toUpperCase();
      if(!promoCode && ${menu ? "true" : "false"}){ try { promoCode = String(sessionStorage.getItem('eki_meal_code_' + storeSlug) || '').toUpperCase(); } catch (_error) {} }
      /** False while the code gives nothing for this basket: it is then left out, so it never stops the payment. */
      var promoHelps = true;
      var promo = null;
      ${APP_PASS_JS}
      var appPass = ekiAppPass();
      var welcome = null;
      /** The app welcome offer on an amount, worked out as the server does. */
      function welcomeOff(base){
        if(!welcome || promoCode || base <= 0) return 0;
        var off = welcome.kind === 'FIXED' ? Number(welcome.fixedMinor || 0) : Math.round(base * Number(welcome.percent || 0) / 100);
        if(welcome.kind !== 'FIXED' && welcome.capMinor) off = Math.min(off, Number(welcome.capMinor));
        return Math.max(0, Math.min(off, base));
      }
      // ─── First-order offer ───────────────────────────────────────────────
      // The server works it out for this basket; the page only shows the answer.
      var offerCard = document.getElementById('new-buyer-card');
      var newBuyer = null, proof = null, proofEmail = '', offerRun = 0, codeSent = false;
      function newBuyerOff(){ return newBuyer && !promoCode && !welcome ? newBuyer.minor : 0; }
      function offerSay(text, tone){ var say = document.getElementById('new-buyer-say'); say.textContent = text || ''; say.className = 'say' + (tone ? ' is-' + tone : ''); }
      function offerPost(path, body){
        return fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/new-buyer/' + path, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) })
          .then(function(response){ return response.json().catch(function(){ return {}; }).then(function(data){ if(!response.ok) throw new Error(data.message || data.error || 'That did not work. Please try again.'); return data; }); });
      }
      function resetOffer(){
        proof = null; proofEmail = ''; codeSent = false; newBuyer = null;
        document.getElementById('new-buyer-ask').hidden = false;
        document.getElementById('new-buyer-code-row').hidden = true;
        document.getElementById('new-buyer-code').value = '';
        document.getElementById('new-buyer-go').textContent = 'Use this offer';
      }
      function askNewBuyer(){
        if(!offerCard) return;
        offerCard.hidden = Boolean(welcome);
        var run = ++offerRun;
        if(welcome || !(proof || appPass)) { newBuyer = null; return; }
        if(promoCode) { newBuyer = null; offerSay("This offer can't be used with a promo code."); return; }
        offerPost('quote', { proof: proof || undefined, appToken: appPass || undefined, items: readCart(), meals: mealLines(), postcode: String(form.elements.postcode.value || '').trim(), phone: String(form.elements.phone.value || '').trim() })
          .then(function(data){
            if(run !== offerRun) return;
            newBuyer = data.off;
            if(newBuyer){ document.getElementById('new-buyer-ask').hidden = true; offerSay('Added: ' + formatPrice(newBuyer.minor, newBuyer.currency) + ' off this order.', 'good'); }
            else if(proof || data.reason) offerSay(data.reason || '');
            renderSummary();
          })
          .catch(function(){ if(run === offerRun){ newBuyer = null; renderSummary(); } });
      }
      function setUpOffer(){
        if(!offerCard) return;
        var go = document.getElementById('new-buyer-go'), code = document.getElementById('new-buyer-code');
        go.addEventListener('click', function(){
          var email = String(form.elements.email.value || '').trim().toLowerCase();
          if(!/^[^ @]+@[^ @]+[.][^ @]+$/.test(email)){ offerSay('Enter your email above first. We send a code to check it is you.', 'error'); form.elements.email.focus(); return; }
          if(codeSent && !/^[0-9]{6}$/.test(code.value.trim())){ offerSay('Enter the 6-digit code from your email.', 'error'); code.focus(); return; }
          go.disabled = true;
          offerPost(codeSent ? 'confirm' : 'code', codeSent ? { email: email, code: code.value.trim() } : { email: email }).then(function(data){
            if(!codeSent){
              codeSent = true; proofEmail = email; document.getElementById('new-buyer-code-row').hidden = false; go.textContent = 'Confirm code';
              offerSay('We sent a code to ' + email + '.'); code.focus(); return;
            }
            proof = data.proof; document.getElementById('new-buyer-ask').hidden = true; offerSay('Checking your basket…'); askNewBuyer();
          }).catch(function(error){ offerSay(error.message === 'Failed to fetch' ? 'No connection. Please try again.' : error.message, 'error'); }).then(function(){ go.disabled = false; });
        });
        code.addEventListener('keydown', function(event){ if(event.key === 'Enter'){ event.preventDefault(); go.click(); } });
        form.elements.email.addEventListener('input', function(){
          if(proofEmail && String(form.elements.email.value || '').trim().toLowerCase() !== proofEmail){ resetOffer(); offerSay('You changed your email. Confirm the new one to use this offer.'); renderSummary(); }
        });
        form.elements.phone.addEventListener('change', askNewBuyer);
        askNewBuyer();
      }
      function showDiscount(label, amount, money){
        document.getElementById('summary-discount-row').style.display = amount > 0 ? 'flex' : 'none';
        document.getElementById('summary-discount-label').textContent = label;
        document.getElementById('summary-discount').textContent = '-' + money(amount);
      }
      var form = document.getElementById('checkout-form');
${features.gifts ? GIFT_JS : "      function readGift(){ return undefined; }"}
      var itemsWrap = document.getElementById('checkout-items');
      function readCart(){
        try { var parsed = JSON.parse(localStorage.getItem(cartKey) || '[]'); return Array.isArray(parsed) ? parsed : []; }
        catch (_error) { return []; }
      }
      function writeCart(cart){ localStorage.setItem(cartKey, JSON.stringify(cart)); }
      ${SMALL_PHOTO_JS}
      function escapeHtml(value){ return String(value||'').replace(/[&<>"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]}); }
      function formatPrice(amount, currency){
        try { return new Intl.NumberFormat('en-GB', { style:'currency', currency:String(currency || 'EUR').toUpperCase() }).format(amount / 100); }
        catch (_error) { return (amount / 100).toFixed(2) + ' ' + String(currency || 'EUR').toUpperCase(); }
      }
      function mealLines(){ return meals ? meals.lines() : []; }
      function delivers(){ return mealLines().some(function(line){ return line.fulfilment === 'COURIER' || (line.fulfilment === 'LOCAL_DELIVERY' && !line.group); }); }
      /** A shared address or a collection point can have a fee, though this buyer types no address. */
      function placeFees(){ return mealLines().some(function(line){ return line.pointId || line.group; }); }
      function show(text){
        var box = document.getElementById('checkout-say');
        box.textContent = text || '';
        box.classList.toggle('is-error', Boolean(text));
        if(text) box.scrollIntoView({ block:'center', behavior:'smooth' });
      }
      /** Someone collecting a meal has no address to give. */
      function fitForm(hasProducts){
        var needsAddress = hasProducts || delivers() || !mealLines().length;
        var card = document.getElementById('address-card');
        card.style.display = needsAddress ? '' : 'none';
        card.querySelectorAll('input,select').forEach(function(input){ input.disabled = !needsAddress; });
      }
      /** The server's price for the meals, with the delivery fee for this postcode. */
      function askQuote(){
        var lines = mealLines(), run = ++quoteRun;
        quote = null;
        if(!lines.length){ renderSummary(); return; }
        var postcode = String(form.elements.postcode.value || '').trim();
        if(delivers() && !postcode){ renderSummary(); return; }
        fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/menu/quote', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ meals:lines, postcode:postcode, promoCode:promo && promo.mealOffer ? promoCode : undefined }) })
          .then(function(response){ return response.json().then(function(data){ if(run !== quoteRun) return; if(!response.ok) throw new Error(data.message); quote = data; show(''); renderSummary(); askNewBuyer(); }); })
          .catch(function(error){ if(run !== quoteRun) return; renderSummary(); show(error && error.message && !/fetch|JSON/i.test(error.message) ? error.message : "We couldn't check your meals. Try again."); });
      }
      // Delivery for foodstuffs, shown before paying. The server works it out again at checkout.
      var foodDelivery = null, deliveryRun = 0;
      function askDelivery(){
        var run = ++deliveryRun, cart = readCart(), country = String(form.elements.country.value || '').trim();
        foodDelivery = null;
        if(!cart.length || !country){ renderSummary(); return; }
        renderSummary();
        fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/delivery/quote', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ country:country, items:cart.map(function(item){ return { productId:item.productId, quantity:item.quantity }; }) }) })
          .then(function(response){ return response.json().then(function(data){ return { ok:response.ok, data:data }; }); })
          .then(function(answer){
            if(run !== deliveryRun) return;
            foodDelivery = answer.ok ? { fee:answer.data.feeInCents } : { problem:answer.data && answer.data.message || '' };
            renderSummary();
          })
          .catch(function(){ if(run === deliveryRun){ foodDelivery = { problem:'' }; renderSummary(); } });
      }
      var giftBox = document.getElementById('gift-card-box');
      function renderSummary(){
        var cart = readCart();
        var subtotal = 0;
        var discount = 0;
        var currency = (products[0] && products[0].currency) || 'EUR';
        var mealTotal = quote ? quote.groups.reduce(function(sum, group){ return sum + group.subtotalInCents; }, 0) : meals ? meals.total() : 0;
        var mealDelivery = quote ? quote.groups.reduce(function(sum, group){ return sum + group.deliveryFeeInCents; }, 0) : 0;
        fitForm(cart.length > 0);
        if(giftBox) giftBox.hidden = !mealLines().length;
        document.getElementById('mixed-note').hidden = !(cart.length && mealLines().length);
        if(document.getElementById('gift-label')) document.getElementById('gift-label').textContent = mealLines().length && !cart.length ? 'Send this meal as a gift' : 'Send this as a gift';
        if(document.getElementById('allergen-row')) document.getElementById('allergen-row').hidden = !mealLines().length;
        // The welcome offer goes on the first meal order; the server checks it again.
        var mealOff = quote && quote.groups.length ? (welcome ? welcomeOff(quote.groups[0].subtotalInCents) : newBuyerOff()) : 0;
        var mealPromo = promo && promo.mealOffer ? promo.mealOffer : null;
        if(promo && !cart.length && !mealPromo){ promoHelps = false; document.getElementById('promo-message').textContent = 'This code is for foodstuffs. You can still order without it.'; }
        if(mealPromo){
          var given = quote && quote.offer ? quote.offer : null;
          mealOff = given ? given.offInCents : 0;
          promoHelps = mealOff > 0;
          document.getElementById('promo-message').textContent = !mealLines().length ? "This code is for this kitchen's meals. You can still order without it."
            : !given ? 'Checking your code...' : mealOff ? mealPromo.label + ': added.' : given.why + ' You can still order without it.';
        }
        if(!cart.length && mealLines().length){
          if(itemsWrap) itemsWrap.innerHTML = '';
          showDiscount(mealPromo ? mealPromo.label : welcome ? welcome.label : newBuyer ? newBuyer.label : '', mealOff, meals.money);
          document.getElementById('summary-subtotal').textContent = meals.money(mealTotal);
          document.getElementById('summary-delivery').textContent = quote && mealDelivery ? meals.money(mealDelivery) : delivers() ? (quote ? 'Free' : 'Add your address') : placeFees() && !quote ? 'Checking...' : mealLines().every(function(line){ return line.fulfilment === 'COLLECTION'; }) ? 'Free, you collect' : 'Free';
          document.getElementById('summary-delivery-label').textContent = quote && mealDelivery && quote.groups.every(function(group){ return group.fulfilment === 'COLLECTION'; }) ? 'Collection point fee' : 'Delivery';
          document.getElementById('summary-total').textContent = meals.money(mealTotal - mealOff + mealDelivery);
          setPayLabel(quote ? 'Pay ' + meals.money(mealTotal - mealOff + mealDelivery) : 'Pay Securely');
          return;
        }
        setPayLabel('Pay Securely');
        if(!cart.length){
          if(itemsWrap) itemsWrap.innerHTML = '<div class="empty-state">Your cart is empty. Go back to the store to add products.</div>';
          document.getElementById('summary-subtotal').textContent = formatPrice(0, currency);
          document.getElementById('summary-delivery').textContent = formatPrice(0, currency);
          document.getElementById('summary-total').textContent = formatPrice(0, currency);
          return;
        }
        if(itemsWrap) itemsWrap.innerHTML = cart.map(function(item, idx){
          var product = products.find(function(entry){ return entry.id === item.productId; });
          if(!product) return '';
          subtotal += product.priceInCents * Number(item.quantity || 0);
          return '<div class="summary-item"><div class="summary-item-name"><span class="mini-code" style="background:#eef8ee;min-width:36px;height:36px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center">' + (product.image ? '<img src="' + escapeHtml(smallPhoto(product.image)) + '" data-full="' + escapeHtml(product.image) + '" onerror="${USE_ORIGINAL}" style="width:36px;height:36px;border-radius:6px;object-fit:cover" />' : product.title.split(/\\s+/).map(function(p){return p[0]||'';}).join('').slice(0,2).toUpperCase()) + '</span><div><strong>' + escapeHtml(product.title) + '</strong><br><span class="muted">' + product.weightLabel + ' · Qty ' + Number(item.quantity || 0) + '</span></div></div><div style="display:flex;align-items:center;gap:8px"><strong>' + formatPrice(product.priceInCents * Number(item.quantity || 0), currency) + '</strong><button class="cart-remove" data-index="' + idx + '" style="width:28px;height:28px;border-radius:6px;border:1px solid #e5e7eb;background:#fff;color:#ef4444;font-weight:700;cursor:pointer;font-size:14px">✕</button></div></div>';
        }).join('');
        if(promo && !mealPromo){
          var allowed = new Set(Array.isArray(promo.productIds) ? promo.productIds : []);
          var eligible = cart.reduce(function(sum, item){
            var product = products.find(function(entry){ return entry.id === item.productId; });
            if(!product || (!promo.appliesToAllProducts && !allowed.has(product.id))) return sum;
            return sum + product.priceInCents * Number(item.quantity || 0);
          }, 0);
          var units = cart.reduce(function(sum, item){ return sum + (allowed.has(item.productId) ? Number(item.quantity || 0) : 0); }, 0);
          var missing = promo.deal && promo.deal.kind === 'BUNDLE' && promo.productIds.some(function(id){ return !cart.some(function(item){ return item.productId === id && Number(item.quantity) > 0; }); });
          var short = promo.minOrderAmount && subtotal < promo.minOrderAmount;
          var why = missing ? 'Add every item in "' + promo.deal.name + '" to your cart to get the bundle price.'
            : eligible <= 0 ? "This code doesn't cover anything in your cart."
            : short ? 'Spend at least ' + formatPrice(promo.minOrderAmount, currency) + ' to use this code.' : '';
          var promoSays = document.getElementById('promo-message');
          if(promoSays) promoSays.textContent = why ? why + ' You can still order without it.' : 'Code ' + promoCode + ' is on.';
          promoHelps = !why;
          discount = why ? 0 : promo.type === 'PERCENTAGE'
            ? Math.round(eligible * Number(promo.value || 0) / 100)
            : Math.min(Number(promo.value || 0) * (promo.deal && promo.deal.kind === 'FLASH' ? units : 1), eligible);
        }
        var label = 'Coupon ' + promoCode;
        if(mealPromo){
          discount = mealOff;
          label = mealPromo.label;
        } else if(!promo && welcome){
          // Meals take the welcome offer first, as on the server.
          discount = mealLines().length ? mealOff : welcomeOff(subtotal);
          label = welcome.label;
        } else if(newBuyerOff() > 0){
          discount = newBuyerOff();
          label = newBuyer.label;
        }
        showDiscount(label, discount, function(amount){ return formatPrice(amount, currency); });
        document.getElementById('summary-subtotal').textContent = formatPrice(subtotal + mealTotal, currency);
        var known = foodDelivery && foodDelivery.fee !== undefined && (!mealLines().length || quote);
        var fees = mealDelivery + (known ? foodDelivery.fee : 0), due = Math.max(0, subtotal + mealTotal - discount) + fees;
        var problem = foodDelivery && foodDelivery.problem || '';
        document.getElementById('delivery-problem').textContent = problem;
        document.getElementById('summary-delivery').textContent = known ? (fees ? formatPrice(fees, currency) : 'Free') : problem ? 'Not available' : foodDelivery || (mealLines().length && delivers() && !quote) ? 'Added before you pay' : 'Checking...';
        document.getElementById('summary-total').textContent = formatPrice(due, currency);
        if(known) setPayLabel('Pay ' + formatPrice(due, currency));
      }
      if(promoCode){
        fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/promo/' + encodeURIComponent(promoCode))
          .then(function(response){ return response.ok ? response.json() : Promise.reject(new Error('invalid')); })
          .then(function(data){ promo = data && data.promo ? data.promo : null; if(promo && promo.mealOffer) askQuote(); renderSummary(); })
          .catch(function(error){
            promo = null;
            if(String(error && error.message) === 'invalid'){
              // An old link must not stop someone paying the normal price.
              var said = document.getElementById('promo-message'), typed = document.getElementById('promo-input');
              if(said) said.textContent = 'The code ' + promoCode + ' has ended or is not for this store. You can still order at the normal price.';
              if(typed) typed.value = '';
              promoCode = '';
            }
            renderSummary();
          });
      }
      if(appPass){
        fetch('/api/web-orders/welcome-quote', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ appToken: appPass, slug: storeSlug }) })
          .then(function(response){ return response.ok ? response.json() : { offer: null }; })
          .then(function(data){ welcome = data && data.offer ? data.offer : null; renderSummary(); askNewBuyer(); })
          .catch(function(){});
      }
      fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/events', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ event:'start_checkout', source:'direct' }) }).catch(function(){});
      form?.elements.country.addEventListener('change', askDelivery);
      form?.addEventListener('submit', function(event){
        event.preventDefault();
        var cart = readCart();
        show('');
        if(!cart.length && !mealLines().length){
          show('Your cart is empty.');
          return;
        }
        var submit = document.getElementById('checkout-submit');
        if(submit && submit.disabled) return;
        var checked = document.getElementById('allergen-check');
        if(checked && mealLines().length && !checked.checked){ show('Check the allergens in your order, then tick the box.'); checked.focus(); return; }
        setPaying(true);
        var formData = new FormData(form);
        var payload = {
          firstName: String(formData.get('firstName') || '').trim(),
          lastName: String(formData.get('lastName') || '').trim(),
          phone: String(formData.get('phone') || '').trim(),
          email: String(formData.get('email') || '').trim().toLowerCase(),
          streetAddress: String(formData.get('streetAddress') || '').trim(),
          city: String(formData.get('city') || '').trim(),
          postcode: String(formData.get('postcode') || '').trim(),
          country: String(formData.get('country') || '').trim(),
          promoCode: promoCode && promoHelps ? promoCode : undefined,
          sellerEmailOptIn: formData.get('sellerEmailOptIn') === 'yes',
          sellerWhatsAppOptIn: formData.get('sellerWhatsAppOptIn') === 'yes',
          items: cart
        };
        // Meals only, and only sent when a code was typed.
        if(giftBox && mealLines().length && String(form.elements.giftCardCode.value || '').trim()) payload.giftCardCode = form.elements.giftCardCode.value.trim();
        var gift = readGift();
        if(gift) payload.gift = gift;
        if(appPass) payload.appToken = appPass;
        if(newBuyerOff() > 0){ payload.newBuyerShown = true; if(proof) payload.newBuyerProof = proof; }
        if(mealLines().length) payload.meals = mealLines();
        startPayment(payload, true).then(function(url){
          // Stays disabled while the payment page opens, so a second tap does nothing.
          window.location.href = url;
        }).catch(function(error){
          setPaying(false);
          if(error && error.code === 'NEW_BUYER_OFFER_GONE' && offerCard){ resetOffer(); offerSay(''); renderSummary(); }
          show(error && error.message ? error.message : 'Could not start payment.');
        });
      });
      window.addEventListener('pageshow', function(event){ if(event.persisted) setPaying(false); });
      var payLabel = 'Pay Securely';
      function setPayLabel(label){
        payLabel = label;
        var submit = document.getElementById('checkout-submit');
        if(submit && !submit.disabled) submit.textContent = label;
      }
      function setPaying(on){
        var submit = document.getElementById('checkout-submit');
        if(!submit) return;
        submit.disabled = on;
        submit.textContent = on ? 'Opening secure payment…' : payLabel;
      }
      // ─── One key per attempt ─────────────────────────────────────────────
      // The same order details always send the same key, so tapping Pay again,
      // coming back from the payment page or a second tab finds the first order.
      function readAttempt(){
        try {
          var saved = JSON.parse(localStorage.getItem(attemptStore) || 'null');
          return saved && saved.key && Date.now() - saved.at < 86400000 ? saved : null;
        } catch (_error) { return null; }
      }
      function fingerprint(text){
        var a = 0xdeadbeef, b = 0x41c6ce57;
        for(var i = 0; i < text.length; i++){ var c = text.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
        return (a >>> 0).toString(16) + (b >>> 0).toString(16);
      }
      function newKey(){
        var bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        return Array.prototype.map.call(bytes, function(byte){ return ('0' + byte.toString(16)).slice(-2); }).join('');
      }
      function startPayment(payload, mayRetry){
        var print = fingerprint(JSON.stringify(payload));
        var saved = readAttempt();
        var same = saved && saved.print === print;
        var attempt = same ? saved : { key: newKey(), print: print, at: Date.now() };
        var body = Object.assign({}, payload, { attemptKey: attempt.key });
        if(saved && !same) body.previousAttemptKey = saved.key;
        try { localStorage.setItem(attemptStore, JSON.stringify(attempt)); } catch (_error) {}
        return fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/checkout', {
          method:'POST',
          headers:{ 'Content-Type':'application/json' },
          body: JSON.stringify(body)
        }).then(function(response){
          return response.json().catch(function(){ return {}; }).then(function(data){
            if(response.ok && data.checkoutUrl) return data.checkoutUrl;
            if(data.code === 'CHECKOUT_ATTEMPT_CLOSED'){
              try { localStorage.removeItem(attemptStore); } catch (_error) {}
              if(mayRetry) return startPayment(payload, false);
            }
            var problem = new Error(data.message || data.error || 'Could not start payment.');
            problem.code = data.code;
            throw problem;
          });
        });
      }
      // ─── Cart remove handler (event delegation) ──────────────────────────
      document.addEventListener('click', function(evt){
        var target = evt.target;
        if(!target || !target.classList || !target.classList.contains('cart-remove')) return;
        var idx = parseInt(target.getAttribute('data-index'), 10);
        if(isNaN(idx)) return;
        evt.preventDefault();
        evt.stopPropagation();
        var cart = readCart();
        if(idx >= 0 && idx < cart.length) cart.splice(idx, 1);
        writeCart(cart);
        renderSummary();
        askNewBuyer();
      });
      // ─── Promo apply handler ─────────────────────────────────────────────
      function applyPromo(){
        var input = document.getElementById('promo-input');
        var msg = document.getElementById('promo-message');
        var code = String(input ? input.value : '').trim().toUpperCase();
        if(!code){ if(msg) msg.textContent = promoCode ? 'Code removed.' : 'Enter a promo code.'; promo = null; promoCode = ''; try { sessionStorage.removeItem('eki_meal_code_' + storeSlug); } catch (_error) {} renderSummary(); askNewBuyer(); return; }
        fetch('/api/public/stores/' + encodeURIComponent(storeSlug) + '/promo/' + encodeURIComponent(code))
          .then(function(response){
            if(!response.ok) throw new Error('Invalid or expired code');
            return response.json();
          })
          .then(function(data){
            if(data && data.promo){ promo = data.promo; promoCode = code; promoHelps = true; if(promo.mealOffer) askQuote(); renderSummary(); askNewBuyer(); }
            else { promo = null; promoCode = ''; if(msg) msg.textContent = '❌ Invalid code'; renderSummary(); askNewBuyer(); }
          })
          .catch(function(){
            promo = null; promoCode = ''; if(msg) msg.textContent = '❌ Invalid or expired code'; renderSummary(); askNewBuyer();
          });
      }
      document.getElementById('apply-promo')?.addEventListener('click', applyPromo);
      document.getElementById('promo-input')?.addEventListener('keydown', function(evt){ if(evt.key === 'Enter'){ evt.preventDefault(); applyPromo(); } });
      if(meals){
        try { if(!form.elements.postcode.value) form.elements.postcode.value = localStorage.getItem('eki_postcode') || ''; } catch (_error) {}
        meals.mount(document.getElementById('checkout-meals'), true);
        window.addEventListener('eki:meals', askQuote);
        form.elements.postcode.addEventListener('change', askQuote);
        askQuote();
      }
      askDelivery();
      setUpOffer();
    })();
  </script>
</body>
</html>`;
}

/** What happens next for each order. A basket for two cooking days makes two orders. */
function renderPlacedOrder(order: PlacedOrder): string {
  return `<div class="placed">
      ${order.madeBy ? `<p class="confirm-sub" style="font-weight:700">Made by ${escape(order.madeBy)}</p>` : ""}
      <span class="order-chip">${escape(order.orderNumber)}</span>
      ${renderHandover(order)}
      <a class="find-link" style="display:flex;align-items:center;justify-content:center;max-width:340px;min-height:48px;margin:18px auto 0" href="${escape(order.trackPath)}">Track my order</a>
    </div>`;
}

function renderHandover(order: PublicStoreTrackedOrder): string {
  const { handover } = order;
  if (!handover) return "";
  return `<div style="max-width:420px;margin:14px auto 0;padding:16px;border-radius:12px;background:#e4f2e8;color:#134f3b;text-align:left;font-size:14px;line-height:1.5">
        <strong style="display:block;font-size:15px">${escape(handover.label)}: ${escape(handover.when)}</strong>
        ${handover.group ? `<span style="display:block">Part of ${escape(handover.group)}</span>` : ""}
        ${handover.place ? `<span style="display:block;font-weight:700">${escape(handover.place)}</span>` : ""}
        ${handover.address ? `<span style="display:block">${escape(handover.address)}</span>` : ""}
        ${handover.note ? `<span style="display:block">${escape(handover.note)}</span>` : ""}
      </div>`;
}

function renderConfirmationPage(store: PublicStore, orders: PlacedOrder[], features: WebStoreFeatures): string {
  return `${baseStyles(`Order confirmed | ${store.storeName}`, `Order ${orders[0].orderNumber} confirmed.`, NO_INDEX + WIDGET_STYLES + `<style>${APP_INVITE_STYLES}</style>`)}
  <div class="shell">
    ${renderTopbar(`<span class="top-btn" style="min-width:120px">Order confirmed</span>`)}
    <div class="confirm-shell">
      <div class="confirm-badge">✓</div>
      <h1>${orders.length > 1 ? "Orders confirmed" : "Order confirmed"}</h1>
      <p class="confirm-sub">${orders.length > 1 && orders[0].madeBy ? "You paid once. Each kitchen has its own part of your order" : `${escape(store.storeName)} received your ${orders.length > 1 ? `${orders.length} orders, one for each time you get food` : "order"}`}. We'll email your receipt.</p>
      ${orders.map(renderPlacedOrder).join(`<hr style="max-width:340px;margin:28px auto;border:0;border-top:1px solid #dbe7dd" />`)}
      <!--eki-app-invite-->
      ${renderFollow(store, features)}
    </div>
  </div>
  <script>
    // This order is paid, so the next one starts fresh.
    try {
      localStorage.removeItem('eki_public_store_cart_' + ${scriptJson(store.storeSlug)});
      localStorage.removeItem('eki_public_store_meals_' + ${scriptJson(store.storeSlug)});
      localStorage.removeItem('eki_checkout_attempt_' + ${scriptJson(store.storeSlug)});
    } catch (_error) {}
  </script>
</body>
</html>`;
}

function renderUnpaidPage(store: PublicStore, returnPath: string | null): string {
  return `${baseStyles(`Payment not finished | ${store.storeName}`, "Payment not finished", NO_INDEX)}
  <div class="shell">
    ${renderTopbar(`<span class="top-btn" style="min-width:120px">Payment</span>`)}
    <div class="confirm-shell">
      <h1>Your payment isn't finished</h1>
      <p class="confirm-sub">Your bank may still be checking it. If it goes through we'll email your receipt, so please don't pay twice.</p>
      <a class="ghost-link" href="${escape(returnPath ?? `/store/${encodeURIComponent(store.storeSlug)}/checkout`)}">Back to checkout →</a>
    </div>
  </div>
</body>
</html>`;
}

function renderTrackPage(store: PublicStore, order: PublicStoreTrackedOrder, ended: "cancelled" | "refunded" | null, features: WebStoreFeatures, change: OpenDateChange | null, token: string, review = "", gift = "", again = false): string {
  const steps = statusSteps(order).map((step) => `
    <div class="step${step.complete ? " complete" : ""}${step.active ? " active" : ""}">
      <div class="step-dot">${step.complete ? "✓" : ""}</div>
      <div>
        <h3>${escape(step.label)}</h3>
        <p>${escape(step.active ? step.helper : (step.complete ? "Completed" : "Pending"))}</p>
      </div>
    </div>
  `).join("");

  const summaryItems = order.items.map((item) => `
    <div class="item-row">
      <span class="item-name">${escape(item.name)}</span>
      <div class="item-end">
        <span class="item-qty">×${item.quantity}</span>
        <strong class="item-price">${escape(formatMoney(item.price * item.quantity, order.currency))}</strong>
      </div>
    </div>
  `).join("");

  return `${baseStyles(`Track your order | ${store.storeName}`, `Track order ${order.orderNumber}`, NO_INDEX + (order.handover ? ORDER_ACTION_STYLES : "") + `<style>${APP_INVITE_STYLES}</style>`)}
  <style>
    .track-wrap{max-width:800px;margin:0 auto;padding:24px 10px 48px}
    .imported-card{border-radius:20px;overflow:hidden;background:#fff;border:1px solid #dbe7dd;box-shadow:0 4px 20px rgba(0,0,0,.04)}
    .imported-head{background:#134f3b;color:#fff;padding:32px 28px 28px;text-align:center}
    .imported-icon{width:56px;height:56px;border-radius:999px;background:rgba(255,255,255,.15);display:flex;align-items:center;justify-content:center;margin:0 auto 14px;font-size:28px}
    .imported-head h1{margin:0;font-size:22px;font-weight:800;letter-spacing:-.03em;color:#fff}
    .imported-order-number{display:inline-block;margin-top:8px;padding:4px 12px;border-radius:999px;background:rgba(255,255,255,.12);color:rgba(255,255,255,.82);font-size:12px;font-weight:700;letter-spacing:.03em}
    .imported-head .store-line{margin-top:10px;font-size:13px;color:rgba(255,255,255,.72)}
    .imported-body{padding:24px 28px 28px}
    .section-label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#6b7280;margin:0 0 14px}
    .timeline-simple{display:flex;flex-direction:column;gap:0;margin-bottom:24px}
    .timeline-step{display:grid;grid-template-columns:24px 1fr;gap:10px;padding:10px 0;align-items:start;position:relative}
    .timeline-step::before{content:"";position:absolute;left:11px;top:34px;width:2px;height:calc(100% - 24px);background:#e5e7eb}
    .timeline-step:last-child::before{display:none}
    .timeline-dot{width:24px;height:24px;border-radius:999px;border:2px solid #d9e5dd;background:#fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#134f3b;position:relative;z-index:1}
    .timeline-step.complete .timeline-dot{background:#134f3b;border-color:#134f3b;color:#fff}
    .timeline-step.active .timeline-dot{border-color:#134f3b;background:#fff}
    .timeline-step h3{margin:0;font-size:13px;font-weight:700;color:#111}
    .timeline-step p{margin:2px 0 0;font-size:11px;color:#6b7280;line-height:1.4}
    .order-summary-box{border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin-top:16px;background:#fafbfa}
    .order-summary-box h3{margin:0 0 12px;font-size:13px;font-weight:800;color:#111}
    .item-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:6px 0;font-size:12px}
    .item-row+.item-row{border-top:1px solid #ecf1ed}
    .item-name{color:#374151;flex:1;min-width:0}
    .item-end{display:flex;align-items:center;gap:8px;flex-shrink:0}
    .item-qty{color:#6b7280;font-size:11px}
    .item-price{font-size:12px;font-weight:700;color:#111}
    .summary-line{display:flex;justify-content:space-between;font-size:12px;padding:6px 0;color:#6b7280}
    .summary-line.total{font-size:16px;font-weight:800;color:#111;border-top:1px solid #ecf1ed;padding-top:10px;margin-top:6px}
    .vendor-info{display:flex;align-items:center;gap:10px;margin-top:16px;padding:12px 14px;border:1px solid #e5e7eb;border-radius:10px}
    .vendor-avatar{width:36px;height:36px;border-radius:8px;background:#134f3b;color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;flex-shrink:0}
    .vendor-details{flex:1;min-width:0}
    .vendor-details strong{font-size:13px;display:block}
    .vendor-details span{font-size:11px;color:#6b7280}
    .again-link{display:flex;align-items:center;justify-content:center;min-height:50px;margin-top:16px;border-radius:12px;background:#134f3b;color:#fff;font-size:15px;font-weight:800;text-decoration:none}
    .again-link:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
    .download-banner{margin-top:20px;border-radius:14px;background:#0d2a20;color:#fff;padding:24px;text-align:center}
    .download-banner h3{margin:0;font-size:16px;font-weight:800;color:#fff}
    .download-banner p{margin:6px 0 16px;font-size:12px;color:rgba(255,255,255,.7);line-height:1.5}
    .download-buttons{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
    .dl-btn{display:inline-flex;flex-direction:column;justify-content:center;min-width:130px;height:44px;padding:0 14px;border-radius:10px;background:#fff;color:#0d2a20;font-weight:700;font-size:11px;text-decoration:none}
    .dl-btn span:first-child{font-weight:500;font-size:9px;opacity:.7}
    .dl-btn.alt{background:#2b7a4b;color:#fff}
    @media(max-width:600px){.imported-head{padding:24px 18px 20px}.imported-body{padding:18px}.track-wrap{padding:16px 0 36px}}
  </style>
  <div class="shell">
    ${renderTopbar(`<span class="top-btn">Order Details</span>`)}
    <div class="track-wrap">
      <div class="imported-card">
        <div class="imported-head">
          <div class="imported-icon">${ended ? "!" : "✓"}</div>
          <h1>${ended ? `Your order was ${ended}` : "Your order"}</h1>
          <span class="imported-order-number">${escape(order.orderNumber)}</span>
          <div class="store-line">from ${escape(store.storeName)}</div>
        </div>
        <div class="imported-body">
          ${ended ? "" : `<p class="section-label">Order Status</p>
          <div class="timeline-simple">${steps}</div>`}

          ${gift}
          ${ended ? "" : renderHandover(order) + renderOrderActions(order.handover, change, order.items.map((item) => ({ id: item.productId, name: item.name })), token)}
          ${review}
          <p class="section-label"${order.handover ? ` style="margin-top:24px"` : ""}>Your Order</p>
          <div class="order-summary-box">
            <h3>Items</h3>
            ${summaryItems}
            <div class="summary-line"><span>Subtotal</span><span>${escape(formatMoney(order.subtotal, order.currency))}</span></div>
            <div class="summary-line"><span>${order.handover?.kind === "COLLECTION" && order.delivery > 0 ? "Collection point fee" : "Delivery"}</span><span>${order.handover?.kind === "COLLECTION" && order.delivery === 0 ? "You collect" : order.delivery === 0 ? "Free" : escape(formatMoney(order.delivery, order.currency))}</span></div>
            <div class="summary-line total"><span>Total</span><span>${escape(formatMoney(order.total, order.currency))}</span></div>
            ${order.giftCardPaid ? `<div class="summary-line"><span>Paid with a gift card</span><span>${escape(formatMoney(order.giftCardPaid, order.currency))}</span></div>` : ""}
          </div>

          <div class="vendor-info">
            <div class="vendor-avatar">${escape(store.storeName.slice(0,2).toUpperCase())}</div>
            <div class="vendor-details">
              <strong>${escape(store.storeName)}</strong>
              <span>${escape([store.city, store.country].filter(Boolean).join(", "))}</span>
            </div>
          </div>
          ${again ? `<a class="again-link" href="/order-again/${encodeURIComponent(token)}">Order again</a>` : ""}
          ${renderOrderHelp(store, features, token)}
        </div>
      </div>

      ${!ended && (order.handover?.ready || order.status === "dispatched" || order.status === "in_transit")
        ? renderTrackInvite(order.id, true, features)
        : features.appPrompts ? `<div class="download-banner">
        <h3>Get live updates</h3>
        <p>Download the Eki app to track your order, save vendors and reorder in seconds.</p>
        <div class="download-buttons">
          <a class="dl-btn" href="${APP_STORE_URL}">
            <span>Download on the</span>
            <span>App Store</span>
          </a>
          <a class="dl-btn alt" href="${PLAY_STORE_URL}">
            <span>Get it on</span>
            <span>Google Play</span>
          </a>
        </div>
      </div>` : ""}
    </div>
  </div>
</body>
</html>`;
}

function renderNotFound(slug: string): string {
  return `${baseStyles("Store not found | Eki", "Store not found")}
  <div class="shell" style="display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px 16px">
    <div class="empty-state" style="max-width:460px">
      <h1 style="margin:0 0 10px;font-size:32px">Store not found</h1>
      <p style="margin:0 0 18px">The store <strong>${escape(slug)}</strong> could not be found or is currently unavailable.</p>
      <a class="find-link" href="/">Back to Eki</a>
    </div>
  </div>
</body>
</html>`;
}

function renderOrderNotFound(): string {
  return `${baseStyles("Order not found | Eki", "Order not found", NO_INDEX)}
  <div class="shell" style="display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px 16px">
    <div class="empty-state" style="max-width:460px">
      <h1 style="margin:0 0 10px;font-size:28px">We can't open this order</h1>
      <p style="margin:0 0 18px">Use the link in your receipt email, or find your order with the email you used at checkout.</p>
      <a class="find-link" href="/find-order">Find my order</a>
    </div>
  </div>
</body>
</html>`;
}

function renderError(): string {
  return `${baseStyles("Error | Eki", "Something went wrong")}
  <div class="shell" style="display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px 16px">
    <div class="empty-state" style="max-width:460px">
      <h1 style="margin:0 0 10px;font-size:32px">Something went wrong</h1>
      <p style="margin:0">Please try again in a moment.</p>
    </div>
  </div>
</body>
</html>`;
}

function parseSlug(request: Request): string {
  return String(request.params.slug ?? "").trim().toLowerCase();
}

function parseProductId(request: Request): string {
  return String(request.params.productId ?? "").trim();
}

export async function getPublicStorePage(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "public, max-age=60, s-maxage=300");

  if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
    response.status(404).send(renderNotFound(slug));
    return;
  }

  try {
    const [store, productsResult, rates, menu, stalls, together] = await Promise.all([
      publicStoresService.getStoreBySlug(slug),
      publicStoresService.listStoreProducts(slug, { limit: PAGE_PRODUCTS_LIMIT }),
      getExchangeRates(),
      publicStoresService.getMenu(slug, { cookie: request.headers.cookie }),
      publicStoresService.getStalls(slug),
      publicStoresService.getTogether(slug),
    ]);
    const services = await homeCookPageData.services(store.vendorId);
    // Dates fill up quickly, so a page with a menu or bookings is kept for less time.
    if (menu || services || stalls.length + together.length > 0) response.setHeader("Cache-Control", inEarlyWindow(menu) ? "private, no-store" : MENU_CACHE);
    const page = renderStorePage(store, productsResult.items, await loadWebStoreFeatures(store), menu, services, stalls, together, await renderReviewList({ vendorId: store.vendorId }, menu?.kitchen.dateLocale ?? "en-GB"));
    const storeCurrency = productsResult.items[0]?.currency ?? menu?.currency ?? "GBP";
    response.status(200).send(page.replace("</body>", renderRatesInit(rates, storeCurrency) + (await renderMadeWithEki(store)) + "</body>"));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(status === 404 ? renderNotFound(slug) : renderError());
  }
}

export async function getPublicStoreMealPage(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", MENU_CACHE);
  try {
    const [store, menu, rates] = await Promise.all([publicStoresService.getStoreBySlug(slug), publicStoresService.getMenu(slug, { cookie: request.headers.cookie }), getExchangeRates()]);
    const meal = menu?.meals.find((entry) => entry.id === String(request.params.mealId ?? ""));
    if (inEarlyWindow(menu)) response.setHeader("Cache-Control", "private, no-store");
    if (!menu || !meal) {
      response.status(404).send(renderNotFound(slug));
      return;
    }
    const [features, kit, foodstuffs] = await Promise.all([
      loadWebStoreFeatures(store),
      kitForDish(store.vendorId, meal.id).catch(() => null),
      publicStoresService.listStoreProducts(slug, { limit: 4 }).then((found) => found.items).catch(() => []),
    ]);
    const lock = await mealLock(request, store, menu);
    if (lock) response.setHeader("Cache-Control", "private, no-store");
    const page = renderMealPage(store, menu, meal, features, kit, lock, await renderReviewList({ productId: meal.id }, menu.kitchen.dateLocale), renderSameKitchen(store, { menu, foodstuffs, except: meal.id }));
    response.status(200).send(page.replace("</body>", renderRatesInit(rates, menu.currency) + (await renderMadeWithEki(store)) + "</body>"));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(status === 404 ? renderNotFound(slug) : renderError());
  }
}

export async function getPublicStoreDirectoryPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "public, max-age=60, s-maxage=300");

  try {
    const page = Number(request.query.page);
    response.status(200).send(renderStoreDirectoryPage(await publicStoresService.listPublicStores(Number.isInteger(page) ? page : 1)));
  } catch (error) {
    pageFailure(request, response, error);
    response.status(500).send(renderError());
  }
}

export async function getPublicStoreProductPage(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const productId = parseProductId(request);
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "public, max-age=60, s-maxage=300");

  try {
    const [store, product, rates, menu] = await Promise.all([
      publicStoresService.getStoreBySlug(slug),
      publicStoresService.getStoreProductById(slug, productId),
      getExchangeRates(),
      // This page is cached for everyone, so it never asks as a follower with early access.
      publicStoresService.getMenu(slug).catch(() => null),
    ]);
    const page = renderProductPage(store, product, await loadWebStoreFeatures(store), renderSameKitchen(store, { menu, foodstuffs: [], except: product.id }));
    response.status(200).send(page.replace("</body>", renderRatesInit(rates, product.currency) + "</body>"));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(status === 404 ? renderNotFound(slug) : renderError());
  }
}

export async function getPublicStoreCartPage(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");

  try {
    const [store, productsResult, menu] = await Promise.all([
      publicStoresService.getStoreBySlug(slug),
      publicStoresService.listStoreProducts(slug, { limit: PAGE_PRODUCTS_LIMIT }),
      publicStoresService.getMenu(slug, { cookie: request.headers.cookie }),
    ]);
    const page = renderCartPage(store, productsResult.items, menu);
    response.status(200).send(page);
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(status === 404 ? renderNotFound(slug) : renderError());
  }
}

export async function getPublicStoreCheckoutPage(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");

  try {
    const [store, productsResult, rates, menu] = await Promise.all([
      publicStoresService.getStoreBySlug(slug),
      publicStoresService.listStoreProducts(slug, { limit: PAGE_PRODUCTS_LIMIT }),
      getExchangeRates(),
      publicStoresService.getMenu(slug, { cookie: request.headers.cookie }),
    ]);
    const promoParam = typeof request.query.promo === "string" ? request.query.promo : undefined;
    const page = renderCheckoutPage(store, productsResult.items, request.query.cancelled === "true", promoParam, await loadWebStoreFeatures(store), menu, menu ? await giftCardBox(menu.currency) : "", await publicStoresService.deliveryCountryNames(store.vendorId));
    const storeCurrency = productsResult.items[0]?.currency ?? menu?.currency ?? "GBP";
    response.status(200).send(page.replace("</body>", renderRatesInit(rates, storeCurrency) + "</body>"));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(status === 404 ? renderNotFound(slug) : renderError());
  }
}

export async function getPublicStoreConfirmedPage(request: Request, response: Response): Promise<void> {
  const slug = parseSlug(request);
  const sessionId = String(request.query.session_id ?? "").trim();
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");

  if (!sessionId) {
    response.status(404).send(renderNotFound(slug));
    return;
  }

  try {
    const [store, { paid, orders, returnPath }, rates] = await Promise.all([
      publicStoresService.getStoreBySlug(slug),
      publicStoresService.getStoreOrdersByCheckoutSession(slug, sessionId),
      getExchangeRates(),
    ]);
    const features = await loadWebStoreFeatures(store);
    let page = paid ? renderConfirmationPage(store, orders, features) : renderUnpaidPage(store, returnPath);
    if (paid) {
      const invite = await renderConfirmationInvite(store, orders.map((order) => order.id), features).catch(() => "");
      // A function, so "$" in a store name or price is never read as a replace pattern.
      page = page.replace("<!--eki-app-invite-->", () => invite);
    }
    if (paid) {
      const pot = await renderFillThePot(slug, orders.map((order) => order.id)).catch(() => "");
      if (pot) page = page.replace("We'll email your receipt.</p>", `We'll email your receipt.</p>${pot}`);
      const gift = await payerGiftSection(orders[0].id, true).catch(() => "");
      if (gift) page = page.replace("We'll email your receipt.</p>", () => `We'll email your receipt.</p>${gift}`);
    }
    response.status(200).send(page.replace("</body>", renderRatesInit(rates, orders[0].currency) + (await renderMadeWithEki(store)) + "</body>"));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(status === 404 ? renderNotFound(slug) : renderError());
  }
}

/** The order page behind a private link. Every wrong or changed link looks the same: not found. */
export async function getPrivateTrackPage(request: Request, response: Response): Promise<void> {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Robots-Tag", "noindex");

  const orderId = readOrderTrackToken(String(request.params.token ?? ""));
  if (!orderId) {
    response.status(404).send(renderOrderNotFound());
    return;
  }
  try {
    // Bookings and event tickets have their own private pages.
    const linked = await homeCookPageData.linkedOrder(orderId);
    if (linked?.bookingId) {
      response.redirect(302, bookingPath(linked.bookingId));
      return;
    }
    if (linked?.sessionId) {
      const tickets = await experiencesService.ticketsFor(orderId);
      if (tickets) {
        const host = linked.vendorId ? await prisma.vendor.findUnique({ where: { id: linked.vendorId }, select: { storeName: true, storeSlug: true } }) : null;
        const finished = tickets.end <= new Date() || tickets.sessionStatus === "CANCELLED";
        response.status(200).send(renderTicketPage(tickets, String(request.params.token), host?.storeName ?? "", linked.orderNumber, {
          storeSlug: host?.storeSlug ?? "", review: tickets.paid ? await renderReviewSection(orderId, String(request.params.token)) : "",
          more: finished && linked.vendorId ? await moreEvents(linked.vendorId, "") : [],
        }));
        return;
      }
    }
    const { store, order, ended, dateChange } = await publicStoresService.getStoreOrderById(orderId);
    const page = renderTrackPage(store, order, ended, await loadWebStoreFeatures(store), dateChange, String(request.params.token), ended ? "" : await renderReviewSection(orderId, String(request.params.token)), ended || order.status === "delivered" ? "" : await payerGiftSection(orderId).catch(() => ""), (ended !== null || order.status === "delivered") && (await canOrderAgain(orderId)));
    response.status(200).send(page.replace("</body>", renderRatesInit(await getExchangeRates(), order.currency) + (await renderMadeWithEki(store)) + "</body>"));
  } catch (error) {
    const status = pageFailure(request, response, error);
    response.status(status).send(status === 404 ? renderOrderNotFound() : renderError());
  }
}

/** Old addresses held only the short order number, which anyone could guess. They now ask for an emailed code. */
export function redirectToFindOrder(_request: Request, response: Response): void {
  response.setHeader("Cache-Control", "no-store");
  response.redirect(302, "/find-order");
}
