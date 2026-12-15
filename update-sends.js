// Per-part delivery log. The SQL matches migrations/0001_update_send_parts.sql.
// The worker runs these statements itself (CREATE IF NOT EXISTS), so a
// database that already has other tables only gains this one.

// A second runner may take a claim whose lease is older than this.
export const CLAIM_LEASE_MS = 120000;

// A sending row older than this is stuck. It is not sent again.
export const STUCK_SENDING_MS = 24 * 60 * 60 * 1000;

// recipient is the coordinator inbox (personal data). license_key_hash is
// SHA-256 of the license key so revocation can delete the rows without
// storing the key. first_attempt_at is the start of the 24h stuck clock.
// A later lease takeover refreshes claimed_at and leaves this column alone.
// Shred and revoke must call purgeUpdateSendsForLicense.
export const UPDATE_SEND_PARTS_TABLE = `
CREATE TABLE IF NOT EXISTS update_send_parts (
  batch_id TEXT NOT NULL,
  batch_hash TEXT NOT NULL,
  part INTEGER NOT NULL,
  parts_total INTEGER NOT NULL,
  update_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  license_key_hash TEXT,
  provider_message_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'stuck', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_by TEXT,
  claimed_at TEXT,
  first_attempt_at TEXT,
  queued_at TEXT NOT NULL,
  sent_at TEXT,
  failed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (batch_id, recipient, part)
)`.trim();

export const UPDATE_SEND_PARTS_INDEX = `
CREATE INDEX IF NOT EXISTS update_send_parts_incomplete
  ON update_send_parts (recipient, status)
`.trim();

export const UPDATE_SEND_PARTS_MIGRATION = UPDATE_SEND_PARTS_TABLE
  + "\n\n"
  + UPDATE_SEND_PARTS_INDEX
  + "\n";

const PART_COLUMNS = `batch_id, batch_hash, part, parts_total, update_id, recipient,
  provider_message_id, status, attempts, claimed_by, claimed_at, first_attempt_at,
  queued_at, sent_at, failed_at, updated_at`;

export const UPDATE_LICENSES_TABLE = `
CREATE TABLE IF NOT EXISTS update_licenses (
  license_key_hash TEXT PRIMARY KEY,
  coordinator_email TEXT,
  email TEXT,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`.trim();

export const UPDATE_PURGE_RETRIES_TABLE = `
CREATE TABLE IF NOT EXISTS update_purge_retries (
  license_key_hash TEXT PRIMARY KEY,
  coordinator_email TEXT,
  email TEXT,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`.trim();

function schemaReady(sql) {
  return !!sql
    && sql.includes("'sending'")
    && sql.includes("'stuck'")
    && sql.includes("'abandoned'")
    && sql.includes("claimed_by")
    && sql.includes("license_key_hash")
    && sql.includes("first_attempt_at");
}

