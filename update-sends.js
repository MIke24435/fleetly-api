// Per-part delivery log. The SQL matches migrations/0001_update_send_parts.sql.
// The worker runs these statements itself (CREATE IF NOT EXISTS), so a
// database that already has other tables only gains this one.

// A second runner may take a claim whose lease is older than this.
export const CLAIM_LEASE_MS = 120000;

// A sending row older than this is stuck. It is not sent again.
export const STUCK_SENDING_MS = 24 * 60 * 60 * 1000;

// recipient is the coordinator inbox (personal data). license_key_hash is
// SHA-256 of the license key so revocation can delete the rows without
// storing the key. Shred and revoke must call purgeUpdateSendsForLicense.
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
  status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'stuck')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_by TEXT,
  claimed_at TEXT,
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
  provider_message_id, status, attempts, claimed_by, claimed_at, queued_at, sent_at, failed_at, updated_at`;

export async function ensureUpdateSendSchema(db) {
  const found = await db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'update_send_parts'"
  ).all();
  const current = found.results && found.results[0] && found.results[0].sql;
  if (!current) {
    await db.prepare(UPDATE_SEND_PARTS_TABLE).run();
  } else if (!current.includes("'sending'") || !current.includes("'stuck'") || !current.includes("claimed_by") || !current.includes("license_key_hash")) {
    await db.prepare(`ALTER TABLE update_send_parts RENAME TO update_send_parts_old`).run();
    await db.prepare(UPDATE_SEND_PARTS_TABLE).run();
    await db.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient,
         provider_message_id, status, attempts, queued_at, sent_at, failed_at, updated_at
       )
       SELECT batch_id, batch_hash, part, parts_total, update_id, recipient,
              provider_message_id, status, attempts, queued_at, sent_at, failed_at, updated_at
       FROM update_send_parts_old`
    ).run();
    await db.prepare(`DROP TABLE update_send_parts_old`).run();
  }
  await db.prepare(UPDATE_SEND_PARTS_INDEX).run();
}

export async function findRecipientBatch(db, recipient, batchHash) {
  const res = await db.prepare(
    `SELECT ${PART_COLUMNS}
     FROM update_send_parts
     WHERE recipient = ? AND batch_hash = ?
     ORDER BY part`
  ).bind(recipient, batchHash).all();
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
         attempts = attempts + 1,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ?
       AND status != 'sent'
       AND status != 'stuck'
       AND (
         status != 'sending'
         OR claimed_by = ?
         OR claimed_at IS NULL
         OR claimed_at < ?
       )`
  ).bind(
    row.runner, row.now, row.now,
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

// Deletes this license's send-log rows. Rows are always removed by
// license_key_hash. recipient is the coordinator inbox, so an email is
// removed only when emailUsedByActiveLicense says no other active license
// still uses it. Shred must call this too.
export async function purgeUpdateSendsForLicense(db, row) {
  if (!db || !row) return;
  await ensureUpdateSendSchema(db);
  if (row.license_key_hash) {
    await db.prepare(`DELETE FROM update_send_parts WHERE license_key_hash = ?`).bind(row.license_key_hash).run();
  }
  for (const email of row.emails || []) {
    if (!email) continue;
    if (row.emailUsedByActiveLicense && await row.emailUsedByActiveLicense(email)) continue;
    await db.prepare(`DELETE FROM update_send_parts WHERE recipient = ?`).bind(email).run();
  }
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
     WHERE status != 'sent'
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
