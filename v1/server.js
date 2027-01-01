// HTTP entry for the hosted Fleetly server. The Worker resolves the license
// from a bearer key or OAuth token, then calls that license's Durable Object.
// Tool arguments never select the license.

import { secretsMatch, licenseEnding, adminAuthorized } from "../licensing.js";
import { isProductionEnv, outboundAwareFetch, previewSiloAllowed } from "../env-guard.js";
import { clearPurgeRetry, coordinatorUsedByActiveLicense, forgetUpdateLicense, getUpdateLicense, purgeUpdateSendsForLicense } from "../update-sends.js";
import { sqlFromDurableObject, sqlFromD1 } from "./sql.js";
import { migrateDo } from "./schema.js";
import { createShared } from "./shared.js";
import { readHeadlessUsageReport, utcMonthKey } from "./headless-ultra.js";
import { unwrapLicenseKeys, sha256Hex, hmacHex, generateDataKey, wrapDataKey, randomBytes, bytesToB64, contentAad, stagingSecretRejected } from "./crypto.js";
import { ulid } from "./ulid.js";
import { blobsFromR2, blobsFromS3, encryptingBlobs } from "./blobs.js";
import { kvFromBinding, readOpenCounts, formatOpenSummary, deleteOpenCounts } from "./counts.js";
import { versionFor, formatToolText, STABLE_VERSION } from "./version.js";
import { normalizeCall, publicArgs, toolDefinitions, SERVER_INSTRUCTIONS, QUERY_DISABLED_CODE, QUERY_DISABLED_MESSAGE } from "./mcp.js";
import { exportZip, exportTasksZip, readZipJson, validateLicenseBackup, backupLicenseId } from "./backup.js";
import { plainReply } from "./reply.js";
import {
  SiloError,
  runTool,
  rememberLicense,
  storedLicense,
  enqueueFiredHeadless,
  fireScheduled,
  dropSkippedCron,
  retireEmptyScheduled,
  persistSideEffects,
  runLicenseHeadlessAlarm,
  shredSilo,
  sweepLicense,
  describeTask,
  dashboardSnapshot,
  dashboardUpdateQuotas,
  dashboardUpdateSettings,
  dashboardQueueTask,
  migrateContentHashes,
  metricVendor,
  countClaimableTasks,
  historyCutoffForLicense,
  taskQueueCounts,
  listTasksPage,
  importLicenseTasks,
  exportBuyerTasks,
  exportAdminBackup,
  restoreAdminBackup,
  RETENTION_FALLBACK_DAYS,
  KEY_ENDED_RETENTION_DAYS,
} from "./silo.js";
import { isPingToken, issuePingToken, pingRateLimited } from "./ping.js";
import { buildMetric } from "./metrics.js";
import { purgeOauthResidue } from "./oauth.js";
import { billingDrift, billingSnapshot } from "./plans.js";

const OAUTH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const OAUTH_CAP = 10;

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
    const shared = createShared(sqlFromD1(env.FLEETLY_DB), { auditKey: env.AUDIT_CHAIN_KEY || "" });
    // Memoize per isolate so later requests on this Worker skip even the version read.
    pending = shared.migrate().then(() => shared).catch(err => {
      readySchemas.delete(env.FLEETLY_DB);
      throw err;
    });
    readySchemas.set(env.FLEETLY_DB, pending);
  }
  return pending;
}

const EXPLICIT_END = new Set(["revoked", "expired", "refunded", "disputed"]);

function billingRecordFromAuth(row) {
  return {
    status: "active",
    plan: row.plan_tier,
    plan_tier: row.plan_tier,
    plan_status: row.plan_status,
    trial_started_at: row.trial_started_at,
    trial_ends_at: row.trial_ends_at,
    downgraded_at: row.downgraded_at,
    paid_tier: row.paid_tier,
    stripe_price_id: row.stripe_price_id,
    legacy_plan: row.legacy_plan,
    trial_notice_sent: row.trial_notice_sent,
  };
}

async function applyBillingSnapshot(shared, row, record) {
  if (!shared || !row || !record) return;
  const snap = billingSnapshot(record, new Date());
  if (billingDrift(row, snap)) await shared.syncBilling(row.license_id, snap);
  row.plan_tier = snap.plan_tier;
  row.plan_status = snap.plan_status;
  row.trial_started_at = snap.trial_started_at;
  row.trial_ends_at = snap.trial_ends_at;
  row.downgraded_at = snap.downgraded_at;
  row.paid_tier = snap.paid_tier;
  row.stripe_price_id = snap.stripe_price_id;
  row.legacy_plan = snap.legacy_plan;
  row.trial_notice_sent = snap.trial_notice_sent;
}

async function rememberLicensePointer(env, licenseId, key) {
  if (!env || !env.LICENSES || !licenseId || !key) return;
  try {
    await env.LICENSES.put("license-id:" + licenseId, key);
  } catch (e) { /* the pointer lets OAuth and connection keys reread KV */ }
}

async function kvRecordForLicense(env, licenseId, loadLicense) {
  if (!env || !env.LICENSES || !licenseId || typeof loadLicense !== "function") return null;
  let key;
  try { key = await env.LICENSES.get("license-id:" + licenseId); } catch (e) { return null; }
  if (!key) return null;
  let found;
  try { found = await loadLicense(key); } catch (e) { return null; }
  if (!found || found.unknown || !found.record || found.record.status !== "active") return null;
  if (String(found.record.plan_status || "").toLowerCase() === "held") return null;
  return found.record;
}

async function kvHeldForLicense(env, licenseId, loadLicense) {
  if (!env || !env.LICENSES || !licenseId || typeof loadLicense !== "function") return false;
  let key;
  try { key = await env.LICENSES.get("license-id:" + licenseId); } catch (e) { return false; }
  if (!key) return false;
  let found;
  try { found = await loadLicense(key); } catch (e) { return false; }
  return !!(found && found.record && String(found.record.plan_status || "").toLowerCase() === "held");
}

// D1 can lag KV after a trial send. KV is the source of truth: a still-held
// key stays blocked, and a key whose clock has started is repaired into D1.
async function repairHeldFromKv(shared, row, token, loadLicense, env) {
  let record = null;
  if (row.kind === "license_key" && typeof loadLicense === "function") {
    let found;
    try { found = await loadLicense(token); } catch (e) { found = { unknown: true }; }
    if (found && found.unknown) throw unavailable("kv_unavailable");
    if (found && found.record && found.record.status === "active") record = found.record;
  } else {
    record = await kvRecordForLicense(env, row.license_id, loadLicense);
  }
  if (!record || String(record.plan_status || "").toLowerCase() === "held") return false;
  await applyBillingSnapshot(shared, row, record);
  return String(row.plan_status || "").toLowerCase() !== "held";
}

function unavailable(message) {
  const err = new Error(message || "unavailable");
  err.code = "unavailable";
  return err;
}

export async function resolveCredential(shared, token, loadLicense, env) {
  if (!token) return null;
  if (!shared) throw unavailable("d1_unavailable");
  const hash = await sha256Hex(token);
  let row;
  try {
    row = await shared.getAuth(hash);
  } catch (e) {
    throw unavailable("d1_unavailable");
  }
  // One D1 read. Connection keys and OAuth tokens are granted only when
  // this row is active. revoke_epoch is on the same SELECT. A miss may be
  // a live license that checkout wrote only to KV. That path inserts a
  // license_key, the same row admin register writes. It does not insert a
  // connection key or an OAuth token. The KV read runs only on a miss, and
  // only after the bearer rate limit for this request.
  if (!row) {
    if (isConnectionKey(token)) return null;
    const provisioned = await registerLiveLicense(shared, env, token, loadLicense);
    row = provisioned && provisioned.row;
    if (!row || row.kind !== "license_key" || row.connection_id) return null;
    if (row.key_status !== "active" || row.license_status !== "active") return null;
    if (String(row.plan_status || "").toLowerCase() === "held") return null;
    row.channel = row.key_channel || row.channel || "stable";
    row.dek_version = row.dek_version || 1;
    if (provisioned.created) row.fresh_registration = true;
    return row;
  }
  if (row.key_status !== "active" || row.license_status !== "active") return null;
  if (String(row.plan_status || "").toLowerCase() === "held") {
    const repaired = await repairHeldFromKv(shared, row, token, loadLicense, env);
    if (!repaired) return null;
  }
  const nowIso = new Date().toISOString();
  if (row.expires_at && row.expires_at <= nowIso) {
    if (row.kind === "license_key") await shared.endLicense(row.license_id, "expired", nowIso);
    return null;
  }
  if (row.kind === "oauth" && row.scope && row.scope.split(/[\s,]+/).indexOf("mcp") < 0) return null;
  if (row.kind === "license_key" && typeof loadLicense === "function") {
    let found;
    try {
      found = await loadLicense(token);
    } catch (e) {
      found = { unknown: true };
    }
    if (!found || found.unknown) {
      // KV miss from an error or timeout. D1 already says the key is active.
    } else if (found.record && String(found.record.plan_status || "").toLowerCase() === "held") {
      // KV is the source of truth for a held trial. A D1 row that already
      // says trialing must not admit the first request while KV is still held.
      return null;
    } else if (found.record && found.record.status !== "active") {
      // Any KV status other than active ends this credential. An account-level
      // ending on the current key ends the license. A rotated-out key
      // (deactivated) retires only that key, so the replacement keeps working.
      const current = row.kind === "license_key" && row.current_key_hash && row.key_hash === row.current_key_hash;
      if (current && EXPLICIT_END.has(found.record.status)) {
        await shared.endLicense(row.license_id, found.record.status, new Date().toISOString());
      } else if (row.key_status === "active") {
        await shared.retireKey(row.key_hash);
      }
      return null;
    } else if (!found.record) {
      // A deleted KV row is not an explicit revoke. Keep the D1 decision.
    } else if (found.record.status === "active" && row.ended_at) {
      await shared.reactivateLicense(row.license_id);
      row.ended_at = null;
      row.license_status = "active";
    }
    // Effective tier is computed on every read. A live trial is Premium
    // until trial_ends_at; after that it is Free even if the nightly cron
    // has not stamped the row yet. Legacy keys keep their existing plan.
    if (found && found.record && found.record.status === "active") {
      await applyBillingSnapshot(shared, row, found.record);
      await rememberLicensePointer(env, row.license_id, token);
      if (found.record.email) row.email = found.record.email;
    }
  } else if (row.kind === "oauth" || row.kind === "connection") {
    const kvHeld = await kvHeldForLicense(env, row.license_id, loadLicense);
    if (kvHeld) return null;
    const kvRecord = await kvRecordForLicense(env, row.license_id, loadLicense);
    await applyBillingSnapshot(shared, row, kvRecord || billingRecordFromAuth(row));
    if (kvRecord && kvRecord.email) row.email = kvRecord.email;
  }
  row.channel = row.key_channel || row.channel || "stable";
  row.dek_version = row.dek_version || 1;
  return row;
}

