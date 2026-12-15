// HTTP entry for the hosted Fleetly server. The Worker resolves the license
// from a bearer key or OAuth token, then calls that license's Durable Object.
// Tool arguments never select the license.

import { adminAuthorized, licenseEnding } from "../licensing.js";
import { sqlFromDurableObject, sqlFromD1 } from "./sql.js";
import { migrateDo } from "./schema.js";
import { createShared } from "./shared.js";
import { unwrapDataKey, sha256Hex, generateDataKey, wrapDataKey, randomBytes, bytesToB64 } from "./crypto.js";
import { ulid } from "./ulid.js";
import { blobsFromR2, blobsFromS3, encryptingBlobs } from "./blobs.js";
import { kvFromBinding, readOpenCounts, formatOpenSummary } from "./counts.js";
import { versionFor, formatToolText, STABLE_VERSION } from "./version.js";
import { normalizeCall, publicArgs, toolDefinitions } from "./mcp.js";
import {
  SiloError,
  runTool,
  rememberLicense,
  storedLicense,
  fireScheduled,
  persistSideEffects,
  shredSilo,
} from "./silo.js";

const readySchemas = new WeakMap();

export function credentialFrom(request) {
  const header = request.headers.get("authorization") || "";
  const bearer = header.match(/^Bearer\s+(\S+)\s*$/i);
  if (bearer) return bearer[1];
  const alt = request.headers.get("x-fleetly-key");
  return alt ? alt.trim() : "";
}

export async function ensureShared(env) {
  if (env && env.__testShared) return env.__testShared;
  if (!env || !env.FLEETLY_DB) return null;
  let pending = readySchemas.get(env.FLEETLY_DB);
  if (!pending) {
    const shared = createShared(sqlFromD1(env.FLEETLY_DB));
    pending = shared.migrate().then(() => shared).catch(err => {
      readySchemas.delete(env.FLEETLY_DB);
      throw err;
    });
    readySchemas.set(env.FLEETLY_DB, pending);
  }
  return pending;
}

export async function resolveCredential(shared, token, loadLicense) {
  if (!token || !shared) return null;
  const row = await shared.getAuth(await sha256Hex(token));
  if (!row || row.key_status !== "active" || row.license_status !== "active") return null;
  if (typeof loadLicense === "function" && row.kind === "license_key") {
    const found = await loadLicense(token);
    if (found && found.record && found.record.status !== "active") {
      await shared.setLicenseStatus(row.license_id, String(found.record.status || "inactive"));
      return null;
    }
    if (found && found.record && found.record.plan && found.record.plan !== row.plan_tier) {
      await shared.setPlanTier(row.license_id, found.record.plan);
      row.plan_tier = found.record.plan;
    }
  }
  row.channel = row.key_channel || row.channel || "stable";
  return row;
}

