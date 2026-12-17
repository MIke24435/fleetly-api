-- OAuth 2.1 sign-in for MCP clients. Apply to FLEETLY_DB only.
-- This is not a migration for the update-send database (binding DB).
-- The worker also creates these tables when the first sign-in request runs.

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  grants TEXT NOT NULL,
  scope TEXT NOT NULL,
  ip_hash TEXT,
  created_at TEXT NOT NULL,
  last_code_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_clients_ip ON oauth_clients(ip_hash, created_at);

CREATE TABLE IF NOT EXISTS oauth_sessions (
  csrf_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  issuer TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  license_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_sessions_expiry ON oauth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  license_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  issuer TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  access_key_hash TEXT,
  refresh_family TEXT,
  created_at TEXT NOT NULL,
  key_epoch INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_oauth_codes_expiry ON oauth_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_refresh (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  license_id TEXT NOT NULL,
  access_key_hash TEXT NOT NULL,
  scope TEXT NOT NULL,
  family_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  rotated_at TEXT,
  created_at TEXT NOT NULL,
  key_epoch INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_budget (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  window_start TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh(family_id);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_access ON oauth_refresh(access_key_hash);

-- Authorize and token rejections only. A client id prefix, an error code,
-- a parameter name, and a redirect host. No keys, codes, verifiers, or URLs.
-- The worker deletes rows older than seven days and keeps at most 200.

CREATE TABLE IF NOT EXISTS oauth_denials (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  step TEXT NOT NULL,
  client_prefix TEXT NOT NULL,
  error TEXT NOT NULL,
  parameter TEXT NOT NULL,
  redirect_host TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_denials_created ON oauth_denials(created_at);
