# Fleetly License API

Cloudflare Worker behind `api.fleetlybots.com`.

- `GET /api/skills/<trigger>?key=<license>` — validates the buyer's license
  key against the `fleetly-licenses` KV namespace and returns the skill
  instructions. Invalid/missing key → 403 with a "get a license" message.
- `GET /api/health` — health check.
- `POST /api/signup` — stores a no-card Premium trial request (`email`, optional `name`). JSON or form body. The license key is held and is not emailed at signup unless post-open auto-send is on and trials are already open. The 30-day clock does not start until the key is sent.

Held keys stay unsent until 1 January 2027 America/New_York **and** the hands-free polling release is on. That release defaults to off (`TRIAL_HANDS_FREE_POLLING` unset, KV `trial-release:hands-free-polling` unset). `POST /api/admin/send-trial-keys` is the operator send path. It defaults to `dry_run: true` and refuses to mail while either gate is closed. KV `trial-release:trials-open=on` is recorded only when a non-dry-run batch actually sends at least one key. A dry run, an empty held list, or a batch where every send fails leaves trials closed. Time alone never opens trials. Each trial starts when that person's key is actually sent.

Post-open auto-send defaults off. Leave it off to keep the current hold-and-batch behavior. Turn it on only after you intend new signups to receive a key without another manual batch:

1. Set env `TRIAL_POST_OPEN_AUTOSEND=on`, or put KV `trial-release:post-open-autosend` to `on`.
2. Keep the Jan 1 2027 America/New_York floor and the hands-free polling release.
3. Open trials with a `POST /api/admin/send-trial-keys` `{ "dry_run": false }` that sends at least one key, or set `trials_open: true` on `POST /api/admin/trial-release` (that route still requires `hands_free_polling`). An explicit `trials_open` change is written to the admin audit chain as `legacy.trial-release.trials-open` with the old and new values.
4. `GET /api/admin/trial-release` reports `post_open_autosend`, `trials_open`, and `autosend_allowed`.

With auto-send on, a new signup after those gates pass emails the key once, starts the 30-day clock, and returns that the key was emailed. Sends claim a D1 row first. If D1 is unbound or the claim insert fails, the trial stays held for a later admin batch. The admin batch also requires D1. A send claim lease is 15 minutes. Before any send or retry, the worker re-checks `key_sent_at` and the D1 send marker and skips a second email if the key already went out.

Trial-key mail to Resend includes an `Idempotency-Key` of `trial-key-<license_id>-v<issued_version>-s<series>`. The version is the count of license keys issued for that license, so a replaced key is not suppressed. The header never contains the license key. The first attempt of a series freezes the trial start and end timestamps on the D1 row. Retries reuse that frozen payload and the same Idempotency-Key only while the series is within 23 hours of its first attempt, a safety margin inside Resend's 24-hour idempotency window. After 23 hours the worker starts a new series: it recomputes the trial window from the new attempt, increments the series number, and stores the new frozen data. `key_sent_at` and the trial start are set from the attempt that received a successful Resend response. Releasing the send lock after a clear 4xx, including 429, keeps the frozen series data so a later retry inside the 23-hour window stays byte-identical. A 409, network error, timeout, 5xx, or other ambiguous response keeps the lock until the 15-minute lease expires. A 429 is retryable: the lock is released and the series is kept. If an ambiguous attempt more than 23 hours earlier secretly delivered, a later series can send a second email. The trial-key HTML and text no longer include per-attempt dates, so a later series still has a new Idempotency-Key. Resend idempotency keys expire after 24 hours. If the email fails, the trial stays held for a later admin batch. Repeat or concurrent signups for the same inbox still mint one license and send at most one key.

The trial-key email is sent from `FleetlyBots <hello@fleetlybots.com>`. Subject defaults to `Your FleetlyBots 30-day free Premium trial key` and can be overridden with `TRIAL_KEY_EMAIL_SUBJECT`. Reply-To is unset, so replies go to the sender. The HTML logo is `TRIAL_KEY_EMAIL_LOGO_URL`, defaulting to `https://mcp.fleetlybots.com/assets/email/fleetlybots-lockup.png`. `GET /assets/email/fleetlybots-lockup.png` serves the bundled PNG.

Skill content is embedded in `worker.js` (seeded from the Fleet Skills
registry). License keys live in KV as `license:<KEY>` →
`{"email","status":"active","created"}`. Deploys automatically on push.

## Update send log