export class LicenseSilo {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = sqlFromDurableObject(ctx);
    const boot = () => {
      let licenseId = "";
      try {
        const rows = this.sql.all(`SELECT value FROM settings WHERE key = 'license_id'`);
        licenseId = rows[0] ? rows[0].value : "";
      } catch (e) { licenseId = ""; }
      migrateDo(this.sql, licenseId);
    };
    this.ready = ctx && ctx.blockConcurrencyWhile
      ? ctx.blockConcurrencyWhile(() => Promise.resolve().then(boot))
      : Promise.resolve().then(boot);
  }

  async fetch(request) {
    let body = {};
    try { body = await request.json(); } catch (e) { body = {}; }
    try {
      await this.ready;
      if (body.license_id) {
        migrateDo(this.sql, body.license_id);
        rememberLicense(this.sql, {
          id: body.license_id,
          plan_tier: body.plan_tier,
          channel: body.channel,
          internal: body.internal,
          wrapped_data_key: body.wrapped_data_key,
        });
      }
      const license = storedLicense(this.sql, {
        plan_tier: body.plan_tier,
        channel: body.channel,
        internal: body.internal,
        wrapped_data_key: body.wrapped_data_key,
      });
      if (!license) return siloJson({ ok: false, error: "isolation" }, 403);
      const ctx = await this.context(license, body);
      if (body.op === "cron") {
        const task = fireScheduled(this.sql, body.task_id, ctx.now());
        if (task) {
          await persistSideEffects(ctx, {
            task,
            write: {
              stage: "cron",
              status: task.status,
              task_category: task.category || "ops",
              vendor: task.assigned_ai || "",
            },
          });
        }
        return siloJson({ ok: true, fired: !!task });
      }
      if (body.op === "shred") {
        await shredSilo(ctx);
        return siloJson({ ok: true, shredded: true });
      }
      if (body.op === "page") {
        const rows = body.task_no != null
          ? this.sql.all(`SELECT task_no, status, assigned_ai, request FROM tasks WHERE task_no = ?`, [Number(body.task_no)])
          : [];
        const row = rows[0];
        const summary = row
          ? "Task " + row.task_no + " (" + row.status + ") " + (row.assigned_ai || "") + " — " + String(row.request || "").slice(0, 80)
          : "Task page placeholder.";
        return siloJson({
          ok: true,
          text: formatToolText({
            summary,
            link: null,
            version: ctx.version,
            elapsedMs: 0,
          }),
          placeholder: true,
        });
      }
      const result = await runTool(ctx, body.tool, body.action, body.args || {});
      return siloJson({
        ok: true,
        text: formatToolText({
          summary: result.summary,
          link: result.link,
          version: ctx.version,
          elapsedMs: result.elapsedMs,
        }),
        data: result.data,
        elapsedMs: result.elapsedMs,
      });
    } catch (err) {
      if (err instanceof SiloError) {
        const version = versionFor(body.channel || "stable");
        return siloJson({
          ok: false,
          error: err.code,
          text: formatToolText({ summary: err.message, link: null, version, elapsedMs: 0 }),
        }, err.code === "isolation" ? 403 : 200);
      }
      if (err && err.code === "migration_failed") {
        return siloJson({ ok: false, error: "migration_failed" }, 500);
      }
      console.log(JSON.stringify({ event: "silo_error", license_id: body.license_id || "" }));
      return siloJson({ ok: false, error: "internal" }, 500);
    }
  }

  async context(license, body) {
    let actor = { kind: "owner", connection_id: null, vendor: null };
    if (body.connection_id) {
      const rows = this.sql.all(`SELECT id, vendor, status FROM connections WHERE id = ?`, [body.connection_id]);
      if (!rows[0] || rows[0].status !== "active") throw new SiloError("unauthorized", "Unauthorized.");
      actor = { kind: "connection", connection_id: rows[0].id, vendor: rows[0].vendor };
    }
    let dataKey = null;
    if (license.wrapped_data_key && this.env && this.env.DATA_KEY_MASTER) {
      dataKey = await unwrapDataKey(license.wrapped_data_key, this.env.DATA_KEY_MASTER);
    }
    return {
      sql: this.sql,
      shared: await ensureShared(this.env),
      blobs: buildBlobs(this.env, dataKey),
      kv: buildKv(this.env),
      license,
      actor,
      now: () => new Date().toISOString(),
      version: versionFor(license.channel),
      pepper: this.env && this.env.METRICS_PEPPER,
      publicBase: (this.env && this.env.FLEETLY_PUBLIC_BASE) || "https://mcp.fleetlybots.com",
      dataKey,
      deleteAll: this.ctx && this.ctx.storage && this.ctx.storage.deleteAll
        ? () => this.ctx.storage.deleteAll()
        : null,
    };
  }
}

function buildKv(env) {
  if (env && env.__testKv) return env.__testKv;
  if (env && env.OPEN_TASKS) return kvFromBinding(env.OPEN_TASKS);
  return null;
}

function buildBlobs(env, dataKey) {
  if (!env) return null;
  let inner = null;
  if (env.__testBlobs) inner = env.__testBlobs;
  else if (env.BLOB_BACKEND === "s3" && env.R2_S3_ENDPOINT && env.R2_S3_BUCKET) {
    inner = blobsFromS3({
      endpoint: env.R2_S3_ENDPOINT,
      bucket: env.R2_S3_BUCKET,
      region: env.R2_S3_REGION || "auto",
      accessKeyId: env.R2_S3_ACCESS_KEY_ID,
      secretAccessKey: env.R2_S3_SECRET_ACCESS_KEY,
      fetchImpl: env.fetch,
    });
  } else if (env.FLEETLY_BLOBS) inner = blobsFromR2(env.FLEETLY_BLOBS);
  if (!inner) return null;
  return encryptingBlobs(inner, dataKey);
}

function siloJson(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json" },
  });
}