export class LicenseSilo {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = sqlFromDurableObject(ctx);
    if (!isProductionEnv(env)) {
      this.ready = Promise.resolve();
      return;
    }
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
    if (!isProductionEnv(this.env) && !previewSiloAllowed(body)) {
      return siloJson({ ok: false, error: "preview_disabled" }, 503);
    }
    if (!isProductionEnv(this.env)) return this.previewRead(body);
    try {
      await this.ready;
      if (body.license_id) {
        migrateDo(this.sql, body.license_id);
        if (body.key_cleared) this.sql.run(`DELETE FROM settings WHERE key = 'wrapped_data_key'`);
        rememberLicense(this.sql, {
          id: body.license_id,
          plan_tier: body.plan_tier,
          channel: body.channel,
          internal: body.internal,
          wrapped_data_key: body.key_cleared ? null : body.wrapped_data_key,
          dek_version: body.dek_version || 1,
        }, { allowShredded: body.op === "shred" || body.op === "sweep" });
        if (body.owner_email) rememberOwnerEmail(this.sql, body.owner_email);
      }
      const license = storedLicense(this.sql, {
        plan_tier: body.plan_tier,
        channel: body.channel,
        internal: body.internal,
        wrapped_data_key: body.wrapped_data_key,
      });
      if (!license) return siloJson({ ok: false, error: "isolation" }, 403);
      if (body.op === "ping-count") {
        // Public GET /api/v1/ping/<token> returns only {"open": N}. N is this
        // AI's claimable work plus unread finished or blocked tasks it requested.
        return siloJson({
          ok: true,
          open: countClaimableTasks(this.sql, body.connection_id, historyCutoffForLicense(license)),
        });
      }
      if (body.op === "task-counts") {
        const ctx = await this.context(license, body);
        try {
          const data = taskQueueCounts(ctx, body);
          return siloJson({ ok: true, data });
        } catch (err) {
          if (err instanceof SiloError) {
            return siloJson({ ok: false, error: err.code, text: err.message }, err.code === "owner_only" || err.code === "unauthorized" ? 403 : 400);
          }
          throw err;
        }
      }
      if (body.op === "task-page") {
        const ctx = await this.context(license, body);
        try {
          const data = await listTasksPage(ctx, body);
          return siloJson({ ok: true, data });
        } catch (err) {
          if (err instanceof SiloError) {
            return siloJson({ ok: false, error: err.code, text: err.message }, err.code === "owner_only" || err.code === "unauthorized" ? 403 : 400);
          }
          throw err;
        }
      }
      if (body.op === "connection-status") {
        this.sql.run(
          `UPDATE connections SET status = ? WHERE id = ? OR lower(vendor) = lower(?)`,
          [body.status || "inactive", body.connection_id || "", body.vendor || ""],
        );
        return siloJson({ ok: true });
      }
      const ctx = await this.context(license, body);
      const dryImport = body.op === "import-tasks" && body.dry_run === true;
      if (body.op !== "shred" && !dryImport) await migrateContentHashes(ctx);
      if (body.op === "import-tasks") {
        try {
          const outcome = await importLicenseTasks(ctx, body);
          return siloJson(outcome, 200);
        } catch (err) {
          if (err instanceof SiloError) {
            return siloJson({
              ok: false,
              error: err.code,
              dry_run: body.dry_run === true,
              conflicts: err.conflicts || [],
              planned: err.planned || null,
              message: err.message,
            }, err.httpStatus || 400);
          }
          throw err;
        }
      }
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
          await enqueueFiredHeadless(ctx, task);
        } else {
          await retireEmptyScheduled(ctx, body.task_id);
          await dropSkippedCron(ctx, body.task_id);
        }
        return siloJson({ ok: true, fired: !!task });
      }
      if (body.op === "shred") {
        await shredSilo(ctx);
        return siloJson({ ok: true, shredded: true });
      }
      if (body.op === "sweep") {
        ctx.retentionDays = body.retention_days || RETENTION_FALLBACK_DAYS;
        const swept = await sweepLicense(ctx, { stuck: body.stuck !== false, retention: !!body.retention });
        return siloJson({ ok: true, swept });
      }
      if (body.op === "page") {
        const summary = await describeTask(ctx, body.task_no);
        return siloJson({
          ok: true,
          text: formatToolText({
            summary,
            version: ctx.version,
            elapsedMs: 0,
            read: true,
          }),
          placeholder: true,
        });
      }
      if (body.op === "dashboard") {
        const data = await dashboardSnapshot(ctx);
        return siloJson({ ok: true, data });
      }
      if (body.op === "dashboard-quotas") {
        const data = await dashboardUpdateQuotas(ctx, body.rows || []);
        return siloJson({ ok: true, data });
      }
      if (body.op === "dashboard-settings") {
        const data = dashboardUpdateSettings(ctx, body.settings || body);
        return siloJson({ ok: true, data });
      }
      if (body.op === "dashboard-queue") {
        const result = await dashboardQueueTask(ctx, body.args || {});
        await persistSideEffects(ctx, result, 0);
        return siloJson({ ok: true, data: result.data || {}, text: result.summary || "" });
      }
      if (body.op === "export-tasks") {
        const exported = await exportBuyerTasks(ctx);
        return siloJson({ ok: true, export: exported });
      }
      if (body.op === "export-license") {
        if (body.admin_backup !== true) return siloJson({ ok: false, error: "unauthorized" }, 403);
        return siloJson({ ok: true, backup: exportAdminBackup(this.sql) });
      }
      if (body.op === "restore-license") {
        if (body.admin_backup !== true) return siloJson({ ok: false, error: "unauthorized" }, 403);
        try {
          restoreAdminBackup(this.sql, body.backup, body.license_id);
        } catch (err) {
          const code = err && err.message;
          if (code === "bad_backup" || code === "license_mismatch") {
            return siloJson({ ok: false, error: code }, 400);
          }
          throw err;
        }
        return siloJson({ ok: true, restored: true });
      }
      const result = await runTool(ctx, body.tool, body.action, body.args || {});
      return siloJson({
        ok: true,
        text: formatToolText({
          summary: result.summary,
          version: ctx.version,
          elapsedMs: result.elapsedMs,
          read: result.read,
        }),
        data: result.data,
        elapsedMs: result.elapsedMs,
      });
    } catch (err) {
      if (err instanceof SiloError) {
        const version = versionFor(body.channel || "stable");
        const status = err.httpStatus || (err.code === "isolation" ? 403 : 200);
        return siloJson({
          ok: false,
          error: err.code,
          message: err.message,
          text: formatToolText({ summary: err.message, link: null, version, elapsedMs: 0 }),
        }, status);
      }
      if (err && err.code === "migration_failed") {
        return siloJson({ ok: false, error: "migration_failed" }, 500);
      }
      const sourceId = this.env && this.env.METRICS_PEPPER && body.license_id
        ? await hmacHex(this.env.METRICS_PEPPER, body.license_id)
        : "redacted";
      console.log(JSON.stringify({ event: "silo_error", source_id: sourceId }));
      return siloJson({ ok: false, error: "internal" }, 500);
    }
  }

  previewRead(body) {
    const license = storedLicense(this.sql, {
      plan_tier: body.plan_tier,
      channel: body.channel,
      internal: body.internal,
      wrapped_data_key: body.wrapped_data_key,
    });
    if (!license) return siloJson({ ok: false, error: "isolation" }, 403);
    if (body.op === "ping-count") {
      return siloJson({
        ok: true,
        open: countClaimableTasks(this.sql, body.connection_id, historyCutoffForLicense(license)),
      });
    }
    let actor = { kind: "owner", connection_id: null, vendor: null };
    if (body.connection_id) {
      const rows = this.sql.all(`SELECT id, vendor, status FROM connections WHERE id = ?`, [body.connection_id]);
      if (!rows[0] || rows[0].status !== "active") {
        return siloJson({ ok: false, error: "unauthorized" }, 403);
      }
      actor = { kind: "connection", connection_id: rows[0].id, vendor: rows[0].vendor };
    }
    try {
      const data = taskQueueCounts({
        sql: this.sql,
        license,
        actor,
        now: () => new Date().toISOString(),
      }, body);
      return siloJson({ ok: true, data });
    } catch (err) {
      if (err instanceof SiloError) {
        return siloJson({ ok: false, error: err.code, text: err.message }, err.code === "owner_only" || err.code === "unauthorized" ? 403 : 400);
      }
      throw err;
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
    let hashKey = null;
    if (license.wrapped_data_key && this.env && this.env.DATA_KEY_MASTER && !license.shredded) {
      const keys = await unwrapLicenseKeys(license.wrapped_data_key, this.env.DATA_KEY_MASTER);
      dataKey = keys.dataKey;
      hashKey = keys.hashKey;
    }
    const shared = await ensureShared(this.env);
    const retentionDays = shared
      ? await shared.featureLimit(license.plan_tier, "retention.days", RETENTION_FALLBACK_DAYS)
      : RETENTION_FALLBACK_DAYS;
    return {
      sql: this.sql,
      shared,
      blobs: buildBlobs(this.env, dataKey, license),
      kv: buildKv(this.env),
      license,
      actor,
      shredded: !!license.shredded,
      retentionDays,
      now: () => new Date().toISOString(),
      version: versionFor(license.channel),
      pepper: this.env && this.env.METRICS_PEPPER,
      publicBase: (this.env && this.env.FLEETLY_PUBLIC_BASE) || "https://mcp.fleetlybots.com",
      dataKey,
      hashKey,
      ownerEmail: body.owner_email || storedOwnerEmail(this.sql) || "",
      resendApiKey: this.env && this.env.RESEND_API_KEY || "",
      fetch: outboundAwareFetch(this.env, this.env && typeof this.env.fetch === "function" ? this.env.fetch : fetch),
      waitUntil: typeof this.ctx.waitUntil === "function" ? this.ctx.waitUntil.bind(this.ctx) : null,
      env: this.env,
      scheduleAlarm: delayMs => this.scheduleAlarm(delayMs),
    };
  }

  async scheduleAlarm(delayMs) {
    const storage = this.ctx && this.ctx.storage;
    if (!storage || typeof storage.setAlarm !== "function") return;
    const when = Date.now() + Math.max(0, Number(delayMs) || 0);
    let existing = null;
    if (typeof storage.getAlarm === "function") {
      existing = await storage.getAlarm();
    }
    if (existing != null && Number(existing) <= when) return;
    await storage.setAlarm(when);
  }

  async alarm() {
    if (!isProductionEnv(this.env)) return;
    await this.ready;
    const license = storedLicense(this.sql, {});
    if (!license || license.shredded) return;
    migrateDo(this.sql, license.id);
    const ctx = await this.context(license, {});
    await migrateContentHashes(ctx);
    await runLicenseHeadlessAlarm(ctx);
    if (ctx.notifyPending && ctx.notifyPending.length) {
      await Promise.all(ctx.notifyPending.splice(0, ctx.notifyPending.length));
    }
  }
}

