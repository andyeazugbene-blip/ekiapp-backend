// Transactional email templates.
// All amounts are in cents — format before rendering.

function formatAmount(cents: number, currency: string): string {
  const symbols: Record<string, string> = { usd: "$", gbp: "£", eur: "€", ngn: "₦" };
  const symbol = symbols[currency.toLowerCase()] ?? currency.toUpperCase() + " ";
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function baseLayout(content: string): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f9fafb; padding: 40px 20px;">
  <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border-radius: 12px; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
    ${content}
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;">
    <p style="font-size: 12px; color: #9ca3af; text-align: center;">Eki Marketplace</p>
  </div>
</body>
</html>`.trim();
}

/**
 * Format cents to display string (e.g. "£15.50")
 */
export function formatAmountDisplay(cents: number, currency: string): string {
  const symbols: Record<string, string> = { usd: "$", gbp: "£", eur: "€", ngn: "₦" };
  const symbol = symbols[currency.toLowerCase()] ?? currency.toUpperCase() + " ";
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

export const emailTemplates = {
  /** Sent when the account a seller is paid into changes, so a stolen login can't move it quietly. */
  bankAccountChanged(params: { name: string | null; bankName: string; last4: string }) {
    return {
      subject: "Your Eki bank account was changed",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Your bank account was changed</h2>
        <p style="color: #374151;">Hi ${escapeHtml(params.name?.trim() || "there")},</p>
        <p style="color: #374151;">Your store's earnings will now go to <strong>${escapeHtml(params.bankName)}</strong>, account ending ${escapeHtml(params.last4)}.</p>
        <p style="color: #374151;">If this wasn't you, change your password now and contact Eki support from the app.</p>
      `),
    };
  },

  adminInvite(params: { name: string; inviterName: string; roleName: string; setPasswordUrl: string; expiresHours: number }): { subject: string; html: string } {
    return {
      subject: "You have been invited to the Eki admin panel",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Welcome to the Eki admin panel</h2>
        <p style="color: #374151;">Hi ${escapeHtml(params.name)},</p>
        <p style="color: #374151;">${escapeHtml(params.inviterName)} invited you as <strong>${escapeHtml(params.roleName)}</strong>. Set your password to get started. You will also be asked to set up two-factor authentication on first sign-in.</p>
        <a href="${params.setPasswordUrl}" style="display: inline-block; background: #096B4A; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Set your password</a>
        <p style="color: #6b7280; font-size: 14px;">This link expires in ${params.expiresHours} hours and can be used once. If you were not expecting this invitation, ignore this email.</p>
      `),
    };
  },

  // Phase 3 fix: admin broadcast previously had no email channel at all
  // (in_app/push/sms only) — this is the missing template, subject/body are
  // free-text admin input so both are escaped before interpolation.
  // footerHtml is trusted, server-built markup (the marketing unsubscribe link).
  adminBroadcast(params: { subject: string; body: string; footerHtml?: string }): { subject: string; html: string } {
    return {
      subject: params.subject,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">${escapeHtml(params.subject)}</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.body)}</p>
        ${params.footerHtml ?? ""}
      `),
    };
  },

  /** Something changed on a buyer's order. Everything here can hold a seller's own words, so all of it is escaped. */
  /** A plain note to a seller about their own store, with no link to follow. */
  sellerNotice(params: { title: string; body: string; storeName: string }): { subject: string; html: string } {
    return {
      subject: params.title.replace(/[\r\n]+/g, " "),
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">${escapeHtml(params.title)}</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.body)}</p>
        <p style="color: #374151;">Open the Eki app and go to Membership to see the details.</p>
        <p style="font-size: 12px; color: #6b7280;">About your store ${escapeHtml(params.storeName)} on Eki.</p>
      `),
    };
  },

  /** A message the buyer asked for once. It says so, and offers no further marketing. */
  oneTimeAlert(params: { title: string; body: string; storeName: string; url: string; button: string; withdrawUrl: string }): { subject: string; html: string } {
    return {
      subject: `${params.storeName}: ${params.title}`.replace(/[\r\n]+/g, " "),
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">${escapeHtml(params.title)}</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.body)}</p>
        <a href="${escapeHtml(params.url)}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">${escapeHtml(params.button)}</a>
        <p style="font-size: 12px; color: #6b7280;">Sent by Eki on behalf of ${escapeHtml(params.storeName)}, because you asked for this one email. We won't send more unless you choose to follow the store. <a href="${escapeHtml(params.withdrawUrl)}" style="color: #6b7280;">Didn't ask for this?</a></p>
      `),
    };
  },

  orderUpdate(params: { title: string; body: string; orderNumber: string; storeName: string; url: string; button: string; what?: "Order" | "Booking" }): { subject: string; html: string } {
    return {
      subject: `${params.title} (${params.orderNumber})`.replace(/[\r\n]+/g, " "),
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">${escapeHtml(params.title)}</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.body)}</p>
        <a href="${escapeHtml(params.url)}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">${escapeHtml(params.button)}</a>
        <p style="font-size: 12px; color: #6b7280;">${params.what ?? "Order"} ${escapeHtml(params.orderNumber)} with ${escapeHtml(params.storeName)}. This link is private. Anyone who has it can see this ${(params.what ?? "Order").toLowerCase()}.</p>
      `),
    };
  },

  storeAnswer(params: { storeName: string; text: string; url: string }): { subject: string; html: string } {
    return {
      subject: `${params.storeName} answered you`.replace(/[\r\n]+/g, " "),
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">${escapeHtml(params.storeName)} answered you</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.text)}</p>
        <a href="${escapeHtml(params.url)}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Write back</a>
        <p style="font-size: 12px; color: #6b7280;">You asked ${escapeHtml(params.storeName)} a question on Eki. This link is private. Anyone who has it can read these messages.</p>
      `),
    };
  },

  mealBox(params: { title: string; body: string; boxName: string; storeName: string; url: string; button: string }): { subject: string; html: string } {
    return {
      subject: params.title.replace(/[\r\n]+/g, " "),
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">${escapeHtml(params.title)}</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.body)}</p>
        <a href="${escapeHtml(params.url)}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">${escapeHtml(params.button)}</a>
        <p style="font-size: 12px; color: #6b7280;">${escapeHtml(params.boxName)} from ${escapeHtml(params.storeName)}. Skip, pause or cancel with this link. It is private: anyone who has it can change this meal box.</p>
      `),
    };
  },

  sellerOffer(params: { storeName: string; storeUrl: string; message: string; unsubscribeUrl: string }): { subject: string; html: string } {
    return {
      subject: `An offer from ${params.storeName.replace(/[\r\n]+/g, " ")}`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">An offer from ${escapeHtml(params.storeName)}</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.message)}</p>
        <a href="${escapeHtml(params.storeUrl)}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Visit the store</a>
        <p style="font-size: 12px; color: #6b7280;">You ticked a box at checkout to get emails from ${escapeHtml(params.storeName)}. <a href="${escapeHtml(params.unsubscribeUrl)}" style="color: #6b7280;">Unsubscribe from this store</a></p>
      `),
    };
  },

  /** A seller's campaign, with live facts added by Eki. */
  sellerCampaign(params: { storeName: string; title: string; message: string; fact: string | null; codeLine: string | null; button: string; url: string; unsubscribeUrl: string }): { subject: string; html: string } {
    const store = params.storeName.replace(/[\r\n]+/g, " ");
    return {
      subject: `${store}: ${params.title.replace(/[\r\n]+/g, " ")}`,
      html: baseLayout(`
        <p style="color: #6b7280; margin: 0 0 4px;">From ${escapeHtml(params.storeName)}</p>
        <h2 style="color: #111827; margin: 0 0 16px;">${escapeHtml(params.title)}</h2>
        <p style="color: #374151; white-space: pre-wrap;">${escapeHtml(params.message)}</p>
        ${params.fact ? `<p style="color: #111827; font-weight: 600;">${escapeHtml(params.fact)}</p>` : ""}
        ${params.codeLine ? `<p style="color: #111827; font-weight: 600;">${escapeHtml(params.codeLine)}</p>` : ""}
        <a href="${escapeHtml(params.url)}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">${escapeHtml(params.button)}</a>
        <p style="font-size: 12px; color: #6b7280;">You ticked a box at checkout to get emails from ${escapeHtml(params.storeName)}. <a href="${escapeHtml(params.unsubscribeUrl)}" style="color: #6b7280;">Unsubscribe from this store</a></p>
      `),
    };
  },

  /** Handbook: the one reminder, day 7 after a web order, only to buyers who ticked that store's email box. */
  appWelcomeReminder(params: { storeName: string; offer: string | null; until: string; getAppUrl: string; unsubscribeUrl: string }): { subject: string; html: string } {
    const store = params.storeName.replace(/[\r\n]+/g, " ");
    return {
      subject: params.offer ? `${params.offer} your next order from ${store}` : `Follow ${store} in the Eki app`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Get more from ${escapeHtml(params.storeName)}</h2>
        ${params.offer ? `<p style="color: #374151;">${escapeHtml(params.storeName)} is giving you <strong>${escapeHtml(params.offer)}</strong> your next order in the Eki app, until ${escapeHtml(params.until)}.</p>` : ""}
        <p style="color: #374151;">In the app you get live updates at every step, hear first about new cooking days and can reorder in one tap. Choose "Ordered on the web?" and use this email address to bring your order in.</p>
        <a href="${escapeHtml(params.getAppUrl)}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Get the Eki app</a>
        <p style="font-size: 12px; color: #6b7280;">You ticked a box at checkout to get emails from ${escapeHtml(params.storeName)}. This is the only reminder. <a href="${escapeHtml(params.unsubscribeUrl)}" style="color: #6b7280;">Unsubscribe from this store</a></p>
      `),
    };
  },

  passwordReset(params: { name: string; resetUrl: string }): { subject: string; html: string } {
    return {
      subject: "Reset your password",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Reset your password</h2>
        <p style="color: #374151;">Hi ${params.name},</p>
        <p style="color: #374151;">We received a request to reset your password. Click the button below to choose a new one:</p>
        <a href="${params.resetUrl}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Reset Password</a>
        <p style="color: #6b7280; font-size: 14px;">This link expires in 1 hour. If you didn't request this, you can safely ignore this email.</p>
      `),
    };
  },

  orderConfirmation(params: {
    name: string;
    orderNumber: string;
    totalAmount: number;
    currency: string;
    itemCount: number;
  }): { subject: string; html: string } {
    return {
      subject: `Order confirmed: ${params.orderNumber}`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Order Confirmed! 🎉</h2>
        <p style="color: #374151;">Hi ${params.name},</p>
        <p style="color: #374151;">Your order <strong>${params.orderNumber}</strong> has been confirmed.</p>
        <div style="background: #f3f4f6; border-radius: 8px; padding: 16px; margin: 16px 0;">
          <p style="margin: 0; color: #374151;"><strong>Items:</strong> ${params.itemCount}</p>
          <p style="margin: 8px 0 0; color: #374151;"><strong>Total:</strong> ${formatAmount(params.totalAmount, params.currency)}</p>
        </div>
        <p style="color: #6b7280; font-size: 14px;">We'll notify you when your order ships.</p>
      `),
    };
  },

  paymentConfirmation(params: {
    name: string;
    email: string;
    orderNumber: string;
    totalAmount: number;
    currency: string;
    itemCount: number;
    storeName: string;
    storeSupportEmail?: string;
    /** Private tracking page, for orders placed on the website. */
    trackUrl?: string;
    /** Web orders only: one line inviting to the app, with the seller's welcome offer when on. */
    appInvite?: { offer: string | null; url: string };
    /** Home Cook: when and where the food changes hands. */
    handover?: { label: string; when: string; address: string | null; place?: string | null; group?: string | null; note: string | null } | null;
    /** The food is for someone else: the page the payer sends them. It has no prices. */
    gift?: { recipientName: string; url: string } | null;
  }): { subject: string; html: string } {
    const { handover, gift } = params;
    return {
      subject: `🧾 Payment received — ${params.orderNumber}`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Payment Received ✅</h2>
        <p style="color: #374151;">Thank you for your purchase, <strong>${params.name}</strong>!</p>
        <p style="color: #374151;">We have received your payment of <strong>${formatAmount(params.totalAmount, params.currency)}</strong> for order <strong>${params.orderNumber}</strong>.</p>
        <div style="background: #f3f4f6; border-radius: 12px; padding: 20px; margin: 16px 0;">
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 6px 0; color: #6b7280;">Store</td><td style="padding: 6px 0; text-align: right; font-weight: 600; color: #111827;">${params.storeName}</td></tr>
            <tr><td style="padding: 6px 0; color: #6b7280;">Items</td><td style="padding: 6px 0; text-align: right; font-weight: 600; color: #111827;">${params.itemCount}</td></tr>
            <tr><td style="padding: 6px 0; border-top: 1px solid #e5e7eb; color: #6b7280;">Amount paid</td><td style="padding: 6px 0; border-top: 1px solid #e5e7eb; text-align: right; font-weight: 700; font-size: 18px; color: #059669;">${formatAmount(params.totalAmount, params.currency)}</td></tr>
          </table>
        </div>
        ${handover ? `<div style="border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; margin: 16px 0;">
          <p style="color: #111827; font-weight: 700; margin: 0 0 6px;">${escapeHtml(handover.label)}: ${escapeHtml(handover.when)}</p>
          ${handover.group ? `<p style="color: #374151; margin: 0 0 6px;">Part of ${escapeHtml(handover.group)}</p>` : ""}
          ${handover.place ? `<p style="color: #374151; font-weight: 600; margin: 0 0 6px;">${escapeHtml(handover.place)}</p>` : ""}
          ${handover.address ? `<p style="color: #374151; margin: 0 0 6px;">${escapeHtml(handover.address)}</p>` : ""}
          ${handover.note ? `<p style="color: #374151; margin: 0; white-space: pre-wrap;">${escapeHtml(handover.note)}</p>` : ""}
        </div>` : ""}
        ${gift ? `<div style="border: 1px solid #2D6654; border-radius: 12px; padding: 20px; margin: 16px 0;">
          <p style="color: #111827; font-weight: 700; margin: 0 0 6px;">Your gift for ${escapeHtml(gift.recipientName)}</p>
          <p style="color: #374151; margin: 0 0 6px;">Send them this page. It shows the food, allergens, time and code, and no prices. We don't contact them.</p>
          <p style="margin: 0; overflow-wrap: anywhere;"><a href="${gift.url}" style="color: #2D6654; font-weight: 600;">${gift.url}</a></p>
        </div>` : ""}
        <p style="color: #6b7280; font-size: 14px;">${handover ? "The cook is getting your food ready." : "The vendor will prepare your order and notify you when it ships."}${params.trackUrl ? "" : " You can track your order status in the app."}</p>
        ${params.trackUrl ? `<a href="${params.trackUrl}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 8px 0 16px;">Track my order</a>
        <p style="color: #6b7280; font-size: 13px;">This link is private. Anyone who has it can see this order.</p>` : ""}
        ${params.appInvite ? `<p style="color: #374151; font-size: 14px;"><a href="${params.appInvite.url}" style="color: #2D6654; font-weight: 600;">${params.appInvite.offer ? `Track live and get ${escapeHtml(params.appInvite.offer)} your next order in the Eki app.` : "Track live in the Eki app."}</a></p>` : ""}
        ${params.storeSupportEmail ? `<p style="color: #6b7280; font-size: 14px;">For questions about this order, contact <a href="mailto:${params.storeSupportEmail}" style="color: #2D6654;">${params.storeSupportEmail}</a>.</p>` : ""}
      `),
    };
  },

  orderShipped(params: {
    name: string;
    orderNumber: string;
    trackingNumber?: string;
    carrier?: string;
  }): { subject: string; html: string } {
    const trackingInfo = params.trackingNumber
      ? `<p style="color: #374151;"><strong>Tracking:</strong> ${params.trackingNumber}${params.carrier ? ` (${params.carrier})` : ""}</p>`
      : "";
    return {
      subject: `Your order ${params.orderNumber} has shipped`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Your order is on its way! 📦</h2>
        <p style="color: #374151;">Hi ${params.name},</p>
        <p style="color: #374151;">Great news — your order <strong>${params.orderNumber}</strong> has been dispatched.</p>
        ${trackingInfo}
        <p style="color: #6b7280; font-size: 14px;">You'll receive another email when it's delivered.</p>
      `),
    };
  },

  vendorNewOrder(params: {
    storeName: string;
    orderNumber: string;
    totalAmount: number;
    currency: string;
    buyerName: string;
  }): { subject: string; html: string } {
    return {
      subject: `New order: ${params.orderNumber}`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">New Order Received! 🛒</h2>
        <p style="color: #374151;">Hi ${params.storeName},</p>
        <p style="color: #374151;">You have a new order from <strong>${params.buyerName}</strong>.</p>
        <div style="background: #f3f4f6; border-radius: 8px; padding: 16px; margin: 16px 0;">
          <p style="margin: 0; color: #374151;"><strong>Order:</strong> ${params.orderNumber}</p>
          <p style="margin: 8px 0 0; color: #374151;"><strong>Amount:</strong> ${formatAmount(params.totalAmount, params.currency)}</p>
        </div>
        <p style="color: #6b7280; font-size: 14px;">Please confirm and process this order promptly.</p>
      `),
    };
  },

  payoutApproved(params: {
    name: string;
    amount: number;
    currency: string;
    netAmount: number;
    feeAmount: number;
    payoutId: string;
    storeName: string;
  }): { subject: string; html: string } {
    return {
      subject: `✅ Payout Receipt — ${formatAmount(params.netAmount, params.currency)} approved`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Payout Receipt ✅</h2>
        <p style="color: #374151;">Hi ${params.name},</p>
        <p style="color: #374151;">Your payout from <strong>${params.storeName}</strong> has been approved.</p>
        <div style="background: #f3f4f6; border-radius: 12px; padding: 24px; margin: 16px 0;">
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px 0; color: #6b7280;">Reference</td><td style="padding: 8px 0; text-align: right; font-weight: 600; color: #111827;">${params.payoutId.slice(0, 12).toUpperCase()}</td></tr>
            <tr><td style="padding: 8px 0; border-top: 1px solid #e5e7eb; color: #6b7280;">Gross amount</td><td style="padding: 8px 0; border-top: 1px solid #e5e7eb; text-align: right; color: #111827;">${formatAmount(params.amount, params.currency)}</td></tr>
            <tr><td style="padding: 8px 0; border-top: 1px solid #e5e7eb; color: #6b7280;">Withdrawal fee</td><td style="padding: 8px 0; border-top: 1px solid #e5e7eb; text-align: right; color: #dc2626;">-${formatAmount(params.feeAmount, params.currency)}</td></tr>
            <tr><td style="padding: 12px 0 8px; border-top: 2px solid #111827; font-weight: 700; color: #111827;">Net amount</td><td style="padding: 12px 0 8px; border-top: 2px solid #111827; text-align: right; font-weight: 700; font-size: 18px; color: #059669;">${formatAmount(params.netAmount, params.currency)}</td></tr>
          </table>
        </div>
        <p style="color: #6b7280; font-size: 14px;">This amount will be sent to your registered payout method. Processing typically takes 1–3 business days.</p>
        <p style="color: #9ca3af; font-size: 12px; margin-top: 16px;">Receipt #${params.payoutId} · Eki Marketplace</p>
      `),
    };
  },

  lowStockAlert(params: {
    storeName: string;
    products: { title: string; stock: number }[];
  }): { subject: string; html: string } {
    const productList = params.products
      .map((p) => `<li style="color: #374151;">${p.title} — <strong>${p.stock} left</strong></li>`)
      .join("");
    return {
      subject: `Low stock alert: ${params.products.length} product(s)`,
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Low Stock Alert ⚠️</h2>
        <p style="color: #374151;">Hi ${params.storeName},</p>
        <p style="color: #374151;">The following products are running low:</p>
        <ul style="padding-left: 20px;">${productList}</ul>
        <p style="color: #6b7280; font-size: 14px;">Consider restocking to avoid missed sales.</p>
      `),
    };
  },

  welcomeBuyer(params: { name: string }): { subject: string; html: string } {
    return {
      subject: "Welcome to Eki Marketplace!",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Welcome, ${params.name}! 🎉</h2>
        <p style="color: #374151;">Thanks for joining Eki Marketplace. You can now browse authentic African foodstuff from verified vendors and have it delivered to your door.</p>
        <p style="color: #374151;">Happy shopping!</p>
      `),
    };
  },

  welcomeVendor(params: { name: string }): { subject: string; html: string } {
    return {
      subject: "Welcome to Eki Seller",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Welcome, ${params.name}!</h2>
        <p style="color: #374151;">Thanks for joining Eki as a vendor. Your seller account is ready for store setup, product listings, delivery zones, verification, and public store sharing.</p>
        <p style="color: #374151;">Open the app to complete your store profile and start selling securely.</p>
      `),
    };
  },

  vendorInvite(params: { email: string; inviteUrl: string }): { subject: string; html: string } {
    return {
      subject: "You're invited to sell on Eki",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">You're invited to sell on Eki</h2>
        <p style="color: #374151;">Hi,</p>
        <p style="color: #374151;">Eki's marketplace team has invited you to open a vendor store on Eki — list products, manage orders, and reach buyers directly from the app.</p>
        <a href="${params.inviteUrl}" style="display: inline-block; background: #2D6654; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Get Started</a>
        <p style="color: #6b7280; font-size: 14px;">Download the app and sign up as a vendor with this email address (${params.email}) to get started.</p>
      `),
    };
  },

  vendorVerified(params: { storeName: string }): { subject: string; html: string } {
    return {
      subject: "Your store has been verified!",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">You're Verified! ✅</h2>
        <p style="color: #374151;">Hi ${params.storeName},</p>
        <p style="color: #374151;">Congratulations! Your store has been verified. You can now list products and start selling on Eki Marketplace.</p>
      `),
    };
  },

  otpVerification(params: { code: string }): { subject: string; html: string; text: string } {
    return {
      subject: "Your Eki verification code",
      html: baseLayout(`
        <h2 style="color: #111827; margin: 0 0 16px;">Verification Code</h2>
        <p style="color: #374151;">Use the code below to verify your email address:</p>
        <div style="background: #f3f4f6; border-radius: 8px; padding: 24px; margin: 16px 0; text-align: center;">
          <span style="font-size: 32px; font-weight: 700; letter-spacing: 6px; color: #111827;">${params.code}</span>
        </div>
        <p style="color: #6b7280; font-size: 14px;">This code expires in 10 minutes. If you didn't request this, you can safely ignore this email.</p>
      `),
      text: `Your Eki verification code is: ${params.code}\n\nThis code expires in 10 minutes. If you didn't request this, you can safely ignore this email.\n\nEki Marketplace`,
    };
  },
};