export async function handleV1Request(request, env, deps) {
  if (request.method === "OPTIONS") return v1Json(null, 204);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "GET" && path === "/mcp") {
    return v1Json({ ok: true, service: "fleetly-mcp", version: STABLE_VERSION });
  }
  if (request.method === "GET" && path === "/api/v1/health") {
    return v1Json({
      ok: true,
      service: "fleetly-mcp",
      version: STABLE_VERSION,
      bindings: {
        d1: !!(env && (env.FLEETLY_DB || env.__testShared)),
        durable_object: !!(env && env.LICENSE_SILO),
        r2: !!(env && (env.FLEETLY_BLOBS || env.__testBlobs)),
        open_tasks: !!(env && (env.OPEN_TASKS || env.__testKv)),
        licenses: !!(env && env.LICENSES),
      },
    });
  }
  const shared = await ensureShared(env || {});
  if (!shared) return v1Json({ ok: false, error: "v1_not_configured" }, 503);

  if (path === "/api/v1/admin/register") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405);
    return registerLicense(request, env, shared, deps);
  }
  if (path === "/api/v1/admin/shred") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405);
    return shredLicense(request, env, shared);
  }

  const token = credentialFrom(request);
  const auth = await resolveCredential(shared, token, deps && deps.loadLicense);
  if (!auth) return v1Json({ ok: false, error: "unauthorized" }, 401);

  if (request.method === "GET" && path === "/api/v1/open-tasks") {
    const counts = await readOpenCounts(buildKv(env), auth.license_id);
    return v1Json({
      ok: true,
      summary: formatOpenSummary(counts),
      counts,
      version: versionFor(auth.channel),
    });
  }
  if (request.method === "POST" && path === "/api/v1/oauth/token") {
    return issueOauth(shared, auth);
  }
  if (request.method === "GET" && (path === "/app/tasks" || path.startsWith("/app/t/"))) {
    const taskNo = path.startsWith("/app/t/") ? path.slice("/app/t/".length) : null;
    const result = await callSilo(env, auth, {
      op: "page",
      task_no: taskNo,
    });
    return v1Json(result.body, result.status);
  }
  if ((path === "/mcp" || path === "/api/v1/mcp") && request.method === "POST") {
    return handleMcp(request, env, auth);
  }
  return v1Json({ ok: false, error: "not_found" }, 404);
}

async function handleMcp(request, env, auth) {
  let message;
  try { message = await request.json(); } catch (e) {
    return rpc(null, null, { code: -32700, message: "Parse error" }, 400);
  }
  if (!message || Array.isArray(message) || message.jsonrpc !== "2.0") {
    return rpc(message && message.id, null, { code: -32600, message: "Invalid request" }, 400);
  }
  const version = versionFor(auth.channel);
  if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
  if (message.method === "initialize") {
    return rpc(message.id, {
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "fleetly", version },
    });
  }
  if (message.method === "tools/list") {
    return rpc(message.id, { tools: toolDefinitions() });
  }
  if (message.method === "tools/call") {
    const params = message.params || {};
    const normalized = normalizeCall(params.name, params.arguments || {});
    if (!normalized) {
      return rpc(message.id, {
        content: [{ type: "text", text: formatToolText({ summary: "Unknown tool.", version, elapsedMs: 0 }) }],
        isError: true,
      });
    }
    const result = await callSilo(env, auth, {
      op: "tool",
      tool: normalized.tool,
      action: normalized.action,
      args: publicArgs(params.arguments),
    });
    const payload = result.body || {};
    const text = payload.text || formatToolText({
      summary: payload.error || "Request failed.",
      version,
      elapsedMs: 0,
    });
    return rpc(message.id, {
      content: [{ type: "text", text }],
      isError: !payload.ok,
    }, null, result.status >= 500 ? result.status : 200);
  }
  return rpc(message.id, null, { code: -32601, message: "Method not found" });
}