function storedOwnerEmail(sql) {
  try {
    const rows = sql.all(`SELECT value FROM settings WHERE key = 'owner_email'`);
    return rows[0] && rows[0].value ? String(rows[0].value) : "";
  } catch (e) {
    return "";
  }
}

function rememberOwnerEmail(sql, email) {
  const value = String(email || "").trim();
  if (!value || /[\r\n]/.test(value) || value.length > 254) return;
  const existing = storedOwnerEmail(sql);
  if (existing === value) return;
  if (existing) sql.run(`UPDATE settings SET value = ? WHERE key = 'owner_email'`, [value]);
  else sql.run(`INSERT INTO settings (key, value) VALUES ('owner_email', ?)`, [value]);
}

function buildKv(env) {
  if (env && env.__testKv) return env.__testKv;
  if (env && env.OPEN_TASKS) return kvFromBinding(env.OPEN_TASKS);
  return null;
}

function buildBlobs(env, dataKey, license) {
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
  const version = license && license.dek_version ? license.dek_version : 1;
  return encryptingBlobs(inner, {
    key: dataKey,
    version,
    aadFor(objectKey) {
      return contentAad(license ? license.id : "", "r2:" + objectKey, version);
    },
  });
}

function siloJson(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json" },
  });
}

export async function adminIpAllowed(request, env) {
  return allowRequest(request, env, "/api/v1/admin");
}

export async function recordLegacyAudit(request, env, operator, action, result, targetRef) {
  const shared = await ensureShared(env || {});
  if (!shared) return;
  await writeAudit(
    request, env, shared, operator || { name: "unknown" }, action, targetRef || "", result,
    targetRef ? { rawTarget: true } : undefined,
  );
}

export async function handleV1Request(request, env, deps) {
  const execCtx = deps && deps.ctx;
  if (stagingSecretRejected(env)) {
    return v1Json({ ok: false, error: "qa_secret_rejected" }, 503, { admin: true });
  }
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const admin = path.startsWith("/api/v1/admin");
  if (request.method === "OPTIONS") return v1Json(null, 204, { admin });
  if (!isAdminSecretBackupPath(path) && !(await allowRequest(request, env, path))) {
    return v1Json({ ok: false, error: "rate_limited" }, 429, { admin });
  }
  if (request.method === "GET" && path === "/mcp") {
    return v1Json({ ok: true, service: "fleetly-mcp", version: STABLE_VERSION });
  }
  if (request.method === "GET" && path === "/api/v1/health") {
    return v1Json({ ok: true, version: STABLE_VERSION });
  }
  const shared = await ensureShared(env || {});
  if (!shared) return v1Json({ ok: false, error: "v1_not_configured" }, 503, { admin });

  if (request.method === "GET" && path.startsWith("/api/v1/ping/")) {
    return pingOpenTasks(request, env, shared, path);
  }

  if (path === "/api/v1/admin/operators") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return createOperator(request, env, shared);
  }
  if (path === "/api/v1/admin/operators/revoke") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return revokeOperator(request, env, shared);
  }
  if (path === "/api/v1/admin/register") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return registerLicense(request, env, shared, deps);
  }
  if (path === "/api/v1/admin/shred") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return shredLicense(request, env, shared);
  }
  if (path === "/api/v1/admin/fan-out") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return fanOut(request, env, shared);
  }
  if (path === "/api/v1/admin/audit/verify") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return verifyAuditRoute(request, env, shared);
  }
  if (path === "/api/v1/admin/tasks/import") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return importTasksRoute(request, env, shared);
  }
  if (path === "/api/v1/admin/connections/ping-token") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return adminPingToken(request, env, shared);
  }
  if (path === "/api/v1/admin/backup" || path === "/api/v1/admin/export") {
    if (request.method !== "GET" && request.method !== "POST") {
      return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    }
    return adminBackupRoute(request, env, shared);
  }
  if (path === "/api/v1/admin/restore") {
    if (request.method !== "POST") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return adminRestoreRoute(request, env, shared);
  }
  if (path === "/api/v1/admin/headless-usage") {
    if (request.method !== "GET") return v1Json({ ok: false, error: "method" }, 405, { admin: true });
    return adminHeadlessUsageRoute(request, env, shared);
  }

  const token = credentialFrom(request);
  let auth;
  try {
    auth = await resolveCredential(shared, token, deps && deps.loadLicense, env);
  } catch (err) {
    if (err && err.code === "unavailable") {
      return v1Json({ ok: false, error: "unavailable", retry: true }, 503);
    }
    throw err;
  }
  if (!auth) {
    if (request.method === "POST" && (path === "/mcp" || path === "/api/v1/mcp")) {
      return mcpUnauthorized();
    }
    return v1Json({ ok: false, error: "unauthorized" }, 401);
  }
  if (auth.fresh_registration) {
    auth.fresh_registration = false;
    if (env && env.METRICS_PEPPER) {
      await writeAudit(request, env, shared, { name: "first-use" }, "register", auth.license_id, "ok");
    } else {
      console.log(JSON.stringify({
        event: "first_use_audit_skipped",
        reason: "metrics_pepper_missing",
      }));
    }
  }

  if (request.method === "GET" && path === "/api/v1/open-tasks") {
    const counts = await readOpenCounts(buildKv(env), auth.license_id);
    return v1Json({
      ok: true,
      summary: formatOpenSummary(counts),
      counts,
      version: versionFor(auth.channel),
    });
  }
  if (path === "/api/v1/task-counts" && request.method === "GET") {
    return ownerTaskCountsRoute(request, env, auth);
  }
  if (path === "/api/v1/tasks" && request.method === "GET") {
    return ownerTaskPageRoute(request, env, auth);
  }
  if (path === "/api/v1/connections/ping-url" && (request.method === "GET" || request.method === "POST")) {
    return ownerPingUrlRoute(request, env, shared, auth);
  }
  if (path === "/api/v1/headless-usage" && request.method === "GET") {
    return ownerHeadlessUsageRoute(request, env, shared, auth);
  }
  if (request.method === "POST" && path === "/api/v1/oauth/token") {
    return issueOauth(request, env, shared, auth);
  }
  if (request.method === "POST" && path === "/api/v1/oauth/revoke") {
    return revokeOauth(request, env, execCtx, shared, auth);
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
    return handleMcp(request, env, execCtx, shared, auth, deps && deps.loadLicense);
  }
  if (path === "/api/v1/notifications" && (request.method === "GET" || request.method === "POST")) {
    return handleNotifications(request, env, shared, auth, deps && deps.loadLicense);
  }
  if (isCustomerQueryPath(path)) {
    return v1Json({
      ok: false,
      error: QUERY_DISABLED_CODE,
      message: QUERY_DISABLED_MESSAGE,
    }, 403);
  }
  if (path === "/api/v1/export" || path === "/api/v1/backup") {
    if (request.method !== "GET" && request.method !== "POST") {
      return v1Json({ ok: false, error: "method" }, 405);
    }
    return buyerExportRoute(request, env, auth);
  }
  if (path === "/api/v1/restore") {
    return v1Json({
      ok: false,
      error: "restore_admin_only",
      message: "Full workspace restore is admin-only.",
    }, 403);
  }
  return v1Json({ ok: false, error: "not_found" }, 404);
}

function isCustomerQueryPath(path) {
  return path === "/api/v1/query"
    || path === "/api/v1/schema"
    || path === "/api/v1/query/sql"
    || path === "/api/v1/query/schema"
    || path === "/api/v1/sql";
}

async function ownerSignupEmail(env, shared, auth, loadLicense) {
  if (auth && auth.email) return String(auth.email);
  try {
    const row = shared && typeof shared.getLicense === "function"
      ? await shared.getLicense(auth.license_id)
      : null;
    if (row && row.email) return String(row.email);
  } catch (e) { /* KV remains the signup source for paid licenses */ }
  return "";
}

function ownerCredential(auth) {
  return !!(auth && !auth.connection_id);
}

async function adminHeadlessUsageRoute(request, env, shared) {
  const gate = await requireOperator(request, env, shared);
  if (!gate.ok) return v1Json(gate.body, gate.status, { admin: true });
  const url = new URL(request.url);
  const month = url.searchParams.get("month") || utcMonthKey();
  const licenseId = url.searchParams.get("license_id") || "";
  try {
    const report = await readHeadlessUsageReport(shared.db, { month, licenseId });
    await writeAudit(request, env, shared, gate.operator, "headless-usage", licenseId || month, "ok");
    return v1Json({ ok: true, report }, 200, { admin: true });
  } catch (e) {
    return v1Json({ ok: false, error: "temporarily_unavailable" }, 503, { admin: true });
  }
}

