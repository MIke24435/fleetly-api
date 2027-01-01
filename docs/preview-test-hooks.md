# Preview test hooks

These hooks exist so QA can exercise trial-key release on an isolated preview Worker before the 1 January 2027 America/New_York floor. The branch that carries them is preview-only and must not merge.

The preview has no Resend key and must not get one. When the hooks are active, a trial-key "send" writes a dry-run outbox row instead of calling Resend.

## Fail-closed gate

Hooks are active only when both of these are true:

- `PREVIEW_TEST_HOOKS` is exactly the string `on`
- `FLEETLY_ENV` is a non-empty value other than `production` (the isolated preview uses `preview`)

If `FLEETLY_ENV` is `production` or missing, or `PREVIEW_TEST_HOOKS` is missing or any other value (`true`, `ON`, `1`, `yes`), every hook is inert. KV values and request headers cannot turn the hooks on.

When the hooks are active, the Worker logs a warning once per isolate:

```json
{"event":"preview_test_hooks_active","level":"warn","message":"PREVIEW_TEST_HOOKS is on; trial-key QA hooks are active","fleetly_env":"preview"}
```

## Exact preview env settings

Set these on the isolated preview Worker only. Do not set them on production. Do not add a Resend key.

```
FLEETLY_ENV=preview
PREVIEW_TEST_HOOKS=on
PREVIEW_CLOCK_OVERRIDE=2027-01-01T05:00:00.000Z
PREVIEW_ALLOWED_RECIPIENT_PATTERN=*@mail.grokbot.com,*@example.com
TRIAL_HANDS_FREE_POLLING=on
```

Optional, only when testing post-open auto-send:

```
TRIAL_POST_OPEN_AUTOSEND=on
```

`PREVIEW_CLOCK_OVERRIDE` is an ISO timestamp used only for the `before_send_date` floor check. `2027-01-01T05:00:00.000Z` is midnight on 1 January 2027 in America/New_York. Trial start and `key_sent_at` still use the preview clock.

Leave `PREVIEW_ALLOWED_RECIPIENT_PATTERN` unset to keep the default: `*@mail.grokbot.com` and `*@example.com`. An empty value blocks every recipient.

Do not set `RESEND_API_KEY` on the preview.

## Per-recipient release

`POST /api/admin/send-trial-keys` stays admin-auth only (`x-admin-key`).

When the hooks are active, the body may include `only_emails` (array) or `only_email` (string). Matching uses `canonicalizeEmail`, the same normalizer signup dedupe uses. Only those held trials are eligible. Everyone else stays held. `trial-release:trials-open` is written only under the normal rule: a non-dry-run batch that actually completes at least one send.

When the hooks are inert, `only_emails`, `only_email`, and `preview_clock_override` are rejected with HTTP 400 (`preview_test_hooks_inactive`). A production call that includes those fields cannot release every held trial.

## Clock override

When the hooks are active:

- env `PREVIEW_CLOCK_OVERRIDE` sets "now" for the Jan 1 2027 America/New_York floor on `POST /api/admin/send-trial-keys` and on post-open auto-send
- admin body field `preview_clock_override` does the same for that send-trial-keys call and wins over the env value

When the hooks are inert, both are ignored for the floor (the body field is rejected with 400).

Hands-free polling is still required. The clock override does not open trials by itself.

## Recipient allowlist

While the hooks are active, a real send (outbox write) may go only to an address matching `PREVIEW_ALLOWED_RECIPIENT_PATTERN`. Patterns are comma-separated globs. Any other address fails closed: the trial stays held, no outbox row is written, and trials-open is not set from that attempt.

The allowlist matches the stored signup address, including a `+tag` local part.

## Email normalization and +tags

Signup stores the trimmed lowercase address on the license (`license-email:<email>`). Dedupe uses `canonicalizeEmail`:

- trim and lowercase
- strip a `+tag` from the local part on every domain
- fold `googlemail.com` into `gmail.com`
- drop dots only for `gmail.com`

So `fleetly+launch1229@mail.grokbot.com` canonicalizes to `fleetly@mail.grokbot.com`. Those two addresses collide: the second signup does not mint a second trial. `only_emails: ["fleetly@mail.grokbot.com"]` releases the held trial that signed up as `fleetly+launch1229@mail.grokbot.com`. Dots are kept on `mail.grokbot.com`, so `fleet.ly@mail.grokbot.com` does not collide with `fleetly@mail.grokbot.com`.

## Preview outbox

When the hooks are active, `sendOneHeldTrialKey` builds the same trial-key email Resend would receive and inserts it into D1 table `preview_email_outbox` on `FLEETLY_DB`:

- `to`, `from`, `subject`, `html`, `text`
- `idempotency_key`
- `license_id`
- `license_key`

The live builder stores the approved HTML and plain-text parts. The send is treated as succeeded only if that insert succeeds. Then `key_sent_at` is set and the 30-day clock starts, the same as a successful Resend response.

`GET /api/admin/preview-outbox?email=...` is admin-only and returns those records. The `email` query matches the stored `to` address or its canonical form. Omit `email` to list every row.

When the hooks are inert:

- the endpoint returns 404
- nothing is written to `preview_email_outbox`
- trial-key mail uses Resend as today
- a missing Resend key leaves the trial held

The table is created by the shared D1 migration (schema version 13). It stays unused when the hooks are inert.

## What this branch does not do

- It does not merge.
- It does not deploy.
- It does not send real email.
- It does not change production trial-key behavior when the hooks are inert.
