// Preview-only QA hooks. Fail closed: production, a missing FLEETLY_ENV,
// or any PREVIEW_TEST_HOOKS value other than the exact string "on" leaves
// every hook inert. KV and request headers cannot turn them on.

import { canonicalizeEmail } from "./signup-abuse.js";

export const PREVIEW_TEST_HOOKS_ON = "on";
export const DEFAULT_PREVIEW_ALLOWED_RECIPIENT_PATTERN = "*@mail.grokbot.com,*@example.com";

let previewHooksWarned = false;

export function previewTestHooksActive(env) {
  if (!env) return false;
  const fleetlyEnv = env.FLEETLY_ENV == null ? "" : String(env.FLEETLY_ENV).trim();
  if (!fleetlyEnv) return false;
  if (fleetlyEnv.toLowerCase() === "production") return false;
  return env.PREVIEW_TEST_HOOKS === PREVIEW_TEST_HOOKS_ON;
}

export function warnIfPreviewTestHooksActive(env) {
  if (previewHooksWarned) return;
  if (!previewTestHooksActive(env)) return;
  previewHooksWarned = true;
  console.log(JSON.stringify({
    event: "preview_test_hooks_active",
    level: "warn",
    message: "PREVIEW_TEST_HOOKS is on; trial-key QA hooks are active",
    fleetly_env: String(env.FLEETLY_ENV || ""),
  }));
}

export function resetPreviewTestHooksWarning() {
  previewHooksWarned = false;
}

export function parsePreviewClockOverride(value) {
  if (value == null || value === "") return null;
  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

export function previewFloorNow(env, now, bodyOverride) {
  const base = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  if (!previewTestHooksActive(env)) return base;
  const fromBody = parsePreviewClockOverride(bodyOverride);
  if (fromBody) return fromBody;
  const fromEnv = parsePreviewClockOverride(env && env.PREVIEW_CLOCK_OVERRIDE);
  return fromEnv || base;
}

export function previewHookFieldsPresent(body) {
  if (!body || typeof body !== "object") return false;
  return Object.prototype.hasOwnProperty.call(body, "only_emails")
    || Object.prototype.hasOwnProperty.call(body, "only_email")
    || Object.prototype.hasOwnProperty.call(body, "preview_clock_override");
}

export function parseOnlyEmails(body) {
  if (!body || typeof body !== "object") return { ok: true, emails: null };
  const hasList = Object.prototype.hasOwnProperty.call(body, "only_emails");
  const hasOne = Object.prototype.hasOwnProperty.call(body, "only_email");
  if (!hasList && !hasOne) return { ok: true, emails: null };
  const raw = [];
  if (hasOne) {
    if (typeof body.only_email !== "string" || !body.only_email.trim()) {
      return { ok: false, error: "only_emails_invalid" };
    }
    raw.push(body.only_email);
  }
  if (hasList) {
    if (!Array.isArray(body.only_emails) || body.only_emails.length === 0) {
      return { ok: false, error: "only_emails_invalid" };
    }
    for (const item of body.only_emails) {
      if (typeof item !== "string" || !item.trim()) {
        return { ok: false, error: "only_emails_invalid" };
      }
      raw.push(item);
    }
  }
  const canonical = [];
  const seen = new Set();
  for (const item of raw) {
    const email = String(item).trim().toLowerCase();
    if (email.length < 6 || email.length > 254) return { ok: false, error: "only_emails_invalid" };
    if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(email)) {
      return { ok: false, error: "only_emails_invalid" };
    }
    const key = canonicalizeEmail(email);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    canonical.push(key);
  }
  if (!canonical.length) return { ok: false, error: "only_emails_invalid" };
  return { ok: true, emails: canonical };
}

export function heldTrialMatchesOnlyEmails(record, onlyCanonical) {
  if (!onlyCanonical || !onlyCanonical.length) return true;
  const email = String(record && record.email || "").trim().toLowerCase();
  const canonical = (record && record.canonical_email) || (email ? canonicalizeEmail(email) : "");
  return !!canonical && onlyCanonical.includes(canonical);
}

function globToRegExp(glob) {
  const escaped = String(glob || "")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$", "i");
}

export function previewAllowedRecipientPatterns(env) {
  const raw = env && env.PREVIEW_ALLOWED_RECIPIENT_PATTERN;
  if (raw == null || String(raw).trim() === "") {
    if (raw != null && String(raw).trim() === "") return [];
    return DEFAULT_PREVIEW_ALLOWED_RECIPIENT_PATTERN.split(",");
  }
  return String(raw).split(",").map(part => part.trim()).filter(Boolean);
}

export function previewRecipientAllowed(env, email) {
  if (!previewTestHooksActive(env)) return true;
  const address = String(email || "").trim().toLowerCase();
  if (!address) return false;
  const patterns = previewAllowedRecipientPatterns(env);
  if (!patterns.length) return false;
  return patterns.some(pattern => globToRegExp(pattern).test(address));
}

export const PREVIEW_EMAIL_OUTBOX_SQL = `CREATE TABLE IF NOT EXISTS preview_email_outbox (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  to_email TEXT NOT NULL,
  from_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  text TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  license_id TEXT NOT NULL,
  license_key TEXT NOT NULL
)`;