async function ownerHeadlessUsageRoute(request, env, shared, auth) {
  if (!ownerCredential(auth)) {
    return v1Json({ ok: false, error: "owner_only", message: "Only the license owner can read headless usage." }, 403);
  }
  const url = new URL(request.url);
  const month = url.searchParams.get("month") || utcMonthKey();
  try {
    const report = await readHeadlessUsageReport(shared.db, { month, licenseId: auth.license_id });
    return v1Json({ ok: true, report });
  } catch (e) {
    return v1Json({ ok: false, error: "temporarily_unavailable", message: "temporarily unavailable" }, 503);
  }
}

async function ownerTaskCountsRoute(request, env, auth) {
  if (!ownerCredential(auth)) {
    return v1Json({ ok: false, error: "owner_only", message: "Only the license owner can read fleet task counts." }, 403);
  }
  const url = new URL(request.url);
  const result = await callSilo(env, auth, {
    op: "task-counts",
    vendor: url.searchParams.get("vendor") || url.searchParams.get("ai") || "",
    connection_id: url.searchParams.get("connection_id") || "",
  });
  const payload = result.body || {};
  if (!payload.ok) {
    const code = payload.error || "failed";
    const status = code === "owner_only" || code === "unauthorized" ? 403 : (result.status >= 400 ? result.status : 400);
    return v1Json({ ok: false, error: code, message: payload.text || "" }, status);
  }
  return v1Json({ ok: true, counts: payload.data || {} });
}

async function ownerTaskPageRoute(request, env, auth) {
  if (!ownerCredential(auth)) {
    return v1Json({ ok: false, error: "owner_only", message: "Only the license owner can page the fleet task list." }, 403);
  }
  const url = new URL(request.url);
  const result = await callSilo(env, auth, {
    op: "task-page",
    vendor: url.searchParams.get("vendor") || url.searchParams.get("ai") || "",
    cursor: url.searchParams.get("cursor") || "",
    limit: url.searchParams.get("limit") || "",
  });
  const payload = result.body || {};
  if (!payload.ok) {
    const code = payload.error || "failed";
    const status = code === "owner_only" || code === "unauthorized" || code === "bad_cursor" ? (code === "bad_cursor" ? 400 : 403) : (result.status >= 400 ? result.status : 400);
    return v1Json({ ok: false, error: code, message: payload.text || "" }, status);
  }
  return v1Json(Object.assign({ ok: true }, payload.data || {}));
}

async function ownerPingUrlRoute(request, env, shared, auth) {
  if (!ownerCredential(auth)) {
    return v1Json({ ok: false, error: "owner_only", message: "Only the license owner can read or rotate a ping URL." }, 403);
  }
  const url = new URL(request.url);
  let body = {};
  if (request.method === "POST") {
    try { body = await request.json(); } catch (e) {
      return v1Json({ ok: false, error: "bad_json" }, 400);
    }
  }
  const args = {
    vendor: (body && (body.vendor || body.ai || body.name)) || url.searchParams.get("vendor") || url.searchParams.get("ai") || "",
    connection_id: (body && body.connection_id) || url.searchParams.get("connection_id") || "",
    rotate: request.method === "POST" && body && body.rotate === true,
    revoke: request.method === "POST" && body && body.revoke === true,
    fetch: request.method === "GET",
    status_only: request.method === "GET",
  };
  const result = await callSilo(env, auth, {
    op: "tool",
    tool: "fleet",
    action: "ping_url",
    args,
  });
  const payload = result.body || {};
  const data = payload.data || {};
  if (request.method === "POST") {
    const outcome = data.revoked ? "revoked" : data.rotated ? "rotated" : data.created ? "minted" : data.exists ? "exists" : (payload.ok ? "ok" : (payload.error || "failed"));
    await writeAudit(
      request, env, shared, { name: "owner" }, "ping-url",
      auth.license_id || "",
      outcome + (data.connection_id ? ":" + data.connection_id : ""),
    );
  }
  if (!payload.ok) {
    const code = payload.error || "failed";
    const status = code === "owner_only" || code === "unauthorized" || code === "forbidden" ? 403 : (code === "not_found" ? 404 : 400);
    return v1Json({ ok: false, error: code, text: payload.text || "" }, status);
  }
  const response = {
    ok: true,
    connection_id: data.connection_id || null,
    vendor: data.vendor || null,
    exists: !!data.exists || !!data.created || !!data.rotated || !!data.ping_url,
    recoverable: !!data.recoverable || !!data.ping_url,
  };
  if (data.ping_url) response.ping_url = data.ping_url;
  if (data.created) response.created = true;
  if (data.rotated) response.rotated = true;
  if (data.revoked) {
    response.revoked = true;
    response.exists = false;
    response.recoverable = false;
  }
  if (data.missing) {
    response.exists = false;
    response.missing = true;
    response.recoverable = false;
  }
  if (data.exists && !data.ping_url) {
    response.recoverable = false;
    response.rotate_required = true;
    response.message = "This older check link cannot be shown again. Pass rotate: true to issue a new URL. Rotation invalidates the previous URL.";
  }
  return v1Json(response);
}

async function handleNotifications(request, env, shared, auth, loadLicense) {
  const ownerEmail = await ownerSignupEmail(env, shared, auth, loadLicense);
  if (request.method === "GET") {
    const result = await callSilo(env, auth, {
      op: "tool",
      tool: "fleet",
      action: "notifications",
      args: {},
      owner_email: ownerEmail,
    });
    const payload = result.body || {};
    if (!payload.ok) {
      const status = payload.error === "owner_only" || payload.error === "unauthorized" ? 403 : (result.status || 400);
      return v1Json({ ok: false, error: payload.error || "failed", text: payload.text || "" }, status);
    }
    return v1Json({ ok: true, text: payload.text || "", data: payload.data || {} });
  }
  if (auth.connection_id) return v1Json({ ok: false, error: "owner_only" }, 403);
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const result = await callSilo(env, auth, {
    op: "tool",
    tool: "fleet",
    action: "set_notifications",
    args: body && typeof body === "object" ? body : {},
    owner_email: ownerEmail,
  });
  const payload = result.body || {};
  if (!payload.ok) {
    const code = payload.error || "failed";
    const status = code === "owner_only" ? 403 : 400;
    return v1Json({ ok: false, error: code, text: payload.text || "" }, status);
  }
  return v1Json({ ok: true, text: payload.text || "", data: payload.data || {} });
}

async function handleMcp(request, env, execCtx, shared, auth, loadLicense) {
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
      instructions: SERVER_INSTRUCTIONS,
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
    if (normalized.tool === "query") {
      const text = formatToolText({
        summary: QUERY_DISABLED_CODE + ": " + QUERY_DISABLED_MESSAGE,
        version,
        elapsedMs: 0,
      });
      return rpc(message.id, {
        content: [{ type: "text", text }],
        isError: true,
      });
    }
    if (normalized.tool === "fleet" && normalized.action === "deactivate") {
      return fastDeactivate(request, env, execCtx, shared, auth, message.id, params.arguments || {});
    }
    const result = await callSilo(env, auth, {
      op: "tool",
      tool: normalized.tool,
      action: normalized.action,
      args: publicArgs(params.arguments),
      owner_email: await ownerSignupEmail(env, shared, auth, loadLicense),
    });
    const payload = result.body || {};
    const text = payload.text || formatToolText({
      summary: payload.error || "Request failed.",
      version,
      elapsedMs: 0,
    });
    const headlessRefusal = /^headless_ai_/.test(String(payload.error || ""));
    const httpStatus = (headlessRefusal && result.status >= 400)
      ? result.status
      : (result.status >= 500 ? result.status : 200);
    return rpc(message.id, {
      content: [{ type: "text", text }],
      data: payload.ok ? (payload.data || {}) : { error: payload.error || null, message: payload.message || payload.text || "" },
      isError: !payload.ok,
    }, null, httpStatus);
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
    key_cleared: !auth.wrapped_data_key,
    dek_version: auth.dek_version || 1,
    connection_id: auth.connection_id || null,
    owner_email: body.owner_email || "",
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
  const operator = await requireOperator(request, env, shared);
  if (!operator.ok) return v1Json(operator.body, operator.status, { admin: true });
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const key = String(body.key || "").trim();
  if (!key || !deps || typeof deps.loadLicense !== "function") {
    await writeAudit(request, env, shared, operator.operator, "register", "", "key_required");
    return v1Json({ ok: false, error: "key_required" }, 400, { admin: true });
  }
  const found = await deps.loadLicense(key);
  if (found && found.unknown) {
    await writeAudit(request, env, shared, operator.operator, "register", "", "unavailable");
    return v1Json({ ok: false, error: "unavailable", retry: true }, 503, { admin: true });
  }
  if (!found || !found.record || found.record.status !== "active") {
    await writeAudit(request, env, shared, operator.operator, "register", "", "license");
    return v1Json({ ok: false, error: "license" }, 403, { admin: true });
  }
  const channel = body.channel === "beta" ? "beta" : "stable";
  const provisioned = await provisionLicenseKey(shared, env, key, found, {
    channel,
    addons: body.addons && typeof body.addons === "object" ? body.addons : {},
    notify_prefs: body.notify_prefs && typeof body.notify_prefs === "object" ? body.notify_prefs : {},
    internal: !!body.internal,
  });
  const row = provisioned.row;
  await writeAudit(request, env, shared, operator.operator, "register", row.license_id, "ok");
  const payload = {
    ok: true,
    created: provisioned.created,
    license_id: row.license_id,
    license_ending: licenseEnding(key),
    plan_tier: provisioned.created ? (found.record.plan || "template") : row.plan_tier,
  };
  if (provisioned.created) payload.channel = channel;
  return v1Json(payload, 200, { admin: true });
}

// FC- keys are connection keys minted by onboard or rotate. OAuth tokens are
// random bearer strings stored only in D1. Neither is provisioned from KV.
function isConnectionKey(token) {
  return /^FC-[A-Z0-9]{5}-[A-Z0-9]{5}$/i.test(String(token || ""));
}

function isUniqueConflict(err) {
  const message = String(err && (err.message || err.cause || err));
  return /unique/i.test(message);
}

async function forgetEmptyLicense(shared, licenseId) {
  if (!shared || !shared.db || !licenseId) return;
  await shared.db.run(
    `DELETE FROM licenses WHERE id = ?
       AND NOT EXISTS (SELECT 1 FROM api_keys WHERE license_id = ?)`,
    [licenseId, licenseId],
  );
}

