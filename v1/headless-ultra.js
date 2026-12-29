// Ultra-plan headless DeepSeek/GLM access, monthly credit cap, and cost log.
// Flag defaults OFF. Owner HEADLESS_AI_ALLOWED_LICENSES stays an explicit override.
// Calendar month is UTC. Live KV overrides env, then the default.
// Ultra plan is read from the KV license billing record, the same source
// billing and admin already use. D1 plan_tier is a sync cache, not the grant.

import { ulid } from "./ulid.js";

const DEFAULT_HEADLESS_NAME = "CloudDeepSeek";
const CLOUD_GLM_NAME = "CloudGLM";

function canonicalHostedName(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return "";
  if (key === "clouddeepseek" || key === "cds" || key === "cdeepseek") return DEFAULT_HEADLESS_NAME;
  if (key === "cloudglm" || key === "glm" || key === "cglm") return CLOUD_GLM_NAME;
  return String(raw || "").trim();
}

function timingSafeEqualText(left, right) {
  const a = String(left);
  const b = String(right);
  const len = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function ownerAllowlisted(env, licenseId) {
  if (!env || !env.AI || typeof env.AI.run !== "function") return false;
  const id = String(licenseId || "").trim();
  if (!id) return false;
  const allowed = String(env.HEADLESS_AI_ALLOWED_LICENSES || "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  if (!allowed.length) return false;
  let matched = false;
  for (const item of allowed) {
    if (timingSafeEqualText(item, id)) matched = true;
  }
  return matched;
}

export const HEADLESS_AI_ULTRA_KV = "headless-ai:ultra-enabled";
export const HEADLESS_AI_CAP_KV = "headless-ai:monthly-cap";
export const HEADLESS_AI_WEIGHTS_KV = "headless-ai:credit-weights";
export const DEFAULT_HEADLESS_CREDIT_CAP = 100;
export const DEFAULT_ULTRA_MAX_TOKENS = 8000;
export const CLAIM_LEASE_MS = 15 * 60 * 1000;
export const CAP_REACHED_MESSAGE = "Monthly DeepSeek/GLM limit reached for this license";
export const TEMP_UNAVAILABLE_MESSAGE = "temporarily unavailable";
export const REQUIRES_ULTRA_MESSAGE = "DeepSeek and GLM are included with FleetlyBots Ultra.";
export const PAST_DUE_MESSAGE = "Your FleetlyBots Ultra payment is past due, so DeepSeek and GLM are paused until it's updated.";
export const HEADLESS_REQUIRES_ULTRA_CODE = "headless_ai_requires_ultra";
export const HEADLESS_PAST_DUE_CODE = "headless_ai_payment_past_due";
export const HEADLESS_UNAVAILABLE_CODE = "headless_ai_unavailable";
export const HEADLESS_CAP_CODE = "headless_ai_cap_reached";

// Placeholder default. Mike still needs to confirm the Ultra monthly cap.
export const CAP_DEFAULT_NOTE = "Mike decision pending; placeholder default 100 credits per UTC month";

const DEFAULT_WEIGHTS = {
  [DEFAULT_HEADLESS_NAME]: 1,
  [CLOUD_GLM_NAME]: 2,
};

// Published Cloudflare Workers AI token prices, checked 2026-12-29.
// https://developers.cloudflare.com/workers-ai/platform/pricing/
const DEFAULT_PRICES = {
  "@cf/deepseek-ai/deepseek-v4.1-flash-1214": { input: 0.30, output: 1.20 },
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017": { input: 0.30, output: 1.20 },
  "@cf/zai-org/glm-5.3": { input: 1.40, output: 4.40 },
  "@cf/zai-org/glm-5.3-flash": { input: 0.15, output: 0.50 },
};

export const HEADLESS_ULTRA_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS headless_monthly_usage (
    license_id TEXT NOT NULL,
    month_utc TEXT NOT NULL,
    credits_used INTEGER NOT NULL DEFAULT 0,
    tasks_run INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (license_id, month_utc)
  )`,
  `CREATE TABLE IF NOT EXISTS headless_usage_claims (
    job_id TEXT PRIMARY KEY,
    license_id TEXT NOT NULL,
    month_utc TEXT NOT NULL,
    credits INTEGER NOT NULL,
    cap INTEGER,
    status TEXT NOT NULL,
    claimed_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_headless_usage_claims_license_month
    ON headless_usage_claims(license_id, month_utc, status)`,
  `CREATE TABLE IF NOT EXISTS headless_cost_log (
    id TEXT PRIMARY KEY,
    license_id TEXT NOT NULL,
    ai TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    estimated_cost_usd REAL,
    task_id TEXT NOT NULL,
    job_id TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_headless_cost_log_license_created
    ON headless_cost_log(license_id, created_at)`,
];

function envText(env, key) {
  if (!env || env[key] == null) return "";
  return String(env[key]);
}

export function flagOn(value) {
  return /^(1|true|on|yes)$/i.test(String(value == null ? "" : value).trim());
}

export function utcMonthKey(nowIso) {
  const date = new Date(nowIso || Date.now());
  const safe = Number.isNaN(date.getTime()) ? new Date() : date;
  const month = String(safe.getUTCMonth() + 1).padStart(2, "0");
  return safe.getUTCFullYear() + "-" + month;
}

async function readKvText(env, key) {
  if (!env || !env.LICENSES || typeof env.LICENSES.get !== "function") {
    return { ok: true, value: null };
  }
  try {
    const value = await env.LICENSES.get(key);
    if (value == null || String(value).trim() === "") return { ok: true, value: null };
    return { ok: true, value: String(value) };
  } catch (e) {
    return { ok: false, value: null };
  }
}

export async function readUltraFlag(env) {
  const kv = await readKvText(env, HEADLESS_AI_ULTRA_KV);
  if (!kv.ok) return { ok: false, on: false };
  if (kv.value != null) return { ok: true, on: flagOn(kv.value) };
  const raw = env && env.HEADLESS_AI_ULTRA_ENABLED;
  if (raw != null && String(raw).trim() !== "") {
    return { ok: true, on: flagOn(raw) };
  }
  return { ok: true, on: false };
}

function parseCap(raw, strict) {
  if (raw == null || String(raw).trim() === "") {
    return { ok: true, cap: DEFAULT_HEADLESS_CREDIT_CAP, source: "default" };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || Math.floor(n) <= 0) {
    if (strict) return { ok: false, cap: null, source: null };
    return { ok: true, cap: DEFAULT_HEADLESS_CREDIT_CAP, source: "default" };
  }
  return { ok: true, cap: Math.floor(n), source: "config" };
}

export async function monthlyCreditCap(env, options) {
  const strict = !!(options && options.strict);
  const kv = await readKvText(env, HEADLESS_AI_CAP_KV);
  if (!kv.ok) return { ok: false, cap: null, source: null };
  if (kv.value != null) return parseCap(kv.value, strict);
  return parseCap(env && env.HEADLESS_AI_MONTHLY_TASK_CAP, strict);
}

function parseWeight(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

function applyWeightMap(weights, parsed, strict) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return strict ? { ok: false, weights: null } : { ok: true, weights };
  }
  for (const [key, value] of Object.entries(parsed)) {
    const name = canonicalHostedName(key);
    const weight = parseWeight(value);
    if (!name || weight == null) {
      if (strict) return { ok: false, weights: null };
      continue;
    }
    weights[name] = weight;
  }
  return { ok: true, weights };
}

export async function creditWeights(env, options) {
  const strict = !!(options && options.strict);
  const weights = Object.assign({}, DEFAULT_WEIGHTS);
  const kv = await readKvText(env, HEADLESS_AI_WEIGHTS_KV);
  if (!kv.ok) return { ok: false, weights: null };
  if (kv.value != null) {
    try {
      return applyWeightMap(weights, JSON.parse(kv.value), strict);
    } catch (e) {
      return strict ? { ok: false, weights: null } : { ok: true, weights };
    }
  }
  const deepseek = envText(env, "HEADLESS_AI_WEIGHT_DEEPSEEK").trim();
  const glm = envText(env, "HEADLESS_AI_WEIGHT_GLM").trim();
  if (deepseek) {
    const parsed = parseWeight(deepseek);
    if (parsed == null) return strict ? { ok: false, weights: null } : { ok: true, weights };
    weights[DEFAULT_HEADLESS_NAME] = parsed;
  }
  if (glm) {
    const parsed = parseWeight(glm);
    if (parsed == null) return strict ? { ok: false, weights: null } : { ok: true, weights };
    weights[CLOUD_GLM_NAME] = parsed;
  }
  const raw = envText(env, "HEADLESS_AI_CREDIT_WEIGHTS").trim();
  if (raw) {
    try {
      return applyWeightMap(weights, JSON.parse(raw), strict);
    } catch (e) {
      return strict ? { ok: false, weights: null } : { ok: true, weights };
    }
  }
  return { ok: true, weights };
}

export async function creditsForAi(env, assigned, options) {
  const parsed = await creditWeights(env, options);
  if (!parsed.ok) return { ok: false, credits: null };
  const name = canonicalHostedName(assigned) || DEFAULT_HEADLESS_NAME;
  const credits = parsed.weights[name] != null ? parsed.weights[name] : 1;
  return { ok: true, credits };
}

export function ultraMaxTokens(env) {
  const raw = env && env.HEADLESS_AI_ULTRA_MAX_TOKENS;
  const fallback = DEFAULT_ULTRA_MAX_TOKENS;
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(48000, Math.max(1024, Math.floor(n)));
}

function priceFromEnv(env, model) {
  const key = String(model || "");
  if (key.includes("glm-5.3-flash")) {
    return {
      input: numberOrDefault(env && env.HEADLESS_AI_PRICE_GLM_FLASH_INPUT_PER_MTOK, DEFAULT_PRICES["@cf/zai-org/glm-5.3-flash"].input),
      output: numberOrDefault(env && env.HEADLESS_AI_PRICE_GLM_FLASH_OUTPUT_PER_MTOK, DEFAULT_PRICES["@cf/zai-org/glm-5.3-flash"].output),
    };
  }
  if (key.includes("glm")) {
    return {
      input: numberOrDefault(env && env.HEADLESS_AI_PRICE_GLM_INPUT_PER_MTOK, DEFAULT_PRICES["@cf/zai-org/glm-5.3"].input),
      output: numberOrDefault(env && env.HEADLESS_AI_PRICE_GLM_OUTPUT_PER_MTOK, DEFAULT_PRICES["@cf/zai-org/glm-5.3"].output),
    };
  }
  return {
    input: numberOrDefault(env && env.HEADLESS_AI_PRICE_DEEPSEEK_INPUT_PER_MTOK, DEFAULT_PRICES["@cf/deepseek-ai/deepseek-v4.1-flash-1214"].input),
    output: numberOrDefault(env && env.HEADLESS_AI_PRICE_DEEPSEEK_OUTPUT_PER_MTOK, DEFAULT_PRICES["@cf/deepseek-ai/deepseek-v4.1-flash-1214"].output),
  };
}

function numberOrDefault(value, fallback) {
  if (value == null || String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function estimateCostUsd(env, model, inputTokens, outputTokens) {
  if (inputTokens == null && outputTokens == null) return null;
  const price = priceFromEnv(env, model);
  const input = inputTokens == null ? 0 : Number(inputTokens);
  const output = outputTokens == null ? 0 : Number(outputTokens);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return (input / 1e6) * price.input + (output / 1e6) * price.output;
}

function sharedDb(ctx) {
  return ctx && ctx.shared && ctx.shared.db ? ctx.shared.db : null;
}

export async function ensureHeadlessUltraTables(db) {
  if (!db) throw new Error("d1_missing");
  for (const statement of HEADLESS_ULTRA_SCHEMA) await db.run(statement);
  try {
    await db.run(`ALTER TABLE headless_usage_claims ADD COLUMN cap INTEGER`);
  } catch (e) {
    if (!/duplicate column/i.test(String(e && (e.message || e)))) throw e;
  }
}

async function licensePlanFromKv(ctx, licenseId) {
  const env = ctx && ctx.env;
  if (!env || !env.LICENSES || typeof env.LICENSES.get !== "function") {
    return { ok: false, plan: null };
  }
  try {
    const key = await env.LICENSES.get("license-id:" + licenseId);
    if (!key) return { ok: false, plan: null };
    let record = await env.LICENSES.get("license:" + key, "json");
    if (typeof record === "string") record = JSON.parse(record);
    if (!record || typeof record !== "object") return { ok: false, plan: null };
    // Ultra headless access is stricter than billingSnapshot: past_due does
    // not keep access. status, plan_status, and paid_tier must all be current.
    const status = String(record.status || "").trim().toLowerCase();
    const planStatus = String(record.plan_status || "").trim().toLowerCase();
    const paid = String(record.paid_tier || "").trim().toLowerCase();
    if (status === "active" && planStatus === "active" && paid === "ultra") {
      return { ok: true, plan: "ultra", reason: "ultra" };
    }
    const ended = status === "revoked" || status === "expired" || status === "refunded";
    if (!ended && paid === "ultra" && (planStatus === "past_due" || status === "past_due")) {
      return { ok: true, plan: "not_ultra", reason: "past_due" };
    }
    return { ok: true, plan: "not_ultra", reason: "not_ultra" };
  } catch (e) {
    return { ok: false, plan: null };
  }
}

// Owner allowlist stays available with the flag off or on.
// Ultra access requires the flag and a KV record with status active,
// plan_status active, and paid_tier ultra. past_due does not keep access.
function unavailableAccess(reason, failClosed) {
  return {
    allowed: false,
    reason,
    message: TEMP_UNAVAILABLE_MESSAGE,
    code: HEADLESS_UNAVAILABLE_CODE,
    httpStatus: 503,
    failClosed: !!failClosed,
  };
}

export function refusalFromAccess(access) {
  if (!access || access.allowed) return null;
  if (access.reason === "past_due") {
    return {
      status: 403,
      code: HEADLESS_PAST_DUE_CODE,
      message: PAST_DUE_MESSAGE,
    };
  }
  if (access.reason === "not_ultra") {
    return {
      status: 403,
      code: HEADLESS_REQUIRES_ULTRA_CODE,
      message: REQUIRES_ULTRA_MESSAGE,
    };
  }
  if (access.reason === "cap") {
    return {
      status: 429,
      code: HEADLESS_CAP_CODE,
      message: CAP_REACHED_MESSAGE,
    };
  }
  return {
    status: 503,
    code: HEADLESS_UNAVAILABLE_CODE,
    message: TEMP_UNAVAILABLE_MESSAGE,
  };
}

export async function resolveHeadlessAccess(ctx) {
  const env = (ctx && ctx.env) || {};
  const licenseId = ctx && ctx.license && ctx.license.id;
  if (!env.AI || typeof env.AI.run !== "function") {
    return unavailableAccess("no_ai", true);
  }
  if (!licenseId) return unavailableAccess("no_license", true);
  if (ownerAllowlisted(env, licenseId)) {
    return { allowed: true, via: "allowlist", ultraPath: false };
  }
  const flag = await readUltraFlag(env);
  if (!flag.ok) return unavailableAccess("flag_unreadable", true);
  if (!flag.on) return unavailableAccess("flag_off", false);
  const plan = await licensePlanFromKv(ctx, licenseId);
  if (!plan.ok) return unavailableAccess("plan_unreadable", true);
  if (plan.reason === "past_due") {
    return {
      allowed: false,
      reason: "past_due",
      message: PAST_DUE_MESSAGE,
      code: HEADLESS_PAST_DUE_CODE,
      httpStatus: 403,
    };
  }
  if (plan.plan !== "ultra") {
    return {
      allowed: false,
      reason: "not_ultra",
      message: REQUIRES_ULTRA_MESSAGE,
      code: HEADLESS_REQUIRES_ULTRA_CODE,
      httpStatus: 403,
    };
  }
  return { allowed: true, via: "ultra", ultraPath: true };
}

export async function peekHeadlessCap(ctx, assigned) {
  const env = (ctx && ctx.env) || {};
  const access = await resolveHeadlessAccess(ctx);
  if (!access.allowed) return { ok: false, access };
  const flag = await readUltraFlag(env);
  const meter = access.via === "ultra" || (flag.ok && flag.on);
  if (!meter) return { ok: true, access };
  if (!flag.ok) return { ok: false, access: unavailableAccess("flag_unreadable", true) };
  const cap = await monthlyCreditCap(env, { strict: true });
  if (!cap.ok) return { ok: false, access: unavailableAccess("cap_unreadable", true) };
  const weight = await creditsForAi(env, assigned, { strict: true });
  if (!weight.ok) return { ok: false, access: unavailableAccess("weights_unreadable", true) };
  const db = sharedDb(ctx);
  if (!db) return { ok: false, access: unavailableAccess("d1_missing", true) };
  try {
    await ensureHeadlessUltraTables(db);
    const month = utcMonthKey(ctx.now());
    const rows = await db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ? AND month_utc = ?`,
      [ctx.license.id, month],
    );
    const used = Number(rows[0] && rows[0].credits_used || 0);
    if (used + weight.credits > cap.cap) {
      return {
        ok: false,
        access: {
          allowed: false,
          reason: "cap",
          message: CAP_REACHED_MESSAGE,
          code: HEADLESS_CAP_CODE,
          httpStatus: 429,
          failClosed: true,
        },
      };
    }
    return { ok: true, access };
  } catch (e) {
    return { ok: false, access: unavailableAccess("counter_failed", true) };
  }
}

export async function releaseStaleHeadlessClaims(db, nowIso) {
  await ensureHeadlessUltraTables(db);
  const now = Date.parse(nowIso || "") || Date.now();
  const cutoff = new Date(now - CLAIM_LEASE_MS).toISOString();
  const stale = await db.all(
    `SELECT job_id FROM headless_usage_claims WHERE status = 'claimed' AND claimed_at <= ?`,
    [cutoff],
  );
  let released = 0;
  for (const row of stale) {
    if (await releaseHeadlessCredits(db, row.job_id, nowIso || new Date(now).toISOString())) released += 1;
  }
  return released;
}

export async function claimHeadlessCredits(db, claim) {
  await ensureHeadlessUltraTables(db);
  const jobId = String(claim.jobId || "");
  const licenseId = String(claim.licenseId || "");
  const monthUtc = String(claim.monthUtc || "");
  const credits = Number(claim.credits);
  const cap = Number(claim.cap);
  const nowIso = claim.nowIso || new Date().toISOString();
  if (!jobId || !licenseId || !monthUtc || !Number.isFinite(credits) || credits <= 0 || !Number.isFinite(cap) || cap <= 0) {
    return { ok: false, reason: "bad_claim" };
  }

  await releaseStaleHeadlessClaims(db, nowIso);

  const existing = await db.all(`SELECT status, credits FROM headless_usage_claims WHERE job_id = ?`, [jobId]);
  if (existing[0] && (existing[0].status === "claimed" || existing[0].status === "consumed")) {
    return { ok: true, reused: true };
  }

  if (existing[0] && existing[0].status === "released") {
    await db.run(
      `UPDATE headless_usage_claims SET status = 'claimed', credits = ?, cap = ?, month_utc = ?, claimed_at = ?
       WHERE job_id = ? AND status = 'released'`,
      [credits, cap, monthUtc, nowIso, jobId],
    );
  } else {
    try {
      await db.run(
        `INSERT INTO headless_usage_claims (job_id, license_id, month_utc, credits, cap, status, claimed_at)
         VALUES (?, ?, ?, ?, ?, 'claimed', ?)`,
        [jobId, licenseId, monthUtc, credits, cap, nowIso],
      );
    } catch (e) {
      const again = await db.all(`SELECT status FROM headless_usage_claims WHERE job_id = ?`, [jobId]);
      if (again[0] && (again[0].status === "claimed" || again[0].status === "consumed")) {
        return { ok: true, reused: true };
      }
      throw e;
    }
  }

  await db.run(
    `INSERT OR IGNORE INTO headless_monthly_usage (license_id, month_utc, credits_used, tasks_run, updated_at)
     VALUES (?, ?, 0, 0, ?)`,
    [licenseId, monthUtc, nowIso],
  );
  const updated = await db.run(
    `UPDATE headless_monthly_usage
     SET credits_used = credits_used + ?, tasks_run = tasks_run + 1, updated_at = ?
     WHERE license_id = ? AND month_utc = ? AND credits_used + ? <= ?`,
    [credits, nowIso, licenseId, monthUtc, credits, cap],
  );
  const after = await db.all(
    `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ? AND month_utc = ?`,
    [licenseId, monthUtc],
  );
  const usedAfter = Number(after[0] && after[0].credits_used || 0);
  if (!updated || !updated.changes || usedAfter > cap) {
    await db.run(
      `UPDATE headless_usage_claims SET status = 'released' WHERE job_id = ? AND status = 'claimed'`,
      [jobId],
    );
    return { ok: false, reason: "cap" };
  }
  return { ok: true, reused: false };
}

export async function releaseHeadlessCredits(db, jobId, nowIso) {
  if (!db || !jobId) return false;
  const rows = await db.all(`SELECT * FROM headless_usage_claims WHERE job_id = ?`, [jobId]);
  const claim = rows[0];
  if (!claim || claim.status !== "claimed") return false;
  const stamp = nowIso || new Date().toISOString();
  if (typeof db.batch !== "function") {
    const marked = await db.run(
      `UPDATE headless_usage_claims SET status = 'released' WHERE job_id = ? AND status = 'claimed'`,
      [jobId],
    );
    if (!marked || !marked.changes) return false;
    await db.run(
      `UPDATE headless_monthly_usage
       SET credits_used = CASE WHEN credits_used >= ? THEN credits_used - ? ELSE 0 END,
           tasks_run = CASE WHEN tasks_run >= 1 THEN tasks_run - 1 ELSE 0 END,
           updated_at = ?
       WHERE license_id = ? AND month_utc = ?`,
      [claim.credits, claim.credits, stamp, claim.license_id, claim.month_utc],
    );
    return true;
  }
  const results = await db.batch([
    {
      sql: `UPDATE headless_usage_claims SET status = 'released' WHERE job_id = ? AND status = 'claimed'`,
      params: [jobId],
    },
    {
      sql: `UPDATE headless_monthly_usage
            SET credits_used = CASE WHEN credits_used >= ? THEN credits_used - ? ELSE 0 END,
                tasks_run = CASE WHEN tasks_run >= 1 THEN tasks_run - 1 ELSE 0 END,
                updated_at = ?
            WHERE license_id = ? AND month_utc = ? AND changes() > 0`,
      params: [claim.credits, claim.credits, stamp, claim.license_id, claim.month_utc],
    },
  ]);
  return !!(results && results[0] && results[0].changes);
}

export async function consumeHeadlessCredits(db, jobId) {
  if (!db || !jobId) return false;
  const result = await db.run(
    `UPDATE headless_usage_claims SET status = 'consumed' WHERE job_id = ? AND status = 'claimed'`,
    [jobId],
  );
  return !!(result && result.changes);
}

export async function prepareUltraMeter(ctx, job, assigned) {
  const env = (ctx && ctx.env) || {};
  const access = await resolveHeadlessAccess(ctx);
  if (!access.allowed) return { ok: false, access };
  const flag = await readUltraFlag(env);
  const meter = access.via === "ultra" || (flag.ok && flag.on);
  if (!meter) return { ok: true, access, meter: false };
  if (!flag.ok) {
    return { ok: false, access: { allowed: false, reason: "flag_unreadable", message: TEMP_UNAVAILABLE_MESSAGE, failClosed: true } };
  }
  const cap = await monthlyCreditCap(env, { strict: true });
  if (!cap.ok) {
    return { ok: false, access: { allowed: false, reason: "cap_unreadable", message: TEMP_UNAVAILABLE_MESSAGE, failClosed: true } };
  }
  const weight = await creditsForAi(env, assigned, { strict: true });
  if (!weight.ok) {
    return { ok: false, access: { allowed: false, reason: "weights_unreadable", message: TEMP_UNAVAILABLE_MESSAGE, failClosed: true } };
  }
  const db = sharedDb(ctx);
  if (!db) {
    return { ok: false, access: { allowed: false, reason: "d1_missing", message: TEMP_UNAVAILABLE_MESSAGE, failClosed: true } };
  }
  try {
    const claimed = await claimHeadlessCredits(db, {
      jobId: job.id,
      licenseId: ctx.license.id,
      monthUtc: utcMonthKey(ctx.now()),
      credits: weight.credits,
      cap: cap.cap,
      nowIso: ctx.now(),
    });
    if (!claimed.ok && claimed.reason === "cap") {
      return { ok: false, access: { allowed: false, reason: "cap", message: CAP_REACHED_MESSAGE, failClosed: true } };
    }
    if (!claimed.ok) {
      return { ok: false, access: { allowed: false, reason: "claim_failed", message: TEMP_UNAVAILABLE_MESSAGE, failClosed: true } };
    }
    return { ok: true, access, meter: true, reused: !!claimed.reused, credits: weight.credits };
  } catch (e) {
    try { await releaseHeadlessCredits(db, job.id, ctx.now()); } catch (releaseErr) { /* lease cleanup retries */ }
    return { ok: false, access: { allowed: false, reason: "counter_failed", message: TEMP_UNAVAILABLE_MESSAGE, failClosed: true } };
  }
}

export async function recordHeadlessCost(ctx, row) {
  const env = (ctx && ctx.env) || {};
  const db = sharedDb(ctx);
  const payload = {
    event: "headless_cost",
    license_id: row.licenseId,
    ai: row.ai,
    model: row.model,
    input_tokens: row.inputTokens,
    output_tokens: row.outputTokens,
    estimated_cost_usd: row.estimatedCostUsd,
    task_id: row.taskId,
    job_id: row.jobId || null,
    created_at: row.createdAt,
  };
  console.log(JSON.stringify(payload));
  if (!db) return false;
  try {
    await ensureHeadlessUltraTables(db);
    await db.run(
      `INSERT INTO headless_cost_log
        (id, license_id, ai, model, input_tokens, output_tokens, estimated_cost_usd, task_id, job_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ulid(Date.parse(row.createdAt) || Date.now()),
        row.licenseId,
        row.ai,
        row.model,
        row.inputTokens,
        row.outputTokens,
        row.estimatedCostUsd,
        row.taskId,
        row.jobId || null,
        row.createdAt,
      ],
    );
    return true;
  } catch (e) {
    console.log(JSON.stringify({
      event: "headless_cost_write_failed",
      license_id: row.licenseId,
      task_id: row.taskId,
    }));
    return false;
  }
}

export async function readHeadlessUsageReport(db, options) {
  await ensureHeadlessUltraTables(db);
  const month = String((options && options.month) || utcMonthKey()).trim();
  const licenseId = options && options.licenseId ? String(options.licenseId).trim() : "";
  const start = month + "-01T00:00:00.000Z";
  const endDate = new Date(start);
  endDate.setUTCMonth(endDate.getUTCMonth() + 1);
  const end = endDate.toISOString();
  const usageSql = licenseId
    ? `SELECT license_id, month_utc, credits_used, tasks_run, updated_at
       FROM headless_monthly_usage WHERE month_utc = ? AND license_id = ?`
    : `SELECT license_id, month_utc, credits_used, tasks_run, updated_at
       FROM headless_monthly_usage WHERE month_utc = ? ORDER BY license_id`;
  const usage = licenseId
    ? await db.all(usageSql, [month, licenseId])
    : await db.all(usageSql, [month]);
  const costSql = licenseId
    ? `SELECT license_id,
              COUNT(*) AS runs,
              SUM(COALESCE(input_tokens, 0)) AS input_tokens,
              SUM(COALESCE(output_tokens, 0)) AS output_tokens,
              SUM(COALESCE(estimated_cost_usd, 0)) AS estimated_cost_usd
       FROM headless_cost_log
       WHERE created_at >= ? AND created_at < ? AND license_id = ?
       GROUP BY license_id`
    : `SELECT license_id,
              COUNT(*) AS runs,
              SUM(COALESCE(input_tokens, 0)) AS input_tokens,
              SUM(COALESCE(output_tokens, 0)) AS output_tokens,
              SUM(COALESCE(estimated_cost_usd, 0)) AS estimated_cost_usd
       FROM headless_cost_log
       WHERE created_at >= ? AND created_at < ?
       GROUP BY license_id
       ORDER BY license_id`;
  const costs = licenseId
    ? await db.all(costSql, [start, end, licenseId])
    : await db.all(costSql, [start, end]);
  const byLicense = new Map();
  for (const row of usage) {
    byLicense.set(row.license_id, {
      license_id: row.license_id,
      month_utc: row.month_utc,
      credits_used: Number(row.credits_used || 0),
      tasks_run: Number(row.tasks_run || 0),
      runs: 0,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_usd: 0,
    });
  }
  for (const row of costs) {
    const current = byLicense.get(row.license_id) || {
      license_id: row.license_id,
      month_utc: month,
      credits_used: 0,
      tasks_run: 0,
      runs: 0,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_usd: 0,
    };
    current.runs = Number(row.runs || 0);
    current.input_tokens = Number(row.input_tokens || 0);
    current.output_tokens = Number(row.output_tokens || 0);
    current.estimated_cost_usd = Number(row.estimated_cost_usd || 0);
    byLicense.set(row.license_id, current);
  }
  return {
    month_utc: month,
    timezone: "UTC",
    cap_default: DEFAULT_HEADLESS_CREDIT_CAP,
    cap_note: CAP_DEFAULT_NOTE,
    licenses: Array.from(byLicense.values()),
  };
}
