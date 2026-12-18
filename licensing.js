// License decisions that do not touch KV or Stripe. The worker applies them.

export const TEMPLATE_AMOUNT_CENTS = 4900;
export const MEMBERSHIP_AMOUNT_CENTS = 800; // $8/mo Updates & Support (was $6/mo membership). Refund classification keys off this amount.

// Countries Fleetly will not sell into at launch. One list so it can be
// removed in a single place. EU 27, plus the rest of the EEA (Iceland,
// Liechtenstein, Norway), the UK, UK crown dependencies, and EU outermost
// regions that Stripe bills under their own codes. Switzerland stays off
// the list. Stripe country codes are ISO 3166-1 alpha-2: the UK is GB,
// Greece is GR. UK and EL are accepted by normalizeBuyerCountry and are
// not second entries.
//
// Stripe Checkout cannot reject a billing country when the session is
// created. allowed_countries applies to shipping only, and Fleetly does
// not collect a shipping address. The worker enforces this list on
// checkout.session.completed, before any license is written or emailed.
export const BLOCKED_BUYER_COUNTRIES = Object.freeze([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR",
  "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK",
  "SI", "ES", "SE",
  "IS", "LI", "NO",
  "GB",
  // UK crown dependencies and EU outermost regions.
  "GG", "JE", "IM", "GI", "AX", "GP", "MQ", "GF", "RE", "YT",
]);

const BLOCKED_BUYER_COUNTRY_SET = new Set(BLOCKED_BUYER_COUNTRIES);

export function normalizeBuyerCountry(value) {
  const code = String(value == null ? "" : value).trim().toUpperCase();
  if (code === "UK") return "GB";
  if (code === "EL") return "GR";
  return code;
}

export function isBlockedBuyerCountry(value) {
  const code = normalizeBuyerCountry(value);
  return code.length === 2 && BLOCKED_BUYER_COUNTRY_SET.has(code);
}

// Billing address, shipping address, card issuing country, and the
// billing country stored on the payment method. Any one match refuses
// the sale. A missing country is not a match.
export function buyerRegionBlock(signals) {
  const src = signals || {};
  const countries = [];
  for (const field of ["billing", "shipping", "card", "paymentMethodBilling"]) {
    const code = normalizeBuyerCountry(src[field]);
    if (!isBlockedBuyerCountry(code) || countries.includes(code)) continue;
    countries.push(code);
  }
  return { blocked: countries.length > 0, countries: countries };
}

export function checkoutAddressCountries(session) {
  const details = session && session.customer_details;
  const billing = details && details.address && details.address.country || "";
  const collected = session && session.collected_information && session.collected_information.shipping_details;
  const shippingAddress = (collected && collected.address)
    || (session && session.shipping_details && session.shipping_details.address)
    || (session && session.shipping && session.shipping.address)
    || null;
  return {
    billing: billing,
    shipping: shippingAddress && shippingAddress.country || "",
  };
}

// Buyer-facing copy. Short, and it does not say the block is permanent.
export function regionRefusalEmail(refunded) {
  const subject = "Fleetly isn't available in your region yet";
  const text = refunded
    ? "Thanks for your order. Fleetly isn't available in your region yet, so we've refunded this payment. It will go back to your original payment method.\n\n— The Fleetly team"
    : "Thanks for your order. Fleetly isn't available in your region yet.\n\n— The Fleetly team";
  const html = refunded
    ? "<p>Thanks for your order. Fleetly isn't available in your region yet, so we've refunded this payment. It will go back to your original payment method.</p><p>— The Fleetly team</p>"
    : "<p>Thanks for your order. Fleetly isn't available in your region yet.</p><p>— The Fleetly team</p>";
  return { subject: subject, text: text, html: html };
}

// Dashboard-only defense in depth. Custom Radar rules need Radar for
// Fraud Teams. The checkout webhook withholds the key when this rule is
// off or a payment gets through. Paste the returned line under
// Radar → Rules → Block.
// Basil invoices (2025-07-30, the version this worker pins) omit
// invoice.payment_intent. The payment sits on invoice.payments[] as an
// InvoicePayment: payment.payment_intent, or payment.charge when that
// is the only id.
export function paymentRefFromInvoice(invoice) {
  const payments = invoice && invoice.payments;
  const rows = Array.isArray(payments) ? payments
    : (payments && Array.isArray(payments.data) ? payments.data : []);
  let paymentIntent = "";
  let charge = "";
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const payment = row.payment && typeof row.payment === "object" ? row.payment : row;
    const status = String(row.status || "");
    if (status && status !== "paid" && status !== "open") continue;
    const pi = idOf(payment.payment_intent);
    const ch = idOf(payment.charge);
    if (status === "paid" && pi) return { paymentIntent: pi, charge: ch };
    if (pi && !paymentIntent) paymentIntent = pi;
    if (ch && !charge) charge = ch;
  }
  if (!paymentIntent && invoice) paymentIntent = idOf(invoice.payment_intent);
  if (!charge && invoice) charge = idOf(invoice.charge);
  return { paymentIntent: paymentIntent, charge: charge };
}