// Same license and license_key rows as admin register. A concurrent first
// request loses on api_keys.key_hash, drops its empty license, and re-reads.
export async function provisionLicenseKey(shared, env, key, found, options) {
  const keyHash = await sha256Hex(key);
  const existing = await shared.getAuth(keyHash);
  if (existing) {
    await rememberLicensePointer(env, existing.license_id, key);
    if (found && found.record && found.record.source === "no_card_trial" && typeof shared.stampSignupIdentity === "function") {
      await shared.stampSignupIdentity(existing.license_id, {
        email: found.record.email || null,
        canonical_email: found.record.canonical_email || null,
        signup_ip_hash: found.record.signup_ip_hash || null,
        signup_ua_hash: found.record.signup_ua_hash || null,
      });
    }
    return { row: existing, created: false };
  }
  const now = new Date().toISOString();
  const billing = billingSnapshot(found && found.record, new Date());
  let wrapped = null;
  if (env && env.DATA_KEY_MASTER) {
    wrapped = await wrapDataKey(await generateDataKey(), env.DATA_KEY_MASTER);
  }
  const id = ulid();
  const channel = options && options.channel === "beta" ? "beta" : "stable";
  const extras = options || {};
  try {
    await shared.insertLicense({
      id,
      plan_tier: billing.plan_tier || (found.record && found.record.plan) || "template",
      updates_until: found.record.updates_until || null,
      channel,
      addons_json: JSON.stringify(extras.addons && typeof extras.addons === "object" ? extras.addons : {}),
      notify_prefs_json: JSON.stringify(extras.notify_prefs && typeof extras.notify_prefs === "object" ? extras.notify_prefs : {}),
      status: "active",
      internal: !!((found.record && found.record.test) || extras.internal),
      wrapped_data_key: wrapped,
      kek_version: 1,
      dek_version: 1,
      created_at: found.record.trial_started_at || now,
      trial_started_at: billing.trial_started_at,
      trial_ends_at: billing.trial_ends_at,
      plan_status: billing.plan_status,
      downgraded_at: billing.downgraded_at,
      paid_tier: billing.paid_tier,
      stripe_price_id: billing.stripe_price_id,
      legacy_plan: billing.legacy_plan,
      trial_notice_sent: billing.trial_notice_sent,
      email: found.record && found.record.source === "no_card_trial" ? (found.record.email || null) : null,
      canonical_email: found.record && found.record.source === "no_card_trial" ? (found.record.canonical_email || null) : null,
      signup_ip_hash: found.record && found.record.source === "no_card_trial" ? (found.record.signup_ip_hash || null) : null,
      signup_ua_hash: found.record && found.record.source === "no_card_trial" ? (found.record.signup_ua_hash || null) : null,
      abuse_flag: found.record && found.record.source === "no_card_trial" ? (found.record.abuse_flag || null) : null,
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
  } catch (err) {
    let winner = null;
    try { winner = await shared.getAuth(keyHash); } catch (e) { winner = null; }
    try { await forgetEmptyLicense(shared, id); } catch (e) { /* keep err */ }
    if (isUniqueConflict(err) && (!winner || winner.kind !== "license_key")) {
      try { winner = await shared.getAuth(keyHash); } catch (e) { winner = null; }
    }
    if (winner && winner.kind === "license_key" && !winner.connection_id) {
      return { row: winner, created: false };
    }
    throw err;
  }
  const row = await shared.getAuth(keyHash);
  if (!row || row.kind !== "license_key" || row.connection_id) throw unavailable("d1_unavailable");
  await rememberLicensePointer(env, row.license_id, key);
  return { row, created: true };
}

async function registerLiveLicense(shared, env, token, loadLicense) {
  if (typeof loadLicense !== "function") return null;
  let found;
  try {
    found = await loadLicense(token);
  } catch (e) {
    return null;
  }
  if (found && found.unknown) throw unavailable("kv_unavailable");
  // Stripe test-mode keys live at test:license:. Revoked and inactive
  // records are not registered.
  if (!found || found.test || !found.record || found.record.status !== "active") return null;
  if (String(found.record.plan_status || "").toLowerCase() === "held") return null;
  return provisionLicenseKey(shared, env, token, found, {});
}

async function shredLicense(request, env, shared) {
  const operator = await requireOperator(request, env, shared);
  if (!operator.ok) return v1Json(operator.body, operator.status, { admin: true });
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const licenseId = String(body.license_id || "").trim();
  if (!licenseId) {
    await writeAudit(request, env, shared, operator.operator, "shred", "", "license_id_required");
    return v1Json({ ok: false, error: "license_id_required" }, 400, { admin: true });
  }
  if (!env.LICENSE_SILO) {
    await writeAudit(request, env, shared, operator.operator, "shred", licenseId, "v1_not_configured");
    return v1Json({ ok: false, error: "v1_not_configured" }, 503, { admin: true });
  }
  let shredState = "start";
  try {
    await shared.setLicenseStatus(licenseId, "inactive");
    await shared.setShredState(licenseId, "deactivated");
    shredState = "deactivated";
    // Key destruction is next, before KV, residue, and R2. A later failure
    // can be retried; the ciphertext is already unreadable.
    await shared.clearWrappedKey(licenseId);
    await shared.setShredState(licenseId, "key_cleared");
    shredState = "key_cleared";
    const id = env.LICENSE_SILO.idFromName(licenseId);
    const stub = env.LICENSE_SILO.get(id);
    const response = await stub.fetch(new Request("https://silo.internal/shred", {
      method: "POST",
      body: JSON.stringify({ op: "shred", license_id: licenseId, key_cleared: true }),
    }));
    const payload = await response.json();
    if (!payload.ok) throw new Error(payload.error || "shred_failed");
    await shared.setShredState(licenseId, "silo");
    shredState = "silo";
    await deleteOpenCounts(buildKv(env), licenseId);
    await shared.setShredState(licenseId, "kv");
    shredState = "kv";
    await shared.purgeLicenseResidue(licenseId);
    if (env.DB) {
      const hashes = await shared.keyHashesForLicense(licenseId);
      for (const hash of hashes) {
        const contact = await getUpdateLicense(env.DB, hash);
        const emails = [contact && contact.email, contact && contact.coordinator_email].filter(Boolean);
        await forgetUpdateLicense(env.DB, hash);
        await purgeUpdateSendsForLicense(env.DB, {
          license_key_hash: hash,
          emails,
          emailUsedByActiveLicense: (email) => coordinatorUsedByActiveLicense(env.DB, email, hash),
        });
        await clearPurgeRetry(env.DB, hash);
      }
    }
    await shared.setShredState(licenseId, "done");
    shredState = "done";
    await writeAudit(request, env, shared, operator.operator, "shred", licenseId, "ok");
    return v1Json({ ok: true, shredded: true, shred_state: "done" }, 200, { admin: true });
  } catch (err) {
    await writeAudit(request, env, shared, operator.operator, "shred", licenseId, "failed");
    return v1Json({ ok: false, error: "shred_failed", shredded: false, shred_state: shredState }, 500, { admin: true });
  }
}

async function fanOut(request, env, shared) {
  const operator = await requireOperator(request, env, shared);
  if (!operator.ok) return v1Json(operator.body, operator.status, { admin: true });
  const result = await runDueCrons(env);
  await writeAudit(request, env, shared, operator.operator, "fan-out", "", "ok");
  return v1Json({ ok: true, due: result.due || 0, skipped: !!result.skipped }, 200, { admin: true });
}

function pingJson(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function auditToken(value) {
  const text = String(value == null ? "" : value).replace(/[^\w.:-]/g, "").slice(0, 80);
  return text || "none";
}

function importCounts(response) {
  if (!response || response.ok !== true) {
    return { inserted: 0, skipped: 0, renumbered: 0, folded: 0 };
  }
  if (response.dry_run === true && response.planned) {
    return {
      inserted: Number(response.planned.insert || 0),
      skipped: Number(response.planned.skip || 0),
      renumbered: Number(response.planned.renumber || 0),
      folded: Number(response.planned.fold || 0),
    };
  }
  return {
    inserted: Number(response.inserted || 0),
    skipped: Number(response.skipped || 0),
    renumbered: Number(response.renumbered || 0),
    folded: Number(response.folded || 0),
  };
}

function importAuditResult(body, response) {
  const counts = importCounts(response);
  let text = "batch_id=" + auditToken(body && body.batch_id)
    + ";dry_run=" + (body && body.dry_run === true)
    + ";inserted=" + counts.inserted
    + ";skipped=" + counts.skipped
    + ";renumbered=" + counts.renumbered
    + ";folded=" + counts.folded;
  if (!response || response.ok !== true) text += ";error=" + auditToken(response && response.error);
  return text;
}

async function callLicenseDo(env, license, body) {
  if (!env || !env.LICENSE_SILO) return { status: 503, body: { ok: false, error: "v1_not_configured" } };
  const payload = Object.assign({}, body, {
    license_id: license.id,
    plan_tier: license.plan_tier,
    channel: license.channel || "stable",
    internal: Number(license.internal) === 1 || license.internal === true,
    wrapped_data_key: license.wrapped_data_key || null,
    dek_version: license.dek_version || 1,
  });
  const id = env.LICENSE_SILO.idFromName(license.id);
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

async function pingOpenTasks(request, env, shared, path) {
  const raw = path.slice("/api/v1/ping/".length);
  let token = raw;
  try { token = decodeURIComponent(raw); } catch (e) { token = ""; }
  const ipHash = await sha256Hex("ip:" + clientIp(request));
  const wellFormed = token.length <= 80 && isPingToken(token);
  const tokenHash = wellFormed ? await sha256Hex(token) : "";
  if (await pingRateLimited(shared, env, ipHash, tokenHash)) {
    return pingJson({ error: "rate_limited" }, 429);
  }
  if (!wellFormed) return pingJson({ error: "not_found" }, 404);
  const row = await shared.connectionByPingHash(tokenHash);
  if (!row || row.connection_status !== "active" || row.license_status !== "active") {
    return pingJson({ error: "not_found" }, 404);
  }
  const counted = await callLicenseDo(env, {
    id: row.license_id,
    plan_tier: row.plan_tier,
    channel: row.channel,
    internal: row.internal,
    wrapped_data_key: row.wrapped_data_key,
    dek_version: row.dek_version,
  }, { op: "ping-count", connection_id: row.id });
  if (!counted.body || counted.body.ok !== true || !Number.isInteger(Number(counted.body.open))) {
    return pingJson({ error: "not_found" }, counted.status >= 500 ? 503 : 404);
  }
  return pingJson({ open: Number(counted.body.open) }, 200);
}

async function importTasksRoute(request, env, shared) {
  const operator = await requireOperator(request, env, shared);
  if (!operator.ok) return v1Json(operator.body, operator.status, { admin: true });
  let body = {};
  try { body = await request.json(); } catch (e) {
    await writeAudit(request, env, shared, operator.operator, "tasks.import", "", "bad_json");
    return v1Json({ ok: false, error: "bad_json" }, 400, { admin: true });
  }
  const licenseId = String(body.license_id || "").trim();
  if (!licenseId) {
    await writeAudit(request, env, shared, operator.operator, "tasks.import", "", importAuditResult(body, { ok: false, error: "license_id_required" }));
    return v1Json({ ok: false, error: "license_id_required" }, 400, { admin: true });
  }
  const license = await shared.getLicense(licenseId);
  if (!license || license.status !== "active") {
    await writeAudit(request, env, shared, operator.operator, "tasks.import", licenseId, importAuditResult(body, { ok: false, error: "not_found" }));
    return v1Json({ ok: false, error: "not_found" }, 404, { admin: true });
  }
  const result = await callLicenseDo(env, license, {
    op: "import-tasks",
    dry_run: body.dry_run === true,
    batch_id: body.batch_id,
    tasks: body.tasks,
    renumber: body.renumber,
    fold: body.fold,
  });
  await writeAudit(
    request, env, shared, operator.operator, "tasks.import", licenseId,
    importAuditResult(body, result.body),
  );
  return v1Json(result.body, result.status, { admin: true });
}

async function adminConnection(shared, licenseId, body) {
  const id = String(body.connection_id || "").trim();
  if (id) {
    const row = await shared.pingHashFor(licenseId, id);
    return row && row.status === "active" ? row : null;
  }
  const vendor = String(body.vendor || body.name || "").trim();
  if (!vendor) return null;
  const rows = await shared.connectionsByVendor(licenseId, vendor);
  const active = rows.filter(row => row.status === "active");
  return active.length === 1 ? active[0] : null;
}

async function adminPingToken(request, env, shared) {
  const operator = await requireOperator(request, env, shared);
  if (!operator.ok) return v1Json(operator.body, operator.status, { admin: true });
  let body = {};
  try { body = await request.json(); } catch (e) {
    await writeAudit(request, env, shared, operator.operator, "ping-token", "", "bad_json");
    return v1Json({ ok: false, error: "bad_json" }, 400, { admin: true });
  }
  const licenseId = String(body.license_id || "").trim();
  if (!licenseId) {
    await writeAudit(request, env, shared, operator.operator, "ping-token", "", "license_id_required");
    return v1Json({ ok: false, error: "license_id_required" }, 400, { admin: true });
  }
  const license = await shared.getLicense(licenseId);
  if (!license || license.status !== "active") {
    await writeAudit(request, env, shared, operator.operator, "ping-token", licenseId, "not_found");
    return v1Json({ ok: false, error: "not_found" }, 404, { admin: true });
  }
  const connection = await adminConnection(shared, licenseId, body);
  if (!connection) {
    await writeAudit(request, env, shared, operator.operator, "ping-token", licenseId, "not_found");
    return v1Json({ ok: false, error: "not_found" }, 404, { admin: true });
  }
  let outcome;
  try {
    outcome = await issuePingToken(shared, {
      licenseId,
      connectionId: connection.id,
      rotate: body.rotate === true,
      revoke: body.revoke === true,
      publicBase: (env && env.FLEETLY_PUBLIC_BASE) || "https://mcp.fleetlybots.com",
    });
  } catch (err) {
    const code = err && err.code === "bad_ping" ? "bad_ping" : "not_found";
    await writeAudit(request, env, shared, operator.operator, "ping-token", licenseId, code);
    return v1Json({ ok: false, error: code }, code === "bad_ping" ? 400 : 404, { admin: true });
  }
  const result = outcome.revoked ? "revoked" : outcome.rotated ? "rotated" : outcome.created ? "minted" : "exists";
  await writeAudit(request, env, shared, operator.operator, "ping-token", licenseId, result + ":" + connection.id);
  const payload = { ok: true, connection_id: connection.id };
  if (outcome.ping_url) payload.ping_url = outcome.ping_url;
  if (outcome.revoked) payload.revoked = true;
  if (outcome.exists) payload.exists = true;
  if (outcome.rotated) payload.rotated = true;
  return v1Json(payload, 200, { admin: true });
}

function presentedAdminSecret(request) {
  const header = request.headers.get("x-admin-secret") || "";
  if (header) return header;
  const auth = request.headers.get("authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function isAdminSecretBackupPath(path) {
  return path === "/api/v1/admin/backup"
    || path === "/api/v1/admin/export"
    || path === "/api/v1/admin/restore";
}

async function allowAdminSecretRequest(request, env) {
  const limiter = env && env.RL_ADMIN;
  if (!limiter || typeof limiter.limit !== "function") return false;
  return hitLimit(env, "RL_ADMIN", "ip:" + clientIp(request));
}

async function requireAdminSecret(request, env) {
  if (!(await allowAdminSecretRequest(request, env))) {
    return { ok: false, status: 429, body: { ok: false, error: "rate_limited" } };
  }
  const secret = env && env.ADMIN_SECRET ? String(env.ADMIN_SECRET) : "";
  const presented = presentedAdminSecret(request);
  if (!secret || !presented || !(await adminAuthorized(presented, secret))) {
    return { ok: false, status: 401, body: { ok: false, error: "unauthorized" } };
  }
  return { ok: true };
}

function wantsZip(request, body) {
  const url = new URL(request.url);
  const format = String((body && body.format) || url.searchParams.get("format") || "").trim().toLowerCase();
  if (format === "zip") return true;
  const accept = String(request.headers.get("accept") || "").toLowerCase();
  return accept.includes("application/zip");
}

function zipResponse(bytes, filename, admin) {
  const headers = {
    "Content-Type": "application/zip",
    "Content-Disposition": "attachment; filename=\"" + filename + "\"",
    "Cache-Control": "no-store",
  };
  if (!admin) {
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Access-Control-Allow-Headers"] = "authorization, content-type, x-fleetly-key, x-admin-key";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  }
  return new Response(bytes, { status: 200, headers });
}

async function readAdminBody(request) {
  const type = String(request.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/zip") || type.includes("application/octet-stream")) {
    const bytes = new Uint8Array(await request.arrayBuffer());
    return { zip: bytes };
  }
  if (request.method === "GET") return {};
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch (e) {
    return { bad_json: true };
  }
}

async function adminBackupRoute(request, env, shared) {
  const gate = await requireAdminSecret(request, env);
  if (!gate.ok) return v1Json(gate.body, gate.status, { admin: true });
  const body = await readAdminBody(request);
  if (body.bad_json) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "backup", "", "bad_json");
    return v1Json({ ok: false, error: "bad_json" }, 400, { admin: true });
  }
  const url = new URL(request.url);
  const licenseId = String(body.license_id || url.searchParams.get("license_id") || "").trim();
  if (!licenseId) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "backup", "", "license_id_required");
    return v1Json({ ok: false, error: "license_id_required" }, 400, { admin: true });
  }
  const license = await shared.getLicense(licenseId);
  if (!license) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "backup", licenseId, "not_found");
    return v1Json({ ok: false, error: "not_found" }, 404, { admin: true });
  }
  const result = await callLicenseDo(env, license, { op: "export-license", admin_backup: true });
  if (!result.body || result.body.ok !== true || !result.body.backup) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "backup", licenseId, "failed");
    return v1Json({ ok: false, error: (result.body && result.body.error) || "backup_failed" }, result.status >= 400 ? result.status : 500, { admin: true });
  }
  await writeAudit(request, env, shared, { name: "admin-secret" }, "backup", licenseId, "ok");
  if (wantsZip(request, body)) return zipResponse(exportZip(result.body.backup), "license.zip", true);
  return v1Json({ ok: true, backup: result.body.backup }, 200, { admin: true });
}

