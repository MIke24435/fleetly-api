// Task-completion alerts. Webhook URLs are checked at save and dispatch.
// Secrets stay encrypted and never appear in replies, logs, or query.sql.

import { hmacHex } from "./crypto.js";
import { guardedWebhookPost, outboundAwareFetch } from "../env-guard.js";

export const NOTIFY_METHODS = new Set(["webhook", "email", "fallback", "none"]);
export const FALLBACK_METHODS = new Set(["email", "webhook", "ai", "none"]);
export const WEBHOOK_TIMEOUT_MS = 5000;
export const EMAIL_TIMEOUT_MS = 8000;
export const PREVIEW_MAX = 140;

const NON_TRIGGERABLE = new Set([
  "claude", "chatgpt", "codex", "cli", "owner", "gemini",
]);

const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export class NotifyError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "NotifyError";
    this.code = code;
  }
}

export function hasControlChars(value) {
  return /[\u0000-\u001F\u007F]/.test(String(value || ""));
}

export function hasUnsafeBodyChars(value) {
  return /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/.test(String(value || ""));
}

export function normalizeVendor(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, "-");
}

export function isNonTriggerableAi(vendor) {
  const name = normalizeVendor(vendor);
  if (!name) return true;
  if (NON_TRIGGERABLE.has(name)) return true;
  if (name === "grok-chat") return false;
  return false;
}

export function normalizeNotifyMethod(value, fallback) {
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (!text) return fallback;
  if (!NOTIFY_METHODS.has(text)) {
    throw new NotifyError("bad_notify_method", "notify_method must be webhook, email, fallback, or none.");
  }
  return text;
}

export function normalizeFallbackMethod(value, fallback) {
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (!text) return fallback;
  if (!FALLBACK_METHODS.has(text)) {
    throw new NotifyError("bad_fallback_method", "fallback_method must be email, webhook, ai, or none.");
  }
  return text;
}

export function assertSafeEmail(value, field) {
  const label = field || "email";
  const text = String(value == null ? "" : value).trim();
  if (!text) throw new NotifyError("bad_email", "A valid " + label + " is required.");
  if (hasControlChars(text) || text.length > 254) {
    throw new NotifyError("bad_email", "That " + label + " is not allowed.");
  }
  if (!EMAIL_RE.test(text)) {
    throw new NotifyError("bad_email", "That " + label + " is not a valid email address.");
  }
  return text;
}

export function safeDisplay(value, max) {
  const text = String(value == null ? "" : value).replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  const limit = max || 80;
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1) + "…";
}

function ipv4ToInt(parts) {
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function parseIpv4(host) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(part => Number(part));
  if (parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  if (host.split(".").some(part => part.length > 1 && part.startsWith("0"))) return null;
  return parts;
}

function ipv4Blocked(parts) {
  const n = ipv4ToInt(parts);
  const inRange = (base, bits) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  };
  return inRange([0, 0, 0, 0], 8)
    || inRange([10, 0, 0, 0], 8)
    || inRange([100, 64, 0, 0], 10)
    || inRange([127, 0, 0, 0], 8)
    || inRange([169, 254, 0, 0], 16)
    || inRange([172, 16, 0, 0], 12)
    || inRange([192, 168, 0, 0], 16)
    || inRange([192, 0, 0, 0], 24)
    || inRange([192, 0, 2, 0], 24)
    || inRange([198, 51, 100, 0], 24)
    || inRange([203, 0, 113, 0], 24)
    || inRange([198, 18, 0, 0], 15)
    || inRange([224, 0, 0, 0], 4)
    || inRange([240, 0, 0, 0], 4)
    || n === 0xffffffff;
}

