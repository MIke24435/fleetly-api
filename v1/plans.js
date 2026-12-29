// Free / Premium / Ultra and the 30-day no-card Premium trial.
// licenses.status stays license liveness (active / revoked / expired /
// refunded / disputed). Billing lives on plan_status and these fields.

export const TRIAL_MS = 30 * 24 * 60 * 60 * 1000;
export const TRIAL_NOTICE_DAYS = [1, 7, 27, 30];
// Premium and Ultra keep the retention window template and membership
// already use. Free is the shortened window.
export const FULL_RETENTION_DAYS = 90;
export const FREE_HISTORY_DAYS = 30;
export const FREE_HISTORY_NOTE = "Older tasks are still saved. They unlock on Premium or Ultra.";
export const PRICING_URL = "https://fleetlybots.com/#pricing";

export const PLAN_CAPS = {
  free: { aiSlots: 2, tasksMonth: 30, retentionDays: 30 },
  premium: { aiSlots: 4, tasksMonth: 300, retentionDays: FULL_RETENTION_DAYS },
  ultra: { aiSlots: null, tasksMonth: 1500, retentionDays: FULL_RETENTION_DAYS },
};

const NEW_TIERS = new Set(["free", "premium", "ultra"]);
const PAID_TIERS = new Set(["premium", "ultra"]);

function asDate(now) {
  if (now instanceof Date) return now;
  const parsed = new Date(now);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function planName(record) {
  return String(record && (record.plan || record.plan_tier) || "").trim().toLowerCase();
}

// Pre-tier keys, and any row that explicitly sets legacy_plan, skip the
// trial clock and keep the access they already had.
export function isLegacyRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (record.legacy_plan) return true;
  if (record.plan_status) return false;
  return !NEW_TIERS.has(planName(record));
}

export function legacyTier(record) {
  const candidates = [
    record && record.plan,
    record && record.plan_tier,
    record && record.legacy_plan,
  ];
  for (const value of candidates) {
    const text = String(value || "").trim();
    if (!text || /^(1|true)$/i.test(text)) continue;
    if (!NEW_TIERS.has(text.toLowerCase())) return text;
  }
  return "template";
}

export function effectiveTier(record, now = new Date()) {
  if (!record) return "free";
  if (isLegacyRecord(record)) return legacyTier(record);
  const status = String(record.plan_status || "").trim().toLowerCase();
  const nowMs = asDate(now).getTime();
  if (status === "held") return "free";
  if (status === "trialing") {
    const ends = Date.parse(record.trial_ends_at || "");
    if (Number.isFinite(ends) && nowMs < ends) return "premium";
    return "free";
  }
  if (status === "active" || status === "past_due") {
    const paid = String(record.paid_tier || "").trim().toLowerCase();
    if (PAID_TIERS.has(paid)) return paid;
    const named = planName(record);
    if (PAID_TIERS.has(named)) return named;
    return "free";
  }
  return "free";
}

export function isTierBilling(record) {
  if (!record || isLegacyRecord(record)) return false;
  const status = String(record.plan_status || "").trim().toLowerCase();
  if (status === "held" || status === "trialing" || status === "active" || status === "past_due" || status === "canceled" || status === "free") {
    return true;
  }
  return NEW_TIERS.has(planName(record));
}

export function trialWindow(now = new Date()) {
  const start = asDate(now);
  return {
    trial_started_at: start.toISOString(),
    trial_ends_at: new Date(start.getTime() + TRIAL_MS).toISOString(),
  };
}

export function trialLicenseRecord({ email, name, now, held }) {
  const created = asDate(now || new Date()).toISOString();
  const window = held ? { trial_started_at: null, trial_ends_at: null } : trialWindow(now || new Date());
  return {
    email: email,
    name: name || "",
    status: "active",
    plan: "premium",
    plan_tier: "premium",
    plan_status: held ? "held" : "trialing",
    trial_started_at: window.trial_started_at,
    trial_ends_at: window.trial_ends_at,
    downgraded_at: null,
    paid_tier: null,
    stripe_price_id: null,
    legacy_plan: null,
    trial_notice_sent: null,
    created: created,
    source: "no_card_trial",
    test: false,
    key_sent_at: held ? null : created,
  };
}