async function adminRestoreRoute(request, env, shared) {
  const gate = await requireAdminSecret(request, env);
  if (!gate.ok) return v1Json(gate.body, gate.status, { admin: true });
  const body = await readAdminBody(request);
  if (body.bad_json) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", "", "bad_json");
    return v1Json({ ok: false, error: "bad_json" }, 400, { admin: true });
  }
  let backup = body.backup || null;
  if (body.zip) {
    try { backup = readZipJson(body.zip); } catch (e) {
      await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", "", "bad_zip");
      return v1Json({ ok: false, error: "bad_zip" }, 400, { admin: true });
    }
  }
  const url = new URL(request.url);
  const licenseId = String(body.license_id || url.searchParams.get("license_id") || "").trim();
  if (!licenseId) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", "", "license_id_required");
    return v1Json({ ok: false, error: "license_id_required" }, 400, { admin: true });
  }
  try {
    validateLicenseBackup(backup);
  } catch (e) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", licenseId, "bad_backup");
    return v1Json({ ok: false, error: "bad_backup" }, 400, { admin: true });
  }
  if (backupLicenseId(backup) !== licenseId) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", licenseId, "license_mismatch");
    return v1Json({ ok: false, error: "license_mismatch" }, 400, { admin: true });
  }
  const license = await shared.getLicense(licenseId);
  if (!license) {
    await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", licenseId, "not_found");
    return v1Json({ ok: false, error: "not_found" }, 404, { admin: true });
  }
  const result = await callLicenseDo(env, license, {
    op: "restore-license",
    admin_backup: true,
    backup,
  });
  if (!result.body || result.body.ok !== true) {
    const code = (result.body && result.body.error) || "restore_failed";
    await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", licenseId, code);
    const status = code === "bad_backup" || code === "license_mismatch" ? 400 : (result.status >= 400 ? result.status : 500);
    return v1Json({ ok: false, error: code }, status, { admin: true });
  }
  await writeAudit(request, env, shared, { name: "admin-secret" }, "restore", licenseId, "ok");
  return v1Json({ ok: true, restored: true }, 200, { admin: true });
}

