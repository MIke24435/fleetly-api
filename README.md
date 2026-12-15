# Fleetly License API

Cloudflare Worker behind `api.fleetlybots.com`.

- `GET /api/skills/<trigger>?key=<license>` — validates the buyer's license
  key against the `fleetly-licenses` KV namespace and returns the skill
  instructions. Invalid/missing key → 403 with a "get a license" message.
- `GET /api/health` — health check.

Skill content is embedded in `worker.js` (seeded from the Fleet Skills
registry). License keys live in KV as `license:<KEY>` →
`{"email","status":"active","created"}`. Deploys automatically on push.

## Update send log

`update_send_parts` (D1 binding `DB`) records each part of an update email.
`recipient` is the coordinator inbox address, so the table holds personal
data. It does not store the license key. `license_key_hash` is the SHA-256
of that key. Revoking a license, refunding the template, or shredding a
license must delete these rows. This worker does that from revoke and
refund through `purgeUpdateSendsForLicense`. Rows for this license are
always removed by `license_key_hash`. The coordinator email is removed
only when no other active license still uses it. A shred path has to call
the same function. A part left `sending` for more than 24 hours is marked
`stuck`, logged as `update_part_stuck`, and is not sent again.

`POST /api/admin/send-updates` accepts only a named operator key in
`x-admin-key`. `x-admin-secret` does not authorize it. When `RL_ADMIN` is
bound, the route uses that limiter. Each call writes an `admin_audit` row.
