-- Additive. A fresh database gets the contact index and the purge retry
-- queue. Re-running creates nothing and does not change existing tables.
-- Addresses in these tables are removed when the license is revoked,
-- refunded, or shredded.

CREATE TABLE IF NOT EXISTS update_licenses (
  license_key_hash TEXT PRIMARY KEY,
  coordinator_email TEXT,
  email TEXT,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS update_purge_retries (
  license_key_hash TEXT PRIMARY KEY,
  coordinator_email TEXT,
  email TEXT,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
