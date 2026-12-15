// Shared D1 store: licenses, hashed keys, catalog, entitlements, cron
// pointers, and content-free metrics. No task text and no email column.

import { METRIC_FIELDS } from "./metrics.js";

export const SHARED_VERSION = 1;

const CATEGORY_LIST = ["research", "draft", "edit", "code", "review", "ops", "support", "other"];

// Feature grants live in plan_features. Tools look up rows; they do not
// branch on plan names. Membership adds panel mode. Relay is absent.
const TEMPLATE_FEATURES = [
  "tasks.list", "tasks.results", "tasks.queue", "tasks.claim", "tasks.complete",
  "tasks.archive", "tasks.unarchive", "tasks.rebalance", "tasks.note",
  "tasks.mode.single",
  "fleet.roster", "fleet.onboard", "fleet.deactivate", "fleet.update",
  "usage.board", "usage.mine", "usage.log",
  "reports.save", "reports.load", "reports.style",
  "setup", "maintenance", "help", "kb",
  "fleet.rotate",
];

const MEMBERSHIP_FEATURES = TEMPLATE_FEATURES.concat(["tasks.mode.panel"]);

const AI_CATALOG = [
  ["claude", "Claude", "bearer", "poll", 0],
  ["chatgpt", "ChatGPT", "bearer", "poll", 0],
  ["muse", "Muse", "bearer", "poll", 0],
  ["grok", "Grok", "bearer", "poll", 0],
  ["grok-bot", "Grok Bot", "bearer", "poll", 1],
];

function featureInserts(plan, features) {
  return features.map(feature => ({
    sql: `INSERT OR IGNORE INTO plan_features (feature_key, plan_tier, enabled) VALUES (?, ?, 1)`,
    params: [feature, plan],
  }));
}

