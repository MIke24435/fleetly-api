-- FLEETLY_DB only. Additive tables for Ultra headless DeepSeek/GLM usage.
-- Not for the update-send database (binding DB).
-- The worker also creates these tables when SHARED_VERSION moves to 13.
-- No prompt, result, or secret columns.

CREATE TABLE IF NOT EXISTS headless_monthly_usage (
  license_id TEXT NOT NULL,
  month_utc TEXT NOT NULL,
  credits_used INTEGER NOT NULL DEFAULT 0,
  tasks_run INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (license_id, month_utc)
);

CREATE TABLE IF NOT EXISTS headless_usage_claims (
  job_id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL,
  month_utc TEXT NOT NULL,
  credits INTEGER NOT NULL,
  cap INTEGER,
  status TEXT NOT NULL,
  claimed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_headless_usage_claims_license_month
  ON headless_usage_claims(license_id, month_utc, status);

CREATE TABLE IF NOT EXISTS headless_cost_log (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL,
  ai TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  estimated_cost_usd REAL,
  task_id TEXT NOT NULL,
  job_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_headless_cost_log_license_created
  ON headless_cost_log(license_id, created_at);
