-- Additive send log for split update emails. Re-running creates nothing
-- new and does not change tables that already exist.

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
);

CREATE INDEX IF NOT EXISTS update_send_parts_incomplete
  ON update_send_parts (recipient, status);
