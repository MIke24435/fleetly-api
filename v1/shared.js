// Shared D1 store: licenses, hashed keys, catalog, entitlements, cron
// pointers, and content-free metrics. No task text and no email column.

import { METRIC_FIELDS } from "./metrics.js";
import { sha256Hex, hmacHex } from "./crypto.js";
import { revokeLicenseOauth } from "./oauth.js";
import { PLAN_CAPS } from "./plans.js";

export const SHARED_VERSION = 13;

const CATEGORY_LIST = ["research", "draft", "edit", "code", "review", "ops", "support", "other"];

// Feature grants live in plan_features. Tools look up rows; they do not
// branch on plan names. Membership adds panel mode. Relay is absent.
const TEMPLATE_FEATURES = [
  "tasks.list", "tasks.results", "tasks.queue", "tasks.claim", "tasks.complete",
  "tasks.archive", "tasks.unarchive", "tasks.rebalance", "tasks.note",
  "tasks.search", "tasks.bulk_get", "tasks.append", "tasks.update", "tasks.reopen",
  "tasks.mode.single",
  "fleet.roster", "fleet.onboard", "fleet.deactivate", "fleet.update", "fleet.ping_url",
  "usage.board", "usage.mine", "usage.log",
  "reports.save", "reports.load", "reports.style",
  "setup", "maintenance", "help", "kb", "kb.search",
  "query", "query.schema", "query.sql",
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

const AUDIT_GENESIS = "genesis";

function auditPayload(prev, row) {
  return [
    prev || AUDIT_GENESIS,
    row.operator_name || "",
    row.action || "",
    row.target_ref || "",
    row.result || "",
    row.ip_hash || "",
    row.created_at || "",
  ].join("\n");
}

export async function migrateShared(db, auditKey) {
  // A cold Worker used to run every statement on its first request. When the
  // stored version is already current, one read is enough.
  try {
    const rows = await db.all(`SELECT version FROM shared_schema WHERE id = 1`);
    if (rows[0] && Number(rows[0].version) >= SHARED_VERSION) return Number(rows[0].version);
  } catch (e) { /* table is not there yet */ }
  try { await db.run(`PRAGMA recursive_triggers = ON`); } catch (e) { /* D1 may ignore */ }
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
      created_at TEXT NOT NULL,
      trial_started_at TEXT,
      trial_ends_at TEXT,
      plan_status TEXT,
      downgraded_at TEXT,
      paid_tier TEXT,
      stripe_price_id TEXT,
      legacy_plan TEXT,
      trial_notice_sent TEXT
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
      created_at TEXT NOT NULL,
      ping_token_hash TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_connections_license ON connections(license_id)`,
    `CREATE TABLE IF NOT EXISTS ping_rate (
      bucket TEXT PRIMARY KEY,
      hits INTEGER NOT NULL,
      window_start TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ping_rate_window ON ping_rate(window_start)`,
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
    `CREATE TABLE IF NOT EXISTS signup_email_claims (
      canonical_email TEXT PRIMARY KEY,
      license_id TEXT,
      claimed_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS trial_key_send_claims (
      license_key_hash TEXT PRIMARY KEY,
      claimed_at TEXT NOT NULL,
      sent_at TEXT,
      first_attempt_at TEXT,
      trial_started_at TEXT,
      trial_ends_at TEXT,
      series INTEGER NOT NULL DEFAULT 1,
      lock_held INTEGER NOT NULL DEFAULT 1
    )`,
    // Preview QA outbox. Harmless and unused unless PREVIEW_TEST_HOOKS is on
    // in a non-production FLEETLY_ENV. Production never writes or reads it.
    `CREATE TABLE IF NOT EXISTS preview_email_outbox (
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
    )`,
  ];
  for (const statement of statements) await db.run(statement);
  for (const extra of [
    `ALTER TABLE licenses ADD COLUMN kek_version INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE licenses ADD COLUMN dek_version INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE api_keys ADD COLUMN expires_at TEXT`,
    `ALTER TABLE api_keys ADD COLUMN scope TEXT`,
    `ALTER TABLE plan_features ADD COLUMN limit_value INTEGER`,
    `ALTER TABLE licenses ADD COLUMN shred_state TEXT`,
    `ALTER TABLE licenses ADD COLUMN ended_at TEXT`,
    `ALTER TABLE licenses ADD COLUMN trial_started_at TEXT`,
    `ALTER TABLE licenses ADD COLUMN trial_ends_at TEXT`,
    `ALTER TABLE licenses ADD COLUMN plan_status TEXT`,
    `ALTER TABLE licenses ADD COLUMN downgraded_at TEXT`,
    `ALTER TABLE licenses ADD COLUMN paid_tier TEXT`,
    `ALTER TABLE licenses ADD COLUMN stripe_price_id TEXT`,
    `ALTER TABLE licenses ADD COLUMN legacy_plan TEXT`,
    `ALTER TABLE licenses ADD COLUMN trial_notice_sent TEXT`,
    `ALTER TABLE licenses ADD COLUMN current_key_hash TEXT`,
    `ALTER TABLE licenses ADD COLUMN revoke_epoch INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE licenses ADD COLUMN oauth_epoch INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE licenses ADD COLUMN email TEXT`,
    `ALTER TABLE licenses ADD COLUMN canonical_email TEXT`,
    `ALTER TABLE licenses ADD COLUMN signup_ip_hash TEXT`,
    `ALTER TABLE licenses ADD COLUMN signup_ua_hash TEXT`,
    `ALTER TABLE licenses ADD COLUMN abuse_flag TEXT`,
    `ALTER TABLE admin_audit ADD COLUMN seq INTEGER`,
    `ALTER TABLE admin_audit ADD COLUMN prev_hash TEXT`,
    `ALTER TABLE admin_audit ADD COLUMN row_hash TEXT`,
    `ALTER TABLE connections ADD COLUMN ping_token_hash TEXT`,
    `ALTER TABLE trial_key_send_claims ADD COLUMN first_attempt_at TEXT`,
    `ALTER TABLE trial_key_send_claims ADD COLUMN trial_started_at TEXT`,
    `ALTER TABLE trial_key_send_claims ADD COLUMN trial_ends_at TEXT`,
    `ALTER TABLE trial_key_send_claims ADD COLUMN series INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE trial_key_send_claims ADD COLUMN lock_held INTEGER NOT NULL DEFAULT 1`,
  ]) {
    try {
      await db.run(extra);
    } catch (e) {
      // A locked database must not be stamped current with the column missing.
      if (!/duplicate column/i.test(String(e && (e.message || e)))) throw e;
    }
  }
  await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_connections_ping_token ON connections(ping_token_hash)`);
  await db.run(`CREATE TABLE IF NOT EXISTS signup_email_claims (
    canonical_email TEXT PRIMARY KEY,
    license_id TEXT,
    claimed_at TEXT NOT NULL
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS trial_key_send_claims (
    license_key_hash TEXT PRIMARY KEY,
    claimed_at TEXT NOT NULL,
    sent_at TEXT,
    first_attempt_at TEXT,
    trial_started_at TEXT,
    trial_ends_at TEXT,
    series INTEGER NOT NULL DEFAULT 1,
    lock_held INTEGER NOT NULL DEFAULT 1
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS preview_email_outbox (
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
  )`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_preview_email_outbox_to ON preview_email_outbox(to_email)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_licenses_email ON licenses(email)`);
  await db.run(`DROP INDEX IF EXISTS idx_licenses_canonical_email`);
  await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_canonical_email ON licenses(canonical_email) WHERE canonical_email IS NOT NULL AND canonical_email != ''`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_licenses_signup_ip_hash ON licenses(signup_ip_hash)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_licenses_abuse_flag ON licenses(abuse_flag)`);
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
  for (const [tier, caps] of Object.entries(PLAN_CAPS)) {
    const features = tier === "free" ? TEMPLATE_FEATURES : MEMBERSHIP_FEATURES;
    for (const row of featureInserts(tier, features)) {
      await db.run(row.sql, row.params);
    }
    const limits = [
      ["retention.days", caps.retentionDays],
      ["ai.slots", caps.aiSlots],
      ["tasks.month", caps.tasksMonth],
    ];
    for (const [feature, limit] of limits) {
      await db.run(
        `INSERT OR IGNORE INTO plan_features (feature_key, plan_tier, enabled, limit_value)
         VALUES (?, ?, 1, ?)`,
        [feature, tier, limit == null ? null : limit],
      );
    }
  }
  for (const [id, vendor, method, check, wakeable] of AI_CATALOG) {
    await db.run(
      `INSERT OR IGNORE INTO ai_catalog
        (id, vendor, plan, connect_method, fastest_check, wakeable, last_tested)
       VALUES (?, ?, NULL, ?, ?, ?, NULL)`,
      [id, vendor, method, check, wakeable],
    );
  }
  // Licenses ended before ended_at existed never matched the sweeper.
  // Stamp them once; a later run sees the value and changes nothing.
  await db.run(
    `UPDATE licenses SET ended_at = ?
     WHERE ended_at IS NULL AND status != 'active'`,
    [new Date().toISOString()],
  );
  await db.run(`DROP TRIGGER IF EXISTS audit_seal_no_update`);
  await db.run(`DROP TRIGGER IF EXISTS audit_seal_no_delete`);
  await db.run(
    `CREATE TABLE IF NOT EXISTS audit_seal (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sealed INTEGER NOT NULL,
      sealed_at TEXT
    )`,
  );
  // Point each license at its live key so a later reactivation cannot
  // revive a rotated or retired key. Already-set pointers stay put.
  await db.run(
    `UPDATE licenses SET current_key_hash = (
       SELECT key_hash FROM api_keys
       WHERE api_keys.license_id = licenses.id
         AND kind = 'license_key' AND status = 'active'
       ORDER BY created_at DESC LIMIT 1
     )
     WHERE current_key_hash IS NULL`,
  );
  // Drop first. CREATE TRIGGER IF NOT EXISTS kept the pre-hash-chain
  // trigger, and that rejected the backfill. While audit_seal is unset,
  // the update trigger allows the one backfill. After the seal row exists,
  // every UPDATE is rejected.
  await db.transaction([
    `DROP TRIGGER IF EXISTS admin_audit_no_update`,
    `DROP TRIGGER IF EXISTS admin_audit_no_delete`,
    `DROP TRIGGER IF EXISTS admin_audit_no_replace`,
    `CREATE TRIGGER admin_audit_no_update
      BEFORE UPDATE ON admin_audit
      WHEN EXISTS (SELECT 1 FROM audit_seal WHERE id = 1 AND sealed = 1)
      BEGIN
        SELECT RAISE(ABORT, 'admin_audit_append_only');
      END`,
    `CREATE TRIGGER admin_audit_no_delete
      BEFORE DELETE ON admin_audit
      BEGIN
        SELECT RAISE(ABORT, 'admin_audit_append_only');
      END`,
    `CREATE TRIGGER admin_audit_no_replace
      BEFORE INSERT ON admin_audit
      WHEN NEW.id IS NULL OR NEW.id = '' OR EXISTS (SELECT 1 FROM admin_audit WHERE id = NEW.id)
      BEGIN
        SELECT RAISE(ABORT, 'admin_audit_append_only');
      END`,
  ]);
  await backfillAuditChain(db, auditKey);
  await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_audit_seq ON admin_audit(seq)`);
  await db.run(
    `CREATE TRIGGER audit_seal_no_update
      BEFORE UPDATE ON audit_seal
      BEGIN
        SELECT RAISE(ABORT, 'audit_seal_immutable');
      END`,
  );
  await db.run(
    `CREATE TRIGGER audit_seal_no_delete
      BEFORE DELETE ON audit_seal
      BEGIN
        SELECT RAISE(ABORT, 'audit_seal_immutable');
      END`,
  );
  await db.run(`UPDATE shared_schema SET version = ? WHERE id = 1`, [SHARED_VERSION]);
  return SHARED_VERSION;
}

function isSeqConflict(err) {
  const message = String(err && (err.message || err.cause || err));
  return /unique/i.test(message) || /idx_admin_audit_seq/i.test(message);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Rows that already have a seq and a hash keep that seq. Rows with a null
// seq or hash are appended after the highest seq, so an older timestamp
// cannot land in the middle of the chain. The seal row then closes updates.
async function backfillAuditChain(db, auditKey) {
  const seal = await db.all(`SELECT sealed FROM audit_seal WHERE id = 1`);
  if (seal[0] && Number(seal[0].sealed) === 1) return;
  const rows = await db.all(
    `SELECT id, operator_name, action, target_ref, result, ip_hash, created_at, seq, prev_hash, row_hash
     FROM admin_audit`,
  );
  if (rows.length && !auditKey) throw new Error("audit_chain_key_missing");
  const chained = rows
    .filter(row => row.seq != null && row.row_hash)
    .sort((a, b) => Number(a.seq) - Number(b.seq) || String(a.id).localeCompare(String(b.id)));
  const pending = rows
    .filter(row => row.seq == null || !row.row_hash)
    .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")) || String(a.id).localeCompare(String(b.id)));
  let prev = AUDIT_GENESIS;
  for (const row of chained) {
    const rowHash = auditKey ? await hmacHex(auditKey, auditPayload(prev, row)) : row.row_hash;
    if (row.prev_hash !== prev || row.row_hash !== rowHash) {
      await db.run(
        `UPDATE admin_audit SET prev_hash = ?, row_hash = ? WHERE id = ?`,
        [prev, rowHash, row.id],
      );
    }
    prev = rowHash;
  }
  let n = chained.reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0);
  for (const row of pending) {
    n += 1;
    const rowHash = await hmacHex(auditKey, auditPayload(prev, row));
    await db.run(
      `UPDATE admin_audit SET seq = ?, prev_hash = ?, row_hash = ? WHERE id = ? AND (seq IS NULL OR row_hash IS NULL)`,
      [n, prev, rowHash, row.id],
    );
    prev = rowHash;
  }
  const now = new Date().toISOString();
  if (seal[0]) {
    await db.run(
      `UPDATE audit_seal SET sealed = 1, sealed_at = COALESCE(sealed_at, ?) WHERE id = 1 AND sealed != 1`,
      [now],
    );
  } else {
    await db.run(
      `INSERT INTO audit_seal (id, sealed, sealed_at) VALUES (1, 1, ?)`,
      [now],
    );
  }
}

export function createShared(db, options) {
  const auditKey = options && options.auditKey ? String(options.auditKey) : "";
  // One writer at a time for this database. Parallel admin calls used to
  // read the same head, collide on seq, and drop the row after 8 tries.
  let auditTail = Promise.resolve();
  function enqueueAudit(work) {
    const run = auditTail.then(work, work);
    auditTail = run.then(() => undefined, () => undefined);
    return run;
  }
  return {
    db,
    migrate() { return migrateShared(db, auditKey); },

    async getAuth(keyHash) {
      const rows = await db.all(
        `SELECT k.key_hash, k.license_id, k.connection_id, k.kind,
                k.channel AS key_channel, k.status AS key_status,
                l.plan_tier, l.updates_until, l.channel, l.addons_json,
                l.notify_prefs_json, l.status AS license_status, l.internal,
                l.wrapped_data_key, l.kek_version, l.dek_version,
                k.expires_at, k.scope, l.ended_at, l.current_key_hash, l.revoke_epoch,
                l.oauth_epoch, l.plan_status, l.trial_started_at, l.trial_ends_at,
                l.downgraded_at, l.paid_tier, l.stripe_price_id, l.legacy_plan,
                l.trial_notice_sent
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
          status, internal, wrapped_data_key, kek_version, dek_version, created_at,
          trial_started_at, trial_ends_at, plan_status, downgraded_at, paid_tier,
          stripe_price_id, legacy_plan, trial_notice_sent,
          email, canonical_email, signup_ip_hash, signup_ua_hash, abuse_flag
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id, row.plan_tier, row.updates_until || null, row.channel,
          row.addons_json || "{}", row.notify_prefs_json || "{}",
          row.status, row.internal ? 1 : 0, row.wrapped_data_key || null,
          row.kek_version || 1, row.dek_version || 1, row.created_at,
          row.trial_started_at || null, row.trial_ends_at || null, row.plan_status || null,
          row.downgraded_at || null, row.paid_tier || null, row.stripe_price_id || null,
          row.legacy_plan || null, row.trial_notice_sent || null,
          row.email || null, row.canonical_email || null, row.signup_ip_hash || null,
          row.signup_ua_hash || null, row.abuse_flag || null,
        ],
      );
    },

    // Billing columns and the effective plan_tier. Never touches licenses.status.
    async syncBilling(licenseId, billing) {
      const snap = billing || {};
      await db.run(
        `UPDATE licenses SET
          plan_tier = ?,
          plan_status = ?,
          trial_started_at = ?,
          trial_ends_at = ?,
          downgraded_at = ?,
          paid_tier = ?,
          stripe_price_id = ?,
          legacy_plan = ?,
          trial_notice_sent = ?
         WHERE id = ?`,
        [
          snap.plan_tier,
          snap.plan_status || null,
          snap.trial_started_at || null,
          snap.trial_ends_at || null,
          snap.downgraded_at || null,
          snap.paid_tier || null,
          snap.stripe_price_id || null,
          snap.legacy_plan || null,
          snap.trial_notice_sent || null,
          licenseId,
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
      if (row.kind === "license_key" && row.status === "active") {
        await db.run(
          `UPDATE licenses SET current_key_hash = ? WHERE id = ?`,
          [row.key_hash, row.license_id],
        );
      }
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
      const results = await db.batch([
        {
          sql: `UPDATE api_keys SET status = 'retired'
                WHERE key_hash = ? AND license_id = ? AND kind = 'oauth' AND status = 'active'`,
          params: [keyHash, licenseId],
        },
        {
          sql: `UPDATE licenses SET revoke_epoch = revoke_epoch + 1 WHERE id = ?`,
          params: [licenseId],
        },
      ]);
      return Number(results[0].changes || 0);
    },

    async retireKey(keyHash) {
      const result = await db.run(
        `UPDATE api_keys SET status = 'retired' WHERE key_hash = ? AND status = 'active'`,
        [keyHash],
      );
      if (Number(result.changes || 0) > 0) {
        await db.run(
          `UPDATE licenses SET revoke_epoch = revoke_epoch + 1
           WHERE id = (SELECT license_id FROM api_keys WHERE key_hash = ?)`,
          [keyHash],
        );
      }
      return Number(result.changes || 0);
    },

    async keyHashesForLicense(licenseId) {
      const rows = await db.all(
        `SELECT key_hash FROM api_keys WHERE license_id = ? AND kind = 'license_key'`,
        [licenseId],
      );
      return rows.map(row => row.key_hash).filter(Boolean);
    },

    async revokeConnectionKeys(licenseId, connectionId) {
      await db.run(
        `UPDATE api_keys SET status = 'retired'
         WHERE license_id = ? AND connection_id = ? AND status = 'active'`,
        [licenseId, connectionId],
      );
      await db.run(`UPDATE licenses SET revoke_epoch = revoke_epoch + 1 WHERE id = ?`, [licenseId]);
    },

    // One batch: entitlement, the connection, every active key and token on
    // it, then the status change. No per-token round trip.
    async revokeConnectionByVendor(licenseId, planTier, vendor) {
      const name = String(vendor || "").trim();
      const results = await db.batch([
        {
          sql: `SELECT enabled FROM plan_features WHERE feature_key = 'fleet.deactivate' AND plan_tier = ?`,
          params: [planTier],
        },
        {
          sql: `SELECT id, vendor FROM connections WHERE license_id = ? AND lower(vendor) = lower(?)`,
          params: [licenseId, name],
        },
        {
          sql: `SELECT key_hash, kind FROM api_keys
                WHERE license_id = ? AND status = 'active'
                  AND connection_id IN (
                    SELECT id FROM connections WHERE license_id = ? AND lower(vendor) = lower(?)
                  )`,
          params: [licenseId, licenseId, name],
        },
        {
          sql: `UPDATE api_keys SET status = 'retired'
                WHERE license_id = ? AND status = 'active'
                  AND connection_id IN (
                    SELECT id FROM connections WHERE license_id = ? AND lower(vendor) = lower(?)
                  )
                  AND EXISTS (
                    SELECT 1 FROM plan_features
                    WHERE feature_key = 'fleet.deactivate' AND plan_tier = ? AND enabled = 1
                  )`,
          params: [licenseId, licenseId, name, planTier],
        },
        {
          sql: `UPDATE connections SET status = 'inactive'
                WHERE license_id = ? AND lower(vendor) = lower(?)
                  AND EXISTS (
                    SELECT 1 FROM plan_features
                    WHERE feature_key = 'fleet.deactivate' AND plan_tier = ? AND enabled = 1
                  )`,
          params: [licenseId, name, planTier],
        },
        {
          sql: `UPDATE licenses SET revoke_epoch = revoke_epoch + 1
                WHERE id = ?
                  AND EXISTS (
                    SELECT 1 FROM plan_features
                    WHERE feature_key = 'fleet.deactivate' AND plan_tier = ? AND enabled = 1
                  )
                  AND EXISTS (
                    SELECT 1 FROM connections WHERE license_id = ? AND lower(vendor) = lower(?)
                  )`,
          params: [licenseId, planTier, licenseId, name],
        },
      ]);
      const enabled = !!(results[0].results[0] && Number(results[0].results[0].enabled) === 1);
      const connection = results[1].results[0] || null;
      const hashes = (results[2].results || []).map(row => row.key_hash).filter(Boolean);
      if (!enabled) return { ok: false, error: "not_entitled", hashes: [] };
      if (!connection) return { ok: false, error: "not_found", hashes: [] };
      return {
        ok: true,
        hashes,
        connectionId: connection.id,
        vendor: connection.vendor,
        retired: Number(results[3].changes || 0),
      };
    },

    async setLicenseStatus(licenseId, status) {
      if (status !== "active") {
        await db.run(
          `UPDATE licenses SET status = ?, revoke_epoch = revoke_epoch + 1 WHERE id = ?`,
          [status, licenseId],
        );
        await db.run(
          `UPDATE api_keys SET status = 'inactive' WHERE license_id = ? AND status = 'active'`,
          [licenseId],
        );
        return;
      }
      await db.run(`UPDATE licenses SET status = ? WHERE id = ?`, [status, licenseId]);
    },

    async endLicense(licenseId, status, endedAt) {
      const stamp = endedAt || new Date().toISOString();
      await db.run(
        `UPDATE licenses SET status = ?, ended_at = COALESCE(ended_at, ?), revoke_epoch = revoke_epoch + 1, oauth_epoch = oauth_epoch + 1 WHERE id = ?`,
        [status, stamp, licenseId],
      );
      await db.run(
        `UPDATE api_keys SET status = 'retired'
         WHERE license_id = ? AND kind IN ('connection', 'oauth') AND status = 'active'`,
        [licenseId],
      );
      await db.run(
        `UPDATE api_keys SET status = 'inactive'
         WHERE license_id = ? AND kind = 'license_key' AND status = 'active'`,
        [licenseId],
      );
      await revokeLicenseOauth(db, licenseId);
    },

    // Only the license's current key. Retired, rotated, and revoked keys
    // stay retired, and connection keys and OAuth tokens are not restored.
    async reactivateLicense(licenseId) {
      await db.run(`UPDATE licenses SET oauth_epoch = oauth_epoch + 1 WHERE id = ?`, [licenseId]);
      await revokeLicenseOauth(db, licenseId);
      await db.run(`UPDATE licenses SET status = 'active', ended_at = NULL WHERE id = ?`, [licenseId]);
      const rows = await db.all(`SELECT current_key_hash FROM licenses WHERE id = ?`, [licenseId]);
      const hash = rows[0] && rows[0].current_key_hash;
      if (!hash) return;
      await db.run(
        `UPDATE api_keys SET status = 'active'
         WHERE license_id = ? AND key_hash = ? AND kind = 'license_key' AND status = 'inactive'`,
        [licenseId, hash],
      );
    },

    async rotateOwnerKey(row) {
      await db.run(
        `UPDATE api_keys SET status = 'retired'
         WHERE license_id = ? AND status != 'retired'
           AND (key_hash = ? OR kind = 'connection' OR kind = 'oauth')`,
        [row.licenseId, row.oldHash],
      );
      await db.run(
        `INSERT INTO api_keys (
          key_hash, license_id, connection_id, kind, channel, status, created_at
        ) VALUES (?, ?, NULL, 'license_key', NULL, 'active', ?)`,
        [row.newHash, row.licenseId, row.now],
      );
      await db.run(
        `UPDATE licenses SET current_key_hash = ?, revoke_epoch = revoke_epoch + 1, oauth_epoch = oauth_epoch + 1 WHERE id = ?`,
        [row.newHash, row.licenseId],
      );
      await revokeLicenseOauth(db, row.licenseId);
    },

    async listEndedLicenses(cutoffIso) {
      return db.all(
        `SELECT id, plan_tier, channel, internal, wrapped_data_key, dek_version, status, ended_at, shred_state
         FROM licenses
         WHERE ended_at IS NOT NULL AND ended_at <= ?
           AND status != 'active'
           AND (shred_state IS NULL OR shred_state != 'done')
         ORDER BY ended_at`,
        [cutoffIso],
      );
    },

    async setPlanTier(licenseId, planTier) {
      await db.run(`UPDATE licenses SET plan_tier = ? WHERE id = ?`, [planTier, licenseId]);
    },

    async clearWrappedKey(licenseId) {
      await db.run(`UPDATE licenses SET wrapped_data_key = NULL WHERE id = ?`, [licenseId]);
    },

    async getLicense(licenseId) {
      const rows = await db.all(
        `SELECT id, plan_tier, channel, internal, wrapped_data_key, dek_version, status, shred_state, email,
                plan_status, trial_started_at, trial_ends_at, paid_tier, legacy_plan, downgraded_at
         FROM licenses WHERE id = ?`,
        [licenseId],
      );
      return rows[0] || null;
    },

    async updateNotifyPrefs(licenseId, prefs) {
      await db.run(
        `UPDATE licenses SET notify_prefs_json = ? WHERE id = ?`,
        [JSON.stringify(prefs && typeof prefs === "object" ? prefs : {}), licenseId],
      );
    },

    async stampSignupIdentity(licenseId, identity) {
      const snap = identity || {};
      await db.run(
        `UPDATE licenses SET
          email = COALESCE(email, ?),
          canonical_email = COALESCE(canonical_email, ?),
          signup_ip_hash = COALESCE(signup_ip_hash, ?),
          signup_ua_hash = COALESCE(signup_ua_hash, ?)
         WHERE id = ?`,
        [
          snap.email || null,
          snap.canonical_email || null,
          snap.signup_ip_hash || null,
          snap.signup_ua_hash || null,
          licenseId,
        ],
      );
    },

    async findLicenseBySignupEmail(email, canonical) {
      const rows = await db.all(
        `SELECT id, email, canonical_email, status, plan_status, created_at,
                trial_ends_at, downgraded_at, signup_ip_hash, abuse_flag, current_key_hash
         FROM licenses
         WHERE (email IS NOT NULL AND email = ?)
            OR (canonical_email IS NOT NULL AND canonical_email = ?)
            OR (email IS NOT NULL AND email = ?)
            OR (canonical_email IS NOT NULL AND canonical_email = ?)
         ORDER BY created_at ASC
         LIMIT 1`,
        [email || "", canonical || "", canonical || "", email || ""],
      );
      return rows[0] || null;
    },

    async listLicensesByIpHash(ipHash) {
      if (!ipHash) return [];
      return db.all(
        `SELECT id, email, canonical_email, status, plan_status, created_at,
                trial_started_at, trial_ends_at, downgraded_at, signup_ip_hash, abuse_flag
         FROM licenses
         WHERE signup_ip_hash = ?
         ORDER BY created_at ASC`,
        [ipHash],
      );
    },

    async setAbuseFlag(licenseId, flag) {
      if (!licenseId || !flag) return;
      await db.run(
        `UPDATE licenses SET abuse_flag = ? WHERE id = ? AND (abuse_flag IS NULL OR abuse_flag = '')`,
        [flag, licenseId],
      );
    },

    async claimSignupEmail(canonical, claimedAt) {
      const email = String(canonical || "").trim();
      if (!email) return false;
      const result = await db.run(
        `INSERT OR IGNORE INTO signup_email_claims (canonical_email, license_id, claimed_at)
         VALUES (?, NULL, ?)`,
        [email, claimedAt || new Date().toISOString()],
      );
      return Number(result && result.changes || 0) > 0;
    },

    async attachSignupClaim(canonical, licenseId) {
      const email = String(canonical || "").trim();
      if (!email || !licenseId) return;
      await db.run(
        `UPDATE signup_email_claims SET license_id = ? WHERE canonical_email = ?`,
        [licenseId, email],
      );
    },

    async releaseSignupClaim(canonical) {
      const email = String(canonical || "").trim();
      if (!email) return;
      await db.run(
        `DELETE FROM signup_email_claims
         WHERE canonical_email = ? AND (license_id IS NULL OR license_id = '')`,
        [email],
      );
    },

    async claimTrialKeySend(licenseKeyHash, claimedAt, staleBefore) {
      const hash = String(licenseKeyHash || "").trim();
      if (!hash) return false;
      const at = claimedAt || new Date().toISOString();
      const inserted = await db.run(
        `INSERT OR IGNORE INTO trial_key_send_claims
           (license_key_hash, claimed_at, sent_at, first_attempt_at, trial_started_at, trial_ends_at, series, lock_held)
         VALUES (?, ?, NULL, ?, NULL, NULL, 1, 1)`,
        [hash, at, at],
      );
      if (Number(inserted && inserted.changes || 0) > 0) return true;
      const taken = await db.run(
        `UPDATE trial_key_send_claims
         SET claimed_at = ?, lock_held = 1
         WHERE license_key_hash = ? AND sent_at IS NULL
           AND (lock_held = 0 OR claimed_at < ?)`,
        [at, hash, staleBefore || at],
      );
      return Number(taken && taken.changes || 0) > 0;
    },

    async freezeTrialKeySendPayload(licenseKeyHash, trialStartedAt, trialEndsAt, firstAttemptAt, windowMs) {
      const hash = String(licenseKeyHash || "").trim();
      if (!hash || !trialStartedAt || !trialEndsAt) return null;
      const current = await this.getTrialKeySendClaim(hash);
      if (!current || current.sent_at) return current;
      const started = Date.parse(current.first_attempt_at || current.claimed_at || "");
      const attempt = Date.parse(firstAttemptAt || trialStartedAt || "");
      const window = Number(windowMs);
      const expired = Number.isFinite(started) && Number.isFinite(attempt) && Number.isFinite(window)
        && (attempt - started) >= window;
      if (expired || !current.trial_started_at || !current.trial_ends_at) {
        const nextSeries = expired ? Number(current.series || 1) + 1 : Number(current.series || 1);
        await db.run(
          `UPDATE trial_key_send_claims
           SET first_attempt_at = ?,
               trial_started_at = ?,
               trial_ends_at = ?,
               series = ?
           WHERE license_key_hash = ? AND sent_at IS NULL`,
          [firstAttemptAt || trialStartedAt, trialStartedAt, trialEndsAt, nextSeries, hash],
        );
      }
      return this.getTrialKeySendClaim(hash);
    },

    async countLicenseKeys(licenseId) {
      const id = String(licenseId || "").trim();
      if (!id) return 0;
      const rows = await db.all(
        `SELECT COUNT(*) AS n FROM api_keys WHERE license_id = ? AND kind = 'license_key'`,
        [id],
      );
      return Number(rows[0] && rows[0].n || 0);
    },

    async getTrialKeySendClaim(licenseKeyHash) {
      const hash = String(licenseKeyHash || "").trim();
      if (!hash) return null;
      const rows = await db.all(
        `SELECT license_key_hash, claimed_at, sent_at, first_attempt_at, trial_started_at, trial_ends_at, series, lock_held
         FROM trial_key_send_claims WHERE license_key_hash = ?`,
        [hash],
      );
      return rows[0] || null;
    },

    async markTrialKeySendClaimed(licenseKeyHash, sentAt) {
      const hash = String(licenseKeyHash || "").trim();
      if (!hash) return;
      await db.run(
        `UPDATE trial_key_send_claims SET sent_at = ? WHERE license_key_hash = ?`,
        [sentAt || new Date().toISOString(), hash],
      );
    },

    async ensurePreviewEmailOutbox() {
      await db.run(`CREATE TABLE IF NOT EXISTS preview_email_outbox (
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
      )`);
      await db.run(`CREATE INDEX IF NOT EXISTS idx_preview_email_outbox_to ON preview_email_outbox(to_email)`);
    },

    async insertPreviewEmailOutbox(row) {
      if (!row || !row.id) return false;
      await this.ensurePreviewEmailOutbox();
      await db.run(
        `INSERT INTO preview_email_outbox (
          id, created_at, to_email, from_email, subject, html, text,
          idempotency_key, license_id, license_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.created_at,
          row.to_email,
          row.from_email,
          row.subject,
          row.html,
          row.text == null ? "" : String(row.text),
          row.idempotency_key || "",
          row.license_id || "",
          row.license_key || "",
        ],
      );
      return true;
    },

    async listPreviewEmailOutbox() {
      try {
        await this.ensurePreviewEmailOutbox();
        return await db.all(
          `SELECT id, created_at, to_email, from_email, subject, html, text,
                  idempotency_key, license_id, license_key
           FROM preview_email_outbox
           ORDER BY created_at ASC, id ASC`,
        );
      } catch (e) {
        return [];
      }
    },

    async releaseTrialKeySendClaim(licenseKeyHash) {
      const hash = String(licenseKeyHash || "").trim();
      if (!hash) return;
      await db.run(
        `UPDATE trial_key_send_claims
         SET lock_held = 0
         WHERE license_key_hash = ? AND sent_at IS NULL`,
        [hash],
      );
    },

    async listAbuseFlags(limit) {
      const raw = Number(limit);
      const bounded = Number.isFinite(raw) ? Math.floor(raw) : 100;
      const n = Math.min(500, Math.max(1, bounded || 100));
      return db.all(
        `SELECT id, email, canonical_email, abuse_flag, plan_status, created_at, signup_ip_hash
         FROM licenses
         WHERE abuse_flag IS NOT NULL AND abuse_flag != ''
         ORDER BY created_at ASC
         LIMIT ?`,
        [n],
      );
    },

    async countLicensesByIpHash(ipHash) {
      if (!ipHash) return 0;
      const rows = await db.all(
        `SELECT COUNT(*) AS n FROM licenses WHERE signup_ip_hash = ?`,
        [ipHash],
      );
      return Number(rows[0] && rows[0].n || 0);
    },

    async pingHashFor(licenseId, connectionId) {
      const rows = await db.all(
        `SELECT id, ping_token_hash, status FROM connections WHERE id = ? AND license_id = ?`,
        [connectionId, licenseId],
      );
      return rows[0] || null;
    },

    async connectionsByVendor(licenseId, vendor) {
      return db.all(
        `SELECT id, vendor, status FROM connections WHERE license_id = ? AND lower(vendor) = lower(?)`,
        [licenseId, vendor],
      );
    },

    async setPingToken(licenseId, connectionId, hash) {
      const result = await db.run(
        `UPDATE connections SET ping_token_hash = ? WHERE id = ? AND license_id = ?`,
        [hash, connectionId, licenseId],
      );
      return Number(result.changes || 0);
    },

    async connectionByPingHash(hash) {
      const rows = await db.all(
        `SELECT c.id, c.license_id, c.vendor, c.status AS connection_status,
                l.status AS license_status, l.plan_tier, l.channel, l.internal,
                l.wrapped_data_key, l.dek_version
         FROM connections c
         JOIN licenses l ON l.id = c.license_id
         WHERE c.ping_token_hash = ?`,
        [hash],
      );
      return rows[0] || null;
    },

    async bumpPingRate(bucket, windowStart, cutoff) {
      await db.run(`DELETE FROM ping_rate WHERE window_start < ?`, [cutoff]);
      await db.run(
        `INSERT INTO ping_rate (bucket, hits, window_start) VALUES (?, 1, ?)
         ON CONFLICT(bucket) DO UPDATE SET hits = hits + 1`,
        [bucket, windowStart],
      );
      const rows = await db.all(`SELECT hits FROM ping_rate WHERE bucket = ?`, [bucket]);
      return Number(rows[0] && rows[0].hits || 0);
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

    // Exact id on this license. Callers must not fall back to a vendor name.
    async connectionForLicense(licenseId, connectionId) {
      const id = String(connectionId || "");
      const license = String(licenseId || "");
      if (!id || !license) return null;
      const rows = await db.all(
        `SELECT id, license_id, vendor, status FROM connections WHERE id = ? AND license_id = ?`,
        [id, license],
      );
      return rows[0] || null;
    },

    async setConnectionStatus(licenseId, connectionId, status) {
      await db.run(
        `UPDATE connections SET status = ? WHERE id = ? AND license_id = ?`,
        [status, connectionId, licenseId],
      );
      if (status !== "active") {
        await db.run(
          `UPDATE api_keys SET status = 'retired' WHERE connection_id = ? AND license_id = ? AND status = 'active'`,
          [connectionId, licenseId],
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

    // undefined: no row. null: row exists and the limit is unlimited.
    async featureLimitOrNull(planTier, featureKey) {
      const rows = await db.all(
        `SELECT enabled, limit_value FROM plan_features WHERE feature_key = ? AND plan_tier = ?`,
        [featureKey, planTier],
      );
      if (!rows[0] || Number(rows[0].enabled) !== 1) return undefined;
      if (rows[0].limit_value == null) return null;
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

    // Insert only. The seal closes UPDATE. Each row stores
    // HMAC-SHA256(prev_hash + fields) under AUDIT_CHAIN_KEY, which is not in D1.
    // A unique seq plus a retry keeps two writers from forking the chain.
    async audit(row) {
      if (!auditKey) throw new Error("audit_chain_key_missing");
      const stored = {
        operator_name: row.operator_name,
        action: row.action,
        target_ref: row.target_ref || "",
        result: row.result,
        ip_hash: row.ip_hash || "",
        created_at: row.created_at,
      };
      return enqueueAudit(async () => {
        let lastErr;
        for (let attempt = 0; attempt < 48; attempt++) {
          const prevRows = await db.all(
            `SELECT seq, row_hash FROM admin_audit
             WHERE seq IS NOT NULL AND row_hash IS NOT NULL
             ORDER BY seq DESC LIMIT 1`,
          );
          const prev = prevRows[0] && prevRows[0].row_hash ? prevRows[0].row_hash : AUDIT_GENESIS;
          const seq = Number(prevRows[0] && prevRows[0].seq || 0) + 1;
          const rowHash = await hmacHex(auditKey, auditPayload(prev, stored));
          try {
            await db.run(
              `INSERT INTO admin_audit (
                id, operator_name, action, target_ref, result, ip_hash, created_at, seq, prev_hash, row_hash
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                row.id, stored.operator_name, stored.action, stored.target_ref || null, stored.result,
                stored.ip_hash || null, stored.created_at, seq, prev, rowHash,
              ],
            );
            return;
          } catch (err) {
            lastErr = err;
            if (!isSeqConflict(err)) throw err;
            await delay(5 + Math.floor(Math.random() * 20));
          }
        }
        throw lastErr;
      });
    },

    async auditHead() {
      const rows = await db.all(
        `SELECT seq, row_hash FROM admin_audit
         WHERE seq IS NOT NULL AND row_hash IS NOT NULL
         ORDER BY seq DESC LIMIT 1`,
      );
      if (!rows[0]) return { seq: 0, row_hash: AUDIT_GENESIS };
      return { seq: Number(rows[0].seq), row_hash: rows[0].row_hash };
    },

    async auditAtSeq(seq) {
      const rows = await db.all(
        `SELECT seq, row_hash FROM admin_audit WHERE seq = ?`,
        [seq],
      );
      return rows[0] || null;
    },

    async verifyAudit() {
      if (!auditKey) return { ok: false, checked: 0, broken_at: "audit_chain_key_missing" };
      const seal = await db.all(`SELECT sealed FROM audit_seal WHERE id = 1`);
      if (!seal[0] || Number(seal[0].sealed) !== 1) {
        return { ok: false, checked: 0, broken_at: "audit_seal_missing" };
      }
      const rows = await db.all(
        `SELECT id, seq, operator_name, action, target_ref, result, ip_hash, created_at, prev_hash, row_hash
         FROM admin_audit ORDER BY seq`,
      );
      let prev = AUDIT_GENESIS;
      let previousSeq = 0;
      for (const row of rows) {
        if (row.seq == null || Number(row.seq) <= previousSeq) {
          return { ok: false, checked: rows.length, broken_at: row.seq || row.id };
        }
        const expect = await hmacHex(auditKey, auditPayload(prev, row));
        if (row.prev_hash !== prev || row.row_hash !== expect) {
          return { ok: false, checked: rows.length, broken_at: row.seq || row.id };
        }
        prev = row.row_hash;
        previousSeq = Number(row.seq);
      }
      return { ok: true, checked: rows.length, head_seq: previousSeq, head_hash: prev };
    },

    categories() { return CATEGORY_LIST.slice(); },
  };
}
