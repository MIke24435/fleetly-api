import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, { buildTrialKeyEmail, sendHeldTrialKeys } from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { bytesToB64 } from "../v1/crypto.js";
import { canonicalizeEmail } from "../v1/signup-abuse.js";
import { TRIALS_OPEN_KV } from "../v1/trial-hold.js";
import {
  previewRecipientAllowed,
  previewTestHooksActive,
} from "../v1/preview-test-hooks.js";

const BEFORE_FLOOR = "2026-12-29T17:00:00.000Z";
const AFTER_FLOOR = "2027-01-01T05:00:00.000Z";

async function signup(env, email, extra) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": extra && extra.ip || "203.0.113.90",
    },
    body: JSON.stringify({ email, name: extra && extra.name || "Preview User" }),
  }), env);
  return { status: res.status, body: await res.json() };
}

function mockMail(env) {
  const sent = [];
  env.RESEND_API_KEY = "re_test";
  env.fetch = async (url, init) => {
    sent.push({
      url: String(url),
      body: init && init.body ? String(init.body) : "",
      headers: init && init.headers ? init.headers : {},
    });
    return new Response("{}", { status: 200 });
  };
  return sent;
}

async function licenseFor(env, email) {
  const key = await env.LICENSES.get("license-email:" + String(email).trim().toLowerCase());
  const stored = key ? await env.LICENSES.get("license:" + key, "json") : null;
  return { key, stored };
}

function enableHooks(env, extra) {
  env.FLEETLY_ENV = "preview";
  env.PREVIEW_TEST_HOOKS = "on";
  env.__trialNow = BEFORE_FLOOR;
  if (extra) Object.assign(env, extra);
  return env;
}

async function adminSend(env, body, headers) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/send-trial-keys", {
    method: "POST",
    headers: Object.assign({
      "content-type": "application/json",
      "x-admin-key": ADMIN_KEY,
    }, headers || {}),
    body: JSON.stringify(body),
  }), env);
  return { status: res.status, body: await res.json() };
}

async function adminOutbox(env, email) {
  const url = new URL("https://mcp.fleetlybots.com/api/admin/preview-outbox");
  if (email) url.searchParams.set("email", email);
  const res = await worker.fetch(new Request(url, {
    headers: { "x-admin-key": ADMIN_KEY },
  }), env);
  return { status: res.status, body: await res.json() };
}

async function outboxCount(shared) {
  try {
    const rows = await shared.db.all(`SELECT COUNT(*) AS n FROM preview_email_outbox`);
    return Number(rows[0] && rows[0].n || 0);
  } catch (e) {
    return 0;
  }
}