function idOf(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  return value.id || "";
}

// Basil invoices (2025-07-30) moved the subscription off invoice.subscription
// onto invoice.parent.subscription_details.subscription. Older invoices
// still use the top-level field.
export function subscriptionIdFromInvoice(invoice) {
  if (!invoice || typeof invoice !== "object") return "";
  const parent = invoice.parent;
  const details = parent && parent.subscription_details;
  const fromParent = idOf(details && details.subscription);
  if (fromParent) return fromParent;
  return idOf(invoice.subscription);
}

export function regionRadarBlockRule() {
  const list = BLOCKED_BUYER_COUNTRIES.map(code => "'" + code.toLowerCase() + "'").join(", ");
  return "Block if :card_country: IN (" + list + ") OR :billing_address_country: IN (" + list + ")";
}

// A $49 checkout is the template purchase. Stripe Tax can push the
// charged total above $49 (e.g. $50.47 in Maryland), so the pre-tax
// subtotal is the stable signal: amount_subtotal stays 4900 with or
// without tax. Sessions that carry no subtotal fall back to the total.
export function isTemplateCheckout(session) {
  if (!session) return false;
  const subtotal = Number(session.amount_subtotal);
  const amount = subtotal > 0 ? subtotal : Number(session.amount_total);
  return amount === TEMPLATE_AMOUNT_CENTS;
}

const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function licenseEnding(key) {
  return String(key || "").slice(-4);
}

export function makeLicenseKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let s = "";
  for (const b of bytes) s += KEY_ALPHABET[b % KEY_ALPHABET.length];
  return "FL-" + s.slice(0, 5) + "-" + s.slice(5);
}

export function isActiveLicense(record) {
  return !!(record && record.status === "active");
}

export function stripeId(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  return value.id || "";
}

// A second template purchase while the key is already active must not move
// the purchase date forward. A revoked key that is bought again starts a
// new window. Subscriptions never move the date.
export function nextPurchaseDate(record, mode, today, isNew) {
  if (mode === "subscription") {
    return (record && record.purchased) || today;
  }
  if (!isNew && record && record.status === "active" && record.purchased) {
    return record.purchased;
  }
  return today;
}

export function ownsTemplateAfterCheckout(record, mode, includesTemplate) {
  if (includesTemplate) return true;
  if (mode !== "subscription") return true;
  if (!record) return false;
  if (record.owns_template === true) return true;
  // Records written before owns_template existed still own the template
  // when that is the plan on file.
  if (record.plan === "template") return true;
  return false;
}

// Full refund of the template purchase revokes the key. Any refund of a
// membership charge only drops the plan. Receipt email is not an input.
export function classifyRefund(charge, mapping, resolvedInvoiceId) {
  const amount = Number(charge && charge.amount) || 0;
  const refundedAmount = Number(charge && charge.amount_refunded) || 0;
  const full = !!(charge && (charge.refunded === true || (amount > 0 && refundedAmount >= amount)));
  const product = (mapping && mapping.product) || inferRefundProduct(charge, resolvedInvoiceId);
  if (product === "template") {
    if (full) return { action: "revoke", product: "template" };
    return { action: "ignore", reason: "partial_template_refund", product: "template" };
  }
  if (product === "membership") {
    if (refundedAmount > 0 || full) return { action: "drop_membership", product: "membership" };
    return { action: "ignore", reason: "no_refund_amount", product: "membership" };
  }
  if (product === "premium" || product === "ultra") {
    if (refundedAmount > 0 || full) return { action: "drop_paid_tier", product: product };
    return { action: "ignore", reason: "no_refund_amount", product: product };
  }
  return { action: "ignore", reason: "unknown_charge", product: "" };
}