async function buyerExportRoute(request, env, auth) {
  if (auth.connection_id) {
    return v1Json({ ok: false, error: "owner_only", message: "Only the license owner can export tasks." }, 403);
  }
  let body = {};
  if (request.method === "POST") {
    try { body = await request.json(); } catch (e) { body = {}; }
  }
  const result = await callSilo(env, auth, { op: "export-tasks" });
  const payload = result.body || {};
  if (!payload.ok || !payload.export) {
    const code = payload.error || "failed";
    const status = code === "owner_only" || code === "unauthorized" ? 403 : (result.status || 400);
    return v1Json({ ok: false, error: code, message: payload.text || "" }, status);
  }
  if (wantsZip(request, body)) return zipResponse(exportTasksZip(payload.export), "tasks.zip", false);
  return v1Json(payload.export);
}

async function issueOauth(request, env, shared, auth) {
  if (auth.kind === "oauth") return v1Json({ ok: false, error: "oauth_cannot_mint" }, 403);
  if (!(await hitLimit(env, "RL_OAUTH", "ip:" + clientIp(request)))) {
    return v1Json({ ok: false, error: "rate_limited" }, 429);
  }
  if (!(await hitLimit(env, "RL_OAUTH", "key:" + auth.key_hash))) {
    return v1Json({ ok: false, error: "rate_limited" }, 429);
  }
  const now = new Date();
  if (await shared.countOauth(auth.license_id, now.toISOString()) >= OAUTH_CAP) {
    return v1Json({ ok: false, error: "oauth_cap" }, 429);
  }
  const raw = bytesToB64(randomBytes(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const expires = new Date(now.getTime() + OAUTH_TTL_MS).toISOString();
  await shared.insertKey({
    key_hash: await sha256Hex(raw),
    license_id: auth.license_id,
    connection_id: auth.connection_id || null,
    kind: "oauth",
    channel: null,
    status: "active",
    created_at: now.toISOString(),
    expires_at: expires,
    scope: "mcp",
  });
  return v1Json({ ok: true, token_type: "Bearer", access_token: raw, expires_at: expires, scope: "mcp" });
}

async function revokeOauth(request, env, execCtx, shared, auth) {
  if (auth.kind !== "license_key") return v1Json({ ok: false, error: "owner_only" }, 403);
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const token = String(body.token || "").trim();
  if (!token) return v1Json({ ok: false, error: "token_required" }, 400);
  const started = performance.now();
  const steps = {};
  const hash = await sha256Hex(token);
  const d1Started = performance.now();
  const changes = await shared.revokeKey(auth.license_id, hash);
  steps.d1 = Math.round(performance.now() - d1Started);
  steps.total = Math.round(performance.now() - started);
  logRevokeTiming("oauth", steps, true);
  const timing = await adminTimingHeader(request, shared, steps);
  const pending = scheduleAfter(execCtx, async () => {
    const auditStarted = performance.now();
    await deferredStep("audit", () => writeAudit(
      request, env, shared, { name: "owner" }, "oauth.revoke", auth.license_id, changes > 0 ? "ok" : "miss",
    ));
    console.log(JSON.stringify({
      event: "revoke_timing",
      kind: "oauth",
      phase: "deferred",
      steps: { audit: Math.round(performance.now() - auditStarted) },
    }));
  });
  if (pending) await pending;
  return v1Json({ ok: true, revoked: changes > 0 }, 200, { timing });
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

function clientIp(request) {
  return request.headers.get("cf-connecting-ip")
    || (request.headers.get("x-forwarded-for") || "").split(",")[0].trim()
    || "unknown";
}

async function hitLimit(env, name, key) {
  const test = env && env.__testLimits;
  const limiter = (env && env[name]) || (test && test[name]);
  if (!limiter || typeof limiter.limit !== "function") return true;
  const result = await limiter.limit({ key });
  return !!(result && result.success);
}

async function allowRequest(request, env, path) {
  const ip = "ip:" + clientIp(request);
  if (path.startsWith("/api/v1/ping/")) return true;
  if (path.startsWith("/api/v1/admin")) {
    const limiter = env && env.RL_ADMIN;
    if (!limiter || typeof limiter.limit !== "function") return false;
    return hitLimit(env, "RL_ADMIN", ip);
  }
  if (path === "/mcp" || path.startsWith("/api/v1") || path.startsWith("/app/")) {
    if (!(await hitLimit(env, "RL_BEARER", ip))) return false;
    const token = credentialFrom(request);
    if (token && !(await hitLimit(env, "RL_BEARER", "key:" + await sha256Hex(token)))) return false;
  }
  return true;
}

async function requireOperator(request, env, shared) {
  const presented = request.headers.get("x-admin-key") || "";
  if (!presented) return { ok: false, status: 401, body: { ok: false, error: "unauthorized" } };
  const operator = await shared.getOperator(await sha256Hex(presented));
  if (!operator || operator.status !== "active") {
    return { ok: false, status: 401, body: { ok: false, error: "unauthorized" } };
  }
  return { ok: true, operator };
}

async function createOperator(request, env, shared) {
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const name = String(body.name || "").trim().slice(0, 40);
  if (!name) return v1Json({ ok: false, error: "name_required" }, 400, { admin: true });
  const presented = request.headers.get("x-admin-key") || "";
  const existing = await shared.countOperators();
  let who = "bootstrap";
  if (existing === 0) {
    if (!env.ADMIN_BOOTSTRAP_KEY || !await secretsMatch(presented, env.ADMIN_BOOTSTRAP_KEY)) {
      return v1Json({ ok: false, error: "unauthorized" }, 401, { admin: true });
    }
  } else {
    const gate = await requireOperator(request, env, shared);
    if (!gate.ok) return v1Json(gate.body, gate.status, { admin: true });
    who = gate.operator.name;
  }
  const raw = bytesToB64(randomBytes(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const now = new Date().toISOString();
  await shared.insertOperator({ name, key_hash: await sha256Hex(raw), created_at: now });
  await writeAudit(request, env, shared, { name: who }, "create-operator", "", "ok");
  return v1Json({ ok: true, name, admin_key: raw }, 200, { admin: true });
}

async function revokeOperator(request, env, shared) {
  const gate = await requireOperator(request, env, shared);
  if (!gate.ok) return v1Json(gate.body, gate.status, { admin: true });
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const name = String(body.name || "").trim();
  if (!name) return v1Json({ ok: false, error: "name_required" }, 400, { admin: true });
  if (await shared.countActiveOperators() <= 1) {
    await writeAudit(request, env, shared, gate.operator, "revoke-operator", "", "last_operator");
    return v1Json({ ok: false, error: "last_operator" }, 409, { admin: true });
  }
  const changes = await shared.revokeOperator(name, new Date().toISOString());
  await writeAudit(request, env, shared, gate.operator, "revoke-operator", "", changes ? "ok" : "not_found");
  return v1Json({ ok: true, revoked: changes > 0 }, 200, { admin: true });
}

async function writeAudit(request, env, shared, operator, action, licenseId, result, options) {
  const pepper = env && env.METRICS_PEPPER;
  const raw = options && options.rawTarget && licenseId;
  const target = raw
    ? String(licenseId)
    : (licenseId ? (pepper ? await hmacHex(pepper, licenseId) : licenseId) : null);
  const ip = clientIp(request);
  const ipHash = pepper ? await hmacHex(pepper, "ip:" + ip) : await sha256Hex("ip:" + ip);
  await shared.audit({
    id: ulid(),
    operator_name: operator && operator.name ? operator.name : "unknown",
    action,
    target_ref: target,
    result,
    ip_hash: ipHash,
    created_at: new Date().toISOString(),
  });
}

export async function runSweeps(env, options) {
  const shared = await ensureShared(env || {});
  const opts = options || {};
  if (shared && opts.retention) {
    try { await purgeOauthResidue(shared.db); } catch (e) {
      console.log(JSON.stringify({ event: "oauth_purge_failed" }));
    }
  }
  if (!shared || !env || !env.LICENSE_SILO) return { skipped: true };
  const pageSize = 50;
  let after = "";
  let licenses = 0;
  let pages = 0;
  let failed = 0;
  let stuck = 0;
  let warned = 0;
  let expired = 0;
  let blobs = 0;
  for (;;) {
    const rows = await shared.listLicensesPage(after, pageSize);
    if (!rows.length) break;
    pages += 1;
    for (const row of rows) {
      after = row.id;
      licenses += 1;
      try {
        const days = await shared.featureLimit(row.plan_tier, "retention.days", RETENTION_FALLBACK_DAYS);
        const id = env.LICENSE_SILO.idFromName(row.id);
        const stub = env.LICENSE_SILO.get(id);
        const response = await stub.fetch(new Request("https://silo.internal/sweep", {
          method: "POST",
          body: JSON.stringify({
            op: "sweep",
            license_id: row.id,
            plan_tier: row.plan_tier,
            channel: row.channel,
            internal: !!row.internal,
            wrapped_data_key: row.wrapped_data_key,
            key_cleared: !row.wrapped_data_key,
            dek_version: row.dek_version || 1,
            stuck: opts.stuck !== false,
            retention: !!opts.retention,
            retention_days: days,
          }),
        }));
        const payload = await response.json();
        const swept = payload && payload.swept ? payload.swept : {};
        stuck += Number(swept.stuck || 0);
        warned += Number(swept.warned || 0);
        expired += Number(swept.expired || 0);
        blobs += Number(swept.blobs || 0);
        if (!payload || !payload.ok) failed += 1;
      } catch (err) {
        failed += 1;
      }
    }
    if (rows.length < pageSize) break;
  }
  const endedCutoff = new Date(Date.now() - KEY_ENDED_RETENTION_DAYS * 86400000).toISOString();
  const ended = await shared.listEndedLicenses(endedCutoff);
  let endedSwept = 0;
  for (const row of ended) {
    try {
      await shredStoredLicense(env, shared, row);
      endedSwept += 1;
    } catch (err) {
      failed += 1;
    }
  }
  const counts = { licenses, pages, failed, stuck, warned, expired, blobs, ended: endedSwept };
  console.log(JSON.stringify({ event: "sweep_complete", ...counts }));
  return { swept: licenses, ...counts };
}

async function shredStoredLicense(env, shared, row) {
  await shared.clearWrappedKey(row.id);
  await shared.setShredState(row.id, "key_cleared");
  const id = env.LICENSE_SILO.idFromName(row.id);
  const stub = env.LICENSE_SILO.get(id);
  const response = await stub.fetch(new Request("https://silo.internal/shred", {
    method: "POST",
    body: JSON.stringify({
      op: "shred",
      license_id: row.id,
      key_cleared: true,
      plan_tier: row.plan_tier,
      channel: row.channel,
      internal: !!row.internal,
    }),
  }));
  const payload = await response.json();
  if (!payload.ok) throw new Error(payload.error || "shred_failed");
  await deleteOpenCounts(buildKv(env), row.id);
  await shared.purgeLicenseResidue(row.id);
  await shared.setShredState(row.id, "done");
}

export async function anchorAuditChain(env) {
  const shared = await ensureShared(env || {});
  if (!shared) return { skipped: true };
  const report = await shared.verifyAudit();
  const head = await shared.auditHead();
  const anchoredAt = new Date().toISOString();
  let prior = null;
  if (env && env.LICENSES && typeof env.LICENSES.get === "function") {
    try { prior = await env.LICENSES.get("audit-chain-head", "json"); } catch (e) { prior = null; }
  }
  let ok = !!report.ok;
  if (prior && prior.seq != null && prior.row_hash && prior.seq > 0) {
    const row = await shared.auditAtSeq(prior.seq);
    if (!row || row.row_hash !== prior.row_hash) ok = false;
  }
  const payload = {
    seq: head.seq,
    row_hash: head.row_hash,
    anchored_at: anchoredAt,
    ok,
    checked: report.checked,
    broken_at: ok ? null : (report.broken_at || prior && prior.seq || "anchor"),
  };
  if (ok && env && env.LICENSES) {
    await env.LICENSES.put("audit-chain-head", JSON.stringify(payload));
  }
  console.log(JSON.stringify({
    event: ok ? "audit_chain_anchor" : "audit_chain_broken",
    seq: payload.seq,
    anchored_at: anchoredAt,
    ok,
    broken_at: payload.broken_at,
  }));
  const digest = await sendAuditDigest(env, payload);
  return Object.assign(payload, { digest });
}

async function sendAuditDigest(env, payload) {
  const to = env && env.AUDIT_DIGEST_TO;
  if (!env || !env.RESEND_API_KEY || !to) return { sent: false };
  const http = outboundAwareFetch(env, typeof env.fetch === "function" ? env.fetch : fetch);
  const text = [
    "Fleetly audit chain",
    "ok: " + (payload.ok ? "yes" : "no"),
    "seq: " + payload.seq,
    "row_hash: " + (payload.row_hash || ""),
    "anchored_at: " + payload.anchored_at,
  ].join("\n");
  try {
    const res = await http("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Fleetly Updates <updates@fleetlybots.com>",
        to: [to],
        subject: payload.ok ? "Fleetly audit chain" : "Fleetly audit chain broken",
        text,
      }),
    });
    return { sent: !!(res && res.ok) };
  } catch (e) {
    return { sent: false };
  }
}

async function verifyAuditRoute(request, env, shared) {
  const operator = await requireOperator(request, env, shared);
  if (!operator.ok) return v1Json(operator.body, operator.status, { admin: true });
  const report = await shared.verifyAudit();
  await writeAudit(request, env, shared, operator.operator, "audit-verify", "", report.ok ? "ok" : "broken");
  return v1Json({ ok: report.ok, checked: report.checked, broken_at: report.broken_at || null }, report.ok ? 200 : 409, { admin: true });
}

export async function markLicenseInactive(env, key, status) {
  const shared = await ensureShared(env || {});
  if (!shared || !key) return false;
  const row = await shared.getAuth(await sha256Hex(key));
  if (!row) return false;
  await shared.endLicense(row.license_id, status || "revoked", new Date().toISOString());
  return true;
}

export async function markLicenseActive(env, key) {
  const shared = await ensureShared(env || {});
  if (!shared || !key) return false;
  const row = await shared.getAuth(await sha256Hex(key));
  if (!row) return false;
  await shared.reactivateLicense(row.license_id);
  return true;
}

export async function rotateStoredLicense(env, oldKey, newKey) {
  const shared = await ensureShared(env || {});
  if (!shared || !oldKey || !newKey) return false;
  const row = await shared.getAuth(await sha256Hex(oldKey));
  if (!row) return false;
  await shared.rotateOwnerKey({
    licenseId: row.license_id,
    oldHash: row.key_hash,
    newHash: await sha256Hex(newKey),
    now: new Date().toISOString(),
  });
  return true;
}

function rpc(id, result, error, status, options) {
  const body = { jsonrpc: "2.0", id: id == null ? null : id };
  if (error) body.error = error;
  else body.result = result;
  return v1Json(body, status || 200, options);
}

async function deferredStep(name, fn) {
  try {
    await fn();
  } catch (err) {
    console.log(JSON.stringify({ event: "revoke_deferred_failed", step: name }));
  }
}

function logRevokeTiming(kind, steps, committed) {
  console.log(JSON.stringify({
    event: "revoke_timing",
    kind,
    phase: committed ? "committed" : "deferred",
    steps,
  }));
}

function scheduleAfter(ctx, work) {
  const promise = Promise.resolve().then(work).catch(() => {
    console.log(JSON.stringify({ event: "revoke_deferred_failed", step: "job" }));
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(promise);
    return;
  }
  return promise;
}

async function adminTimingHeader(request, shared, steps) {
  const presented = request.headers.get("x-admin-key") || "";
  if (!presented) return "";
  const operator = await shared.getOperator(await sha256Hex(presented));
  if (!operator || operator.status !== "active") return "";
  return Object.keys(steps).map(key => key + "=" + steps[key] + "ms").join(", ");
}

async function fastDeactivate(request, env, execCtx, shared, auth, id, args) {
  const started = performance.now();
  const steps = {};
  const version = versionFor(auth.channel);
  const vendor = args.vendor || args.ai || args.name || "";
  if (!vendor) {
    return rpc(id, {
      content: [{ type: "text", text: formatToolText({ summary: "No AI with that name.", version, elapsedMs: 0 }) }],
      isError: true,
    });
  }
  const d1Started = performance.now();
  const revoked = await shared.revokeConnectionByVendor(auth.license_id, auth.plan_tier, vendor);
  steps.d1_batch = Math.round(performance.now() - d1Started);
  if (!revoked.ok) {
    const summary = revoked.error === "not_entitled"
      ? "This plan does not include fleet.deactivate."
      : "No AI with that name.";
    steps.total = Math.round(performance.now() - started);
    logRevokeTiming("connection", steps, true);
    return rpc(id, {
      content: [{ type: "text", text: formatToolText({ summary, version, elapsedMs: steps.total }) }],
      isError: true,
    });
  }
  steps.total = Math.round(performance.now() - started);
  logRevokeTiming("connection", steps, true);
  const timing = await adminTimingHeader(request, shared, steps);
  const pending = scheduleAfter(execCtx, async () => {
    const deferred = {};
    const auditStarted = performance.now();
    await deferredStep("audit", () => writeAudit(
      request, env, shared, { name: "owner" }, "fleet.deactivate", auth.license_id, "ok",
    ));
    deferred.audit = Math.round(performance.now() - auditStarted);
    const metricStarted = performance.now();
    await deferredStep("metric", async () => {
      if (!env || !env.METRICS_PEPPER) return;
      await shared.insertMetric(buildMetric({
        id: ulid(),
        source_id: await hmacHex(env.METRICS_PEPPER, auth.license_id),
        vendor: metricVendor(revoked.vendor),
        plan: auth.plan_tier || "",
        task_category: "ops",
        stage: "deactivate",
        status: "inactive",
        version: versionFor(auth.channel),
        internal: auth.internal ? 1 : 0,
        created_at: new Date().toISOString(),
        tool_latency_ms: steps.total,
      }));
    });
    deferred.metrics = Math.round(performance.now() - metricStarted);
    const doStarted = performance.now();
    await deferredStep("do", async () => {
      if (!env || !env.LICENSE_SILO) return;
      const siloId = env.LICENSE_SILO.idFromName(auth.license_id);
      const stub = env.LICENSE_SILO.get(siloId);
      await stub.fetch(new Request("https://silo.internal/connection-status", {
        method: "POST",
        body: JSON.stringify({
          op: "connection-status",
          license_id: auth.license_id,
          plan_tier: auth.plan_tier,
          channel: auth.channel,
          internal: !!auth.internal,
          wrapped_data_key: auth.wrapped_data_key || null,
          dek_version: auth.dek_version || 1,
          connection_id: revoked.connectionId,
          vendor: revoked.vendor,
          status: "inactive",
        }),
      }));
    });
    deferred.do = Math.round(performance.now() - doStarted);
    logRevokeTiming("connection", deferred, false);
  });
  if (pending) await pending;
  return rpc(id, {
    content: [{ type: "text", text: formatToolText({
      summary: plainReply("Deactivated", ["Deactivated " + revoked.vendor + "."]),
      version,
      elapsedMs: steps.total,
      read: false,
    }) }],
    isError: false,
  }, null, 200, { timing });
}

// One JSON body for every POST /mcp and POST /api/v1/mcp rejection:
// missing, malformed, unknown, revoked, inactive, test-mode, connection-key,
// and expired OAuth. WWW-Authenticate is added by the OAuth challenge and
// differs only by whether a credential was presented.
export function mcpUnauthorized() {
  return v1Json({
    ok: false,
    error: "unauthorized",
    message: "Send a Fleetly key in the Authorization: Bearer header or the X-Fleetly-Key header, or sign in with OAuth. A revoked or inactive key will not work.",
  }, 401);
}

function v1Json(data, status, options) {
  const admin = options && options.admin;
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };
  if (!admin) {
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Access-Control-Allow-Headers"] = "authorization, content-type, x-fleetly-key, x-admin-key";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  }
  if (options && options.timing) headers["X-Fleetly-Timing"] = options.timing;
  return new Response(data == null ? null : JSON.stringify(data), {
    status: status || 200,
    headers,
  });
}
