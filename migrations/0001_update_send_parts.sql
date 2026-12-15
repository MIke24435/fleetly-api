-- Additive send log for split update emails. Re-running creates nothing
-- new and does not change tables that already exist.

-- recipient is the coordinator inbox. It is personal data. License
-- revocation, refund, and shred must delete these rows (see
-- purgeUpdateSendsForLicense). license_key_hash is SHA-256 of the key,
-- not the key itself.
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
);

CREATE INDEX IF NOT EXISTS update_send_parts_incomplete
  ON update_send_parts (recipient, status);
