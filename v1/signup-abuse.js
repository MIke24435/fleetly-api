// Signup abuse helpers: email canonicalization, disposable domains,
// salted IP / User-Agent fingerprints, and flag-only cluster detection.
// Raw IPs and raw User-Agent strings are never stored.

import { hmacHex } from "./crypto.js";

export const DISPOSABLE_SIGNUP_MESSAGE = "Please use a permanent email address to start your Fleetly trial.";

// Optional trial-signup attribution. Unknown, empty, or non-string values
// are ignored so signup still succeeds.
export const SIGNUP_SRC_ALLOWLIST = Object.freeze([
  "x-reply",
  "x-post",
  "li-page",
  "li-group",
  "li-post",
  "reconnect",
  "referral",
  "email",
]);

const SIGNUP_SRC_SET = new Set(SIGNUP_SRC_ALLOWLIST);

export function normalizeSignupSrc(value) {
  if (typeof value !== "string") return "";
  const src = value.trim().toLowerCase();
  if (!src || !SIGNUP_SRC_SET.has(src)) return "";
  return src;
}

export const DISPOSABLE_EMAIL_DOMAINS = Object.freeze([
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamailblock.com",
  "sharklasers.com",
  "10minutemail.com",
  "temp-mail.org",
  "tempmail.com",
  "yopmail.com",
  "trashmail.com",
  "maildrop.cc",
  "throwawaymail.com",
  "getnada.com",
  "dispostable.com",
  "fakeinbox.com",
  "mintemail.com",
  "mohmal.com",
  "emailondeck.com",
  "burnermail.io",
  "mailnesia.com",
  "tempail.com",
]);

const DISPOSABLE_SET = new Set(DISPOSABLE_EMAIL_DOMAINS);
const LOCAL_PEPPER_FALLBACK = "fleetly-local-metrics-pepper";
const DAY_MS = 24 * 60 * 60 * 1000;
export const TRIAL_ROTATION_WINDOW_MS = 7 * DAY_MS;
export const MULTI_SIGNUP_IP_THRESHOLD = 3;

// Trim, lowercase, fold googlemail into gmail, strip +tags, and drop
// Gmail dots. Non-Gmail domains keep dots and hyphens.
export function canonicalizeEmail(email) {
  const trimmed = String(email || "").trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at < 1 || at === trimmed.length - 1) return trimmed;
  let local = trimmed.slice(0, at);
  let domain = trimmed.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  const plus = local.indexOf("+");
  if (plus >= 0) local = local.slice(0, plus);
  if (domain === "gmail.com") local = local.replace(/\./g, "");
  if (!local) return trimmed;
  return local + "@" + domain;
}

export function emailDomain(email) {
  const trimmed = String(email || "").trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at < 1 || at === trimmed.length - 1) return "";
  return trimmed.slice(at + 1);
}

export function isDisposableEmailDomain(domain) {
  const host = String(domain || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  if (DISPOSABLE_SET.has(host)) return true;
  const parts = host.split(".").filter(Boolean);
  for (let i = 1; i < parts.length - 1; i++) {
    if (DISPOSABLE_SET.has(parts.slice(i).join("."))) return true;
  }
  return false;
}

export function isDisposableSignupEmail(email) {
  return isDisposableEmailDomain(emailDomain(email));
}

export function metricsPepper(env) {
  if (!env) return "";
  const named = env.FLEETLY_METRICS_PEPPER || env.METRICS_PEPPER;
  return named == null ? "" : String(named);
}

// HMAC-SHA256 under the metrics pepper. Local tests without a pepper still
// hash; the raw value is never returned.
export async function saltedSignupHash(env, kind, value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const pepper = metricsPepper(env) || LOCAL_PEPPER_FALLBACK;
  return hmacHex(pepper, String(kind || "signup") + ":" + text);
}

export async function signupIpHash(env, request) {
  const ip = request && request.headers ? String(request.headers.get("cf-connecting-ip") || "").trim() : "";
  if (!ip) return null;
  return saltedSignupHash(env, "signup-ip", ip);
}

export async function signupUaHash(env, request) {
  const ua = request && request.headers ? String(request.headers.get("user-agent") || "").trim() : "";
  if (!ua) return null;
  return saltedSignupHash(env, "signup-ua", ua);
}

export function maskEmail(email) {
  const text = String(email || "").trim();
  const at = text.lastIndexOf("@");
  if (at < 1) return "***";
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  const keep = local.slice(0, 1);
  return keep + "***@" + domain;
}

function parseTime(value) {
  const ms = Date.parse(value || "");
  return Number.isFinite(ms) ? ms : null;
}

export function trialRotationMatch(row, nowMs) {
  if (!row) return false;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const downgraded = parseTime(row.downgraded_at);
  if (downgraded != null && downgraded <= now && (now - downgraded) <= TRIAL_ROTATION_WINDOW_MS) {
    return true;
  }
  const ends = parseTime(row.trial_ends_at);
  if (ends != null && Math.abs(now - ends) <= TRIAL_ROTATION_WINDOW_MS) return true;
  return false;
}

export function abuseFlagForCluster(siblings, nowMs) {
  const rows = Array.isArray(siblings) ? siblings : [];
  if (rows.some(row => trialRotationMatch(row, nowMs))) return "trial_rotation_ip";
  if (rows.length >= MULTI_SIGNUP_IP_THRESHOLD) return "multi_signup_ip";
  return null;
}