export async function ensureUpdateSendSchema(db) {
  const found = await db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'update_send_parts'"
  ).all();
  const current = found.results && found.results[0] && found.results[0].sql;
  if (!current) {
    await db.prepare(UPDATE_SEND_PARTS_TABLE).run();
  } else if (!schemaReady(current)) {
    await db.prepare(`ALTER TABLE update_send_parts RENAME TO update_send_parts_old`).run();
    await db.prepare(UPDATE_SEND_PARTS_TABLE).run();
    const hashExpr = current.includes("license_key_hash") ? "license_key_hash" : "NULL";
    const firstExpr = current.includes("first_attempt_at") ? "first_attempt_at" : "claimed_at";
    const claimedBy = current.includes("claimed_by") ? "claimed_by" : "NULL";
    const claimedAt = current.includes("claimed_at") ? "claimed_at" : "NULL";
    await db.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
         provider_message_id, status, attempts, claimed_by, claimed_at, first_attempt_at,
         queued_at, sent_at, failed_at, updated_at
       )
       SELECT batch_id, batch_hash, part, parts_total, update_id, recipient, ${hashExpr},
              provider_message_id, status, attempts, ${claimedBy}, ${claimedAt}, ${firstExpr},
              queued_at, sent_at, failed_at, updated_at
       FROM update_send_parts_old`
    ).run();
    await db.prepare(`DROP TABLE update_send_parts_old`).run();
  }
  await db.prepare(UPDATE_SEND_PARTS_INDEX).run();
  await db.prepare(UPDATE_LICENSES_TABLE).run();
  await db.prepare(UPDATE_PURGE_RETRIES_TABLE).run();
}

export async function findRecipientBatch(db, recipient, batchHash, licenseKeyHash) {
  const res = await db.prepare(
    `SELECT ${PART_COLUMNS}, license_key_hash
     FROM update_send_parts
     WHERE recipient = ? AND batch_hash = ? AND license_key_hash = ?
     ORDER BY part`
  ).bind(recipient, batchHash, licenseKeyHash || "").all();
  return res.results || [];
}

export async function insertQueuedPart(db, row) {
  const result = await db.prepare(
    `INSERT OR IGNORE INTO update_send_parts (
       batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
       provider_message_id, status, attempts, claimed_by, claimed_at,
       queued_at, sent_at, failed_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'queued', 0, NULL, NULL, ?, NULL, NULL, ?)`
  ).bind(
    row.batch_id,
    row.batch_hash,
    row.part,
    row.parts_total,
    row.update_id,
    row.recipient,
    row.license_key_hash || null,
    row.now,
    row.now,
  ).run();
  return changesOf(result);
}

// One runner owns the batch. rows changed is 0 when another live claim holds it.
export async function claimBatch(db, row) {
  const result = await db.prepare(
    `UPDATE update_send_parts
     SET claimed_by = ?, claimed_at = ?, updated_at = ?
     WHERE batch_id = ? AND recipient = ?
       AND (claimed_by IS NULL OR claimed_at IS NULL OR claimed_at < ?)`
  ).bind(row.runner, row.now, row.now, row.batch_id, row.recipient, row.stale).run();
  return changesOf(result);
}

// Lease the part before Resend. A second runner gets 0 rows and must not send.
export async function claimPart(db, row) {
  const result = await db.prepare(
    `UPDATE update_send_parts
     SET status = 'sending',
         claimed_by = ?,
         claimed_at = ?,
         first_attempt_at = COALESCE(first_attempt_at, ?),
         attempts = attempts + 1,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ?
       AND status != 'sent'
       AND status != 'stuck'
       AND status != 'abandoned'
       AND (
         status != 'sending'
         OR claimed_by = ?
         OR claimed_at IS NULL
         OR claimed_at < ?
       )`
  ).bind(
    row.runner, row.now, row.now, row.now,
    row.batch_id, row.recipient, row.part,
    row.runner, row.stale,
  ).run();
  return changesOf(result);
}

export async function releaseBatchClaim(db, row) {
  await db.prepare(
    `UPDATE update_send_parts
     SET claimed_by = NULL, claimed_at = NULL, updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND claimed_by = ? AND status != 'sending'`
  ).bind(row.now, row.batch_id, row.recipient, row.runner).run();
}

export async function markPartSent(db, row) {
  const result = await db.prepare(
    `UPDATE update_send_parts
     SET status = 'sent',
         provider_message_id = ?,
         sent_at = ?,
         failed_at = NULL,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ? AND status != 'sent'`
  ).bind(
    row.provider_message_id,
    row.now,
    row.now,
    row.batch_id,
    row.recipient,
    row.part,
  ).run();
  return changesOf(result);
}

export async function markPartFailed(db, row) {
  await db.prepare(
    `UPDATE update_send_parts
     SET status = 'failed',
         failed_at = ?,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ? AND status != 'sent'`
  ).bind(row.now, row.now, row.batch_id, row.recipient, row.part).run();
}

export async function getSendPart(db, batchId, recipient, part) {
  const res = await db.prepare(
    `SELECT ${PART_COLUMNS}, license_key_hash
     FROM update_send_parts
     WHERE batch_id = ? AND recipient = ? AND part = ?`
  ).bind(batchId, recipient, part).all();
  return (res.results && res.results[0]) || null;
}

export async function markPartStuck(db, row) {
  await db.prepare(
    `UPDATE update_send_parts
     SET status = 'stuck', updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ? AND status = 'sending'`
  ).bind(row.now, row.batch_id, row.recipient, row.part).run();
}

function emailKey(email) {
  return String(email || "").trim().toLowerCase();
}

// Deletes send-log rows for this license. A row whose recipient is still
// the coordinator of another active license is kept, even when this
// license's key hash is the one stored on that shared row.
export async function purgeUpdateSendsForLicense(db, row) {
  if (!db || !row) return;
  await ensureUpdateSendSchema(db);
  const shared = new Set();
  async function stillNeeded(recipient) {
    const key = emailKey(recipient);
    if (!key) return false;
    if (shared.has(key)) return true;
    if (row.emailUsedByActiveLicense && await row.emailUsedByActiveLicense(recipient)) {
      shared.add(key);
      return true;
    }
    return false;
  }
  if (row.license_key_hash) {
    const owned = await db.prepare(
      `SELECT batch_id, recipient, part FROM update_send_parts WHERE license_key_hash = ?`
    ).bind(row.license_key_hash).all();
    for (const part of owned.results || []) {
      if (await stillNeeded(part.recipient)) continue;
      await db.prepare(
        `DELETE FROM update_send_parts WHERE batch_id = ? AND recipient = ? AND part = ?`
      ).bind(part.batch_id, part.recipient, part.part).run();
    }
  }
  for (const email of row.emails || []) {
    if (!email || await stillNeeded(email)) continue;
    await db.prepare(
      `DELETE FROM update_send_parts WHERE lower(trim(recipient)) = lower(trim(?))`
    ).bind(email).run();
  }
}

export async function getUpdateLicense(db, hash) {
  if (!db || !hash) return null;
  await ensureUpdateSendSchema(db);
  return db.prepare(
    `SELECT license_key_hash, coordinator_email, email, status
     FROM update_licenses WHERE license_key_hash = ?`
  ).bind(hash).first();
}

// Drops this license's contact row so its addresses are not kept.
export async function forgetUpdateLicense(db, hash) {
  if (!db || !hash) return;
  await ensureUpdateSendSchema(db);
  await db.prepare(`DELETE FROM update_licenses WHERE license_key_hash = ?`).bind(hash).run();
}

export async function rememberUpdateLicense(db, row) {
  await ensureUpdateSendSchema(db);
  await db.prepare(
    `INSERT INTO update_licenses (license_key_hash, coordinator_email, email, status, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(license_key_hash) DO UPDATE SET
       coordinator_email = excluded.coordinator_email,
       email = excluded.email,
       status = excluded.status,
       updated_at = excluded.updated_at`
  ).bind(
    row.license_key_hash,
    row.coordinator_email || null,
    row.email || null,
    row.status || "active",
    row.now,
  ).run();
}

// Active licenses that still use this coordinator (or buyer) address.
// exceptHash is the license being removed, so it does not count itself.
export async function coordinatorUsedByActiveLicense(db, email, exceptHash) {
  const want = emailKey(email);
  if (!want || !db) return false;
  await ensureUpdateSendSchema(db);
  const rows = await db.prepare(
    `SELECT license_key_hash FROM update_licenses
     WHERE status = 'active'
       AND license_key_hash != ?
       AND (
         lower(trim(coordinator_email)) = ?
         OR lower(trim(email)) = ?
       )`
  ).bind(exceptHash || "", want, want).all();
  return (rows.results || []).length > 0;
}

export async function enqueuePurgeRetry(db, row) {
  await ensureUpdateSendSchema(db);
  await db.prepare(
    `INSERT INTO update_purge_retries (
       license_key_hash, coordinator_email, email, status, updated_at
     ) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(license_key_hash) DO UPDATE SET
       coordinator_email = excluded.coordinator_email,
       email = excluded.email,
       status = excluded.status,
       updated_at = excluded.updated_at`
  ).bind(
    row.license_key_hash,
    row.coordinator_email || null,
    row.email || null,
    row.status || "revoked",
    row.now,
  ).run();
}

export async function clearPurgeRetry(db, hash) {
  if (!db || !hash) return;
  await db.prepare(`DELETE FROM update_purge_retries WHERE license_key_hash = ?`).bind(hash).run();
}

export async function retryPendingPurges(db) {
  if (!db) return;
  await ensureUpdateSendSchema(db);
  const pending = await db.prepare(
    `SELECT license_key_hash, coordinator_email, email, status FROM update_purge_retries`
  ).all();
  for (const row of pending.results || []) {
    try {
      await forgetUpdateLicense(db, row.license_key_hash);
      await purgeUpdateSendsForLicense(db, {
        license_key_hash: row.license_key_hash,
        emails: [row.email, row.coordinator_email].filter(Boolean),
        emailUsedByActiveLicense: (email) => coordinatorUsedByActiveLicense(db, email, row.license_key_hash),
      });
      await clearPurgeRetry(db, row.license_key_hash);
    } catch (e) {
      console.warn(JSON.stringify({ event: "update_send_purge_retry_failed" }));
    }
  }
}

// Requeue is for stuck or failed parts, or a sending part whose clock is
// already past the 24h stuck threshold. A live sending lease is refused.
export function requeueAllowed(part, nowMs) {
  if (!part) return false;
  if (part.status === "stuck" || part.status === "failed") return true;
  if (part.status !== "sending") return false;
  const started = Date.parse(part.first_attempt_at || part.claimed_at || "");
  if (!Number.isFinite(started)) return false;
  return nowMs - started >= STUCK_SENDING_MS;
}

export async function requeueUpdatePart(db, row) {
  const current = await getSendPart(db, row.batch_id, row.recipient, row.part);
  if (!requeueAllowed(current, Date.parse(row.now))) return 0;
  const result = await db.prepare(
    `UPDATE update_send_parts
     SET status = 'queued',
         claimed_by = NULL,
         claimed_at = NULL,
         first_attempt_at = NULL,
         failed_at = NULL,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ?
       AND status != 'sent'`
  ).bind(row.now, row.batch_id, row.recipient, row.part).run();
  return changesOf(result);
}

export async function abandonUpdatePart(db, row) {
  const result = await db.prepare(
    `UPDATE update_send_parts
     SET status = 'abandoned',
         claimed_by = NULL,
         claimed_at = NULL,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ?
       AND status != 'sent'`
  ).bind(row.now, row.batch_id, row.recipient, row.part).run();
  return changesOf(result);
}

function changesOf(result) {
  const meta = result && result.meta;
  if (meta && meta.changes != null) return Number(meta.changes);
  if (result && result.changes != null) return Number(result.changes);
  return 0;
}

export async function listIncompleteBatches(db) {
  const open = await db.prepare(
    `SELECT DISTINCT batch_id, recipient
     FROM update_send_parts
     WHERE status NOT IN ('sent', 'abandoned')
     ORDER BY recipient, batch_id`
  ).all();
  const batches = [];
  for (const key of open.results || []) {
    const parts = await db.prepare(
      `SELECT ${PART_COLUMNS}
       FROM update_send_parts
       WHERE batch_id = ? AND recipient = ?
       ORDER BY part`
    ).bind(key.batch_id, key.recipient).all();
    const rows = parts.results || [];
    batches.push({
      batch_id: key.batch_id,
      recipient: key.recipient,
      parts_total: rows.length ? rows[0].parts_total : 0,
      parts: rows.map(publicPart),
    });
  }
  return batches;
}

export async function listAbandonedParts(db) {
  const res = await db.prepare(
    `SELECT batch_id, part, update_id, status
     FROM update_send_parts
     WHERE status = 'abandoned'
     ORDER BY batch_id, part`
  ).all();
  return (res.results || []).map(row => ({
    batch_id: row.batch_id,
    part: row.part,
    update_id: row.update_id,
    status: "abandoned",
  }));
}

function publicPart(row) {
  return {
    part: row.part,
    update_id: row.update_id,
    status: row.status,
    attempts: row.attempts,
    provider_message_id: row.provider_message_id,
    queued_at: row.queued_at,
    sent_at: row.sent_at,
    failed_at: row.failed_at,
    updated_at: row.updated_at,
  };
}
