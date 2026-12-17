-- Authorize and token rejections only. Apply to FLEETLY_DB only.
-- A client id prefix, an error code, a parameter name, and a redirect host.
-- No keys, codes, verifiers, or URLs.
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