export function startTrialClock(record, now) {
  const window = trialWindow(now || new Date());
  record.plan_status = "trialing";
  record.plan = "premium";
  record.plan_tier = "premium";
  record.trial_started_at = window.trial_started_at;
  record.trial_ends_at = window.trial_ends_at;
  record.key_sent_at = window.trial_started_at;
  return record;
}

export function noticeSentMap(value) {
  if (!value) return {};
  if (typeof value === "object") return Object.assign({}, value);
  const text = String(value).trim();
  if (!text) return {};
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (e) {
      return {};
    }
  }
  const out = {};
  for (const part of text.split(",")) {
    const day = part.trim();
    if (day) out[day] = true;
  }
  return out;
}

export function noticeSentString(map) {
  const keys = Object.keys(map || {}).filter(key => map[key] != null && map[key] !== false);
  keys.sort((a, b) => Number(a) - Number(b));
  if (!keys.length) return null;
  const ordered = {};
  for (const key of keys) ordered[key] = map[key];
  return JSON.stringify(ordered);
}

export function trialAgeDay(startedAt, now) {
  const start = Date.parse(startedAt || "");
  const t = asDate(now).getTime();
  if (!Number.isFinite(start) || t < start) return 0;
  return Math.floor((t - start) / 86400000) + 1;
}

export function dueTrialNotices(sent, ageDay) {
  const already = noticeSentMap(sent);
  return TRIAL_NOTICE_DAYS.filter(day => ageDay >= day && !already[String(day)]);
}

function same(left, right) {
  const a = left == null || left === "" ? null : left;
  const b = right == null || right === "" ? null : right;
  return a === b;
}

export function billingSnapshot(record, now = new Date()) {
  const legacy = isLegacyRecord(record);
  const sent = noticeSentString(noticeSentMap(record && record.trial_notice_sent));
  const status = record && record.plan_status ? String(record.plan_status).trim().toLowerCase() : "";
  // Held keys are unusable, but the stored tier stays the Premium trial they
  // signed up for. Access is gated on plan_status, not on this column.
  const heldTier = !legacy && status === "held"
    ? String((record && (record.plan_tier || record.plan)) || "premium").trim().toLowerCase() || "premium"
    : null;
  return {
    plan_tier: heldTier || effectiveTier(record, now),
    plan_status: legacy ? null : (record && record.plan_status ? String(record.plan_status) : null),
    trial_started_at: record && record.trial_started_at || null,
    trial_ends_at: record && record.trial_ends_at || null,
    downgraded_at: record && record.downgraded_at || null,
    paid_tier: legacy ? null : (record && record.paid_tier || null),
    stripe_price_id: record && record.stripe_price_id || null,
    legacy_plan: legacy ? legacyMarker(record) : null,
    trial_notice_sent: sent,
  };
}

function legacyMarker(record) {
  const explicit = record && record.legacy_plan;
  if (explicit && !/^(1|true)$/i.test(String(explicit))) return String(explicit);
  if (record && record.plan) return String(record.plan);
  if (record && record.plan_tier) return String(record.plan_tier);
  return "legacy";
}

export function billingDrift(row, snap) {
  if (!row || !snap) return true;
  return row.plan_tier !== snap.plan_tier
    || !same(row.plan_status, snap.plan_status)
    || !same(row.trial_started_at, snap.trial_started_at)
    || !same(row.trial_ends_at, snap.trial_ends_at)
    || !same(row.downgraded_at, snap.downgraded_at)
    || !same(row.paid_tier, snap.paid_tier)
    || !same(row.stripe_price_id, snap.stripe_price_id)
    || !same(row.legacy_plan, snap.legacy_plan)
    || !same(row.trial_notice_sent, snap.trial_notice_sent);
}