function inferRefundProduct(charge, resolvedInvoiceId) {
  if (!charge) return "";
  // A $49 charge is the template even when it arrives on a subscription
  // invoice (the $49 one-time price plus the $8/mo updates subscription).
  // With Stripe Tax a $49 purchase totals $50.47 (5047 cents), so the
  // check is a floor, not an exact amount.
  if (Number(charge.amount) >= TEMPLATE_AMOUNT_CENTS) return "template";
  // resolvedInvoiceId comes from the basil invoice_payments list
  // (stripe-node 18.4.0, API version 2025-07-30.basil). Charge has no
  // invoice field in that version, so a leftover charge.invoice is ignored.
  if (resolvedInvoiceId) return "membership";
  if (Number(charge.amount) === MEMBERSHIP_AMOUNT_CENTS) return "membership";
  return "";
}

// past_due and unpaid match cancellation: the key stays active on the
// template plan. Restoring "active" puts the membership back.
export function planForSubscriptionStatus(status) {
  if (status === "past_due" || status === "unpaid" || status === "canceled" || status === "cancelled") {
    return "template";
  }
  if (status === "active" || status === "trialing") return "membership";
  return null;
}

export function redactLicenseKey(value, key) {
  const text = value == null ? "" : String(value);
  if (!key || key.length <= 4 || !text.includes(key)) return text;
  return text.split(key).join(licenseEnding(key));
}

export function publicLicenseView(record, key, test) {
  const rec = record || {};
  const view = {
    ok: true,
    license_ending: licenseEnding(key),
    test: !!(test || rec.test),
    email: redactLicenseKey(rec.email || "", key),
    name: redactLicenseKey(rec.name || "", key),
    status: rec.status || "",
    plan: rec.plan || "",
    purchased: rec.purchased || "",
    created: redactLicenseKey(rec.created || "", key),
    stripe_customer: redactLicenseKey(rec.stripe_customer || "", key),
    revoked_at: rec.revoked_at || "",
    revoke_reason: redactLicenseKey(rec.revoke_reason || "", key),
    note: redactLicenseKey(rec.note || "", key),
    owns_template: rec.owns_template === true,
    rotated_to_ending: rec.rotated_to_ending || "",
  };
  const blob = JSON.stringify(view);
  if (key && key.length > 4 && blob.includes(key)) {
    throw new Error("lookup leaked a full license key");
  }
  return view;
}

// Operator lookup by Stripe customer or checkout session. Same masking
// as publicLicenseView: the full key is never a field, and any copy of
// it inside a reason or timestamp is replaced with the last 4 characters.
export function stripeLookupView(record, key, test) {
  const rec = record || {};
  const plan = rec.plan || "";
  const view = {
    ok: true,
    license_ending: licenseEnding(key),
    test: !!(test || rec.test),
    status: rec.status || "",
    revoke_reason: redactLicenseKey(rec.revoke_reason || "", key),
    dispute_reason: redactLicenseKey(rec.dispute_reason || "", key),
    membership: {
      state: plan === "membership" ? "active" : "ended",
      plan: plan,
      schedule_cancelled: rec.updates_schedule_cancelled === true,
      schedule_released: rec.updates_schedule_released === true,
    },
    timestamps: {
      created: redactLicenseKey(rec.created || "", key),
      purchased: redactLicenseKey(rec.purchased || "", key),
      revoked_at: redactLicenseKey(rec.revoked_at || "", key),
      disputed_at: redactLicenseKey(rec.disputed_at || "", key),
      updates_first_bill: redactLicenseKey(rec.updates_first_bill || "", key),
    },
  };
  const blob = JSON.stringify(view);
  if (key && key.length > 4 && blob.includes(key)) {
    throw new Error("lookup leaked a full license key");
  }
  return view;
}

export function cancellationHtml(key, lines) {
  const ending = licenseEnding(key);
  const body = (lines || []).map(line => "<p>" + line + "</p>").join("");
  const html = body
    + "<p>Key ending <strong>" + ending + "</strong>.</p>"
    + "<p>— The Fleetly team</p>";
  if (key && key.length > 4 && html.includes(key)) {
    throw new Error("email leaked a full license key");
  }
  return html;
}

export async function secretsMatch(provided, secret) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(provided || ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(secret || ""))),
  ]);
  const hex = (buf) => [...new Uint8Array(buf)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return timedEqual(hex(a), hex(b));
}

export function timedEqual(a, b) {
  const left = String(a);
  const right = String(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export async function adminAuthorized(provided, secret) {
  if (!secret) return false;
  return secretsMatch(provided || "", secret);
}

export { canonicalizeEmail } from "./v1/signup-abuse.js";