function expandIpv6(host) {
  let text = String(host || "").toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  if (text.includes(".")) {
    const last = text.lastIndexOf(":");
    const v4 = parseIpv4(text.slice(last + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = text.slice(0, last + 1) + hi + ":" + lo;
  }
  const sides = text.split("::");
  if (sides.length > 2) return null;
  const head = sides[0] ? sides[0].split(":") : [];
  const tail = sides.length === 2 && sides[1] ? sides[1].split(":") : [];
  if (head.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  if (tail.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const fill = 8 - head.length - tail.length;
  if (sides.length === 1 && fill !== 0) return null;
  if (sides.length === 2 && fill < 0) return null;
  const mid = sides.length === 2 ? Array(fill).fill("0") : [];
  return head.concat(mid, tail).map(part => parseInt(part, 16));
}

function ipv6Blocked(groups) {
  if (!groups || groups.length !== 8) return true;
  const mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
  if (mapped) {
    return ipv4Blocked([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }
  const compat = groups.slice(0, 6).every(part => part === 0);
  if (compat) {
    return ipv4Blocked([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }
  if (groups.every(part => part === 0)) return true;
  if (groups.slice(0, 7).every(part => part === 0) && groups[7] === 1) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48.
  if (groups[0] === 0x64 && groups[1] === 0xff9b) {
    if (groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) return true;
    if (groups[2] === 1) return true;
  }
  // 6to4 embeds an IPv4 address in 2002::/16.
  if (groups[0] === 0x2002) return true;
  return false;
}

function hostnameBlocked(hostname) {
  let host = String(hostname || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) return true;
  if (host === "fleetlybots.com" || host.endsWith(".fleetlybots.com")) return true;
  if (host.includes("%")) return true;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const v4 = parseIpv4(host);
  if (v4) return ipv4Blocked(v4);
  if (host.includes(":")) {
    const groups = expandIpv6(host);
    return ipv6Blocked(groups);
  }
  if (!host.includes(".")) return true;
  if (host.split(".").some(label => !label || label.length > 63)) return true;
  return false;
}

export function assertSafeWebhookUrl(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) throw new NotifyError("bad_webhook_url", "A webhook URL is required.");
  if (hasControlChars(text) || text.length > 300) {
    throw new NotifyError("bad_webhook_url", "That webhook URL is not allowed.");
  }
  if (/\s/.test(text) || text.includes("\\")) {
    throw new NotifyError("bad_webhook_url", "That webhook URL is not allowed.");
  }
  let url;
  try {
    url = new URL(text);
  } catch (e) {
    throw new NotifyError("bad_webhook_url", "That webhook URL is not allowed.");
  }
  if (url.protocol !== "https:") {
    throw new NotifyError("bad_webhook_url", "Webhook URLs must use HTTPS.");
  }
  if (url.username || url.password) {
    throw new NotifyError("bad_webhook_url", "Webhook URLs cannot include credentials.");
  }
  if (hostnameBlocked(url.hostname)) {
    throw new NotifyError("bad_webhook_url", "That webhook URL is not allowed.");
  }
  return url.toString();
}

export function completionPayload(fields) {
  const src = fields || {};
  return {
    event: "task.completed",
    task_no: Number(src.task_no) || 0,
    status: "done",
    requested_by: safeDisplay(src.requested_by || "owner", 80),
    completed_by: safeDisplay(src.completed_by || "owner", 80),
    preview: safeDisplay(src.preview || "", PREVIEW_MAX),
  };
}

export function completionEmail(fields) {
  const payload = completionPayload(fields);
  const subject = "Fleetly task " + payload.task_no + " completed";
  if (hasControlChars(subject)) {
    throw new NotifyError("bad_email", "That email subject is not allowed.");
  }
  const text = [
    "Task " + payload.task_no + " is done.",
    "Status: done",
    "Requested by: " + payload.requested_by,
    "Completed by: " + payload.completed_by,
    payload.preview ? "Preview: " + payload.preview : "",
  ].filter(Boolean).join("\n");
  return { subject, text, payload };
}

export async function signWebhook(secret, timestamp, rawBody) {
  return hmacHex(secret, String(timestamp) + "." + String(rawBody));
}

export async function postWebhook(fetchImpl, url, rawBody, secret, timestamp, env) {
  const safeUrl = assertSafeWebhookUrl(url);
  const ts = String(timestamp || Math.floor(Date.now() / 1000));
  const headers = {
    "content-type": "application/json",
    "x-fleetly-event": "task.completed",
    "x-fleetly-timestamp": ts,
  };
  if (secret) {
    headers["x-fleetly-signature-256"] = "sha256=" + await signWebhook(secret, ts, rawBody);
  }
  const http = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const timeout = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
    : undefined;
  const res = await guardedWebhookPost(env, http, safeUrl, {
    method: "POST",
    headers,
    body: rawBody,
    redirect: "manual",
    signal: timeout,
  });
  const status = res && res.status != null ? Number(res.status) : 0;
  if (status >= 300 && status < 400) {
    return { ok: false, status, error: "redirect_blocked" };
  }
  if (!res || !res.ok) return { ok: false, status, error: "http_" + status };
  return { ok: true, status };
}

export async function sendNotifyEmail(env, to, subject, text) {
  const address = assertSafeEmail(to, "email");
  if (hasControlChars(subject) || String(subject).includes("\n") || hasUnsafeBodyChars(text) || String(text).includes("\r")) {
    throw new NotifyError("bad_email", "That email content is not allowed.");
  }
  if (!env || !env.RESEND_API_KEY) return { ok: false, status: 0, error: "no_api_key" };
  const http = outboundAwareFetch(env, typeof env.fetch === "function" ? env.fetch : fetch);
  const timeout = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(EMAIL_TIMEOUT_MS)
    : undefined;
  const res = await http("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.RESEND_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "Fleetly Updates <updates@fleetlybots.com>",
      to: [address],
      subject,
      text,
    }),
    signal: timeout,
  });
  const status = res && res.status != null ? Number(res.status) : 0;
  if (!res || !res.ok) return { ok: false, status, error: "resend_" + status };
  return { ok: true, status };
}

export function defaultFallbackPrefs() {
  return {
    fallback_method: "email",
    fallback_email: "",
    fallback_ai: "",
    fallback_webhook_url: "",
    fallback_webhook_secret: "",
  };
}