export function applyTierStatus(record, planStatus, tier, priceId, nowIso) {
  record.plan_status = planStatus;
  if (tier) record.paid_tier = tier;
  if (priceId) record.stripe_price_id = priceId;
  record.legacy_plan = null;
  const effective = effectiveTier(record, nowIso || new Date());
  record.plan = effective;
  record.plan_tier = effective;
  if (planStatus === "free" || planStatus === "canceled") {
    record.downgraded_at = record.downgraded_at || nowIso || new Date().toISOString();
  } else if (planStatus === "active" || planStatus === "past_due") {
    record.downgraded_at = null;
  }
  return record;
}

// License liveness (record.status) is left alone. The key stays active.
export function downgradeToFree(record, nowIso) {
  record.plan_status = "free";
  record.plan = "free";
  record.plan_tier = "free";
  record.downgraded_at = record.downgraded_at || nowIso || new Date().toISOString();
  return record;
}

export function priceIdFromStripeObject(obj) {
  if (!obj || typeof obj !== "object") return "";
  const found = [];
  const push = (value) => {
    if (!value) return;
    if (typeof value === "string") found.push(value);
    else if (value.id) found.push(String(value.id));
  };
  if (obj.metadata && obj.metadata.price_id) push(obj.metadata.price_id);
  push(obj.price);
  const items = obj.items && Array.isArray(obj.items.data) ? obj.items.data : [];
  for (const item of items) {
    if (!item) continue;
    push(item.price);
    push(item.plan);
  }
  const lines = obj.line_items && Array.isArray(obj.line_items.data) ? obj.line_items.data : [];
  for (const line of lines) {
    if (line) push(line.price);
  }
  const invoiceLines = obj.lines && Array.isArray(obj.lines.data) ? obj.lines.data : [];
  for (const line of invoiceLines) {
    if (!line) continue;
    push(line.price);
    push(line.plan);
    if (line.pricing && line.pricing.price_details) push(line.pricing.price_details.price);
  }
  return found.length ? String(found[0]) : "";
}

export function tierForStripePrice(env, priceId) {
  const id = String(priceId || "");
  if (!id || !env) return null;
  const pairs = [
    [env.STRIPE_PRICE_PREMIUM_MONTHLY, "premium"],
    [env.STRIPE_PRICE_PREMIUM_ANNUAL, "premium"],
    [env.STRIPE_PRICE_ULTRA_MONTHLY, "ultra"],
    [env.STRIPE_PRICE_ULTRA_ANNUAL, "ultra"],
  ];
  for (const [configured, tier] of pairs) {
    if (configured && id === String(configured)) return { tier, priceId: id };
  }
  return null;
}

export function monthStartIso(nowIso) {
  const d = new Date(nowIso);
  if (Number.isNaN(d.getTime())) return String(nowIso || "");
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}

export function slotUpgradeMessage(tier, cap) {
  const kept = " This AI was not added, and nothing already connected was removed.";
  if (tier === "free") {
    return "Free includes " + cap + " named AI slots." + kept
      + " Upgrade to Premium for 4 slots or Ultra for all supported AIs at " + PRICING_URL + ".";
  }
  if (tier === "premium") {
    return "Premium includes " + cap + " named AI slots." + kept
      + " Upgrade to Ultra for all supported AIs at " + PRICING_URL + ".";
  }
  return "This plan has no open AI slot." + kept;
}

export function taskUpgradeMessage(tier, cap) {
  const kept = " This task was not queued. Existing tasks are unchanged and you can still read them.";
  if (tier === "free") {
    return "Free includes " + cap + " tasks per month." + kept
      + " Upgrade to Premium for 300 tasks a month or Ultra for 1,500 at " + PRICING_URL + ".";
  }
  if (tier === "premium") {
    return "Premium includes " + cap + " tasks per month." + kept
      + " Upgrade to Ultra for 1,500 tasks a month at " + PRICING_URL + ".";
  }
  return "Ultra includes " + cap + " tasks per month." + kept
    + " That fair-use cap resets next month.";
}