`update_send_parts` (D1 binding `DB`) records each part of an update email.
`recipient` is the coordinator inbox address, so the table holds personal
data. It does not store the license key. `license_key_hash` is the SHA-256
of that key. `update_licenses` records that hash, the coordinator address, and
`status = active` for licenses a send is about to mail. Revoke, refund,
and shred delete that row and call `purgeUpdateSendsForLicense`. A send
does not write inactive licenses back. Rows for a recipient are kept when
another active license still uses that coordinator address. Each license
has its own batch, even when two share an inbox. The guard is that D1
query. It does not scan KV. If the purge throws, revoke still succeeds:
the failure is logged as `update_send_purge_failed` with an 8-character
key prefix and retried on a later revoke or send.

A part's 24 hour stuck clock is `first_attempt_at`, set on the first claim.
A lease takeover refreshes `claimed_at` only. Crossing that threshold logs
`update_part_stuck` with no email address. A stuck or in-flight part stops
that license's later parts and the run continues with the other licenses.
`POST /api/admin/update-part` re-queues a stuck or failed part, or a
sending part already past 24 hours, and can mark a part `abandoned`. A
live sending lease is not re-queued. Abandoned is terminal: it is reported
on `abandoned` and does not keep the batch in `incomplete`. The clear route
writes `admin_audit.target_ref` as `batch_id:part`.

`POST /api/admin/send-updates` uses the same named operator key as
`/api/v1/admin` (`x-admin-key`). `x-admin-secret` does not authorize it.
`RL_ADMIN` is required. A missing limiter fails closed. Each call writes
an `admin_audit` row on the v1 audit chain.

## Fleetly V1 server

The same Worker also serves the hosted MCP API for `mcp.fleetlybots.com`.
The FleetlyBots V1.0 web dashboard is served at `/app/` on `mcp.fleetlybots.com` and at `/` on `app.fleetlybots.com`. License owners sign in with an `FL-` key. The Worker issues a signed `HttpOnly` session cookie and reads live `LicenseSilo` data. `/app/tasks` opens the Tasks tab in a browser. JSON clients that call `/app/tasks` without a browser `Accept` header still get the existing 401 JSON.

`GET /api/v1/ping/<ping token>` returns only `{"open": N}`. `N` counts that AI's open assigned tasks plus unread finished or blocked tasks it requested. Reading those results with "my tasks" marks them delivered and drops the count. Owner-level queues record the requesting AI only when the call includes `requested_by`. A connection-key queue records that connection's AI. Owner `my tasks` without naming an AI also hands back unread requested results.

The owner can fetch or replace a check link with the license key. `GET /api/v1/connections/ping-url?vendor=Muse` returns the current URL when the silo still holds an encrypted copy. `POST /api/v1/connections/ping-url` with `{ "vendor": "Muse", "rotate": true }` issues a new URL and invalidates the old one. Connection keys and public callers cannot use these routes. The dashboard Fleet page offers Copy check link and Replace for the signed-in owner. Replace asks for confirmation because the old link stops working.

Open-task KV counts are a cache. A failed KV write does not fail the task write that already committed. `GET /api/v1/task-counts` returns per-AI queued and working counts with no 20-row cap. `GET /api/v1/tasks` pages the owner task list with `limit` and `cursor` and includes the same counts. MCP `tasks` `list` accepts the same `limit` and `cursor` and reports `Queued+working`. Pollers should use the count route rather than counting a single list page.

`POST /mcp` is JSON-RPC. The license is the `Authorization: Bearer` key,
the `X-Fleetly-Key` header, or an OAuth access token. An OAuth-only app
(Gemini, ChatGPT, Claude) sends the buyer to `/oauth/authorize`, where the
same license key `/mcp` accepts is checked, and then calls `/mcp` with the
access token. `POST /api/v1/oauth/token` still swaps a key for a 14-day
token. Tool arguments do not select the license.

OAuth clients, sign-in sessions, authorization codes, and refresh tokens
are in `FLEETLY_DB` (`v1/migrations/0001_oauth_sign_in.sql`). Authorize and
token rejections are in `v1/migrations/0003_oauth_denials.sql` on that same
database. The worker creates those tables if they are missing. Neither file
is a migration for the update-send database. `GET /oauth/diagnostics` reads
the rejection log and accepts only an `x-admin-key` operator.

Customer MCP `tools/list` does not include `query`. `query`, `query.schema`,
`query.sql`, and the `/api/v1/query` and `/api/v1/schema` routes return
`query_disabled`. Buyers export decrypted tasks and results from
`GET /api/v1/export` (JSON, or a zip with `tasks.json` when `format=zip`).
The full 11-table backup and restore stay on `/api/v1/admin/backup` and
`/api/v1/admin/restore` and require `ADMIN_SECRET` (`x-admin-secret`).
A license key or OAuth token cannot call those routes.