describe("preview test hooks", () => {
  it("stays inert when FLEETLY_ENV is production even if PREVIEW_TEST_HOOKS=on", async () => {
    const { env } = await makeEnv();
    env.FLEETLY_ENV = "production";
    env.PREVIEW_TEST_HOOKS = "on";
    env.PREVIEW_CLOCK_OVERRIDE = AFTER_FLOOR;
    env.DATA_KEY_MASTER = bytesToB64(new Uint8Array(32).fill(9));
    env.METRICS_PEPPER = "production-pepper-not-the-fixture";
    env.AUDIT_CHAIN_KEY = "production-audit-chain-key-not-qa";
    assert.equal(previewTestHooksActive(env), false);
    const sent = mockMail(env);
    await signup(env, "prod-hooks@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const rejected = await adminSend(env, {
      dry_run: false,
      only_emails: ["prod-hooks@example.com"],
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, "preview_test_hooks_inactive");
    const blocked = await adminSend(env, { dry_run: false });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.reason, "before_send_date");
    assert.equal(sent.length, 0);
    const outbox = await adminOutbox(env, "prod-hooks@example.com");
    assert.equal(outbox.status, 404);
    assert.equal((await licenseFor(env, "prod-hooks@example.com")).stored.plan_status, "held");
  });

  it("stays inert when PREVIEW_TEST_HOOKS is missing", async () => {
    const { env } = await makeEnv();
    env.FLEETLY_ENV = "preview";
    env.PREVIEW_CLOCK_OVERRIDE = AFTER_FLOOR;
    assert.equal(previewTestHooksActive(env), false);
    await signup(env, "flag-missing@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const rejected = await adminSend(env, {
      dry_run: false,
      only_email: "flag-missing@example.com",
    });
    assert.equal(rejected.status, 400);
    const outbox = await adminOutbox(env);
    assert.equal(outbox.status, 404);
  });

  it("stays inert when PREVIEW_TEST_HOOKS is any value other than on", async () => {
    const { env } = await makeEnv();
    env.FLEETLY_ENV = "preview";
    env.PREVIEW_TEST_HOOKS = "true";
    assert.equal(previewTestHooksActive(env), false);
    env.PREVIEW_TEST_HOOKS = "ON";
    assert.equal(previewTestHooksActive(env), false);
  });

  it("cannot be enabled by KV or a request header", async () => {
    const { env } = await makeEnv();
    env.FLEETLY_ENV = "preview";
    await env.LICENSES.put("PREVIEW_TEST_HOOKS", "on");
    await env.LICENSES.put("preview-test-hooks", "on");
    assert.equal(previewTestHooksActive(env), false);
    await signup(env, "header-hook@example.com");
    const rejected = await adminSend(env, {
      dry_run: false,
      only_emails: ["header-hook@example.com"],
    }, { "x-preview-test-hooks": "on" });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, "preview_test_hooks_inactive");
  });

  it("rejects only_emails with 400 when the hooks are inert", async () => {
    const { env } = await makeEnv();
    mockMail(env);
    await signup(env, "inert-only@example.com");
    const rejected = await adminSend(env, {
      dry_run: false,
      only_emails: ["inert-only@example.com"],
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, "preview_test_hooks_inactive");
    assert.equal((await licenseFor(env, "inert-only@example.com")).stored.plan_status, "held");
  });

  it("releases exactly one tester with only_emails and leaves the others held", async () => {
    const { env, shared } = await makeEnv();
    enableHooks(env, { PREVIEW_CLOCK_OVERRIDE: AFTER_FLOOR });
    const sent = mockMail(env);
    await signup(env, "keep-a@example.com", { ip: "203.0.113.91" });
    await signup(env, "release-me@example.com", { ip: "203.0.113.92" });
    await signup(env, "keep-b@example.com", { ip: "203.0.113.93" });
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await adminSend(env, {
      dry_run: false,
      only_emails: ["release-me@example.com"],
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.sent, 1);
    assert.equal(result.body.held, 1);
    assert.equal(sent.length, 0);
    assert.equal((await licenseFor(env, "release-me@example.com")).stored.plan_status, "trialing");
    assert.equal((await licenseFor(env, "keep-a@example.com")).stored.plan_status, "held");
    assert.equal((await licenseFor(env, "keep-b@example.com")).stored.plan_status, "held");
    assert.equal(await env.LICENSES.get(TRIALS_OPEN_KV), "on");
    assert.equal(await outboxCount(shared), 1);
  });

  it("matches +tag addresses with the same canonical normalizer as dedupe", async () => {
    assert.equal(
      canonicalizeEmail("fleetly+launch1229@mail.grokbot.com"),
      "fleetly@mail.grokbot.com",
    );
    const { env } = await makeEnv();
    enableHooks(env, { PREVIEW_CLOCK_OVERRIDE: AFTER_FLOOR });
    await signup(env, "fleetly+launch1229@mail.grokbot.com");
    const alias = await signup(env, "fleetly@mail.grokbot.com", { ip: "203.0.113.94" });
    assert.equal(alias.status, 200);
    const first = await licenseFor(env, "fleetly+launch1229@mail.grokbot.com");
    const second = await licenseFor(env, "fleetly@mail.grokbot.com");
    assert.match(first.key, /^FL-/);
    assert.equal(second.key, null);
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await adminSend(env, {
      dry_run: false,
      only_emails: ["fleetly@mail.grokbot.com"],
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.sent, 1);
    const stored = await env.LICENSES.get("license:" + first.key, "json");
    assert.equal(stored.plan_status, "trialing");
    assert.equal(stored.email, "fleetly+launch1229@mail.grokbot.com");
  });

  it("lets a clock override release before January 1 only when hooks are on", async () => {
    const inert = await makeEnv();
    inert.env.FLEETLY_ENV = "preview";
    inert.env.PREVIEW_CLOCK_OVERRIDE = AFTER_FLOOR;
    inert.env.__trialNow = BEFORE_FLOOR;
    mockMail(inert.env);
    await signup(inert.env, "clock-inert@example.com");
    await inert.env.LICENSES.put("trial-release:hands-free-polling", "on");
    const blocked = await sendHeldTrialKeys(inert.env, {
      now: new Date(BEFORE_FLOOR),
      dryRun: false,
    });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.reason, "before_send_date");
    assert.equal((await licenseFor(inert.env, "clock-inert@example.com")).stored.plan_status, "held");

    const active = await makeEnv();
    enableHooks(active.env, { PREVIEW_CLOCK_OVERRIDE: AFTER_FLOOR });
    await signup(active.env, "clock-active@example.com");
    await active.env.LICENSES.put("trial-release:hands-free-polling", "on");
    const released = await adminSend(active.env, {
      dry_run: false,
      preview_clock_override: AFTER_FLOOR,
    });
    assert.equal(released.status, 200);
    assert.equal(released.body.sent, 1);
    const stored = (await licenseFor(active.env, "clock-active@example.com")).stored;
    assert.equal(stored.plan_status, "trialing");
    assert.equal(stored.key_sent_at, BEFORE_FLOOR);
  });

  it("blocks recipients outside the preview allowlist and leaves the trial held", async () => {
    const { env, shared } = await makeEnv();
    enableHooks(env, { PREVIEW_CLOCK_OVERRIDE: AFTER_FLOOR });
    assert.equal(previewRecipientAllowed(env, "ok@example.com"), true);
    assert.equal(previewRecipientAllowed(env, "ok@mail.grokbot.com"), true);
    assert.equal(previewRecipientAllowed(env, "blocked@gmail.com"), false);
    await signup(env, "blocked@gmail.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await adminSend(env, { dry_run: false });
    assert.equal(result.status, 200);
    assert.equal(result.body.sent, 0);
    assert.equal(result.body.failed, 1);
    assert.equal((await licenseFor(env, "blocked@gmail.com")).stored.plan_status, "held");
    assert.equal(await env.LICENSES.get(TRIALS_OPEN_KV), null);
    assert.equal(await outboxCount(shared), 0);
  });

  it("writes the outbox instead of Resend and starts the trial when hooks are on", async () => {
    const { env, shared } = await makeEnv();
    enableHooks(env, { PREVIEW_CLOCK_OVERRIDE: AFTER_FLOOR });
    delete env.RESEND_API_KEY;
    await signup(env, "outbox@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await adminSend(env, { dry_run: false, only_email: "outbox@example.com" });
    assert.equal(result.status, 200);
    assert.equal(result.body.sent, 1);
    const row = await licenseFor(env, "outbox@example.com");
    assert.equal(row.stored.plan_status, "trialing");
    assert.equal(row.stored.key_sent_at, BEFORE_FLOOR);
    const listed = await adminOutbox(env, "outbox@example.com");
    assert.equal(listed.status, 200);
    assert.equal(listed.body.records.length, 1);
    const record = listed.body.records[0];
    const built = buildTrialKeyEmail(
      env,
      "outbox@example.com",
      row.key,
      row.stored,
      true,
      record.idempotency_key,
    );
    assert.equal(record.to, "outbox@example.com");
    assert.equal(record.from, built.from);
    assert.equal(record.subject, built.subject);
    assert.equal(record.html, built.html);
    assert.equal(record.text, built.text);
    assert.equal(record.license_key, row.key);
    assert.match(record.idempotency_key, /^trial-key-/);
    assert.equal(record.html.includes(row.key), true);
    const d1 = (await shared.db.all(`SELECT id FROM licenses`))[0];
    assert.equal(record.license_id, d1.id);
  });

  it("returns 404 for the outbox endpoint and writes nothing when hooks are inert", async () => {
    const { env, shared } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_FLOOR;
    await signup(env, "no-outbox@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await adminSend(env, { dry_run: false });
    assert.equal(result.status, 200);
    assert.equal(result.body.sent, 1);
    assert.equal(sent.length, 1);
    const outbox = await adminOutbox(env, "no-outbox@example.com");
    assert.equal(outbox.status, 404);
    assert.equal(await outboxCount(shared), 0);
  });

  it("keeps a trial held when hooks are inert and Resend is unset", async () => {
    const { env, shared } = await makeEnv();
    env.__trialNow = AFTER_FLOOR;
    await signup(env, "no-resend@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await sendHeldTrialKeys(env, { now: new Date(AFTER_FLOOR), dryRun: false });
    assert.equal(result.sent, 0);
    assert.equal((await licenseFor(env, "no-resend@example.com")).stored.plan_status, "held");
    assert.equal(await outboxCount(shared), 0);
  });

  it("auto-sends through the outbox after trials open when the clock override is on", async () => {
    const { env } = await makeEnv();
    enableHooks(env, {
      PREVIEW_CLOCK_OVERRIDE: AFTER_FLOOR,
      TRIAL_POST_OPEN_AUTOSEND: "on",
    });
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await signup(env, "first-open@example.com", { ip: "203.0.113.95" });
    const batch = await adminSend(env, { dry_run: false });
    assert.equal(batch.body.sent, 1);
    const later = await signup(env, "later-auto@example.com", { ip: "203.0.113.96" });
    assert.equal(later.body.message.includes("We emailed your license key"), true);
    assert.equal((await licenseFor(env, "later-auto@example.com")).stored.plan_status, "trialing");
    const listed = await adminOutbox(env, "later-auto@example.com");
    assert.equal(listed.body.records.length, 1);
  });
});
