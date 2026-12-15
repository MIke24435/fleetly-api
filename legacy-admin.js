// Named operator gate for POST /api/admin/send-updates.
// MERGE with PR #11: keep requireNamedAdmin, finishAdmin, and RL_ADMIN.
// x-admin-secret does not authorize this route. PR #11's copy of these
// functions (v1/server.js + worker.js) is the one to keep if both exist;
// this module is the same contract for a tree that does not have v1 yet.

import { sha256Hex } from "./updates.js";

const OPERATORS = `
CREATE TABLE IF NOT EXISTS admin_operators (
  key_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
)`.trim();

const AUDIT = `
CREATE TABLE IF NOT EXISTS admin_audit (
  id TEXT PRIMARY KEY,
  operator_name TEXT NOT NULL,
  action TEXT NOT NULL,
  target_ref TEXT,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
)`.trim();

export async function ensureAdminSchema(db) {
  await db.prepare(OPERATORS).run();
  await db.prepare(AUDIT).run();
}

export async function seedOperator(db, rawKey, name) {
  await ensureAdminSchema(db);
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT OR IGNORE INTO admin_operators (key_hash, name, status, created_at)
     VALUES (?, ?, 'active', ?)`
  ).bind(await sha256Hex(rawKey), name || "qa", now).run();
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip")
    || (request.headers.get("x-forwarded-for") || "").split(",")[0].trim()
    || "unknown";
}

// Same binding name as /api/v1/admin. Missing limiter allows the request.
async function adminIpAllowed(request, env) {
  const limiter = env && env.RL_ADMIN;
  if (!limiter || typeof limiter.limit !== "function") return true;
  const result = await limiter.limit({ key: "ip:" + clientIp(request) });
  return !!(result && result.success);
}

async function writeAudit(db, operator, action, result) {
  if (!db) return;
  await ensureAdminSchema(db);
  const id = await sha256Hex(action + ":" + result + ":" + Date.now() + ":" + Math.random());
  await db.prepare(
    `INSERT INTO admin_audit (id, operator_name, action, target_ref, result, created_at)
     VALUES (?, ?, ?, '', ?, ?)`
  ).bind(id.slice(0, 32), (operator && operator.name) || "unknown", action, result, new Date().toISOString()).run();
}

// x-admin-secret is ignored. Only x-admin-key, matched to admin_operators.
export async function requireNamedAdmin(request, env) {
  if (!(await adminIpAllowed(request, env))) {
    return { denied: json({ ok: false, error: "rate_limited" }, 429) };
  }
  if (!env || !env.DB) return { denied: json({ ok: false, error: "not_configured" }, 503) };
  await ensureAdminSchema(env.DB);
  const presented = request.headers.get("x-admin-key") || "";
  let operator = null;
  if (presented) {
    const rows = await env.DB.prepare(
      `SELECT key_hash, name, status, created_at FROM admin_operators WHERE key_hash = ?`
    ).bind(await sha256Hex(presented)).all();
    operator = rows.results && rows.results[0];
  }
  if (!operator || operator.status !== "active") {
    await writeAudit(env.DB, { name: "unknown" }, "legacy.auth", "unauthorized");
    return { denied: json({ ok: false, error: "unauthorized" }, 401) };
  }
  return { operator: { name: operator.name, status: operator.status } };
}

export async function finishAdmin(request, env, operator, action, response) {
  const result = response.status >= 200 && response.status < 300 ? "ok" : "failed";
  if (env && env.DB) await writeAudit(env.DB, operator, action, result);
  return response;
}

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json" },
  });
}
