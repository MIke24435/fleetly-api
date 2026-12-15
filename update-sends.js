// Per-part delivery log. The SQL matches migrations/0001_update_send_parts.sql.
// The worker runs these statements itself (CREATE IF NOT EXISTS), so a
// database that already has other tables only gains this one.

export const UPDATE_SEND_PARTS_TABLE = `
CREATE TABLE IF NOT EXISTS update_send_parts (
  batch_id TEXT NOT NULL,
  batch_hash TEXT NOT NULL,
  part INTEGER NOT NULL,
  parts_total INTEGER NOT NULL,
  update_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  provider_message_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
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
  provider_message_id, status, attempts, queued_at, sent_at, failed_at, updated_at`;

export async function ensureUpdateSendSchema(db) {
  await db.prepare(UPDATE_SEND_PARTS_TABLE).run();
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
  await db.prepare(
    `INSERT INTO update_send_parts (
       batch_id, batch_hash, part, parts_total, update_id, recipient,
       provider_message_id, status, attempts, queued_at, sent_at, failed_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'queued', 0, ?, NULL, NULL, ?)`
  ).bind(
    row.batch_id,
    row.batch_hash,
    row.part,
    row.parts_total,
    row.update_id,
    row.recipient,
    row.now,
    row.now,
  ).run();
}

export async function markPartSent(db, row) {
  await db.prepare(
    `UPDATE update_send_parts
     SET status = 'sent',
         provider_message_id = ?,
         attempts = attempts + 1,
         sent_at = ?,
         failed_at = NULL,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ?`
  ).bind(
    row.provider_message_id,
    row.now,
    row.now,
    row.batch_id,
    row.recipient,
    row.part,
  ).run();
}

export async function markPartFailed(db, row) {
  await db.prepare(
    `UPDATE update_send_parts
     SET status = 'failed',
         attempts = attempts + 1,
         failed_at = ?,
         updated_at = ?
     WHERE batch_id = ? AND recipient = ? AND part = ?`
  ).bind(row.now, row.now, row.batch_id, row.recipient, row.part).run();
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