export async function migrateShared(db) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS shared_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    )`,
    `INSERT INTO shared_schema (id, version)
      SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM shared_schema WHERE id = 1)`,
    `CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      plan_tier TEXT NOT NULL,
      updates_until TEXT,
      channel TEXT NOT NULL,
      addons_json TEXT NOT NULL,
      notify_prefs_json TEXT NOT NULL,
      status TEXT NOT NULL,
      internal INTEGER NOT NULL DEFAULT 0,
      wrapped_data_key TEXT,
      kek_version INTEGER NOT NULL DEFAULT 1,
      dek_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS api_keys (
      key_hash TEXT PRIMARY KEY,
      license_id TEXT NOT NULL,
      connection_id TEXT,
      kind TEXT NOT NULL,
      channel TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      scope TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_api_keys_license ON api_keys(license_id)`,
    `CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY,
      license_id TEXT NOT NULL,
      vendor TEXT,
      plan TEXT,
      connect_method TEXT,
      wakeable INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_connections_license ON connections(license_id)`,
    `CREATE TABLE IF NOT EXISTS ai_catalog (
      id TEXT PRIMARY KEY,
      vendor TEXT NOT NULL,
      plan TEXT,
      connect_method TEXT,
      fastest_check TEXT,
      wakeable INTEGER NOT NULL DEFAULT 0,
      last_tested TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS plan_features (
      feature_key TEXT NOT NULL,
      plan_tier TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      limit_value INTEGER,
      PRIMARY KEY (feature_key, plan_tier)
    )`,
    `CREATE TABLE IF NOT EXISTS cron_index (
      license_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      next_run_at TEXT,
      PRIMARY KEY (license_id, task_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cron_next ON cron_index(next_run_at, status)`,
    `CREATE TABLE IF NOT EXISTS metrics_events (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      vendor TEXT,
      plan TEXT,
      task_category TEXT,
      stage TEXT,
      status TEXT,
      usage_pct REAL,
      queue_ms INTEGER,
      work_ms INTEGER,
      tool_latency_ms INTEGER,
      version TEXT,
      internal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS admin_operators (
      key_hash TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS admin_audit (
      id TEXT PRIMARY KEY,
      operator_name TEXT NOT NULL,
      action TEXT NOT NULL,
      target_ref TEXT,
      result TEXT NOT NULL,
      ip_hash TEXT,
      created_at TEXT NOT NULL
    )`,
    // Append-only. Application code inserts rows and never updates or deletes them.
    `CREATE TRIGGER IF NOT EXISTS admin_audit_no_update
      BEFORE UPDATE ON admin_audit
      BEGIN
        SELECT RAISE(ABORT, 'admin_audit_append_only');
      END`,
    `CREATE TRIGGER IF NOT EXISTS admin_audit_no_delete
      BEFORE DELETE ON admin_audit
      BEGIN
        SELECT RAISE(ABORT, 'admin_audit_append_only');
      END`,
  ];
  for (const statement of statements) await db.run(statement);
  for (const extra of [
    `ALTER TABLE licenses ADD COLUMN kek_version INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE licenses ADD COLUMN dek_version INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE api_keys ADD COLUMN expires_at TEXT`,
    `ALTER TABLE api_keys ADD COLUMN scope TEXT`,
    `ALTER TABLE plan_features ADD COLUMN limit_value INTEGER`,
    `ALTER TABLE licenses ADD COLUMN shred_state TEXT`,
  ]) {
    try { await db.run(extra); } catch (e) { /* column already present */ }
  }
  for (const row of featureInserts("template", TEMPLATE_FEATURES)) {
    await db.run(row.sql, row.params);
  }
  for (const row of featureInserts("membership", MEMBERSHIP_FEATURES)) {
    await db.run(row.sql, row.params);
  }
  for (const plan of ["template", "membership"]) {
    await db.run(
      `INSERT OR IGNORE INTO plan_features (feature_key, plan_tier, enabled, limit_value)
       VALUES ('retention.days', ?, 1, 90)`,
      [plan],
    );
  }
  for (const [id, vendor, method, check, wakeable] of AI_CATALOG) {
    await db.run(
      `INSERT OR IGNORE INTO ai_catalog
        (id, vendor, plan, connect_method, fastest_check, wakeable, last_tested)
       VALUES (?, ?, NULL, ?, ?, ?, NULL)`,
      [id, vendor, method, check, wakeable],
    );
  }
  await db.run(`UPDATE shared_schema SET version = ? WHERE id = 1`, [SHARED_VERSION]);
  return SHARED_VERSION;
}

export function createShared(db) {
  return {
    db,
    migrate() { return migrateShared(db); },

    async getAuth(keyHash) {
      const rows = await db.all(
        `SELECT k.key_hash, k.license_id, k.connection_id, k.kind,
                k.channel AS key_channel, k.status AS key_status,
                l.plan_tier, l.updates_until, l.channel, l.addons_json,
                l.notify_prefs_json, l.status AS license_status, l.internal,
                l.wrapped_data_key, l.kek_version, l.dek_version,
                k.expires_at, k.scope
         FROM api_keys k
         JOIN licenses l ON l.id = k.license_id
         WHERE k.key_hash = ?`,
        [keyHash],
      );
      return rows[0] || null;
    },

    async insertLicense(row) {
      await db.run(
        `INSERT INTO licenses (
          id, plan_tier, updates_until, channel, addons_json, notify_prefs_json,
          status, internal, wrapped_data_key, kek_version, dek_version, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id, row.plan_tier, row.updates_until || null, row.channel,
          row.addons_json || "{}", row.notify_prefs_json || "{}",
          row.status, row.internal ? 1 : 0, row.wrapped_data_key || null,
          row.kek_version || 1, row.dek_version || 1, row.created_at,
        ],
      );
    },

    async insertKey(row) {
      await db.run(
        `INSERT INTO api_keys (
          key_hash, license_id, connection_id, kind, channel, status, created_at,
          expires_at, scope
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.key_hash, row.license_id, row.connection_id || null, row.kind,
          row.channel || null, row.status, row.created_at,
          row.expires_at || null, row.scope || null,
        ],
      );
    },

    async countOauth(licenseId, nowIso) {
      const rows = await db.all(
        `SELECT COUNT(*) AS n FROM api_keys
         WHERE license_id = ? AND kind = 'oauth' AND status = 'active'
           AND (expires_at IS NULL OR expires_at > ?)`,
        [licenseId, nowIso],
      );
      return Number(rows[0] && rows[0].n || 0);
    },

    async revokeKey(licenseId, keyHash) {
      const result = await db.run(
        `UPDATE api_keys SET status = 'inactive'
         WHERE key_hash = ? AND license_id = ? AND kind = 'oauth'`,
        [keyHash, licenseId],
      );
      return Number(result.changes || 0);
    },

    async revokeConnectionKeys(licenseId, connectionId) {
      await db.run(
        `UPDATE api_keys SET status = 'inactive'
         WHERE license_id = ? AND connection_id = ? AND status = 'active'`,
        [licenseId, connectionId],
      );
    },

    async setLicenseStatus(licenseId, status) {
      await db.run(`UPDATE licenses SET status = ? WHERE id = ?`, [status, licenseId]);
      if (status !== "active") {
        await db.run(`UPDATE api_keys SET status = ? WHERE license_id = ?`, ["inactive", licenseId]);
      }
    },

    async setPlanTier(licenseId, planTier) {
      await db.run(`UPDATE licenses SET plan_tier = ? WHERE id = ?`, [planTier, licenseId]);
    },

    async clearWrappedKey(licenseId) {
      await db.run(`UPDATE licenses SET wrapped_data_key = NULL WHERE id = ?`, [licenseId]);
    },

    async featureEnabled(planTier, featureKey) {
      const rows = await db.all(
        `SELECT enabled FROM plan_features WHERE feature_key = ? AND plan_tier = ?`,
        [featureKey, planTier],
      );
      return !!(rows[0] && Number(rows[0].enabled) === 1);
    },

    async upsertConnection(row) {
      await db.run(
        `INSERT INTO connections (
          id, license_id, vendor, plan, connect_method, wakeable, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          vendor = excluded.vendor,
          plan = excluded.plan,
          connect_method = excluded.connect_method,
          wakeable = excluded.wakeable,
          status = excluded.status
        WHERE connections.license_id = excluded.license_id`,
        [
          row.id, row.license_id, row.vendor || null, row.plan || null,
          row.connect_method || null, row.wakeable ? 1 : 0, row.status, row.created_at,
        ],
      );
      const check = await db.all(`SELECT license_id FROM connections WHERE id = ?`, [row.id]);
      if (check[0] && check[0].license_id !== row.license_id) {
        const err = new Error("connection_license_mismatch");
        err.code = "connection_license_mismatch";
        throw err;
      }
    },

    async setConnectionStatus(licenseId, connectionId, status) {
      await db.run(
        `UPDATE connections SET status = ? WHERE id = ? AND license_id = ?`,
        [status, connectionId, licenseId],
      );
      if (status !== "active") {
        await db.run(
          `UPDATE api_keys SET status = ? WHERE connection_id = ? AND license_id = ?`,
          ["inactive", connectionId, licenseId],
        );
      }
    },

    async upsertCron(row) {
      if (!row.next_run_at) {
        await db.run(
          `DELETE FROM cron_index WHERE license_id = ? AND task_id = ?`,
          [row.license_id, row.task_id],
        );
        return;
      }
      await db.run(
        `INSERT INTO cron_index (license_id, task_id, status, next_run_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(license_id, task_id) DO UPDATE SET
           status = excluded.status,
           next_run_at = excluded.next_run_at`,
        [row.license_id, row.task_id, row.status, row.next_run_at],
      );
    },

    async listDueCrons(nowIso, limit = 50) {
      return db.all(
        `SELECT license_id, task_id, status, next_run_at
         FROM cron_index
         WHERE next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at
         LIMIT ?`,
        [nowIso, limit],
      );
    },

    async insertMetric(event) {
      const columns = METRIC_FIELDS.filter(field => event[field] !== undefined);
      await db.run(
        `INSERT INTO metrics_events (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        columns.map(field => event[field]),
      );
    },

    async listMetrics() {
      return db.all(`SELECT ${METRIC_FIELDS.join(", ")} FROM metrics_events ORDER BY created_at`);
    },

    async featureLimit(planTier, featureKey, fallback) {
      const rows = await db.all(
        `SELECT enabled, limit_value FROM plan_features WHERE feature_key = ? AND plan_tier = ?`,
        [featureKey, planTier],
      );
      if (!rows[0] || Number(rows[0].enabled) !== 1 || rows[0].limit_value == null) return fallback;
      return Number(rows[0].limit_value);
    },

    async listActiveLicenseIds(limit = 50) {
      const rows = await db.all(
        `SELECT id, plan_tier, channel, internal, wrapped_data_key, dek_version, status, shred_state
         FROM licenses WHERE status = 'active' ORDER BY created_at LIMIT ?`,
        [limit],
      );
      return rows;
    },

    // Every status, including ended, archived, inactive, and shredded-pending.
    // Caller passes the last id and loops until a short page.
    async listLicensesPage(afterId, limit = 50) {
      const rows = await db.all(
        `SELECT id, plan_tier, channel, internal, wrapped_data_key, dek_version, status, shred_state
         FROM licenses
         WHERE id > ?
         ORDER BY id
         LIMIT ?`,
        [afterId || "", limit],
      );
      return rows;
    },

    async setShredState(licenseId, state) {
      await db.run(`UPDATE licenses SET shred_state = ? WHERE id = ?`, [state, licenseId]);
    },

    async purgeLicenseResidue(licenseId) {
      await db.run(`DELETE FROM cron_index WHERE license_id = ?`, [licenseId]);
      await db.run(`DELETE FROM connections WHERE license_id = ?`, [licenseId]);
    },

    async insertOperator(row) {
      await db.run(
        `INSERT INTO admin_operators (key_hash, name, status, created_at, revoked_at)
         VALUES (?, ?, 'active', ?, NULL)`,
        [row.key_hash, row.name, row.created_at],
      );
    },

    async getOperator(keyHash) {
      const rows = await db.all(
        `SELECT key_hash, name, status, created_at, revoked_at FROM admin_operators WHERE key_hash = ?`,
        [keyHash],
      );
      return rows[0] || null;
    },

    async countOperators() {
      const rows = await db.all(`SELECT COUNT(*) AS n FROM admin_operators`);
      return Number(rows[0] && rows[0].n || 0);
    },

    async countActiveOperators() {
      const rows = await db.all(`SELECT COUNT(*) AS n FROM admin_operators WHERE status = 'active'`);
      return Number(rows[0] && rows[0].n || 0);
    },

    async revokeOperator(name, nowIso) {
      const result = await db.run(
        `UPDATE admin_operators SET status = 'revoked', revoked_at = ? WHERE name = ? AND status = 'active'`,
        [nowIso, name],
      );
      return Number(result.changes || 0);
    },

    // Insert only. UPDATE and DELETE are rejected by trigger.
    async audit(row) {
      await db.run(
        `INSERT INTO admin_audit (id, operator_name, action, target_ref, result, ip_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [row.id, row.operator_name, row.action, row.target_ref || null, row.result, row.ip_hash || null, row.created_at],
      );
    },

    categories() { return CATEGORY_LIST.slice(); },
  };
}