async function callSilo(env, auth, body) {
  if (!env || !env.LICENSE_SILO) {
    return { status: 503, body: { ok: false, error: "v1_not_configured" } };
  }
  const payload = Object.assign({}, body, {
    license_id: auth.license_id,
    plan_tier: auth.plan_tier,
    channel: auth.channel,
    internal: !!auth.internal,
    wrapped_data_key: auth.wrapped_data_key || null,
    connection_id: auth.connection_id || null,
  });
  const id = env.LICENSE_SILO.idFromName(auth.license_id);
  const stub = env.LICENSE_SILO.get(id);
  const response = await stub.fetch(new Request("https://silo.internal/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }));
  let parsed = {};
  try { parsed = await response.json(); } catch (e) { parsed = { ok: false, error: "bad_silo" }; }
  return { status: response.status, body: parsed };
}

async function registerLicense(request, env, shared, deps) {
  if (!await adminAuthorized(request.headers.get("x-admin-secret") || "", env && env.ADMIN_SECRET)) {
    return v1Json({ ok: false, error: "unauthorized" }, 401);
  }
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const key = String(body.key || "").trim();
  if (!key || !deps || typeof deps.loadLicense !== "function") {
    return v1Json({ ok: false, error: "key_required" }, 400);
  }
  const found = await deps.loadLicense(key);
  if (!found || !found.record || found.record.status !== "active") {
    return v1Json({ ok: false, error: "license" }, 403);
  }
  const keyHash = await sha256Hex(key);
  const existing = await shared.getAuth(keyHash);
  if (existing) {
    return v1Json({
      ok: true,
      created: false,
      license_id: existing.license_id,
      license_ending: licenseEnding(key),
      plan_tier: existing.plan_tier,
    });
  }
  const now = new Date().toISOString();
  let wrapped = null;
  if (env && env.DATA_KEY_MASTER) {
    wrapped = await wrapDataKey(await generateDataKey(), env.DATA_KEY_MASTER);
  }
  const id = ulid();
  const channel = body.channel === "beta" ? "beta" : "stable";
  await shared.insertLicense({
    id,
    plan_tier: found.record.plan || "template",
    updates_until: found.record.updates_until || null,
    channel,
    addons_json: JSON.stringify(body.addons && typeof body.addons === "object" ? body.addons : {}),
    notify_prefs_json: JSON.stringify(body.notify_prefs && typeof body.notify_prefs === "object" ? body.notify_prefs : {}),
    status: "active",
    internal: !!(found.record.test || body.internal),
    wrapped_data_key: wrapped,
    created_at: now,
  });
  await shared.insertKey({
    key_hash: keyHash,
    license_id: id,
    connection_id: null,
    kind: "license_key",
    channel: null,
    status: "active",
    created_at: now,
  });
  return v1Json({
    ok: true,
    created: true,
    license_id: id,
    license_ending: licenseEnding(key),
    plan_tier: found.record.plan || "template",
    channel,
  });
}

async function shredLicense(request, env, shared) {
  if (!await adminAuthorized(request.headers.get("x-admin-secret") || "", env && env.ADMIN_SECRET)) {
    return v1Json({ ok: false, error: "unauthorized" }, 401);
  }
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const licenseId = String(body.license_id || "").trim();
  if (!licenseId) return v1Json({ ok: false, error: "license_id_required" }, 400);
  if (!env.LICENSE_SILO) return v1Json({ ok: false, error: "v1_not_configured" }, 503);
  const id = env.LICENSE_SILO.idFromName(licenseId);
  const stub = env.LICENSE_SILO.get(id);
  const response = await stub.fetch(new Request("https://silo.internal/shred", {
    method: "POST",
    body: JSON.stringify({ op: "shred", license_id: licenseId }),
  }));
  const payload = await response.json();
  await shared.clearWrappedKey(licenseId);
  return v1Json({ ok: !!payload.ok, shredded: !!payload.shredded });
}

async function issueOauth(shared, auth) {
  const raw = bytesToB64(randomBytes(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  await shared.insertKey({
    key_hash: await sha256Hex(raw),
    license_id: auth.license_id,
    connection_id: auth.connection_id || null,
    kind: "oauth",
    channel: null,
    status: "active",
    created_at: new Date().toISOString(),
  });
  return v1Json({ ok: true, token_type: "Bearer", access_token: raw });
}

export async function runDueCrons(env) {
  const shared = await ensureShared(env || {});
  if (!shared || !env || !env.LICENSE_SILO) return { skipped: true };
  const due = await shared.listDueCrons(new Date().toISOString(), 50);
  for (const row of due) {
    const id = env.LICENSE_SILO.idFromName(row.license_id);
    const stub = env.LICENSE_SILO.get(id);
    await stub.fetch(new Request("https://silo.internal/cron", {
      method: "POST",
      body: JSON.stringify({ op: "cron", license_id: row.license_id, task_id: row.task_id }),
    }));
  }
  return { due: due.length };
}

function rpc(id, result, error, status) {
  const body = { jsonrpc: "2.0", id: id == null ? null : id };
  if (error) body.error = error;
  else body.result = result;
  return v1Json(body, status || 200);
}

function v1Json(data, status) {
  return new Response(data == null ? null : JSON.stringify(data), {
    status: status || 200,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, content-type, x-fleetly-key, x-admin-secret",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Cache-Control": "no-store",
    },
  });
}