Each license is one Durable Object (`LicenseSilo`) with its own SQLite
database. The class is a wrangler export, reached as `ctx.exports.LicenseSilo`,
so a pull-request version upload does not need a migration tag production
does not have yet. Shared D1 (`FLEETLY_DB`) holds licenses, hashed keys, OAuth sign-in
rows, the AI catalog, `plan_features`, cron pointers, and content-free metrics. R2
(`FLEETLY_BLOBS`) holds large results. KV (`OPEN_TASKS`) holds per-AI open
counts for `GET /api/v1/open-tasks`.

Stable licenses answer `Fleetly 1.0`. A license or key with `channel=beta`
answers `Fleetly 1.1 beta`. `wrangler deploy --env staging` is a separate
Worker with its own D1 database and Durable Object namespace. Replace the
placeholder ids in `wrangler.toml` before that deploy.

Until `FLEETLY_DB` is bound, `/mcp` returns 503 and the existing license
routes are unchanged. V1 admin calls use a named operator key in the
`x-admin-key` header, stored only as a hash. The first operator is created
with `POST /api/v1/admin/operators` while `ADMIN_BOOTSTRAP_KEY` matches and
no operators exist. Register, shred, and fan-out each write an `admin_audit`
row. A connection key from onboard or rotate is shown once.

Due tasks and stuck claims run every minute. Retention runs at 03:00 UTC.
The audit chain is checked every hour. Staging links use
`https://staging.mcp.fleetlybots.com`. Staging needs its own
`DATA_KEY_MASTER`, `METRICS_PEPPER`, `ADMIN_BOOTSTRAP_KEY`, and
`AUDIT_CHAIN_KEY` (`wrangler secret put <NAME> --env staging`). It rejects
the QA fixture key (32 bytes of `0x07`), the test pepper, a missing
`AUDIT_CHAIN_KEY`, and the QA audit-chain fixture.

Legacy `POST /api/admin/*` routes use the named operator key
(`x-admin-key`), `admin_audit`, and `RL_ADMIN`. `x-admin-secret` does not
authorize them.

`request_hash` and `name_hash` are an HMAC of the normalized text under a
per-license subkey (`HKDF` info `fleetly-hash-v1` from that license's data
key). The sweeper and shred clear those hashes. Production and staging
refuse the QA master-key and pepper fingerprints, and they refuse a
missing or QA `AUDIT_CHAIN_KEY`.

`admin_audit.row_hash` is an HMAC-SHA256 under `AUDIT_CHAIN_KEY`. That
secret is not stored in D1. After the hash-chain backfill, a seal row
closes updates. The hourly cron writes the chain head (seq and hash) to
KV and includes it in the admin log. When `RESEND_API_KEY` and
`AUDIT_DIGEST_TO` are set, the same line is emailed. `AUDIT_DIGEST_TO`
stays optional. Production logs a warning when it is unset. A broken chain is
logged as `audit_chain_broken`.

Sealed free-text metadata, same AES-GCM scheme as task content:
`tasks.external_ref`, `tasks.required_tags`, `connections.account_label`,
`connections.webhook_url`, `connections.webhook_secret`,
`connections.notify_email`, `connections.schedule_json`,
`connections.capability_tags`, `connections.ping_token_enc`, `saved_reports.name`, `saved_queries.name`,
`attachments.filename`, the `report_style` setting, and the
`notify_fallback` setting. Status, timestamps, hashes, vendor, plan, and
other enums stay plaintext. Report and query names are looked up by
`name_hash`. `fleet.notifications` and `GET /api/v1/notifications` show
masked alert settings. Only the owner can change them.

Headless CloudDeepSeek and CloudGLM stay owner-allowlisted while Ultra is
off. Live config precedence is KV, then env, then default:
`headless-ai:ultra-enabled`, `headless-ai:monthly-cap`, and
`headless-ai:credit-weights`. Ultra is granted from the KV license billing
record (`status=active`, `plan_status=active`, `paid_tier=ultra`), not from a D1-only
`plan_tier` write and not from the client. The monthly counter is UTC and
lives in D1. Each claim stores the cap it used. Cost rows store license id,
AI, model, tokens, estimated USD, task id, and timestamp. They do not store
prompts or results. See `docs/ultra-headless-cost.md`.

Tests need Node 22 (`node:sqlite`). Run `npm test`.

Secrets are wrangler secrets, never committed. Names: `DATA_KEY_MASTER`
(base64 32 bytes), `METRICS_PEPPER`, and `AUDIT_CHAIN_KEY`. See
`.dev.vars.example`.
