import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, { sendHeldTrialKeys } from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { sha256Hex } from "../v1/crypto.js";
import { TRIAL_MS } from "../v1/plans.js";
import {
  POST_OPEN_AUTOSEND_KV,
  TRIAL_SEND_CLAIM_STALE_MS,
  TRIALS_OPEN_KV,
} from "../v1/trial-hold.js";

const HELD = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We'll email your license key when trials open. The 30 days start when the key is sent.",
};
const SENT = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We emailed your license key. The 30 days start when the key is sent.",
};

const AFTER_OPEN = "2027-01-02T17:00:00.000Z";
const BEFORE_FLOOR = "2027-01-01T04:59:59.000Z";

async function signup(env, email, extra) {
  const headers = Object.assign({
    "content-type": extra && extra.contentType || "application/json",
    "cf-connecting-ip": extra && extra.ip || "203.0.113.80",
  }, extra && extra.headers || {});
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, name: extra && extra.name || "Auto User" }),
  }), env);
  return { status: res.status, body: await res.json() };
}

function mockMail(env, status) {
  const sent = [];
  env.RESEND_API_KEY = "re_test";
  env.fetch = async (url, init) => {
    sent.push({
      url: String(url),
      body: init && init.body ? String(init.body) : "",
      headers: init && init.headers ? init.headers : {},
    });
    if (status === "network") throw new Error("network_down");
    return new Response("{}", { status: status == null ? 200 : status });
  };
  return sent;
}

function idempotencyOf(call) {
  const headers = call && call.headers || {};
  return headers["Idempotency-Key"] || headers["idempotency-key"] || "";
}

async function licenseFor(env, email) {
  const key = await env.LICENSES.get("license-email:" + String(email).trim().toLowerCase());
  const stored = key ? await env.LICENSES.get("license:" + key, "json") : null;
  return { key, stored };
}

async function openTrials(env, now) {
  await env.LICENSES.put("trial-release:hands-free-polling", "on");
  return sendHeldTrialKeys(env, { now: new Date(now || AFTER_OPEN), dryRun: false });
}

describe("post-open trial auto-send", () => {
  it("keeps the held signup path when the flag is off", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    const created = await signup(env, "flag-off@example.com");
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, HELD);
    assert.equal(sent.length, 0);
    const row = await licenseFor(env, "flag-off@example.com");
    assert.equal(row.stored.plan_status, "held");
    assert.equal(row.stored.trial_started_at, null);
    assert.equal(row.stored.key_sent_at, null);
  });

  it("holds a new signup when the flag is on but trials are not open", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const created = await signup(env, "not-open@example.com");
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, HELD);
    assert.equal(sent.length, 0);
    const row = await licenseFor(env, "not-open@example.com");
    assert.equal(row.stored.plan_status, "held");
    assert.equal(await env.LICENSES.get(TRIALS_OPEN_KV), null);
  });

  it("does not open trials from the clock alone", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    await env.LICENSES.put(POST_OPEN_AUTOSEND_KV, "on");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const created = await signup(env, "clock-only@example.com");
    assert.deepEqual(created.body, HELD);
    assert.equal(sent.length, 0);
    assert.equal((await licenseFor(env, "clock-only@example.com")).stored.plan_status, "held");
  });

  it("holds before the January 1 America/New_York floor even if the flag and open state are on", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = BEFORE_FLOOR;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    const created = await signup(env, "before-floor@example.com");
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, HELD);
    assert.equal(sent.length, 0);
    const row = await licenseFor(env, "before-floor@example.com");
    assert.equal(row.stored.plan_status, "held");
    assert.equal(row.stored.trial_started_at, null);
  });

  it("sends the key once and starts the trial after the first admin batch", async () => {
    const { env, shared } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    const first = await signup(env, "first-batch@example.com", { ip: "203.0.113.81" });
    assert.deepEqual(first.body, HELD);
    assert.equal(sent.length, 0);

    const batch = await openTrials(env, AFTER_OPEN);
    assert.equal(batch.sent, 1);
    assert.equal(await env.LICENSES.get(TRIALS_OPEN_KV), "on");
    assert.equal(sent.length, 1);

    const second = await signup(env, "after-open@example.com", { ip: "203.0.113.82" });
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, SENT);
    assert.equal(JSON.stringify(second.body).includes("FL-"), false);
    assert.equal(sent.length, 2);
    assert.match(sent[1].body, /FleetlyBots/);
    const row = await licenseFor(env, "after-open@example.com");
    assert.equal(row.stored.plan_status, "trialing");
    assert.equal(row.stored.trial_started_at, AFTER_OPEN);
    assert.equal(row.stored.key_sent_at, AFTER_OPEN);
    assert.equal(Date.parse(row.stored.trial_ends_at) - Date.parse(row.stored.trial_started_at), TRIAL_MS);
    const d1 = (await shared.db.all(
      `SELECT plan_status, trial_started_at FROM licenses WHERE email = ?`,
      ["after-open@example.com"],
    ))[0];
    assert.equal(d1.plan_status, "trialing");
    assert.equal(d1.trial_started_at, AFTER_OPEN);
    const pending = await env.LICENSES.get("trial-signup:after-open@example.com", "json");
    assert.equal(pending.key_held, false);

    const opened = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + row.key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(opened.status, 200);
  });

  it("sends one key when the same inbox signs up twice or concurrently", async () => {
    const sequential = await makeEnv();
    const sequentialMail = mockMail(sequential.env);
    sequential.env.__trialNow = AFTER_OPEN;
    sequential.env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await sequential.env.LICENSES.put("trial-release:hands-free-polling", "on");
    await sequential.env.LICENSES.put(TRIALS_OPEN_KV, "on");
    const first = await signup(sequential.env, "once@example.com", { ip: "203.0.113.83" });
    assert.deepEqual(first.body, SENT);
    const again = await signup(sequential.env, "once@example.com", { ip: "203.0.113.83" });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, HELD);
    assert.equal(sequentialMail.length, 1);
    const keys = [];
    for (const name of sequential.env.LICENSES.store.keys()) {
      if (String(name).startsWith("license:")) keys.push(name);
    }
    assert.equal(keys.length, 1);

    const raced = await makeEnv();
    const racedMail = mockMail(raced.env);
    raced.env.__trialNow = AFTER_OPEN;
    raced.env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await raced.env.LICENSES.put("trial-release:hands-free-polling", "on");
    await raced.env.LICENSES.put(TRIALS_OPEN_KV, "on");
    const pair = await Promise.all([
      signup(raced.env, "race-auto@example.com", { ip: "203.0.113.84" }),
      signup(raced.env, "race-auto@example.com", { ip: "203.0.113.84" }),
      signup(raced.env, "race-auto+again@example.com", { ip: "203.0.113.84" }),
    ]);
    assert.equal(pair.every(row => row.status === 200), true);
    assert.equal(racedMail.length, 1);
    const racedKeys = [];
    for (const name of raced.env.LICENSES.store.keys()) {
      if (String(name).startsWith("license:")) racedKeys.push(name);
    }
    assert.equal(racedKeys.length, 1);
    const stored = await raced.env.LICENSES.get(racedKeys[0], "json");
    assert.equal(stored.plan_status, "trialing");
    assert.equal(pair.some(row => row.body.message === SENT.message), true);
  });

  it("still enforces the signup rate limit when auto-send is on", async () => {
    const { env } = await makeEnv();
    mockMail(env);
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    let last;
    for (let i = 0; i < 5; i++) {
      last = await signup(env, "limit-auto@example.com", { ip: "198.51.100.19" });
      assert.equal(last.status, 200);
    }
    const blocked = await signup(env, "limit-auto@example.com", { ip: "198.51.100.19" });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "rate_limited");
  });

  it("leaves the trial held when email fails, then the admin batch sends it", async () => {
    const { env } = await makeEnv();
    const failed = mockMail(env, 500);
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    const created = await signup(env, "mail-fail@example.com");
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, HELD);
    assert.equal(failed.length, 1);
    const held = await licenseFor(env, "mail-fail@example.com");
    assert.equal(held.stored.plan_status, "held");
    assert.equal(held.stored.trial_started_at, null);
    assert.equal(held.stored.key_sent_at, null);
    const pending = await env.LICENSES.get("license-email-pending:" + held.key, "json");
    assert.equal(pending.email, "mail-fail@example.com");

    const hash = await sha256Hex(held.key);
    const kept = (await env.__testShared.db.all(
      `SELECT sent_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
      [hash],
    ))[0];
    assert.equal(!!kept, true);
    assert.equal(kept.sent_at, null);
    await env.__testShared.db.run(
      `UPDATE trial_key_send_claims SET claimed_at = ? WHERE license_key_hash = ?`,
      [new Date(Date.parse(AFTER_OPEN) - TRIAL_SEND_CLAIM_STALE_MS - 1000).toISOString(), hash],
    );

    const sent = mockMail(env, 200);
    const batch = await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:20:00.000Z"), dryRun: false });
    assert.equal(batch.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(idempotencyOf(failed[0]), idempotencyOf(sent[0]));
    const started = await licenseFor(env, "mail-fail@example.com");
    assert.equal(started.stored.plan_status, "trialing");
    assert.equal(started.stored.key_sent_at, "2027-01-02T17:20:00.000Z");
    assert.equal(await env.LICENSES.get("license-email-pending:" + held.key), null);
  });

  it("records trials open from the admin release setting and reports the flag", async () => {
    const { env } = await makeEnv();
    mockMail(env);
    env.__trialNow = AFTER_OPEN;
    const denied = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/trial-release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hands_free_polling: true, post_open_autosend: true, trials_open: true }),
    }), env);
    assert.equal(denied.status, 401);

    const release = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/trial-release", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ hands_free_polling: true, post_open_autosend: true, trials_open: true }),
    }), env);
    assert.equal(release.status, 200);
    const body = await release.json();
    assert.equal(body.post_open_autosend, true);
    assert.equal(body.trials_open, true);
    assert.equal(body.autosend_allowed, true);

    const created = await signup(env, "admin-open@example.com");
    assert.deepEqual(created.body, SENT);
    assert.equal((await licenseFor(env, "admin-open@example.com")).stored.plan_status, "trialing");
  });

  it("opens trials only after a batch that actually sends at least one key", async () => {
    const dry = await makeEnv();
    mockMail(dry.env);
    await signup(dry.env, "dry-open@example.com");
    await dry.env.LICENSES.put("trial-release:hands-free-polling", "on");
    const dryRun = await sendHeldTrialKeys(dry.env, { now: new Date(AFTER_OPEN), dryRun: true });
    assert.equal(dryRun.sent, 0);
    assert.equal(await dry.env.LICENSES.get(TRIALS_OPEN_KV), null);

    const empty = await makeEnv();
    mockMail(empty.env);
    await empty.env.LICENSES.put("trial-release:hands-free-polling", "on");
    const none = await sendHeldTrialKeys(empty.env, { now: new Date(AFTER_OPEN), dryRun: false });
    assert.equal(none.held, 0);
    assert.equal(none.sent, 0);
    assert.equal(await empty.env.LICENSES.get(TRIALS_OPEN_KV), null);

    const failed = await makeEnv();
    mockMail(failed.env, 500);
    await signup(failed.env, "all-fail@example.com");
    await failed.env.LICENSES.put("trial-release:hands-free-polling", "on");
    const allFailed = await sendHeldTrialKeys(failed.env, { now: new Date(AFTER_OPEN), dryRun: false });
    assert.equal(allFailed.sent, 0);
    assert.equal(allFailed.failed, 1);
    assert.equal(await failed.env.LICENSES.get(TRIALS_OPEN_KV), null);
    assert.equal((await licenseFor(failed.env, "all-fail@example.com")).stored.plan_status, "held");

    const ok = await makeEnv();
    mockMail(ok.env);
    await signup(ok.env, "one-sent@example.com");
    await ok.env.LICENSES.put("trial-release:hands-free-polling", "on");
    const sent = await sendHeldTrialKeys(ok.env, { now: new Date(AFTER_OPEN), dryRun: false });
    assert.equal(sent.sent, 1);
    assert.equal(await ok.env.LICENSES.get(TRIALS_OPEN_KV), "on");
  });

  it("does not auto-send when D1 is unbound or the claim insert fails", async () => {
    const unbound = await makeEnv();
    const unboundMail = mockMail(unbound.env);
    unbound.env.__trialNow = AFTER_OPEN;
    unbound.env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await unbound.env.LICENSES.put("trial-release:hands-free-polling", "on");
    await unbound.env.LICENSES.put(TRIALS_OPEN_KV, "on");
    delete unbound.env.__testShared;
    const held = await signup(unbound.env, "no-d1@example.com");
    assert.equal(held.status, 200);
    assert.deepEqual(held.body, HELD);
    assert.equal(unboundMail.length, 0);
    const unboundRow = await licenseFor(unbound.env, "no-d1@example.com");
    assert.equal(unboundRow.stored.plan_status, "held");
    const pending = await unbound.env.LICENSES.get("license-email-pending:" + unboundRow.key, "json");
    assert.equal(pending.reason, "d1_unavailable");

    const claimFail = await makeEnv();
    const claimMail = mockMail(claimFail.env);
    claimFail.env.__trialNow = AFTER_OPEN;
    claimFail.env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await claimFail.env.LICENSES.put("trial-release:hands-free-polling", "on");
    await claimFail.env.LICENSES.put(TRIALS_OPEN_KV, "on");
    claimFail.shared.claimTrialKeySend = async () => { throw new Error("d1_claim_failed"); };
    const failed = await signup(claimFail.env, "claim-fail@example.com");
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.body, HELD);
    assert.equal(claimMail.length, 0);
    assert.equal((await licenseFor(claimFail.env, "claim-fail@example.com")).stored.plan_status, "held");
  });

  it("refuses an admin batch send when D1 is unbound", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    await signup(env, "batch-no-d1@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    delete env.__testShared;
    const batch = await sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false });
    assert.equal(batch.blocked, true);
    assert.equal(batch.reason, "d1_unavailable");
    assert.equal(batch.sent, 0);
    assert.equal(sent.length, 0);
    assert.equal(await env.LICENSES.get(TRIALS_OPEN_KV), null);
    assert.equal((await licenseFor(env, "batch-no-d1@example.com")).stored.plan_status, "held");
  });

  it("audits an explicit admin trials_open change", async () => {
    const { env, shared } = await makeEnv();
    env.__trialNow = AFTER_OPEN;
    const logs = [];
    const orig = console.log;
    console.log = (line) => logs.push(String(line));
    try {
      const release = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/trial-release", {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
        body: JSON.stringify({ hands_free_polling: true, trials_open: true }),
      }), env);
      assert.equal(release.status, 200);
    } finally {
      console.log = orig;
    }
    assert.equal(logs.some(line => line.includes("\"event\":\"trials_open_admin_set\"")), true);
    assert.equal(logs.some(line => line.includes("\"old\":\"off\"") && line.includes("\"new\":\"on\"")), true);
    assert.equal(logs.some(line => line.includes(ADMIN_KEY)), false);
    const audit = await shared.db.all(
      `SELECT operator_name, action, target_ref, result, created_at
       FROM admin_audit WHERE action = 'legacy.trial-release.trials-open'`,
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].operator_name, "qa");
    assert.equal(audit[0].target_ref, "off->on");
    assert.equal(audit[0].result, "ok");
    assert.equal(typeof audit[0].created_at, "string");
    assert.equal(JSON.stringify(audit).includes(ADMIN_KEY), false);
  });

  it("does not send a second key after a successful send whose KV record failed", async () => {
    const { env, shared } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    await signup(env, "record-fail@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const row = await licenseFor(env, "record-fail@example.com");
    const origPut = env.LICENSES.put.bind(env.LICENSES);
    env.LICENSES.put = async (key, value) => {
      if (String(key) === "license:" + row.key && String(value).includes("\"plan_status\":\"trialing\"")) {
        throw new Error("kv_record_failed");
      }
      return origPut(key, value);
    };
    const first = await sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false });
    env.LICENSES.put = origPut;
    assert.equal(first.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal((await licenseFor(env, "record-fail@example.com")).stored.plan_status, "held");
    const hash = await sha256Hex(row.key);
    const claim = (await shared.db.all(
      `SELECT sent_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
      [hash],
    ))[0];
    assert.equal(typeof claim.sent_at, "string");
    await shared.db.run(
      `UPDATE trial_key_send_claims SET claimed_at = ? WHERE license_key_hash = ?`,
      [new Date(Date.parse(AFTER_OPEN) - TRIAL_SEND_CLAIM_STALE_MS - 1000).toISOString(), hash],
    );

    const retry = await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:20:00.000Z"), dryRun: false });
    assert.equal(retry.sent, 0);
    assert.equal(sent.length, 1);
    const repaired = await licenseFor(env, "record-fail@example.com");
    assert.equal(repaired.stored.key_sent_at != null, true);
  });

  it("sends a stable Resend Idempotency-Key and reuses it after a network error", async () => {
    const { env, shared } = await makeEnv();
    const logs = [];
    const orig = console.log;
    console.log = (line) => logs.push(String(line));
    try {
      const first = mockMail(env, "network");
      env.__trialNow = AFTER_OPEN;
      env.TRIAL_POST_OPEN_AUTOSEND = "on";
      await env.LICENSES.put("trial-release:hands-free-polling", "on");
      await env.LICENSES.put(TRIALS_OPEN_KV, "on");
      const created = await signup(env, "idem-net@example.com", { ip: "203.0.113.91" });
      assert.deepEqual(created.body, HELD);
      assert.equal(first.length, 1);
      const firstKey = idempotencyOf(first[0]);
      assert.match(firstKey, /^trial-key-[A-Za-z0-9_-]+-v[0-9]+-s[0-9]+$/);
      const row = await licenseFor(env, "idem-net@example.com");
      assert.equal(firstKey.includes(row.key), false);
      assert.equal(first[0].body.includes(row.key), true);
      const hash = await sha256Hex(row.key);
      const claim = (await shared.db.all(
        `SELECT sent_at, claimed_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
        [hash],
      ))[0];
      assert.equal(!!claim, true);
      assert.equal(claim.sent_at, null);

      const blocked = mockMail(env, 200);
      const early = await sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false });
      assert.equal(early.sent, 0);
      assert.equal(blocked.length, 0);

      await shared.db.run(
        `UPDATE trial_key_send_claims SET claimed_at = ? WHERE license_key_hash = ?`,
        [new Date(Date.parse(AFTER_OPEN) - TRIAL_SEND_CLAIM_STALE_MS - 1000).toISOString(), hash],
      );
      const retryMail = mockMail(env, 200);
      const retry = await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:20:00.000Z"), dryRun: false });
      assert.equal(retry.sent, 1);
      assert.equal(retryMail.length, 1);
      assert.equal(idempotencyOf(retryMail[0]), firstKey);
      assert.equal((await licenseFor(env, "idem-net@example.com")).stored.plan_status, "trialing");
      assert.equal(logs.some(line => line.includes(row.key)), false);
      assert.equal(logs.some(line => line.includes(firstKey) && line.includes(row.key)), false);
    } finally {
      console.log = orig;
    }
  });

  it("releases the send claim after a clear Resend 4xx rejection", async () => {
    const { env, shared } = await makeEnv();
    mockMail(env, 422);
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    const created = await signup(env, "idem-4xx@example.com");
    assert.deepEqual(created.body, HELD);
    const row = await licenseFor(env, "idem-4xx@example.com");
    const hash = await sha256Hex(row.key);
    const claim = (await shared.db.all(
      `SELECT lock_held, trial_started_at, series FROM trial_key_send_claims WHERE license_key_hash = ?`,
      [hash],
    ))[0];
    assert.equal(!!claim, true);
    assert.equal(Number(claim.lock_held), 0);
    assert.equal(typeof claim.trial_started_at, "string");
    assert.equal(Number(claim.series), 1);
    assert.equal(row.stored.plan_status, "held");
  });

  it("uses a different Idempotency-Key for a different license", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    await signup(env, "idem-a@example.com", { ip: "203.0.113.92" });
    await signup(env, "idem-b@example.com", { ip: "203.0.113.93" });
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const batch = await sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false });
    assert.equal(batch.sent, 2);
    assert.equal(sent.length, 2);
    const keys = sent.map(idempotencyOf);
    assert.equal(keys.every(key => /^trial-key-/.test(key)), true);
    assert.notEqual(keys[0], keys[1]);
    const licenseA = await licenseFor(env, "idem-a@example.com");
    const licenseB = await licenseFor(env, "idem-b@example.com");
    assert.equal(keys.some(key => key.includes(licenseA.key) || key.includes(licenseB.key)), false);
  });

  it("retries across UTC midnight with the same payload and Idempotency-Key", async () => {
    const { env, shared } = await makeEnv();
    const first = mockMail(env, "network");
    const firstAt = "2027-01-02T23:50:00.000Z";
    env.__trialNow = firstAt;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    const created = await signup(env, "midnight@example.com");
    assert.deepEqual(created.body, HELD);
    assert.equal(first.length, 1);
    const row = await licenseFor(env, "midnight@example.com");
    const hash = await sha256Hex(row.key);
    const claim = (await shared.db.all(
      `SELECT trial_started_at, trial_ends_at, sent_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
      [hash],
    ))[0];
    assert.equal(claim.trial_started_at, firstAt);
    assert.equal(claim.sent_at, null);
    assert.equal(claim.trial_ends_at, "2027-02-01T23:50:00.000Z");
    assert.equal(/2027-02-01/.test(first[0].body), false);
    await shared.db.run(
      `UPDATE trial_key_send_claims SET claimed_at = ? WHERE license_key_hash = ?`,
      [new Date(Date.parse(firstAt) - TRIAL_SEND_CLAIM_STALE_MS - 1000).toISOString(), hash],
    );

    const retryMail = mockMail(env, 200);
    env.__trialNow = "2027-01-03T00:10:00.000Z";
    const retry = await sendHeldTrialKeys(env, { now: new Date("2027-01-03T00:10:00.000Z"), dryRun: false });
    assert.equal(retry.sent, 1);
    assert.equal(retryMail.length, 1);
    assert.equal(idempotencyOf(retryMail[0]), idempotencyOf(first[0]));
    assert.equal(retryMail[0].body, first[0].body);
    const started = await licenseFor(env, "midnight@example.com");
    assert.equal(started.stored.trial_started_at, "2027-01-03T00:10:00.000Z");
    assert.equal(started.stored.key_sent_at, "2027-01-03T00:10:00.000Z");
    assert.equal(Date.parse(started.stored.trial_ends_at) - Date.parse(started.stored.trial_started_at), TRIAL_MS);
  });

  it("keeps the send claim after a Resend 409", async () => {
    const { env, shared } = await makeEnv();
    const logs = [];
    const orig = console.log;
    console.log = (line) => logs.push(String(line));
    try {
      mockMail(env, 409);
      env.__trialNow = AFTER_OPEN;
      env.TRIAL_POST_OPEN_AUTOSEND = "on";
      await env.LICENSES.put("trial-release:hands-free-polling", "on");
      await env.LICENSES.put(TRIALS_OPEN_KV, "on");
      const created = await signup(env, "conflict@example.com");
      assert.deepEqual(created.body, HELD);
      const row = await licenseFor(env, "conflict@example.com");
      assert.equal(row.stored.plan_status, "held");
      assert.equal(row.stored.key_sent_at, null);
      const hash = await sha256Hex(row.key);
      const claim = (await shared.db.all(
        `SELECT sent_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
        [hash],
      ))[0];
      assert.equal(!!claim, true);
      assert.equal(claim.sent_at, null);
      assert.equal(logs.some(line => line.includes("trial_send_idempotency_conflict")), true);
      assert.equal(logs.some(line => line.includes(row.key)), false);
    } finally {
      console.log = orig;
    }
  });

  it("keeps the send claim when a concurrent Resend request returns 409", async () => {
    const { env, shared } = await makeEnv();
    const calls = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      calls.push({
        body: init && init.body ? String(init.body) : "",
        headers: init && init.headers ? init.headers : {},
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      return new Response("{}", { status: 409 });
    };
    env.__trialNow = AFTER_OPEN;
    await signup(env, "concurrent-409@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const pair = await Promise.all([
      sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false }),
      sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false }),
    ]);
    assert.equal(pair.every(result => result.sent === 0), true);
    assert.equal(calls.length >= 1, true);
    const row = await licenseFor(env, "concurrent-409@example.com");
    assert.equal(row.stored.plan_status, "held");
    assert.equal(row.stored.key_sent_at, null);
    const hash = await sha256Hex(row.key);
    const claim = (await shared.db.all(
      `SELECT sent_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
      [hash],
    ))[0];
    assert.equal(!!claim, true);
    assert.equal(claim.sent_at, null);
  });

  it("starts a new send series after 48 hours with a fresh 30-day trial", async () => {
    const { env, shared } = await makeEnv();
    const first = mockMail(env, "network");
    const firstAt = "2027-01-02T17:00:00.000Z";
    env.__trialNow = firstAt;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    await signup(env, "late-retry@example.com");
    assert.equal(first.length, 1);
    const row = await licenseFor(env, "late-retry@example.com");
    const hash = await sha256Hex(row.key);
    await shared.db.run(
      `UPDATE trial_key_send_claims SET claimed_at = ?, lock_held = 0 WHERE license_key_hash = ?`,
      [firstAt, hash],
    );

    const later = "2027-01-04T17:00:00.000Z";
    const retryMail = mockMail(env, 200);
    const retry = await sendHeldTrialKeys(env, { now: new Date(later), dryRun: false });
    assert.equal(retry.sent, 1);
    assert.equal(retryMail.length, 1);
    assert.notEqual(idempotencyOf(retryMail[0]), idempotencyOf(first[0]));
    assert.match(idempotencyOf(retryMail[0]), /-s2$/);
    assert.equal(retryMail[0].body, first[0].body);
    assert.equal(/2027-02-03/.test(retryMail[0].body), false);
    const started = await licenseFor(env, "late-retry@example.com");
    assert.equal(started.stored.trial_started_at, later);
    assert.equal(started.stored.key_sent_at, later);
    assert.equal(Date.parse(started.stored.trial_ends_at) - Date.parse(started.stored.trial_started_at), TRIAL_MS);
    const claim = (await shared.db.all(
      `SELECT series, first_attempt_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
      [hash],
    ))[0];
    assert.equal(Number(claim.series), 2);
    assert.equal(claim.first_attempt_at, later);
  });

  it("reuses the same payload and Idempotency-Key on a retry within 23 hours", async () => {
    const { env, shared } = await makeEnv();
    const first = mockMail(env, "network");
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    await signup(env, "within-window@example.com");
    const row = await licenseFor(env, "within-window@example.com");
    const hash = await sha256Hex(row.key);
    await shared.db.run(
      `UPDATE trial_key_send_claims SET claimed_at = ? WHERE license_key_hash = ?`,
      [new Date(Date.parse(AFTER_OPEN) - TRIAL_SEND_CLAIM_STALE_MS - 1000).toISOString(), hash],
    );
    const retryAt = "2027-01-03T15:00:00.000Z";
    const retryMail = mockMail(env, 200);
    const retry = await sendHeldTrialKeys(env, { now: new Date(retryAt), dryRun: false });
    assert.equal(retry.sent, 1);
    assert.equal(idempotencyOf(retryMail[0]), idempotencyOf(first[0]));
    assert.equal(retryMail[0].body, first[0].body);
    const started = await licenseFor(env, "within-window@example.com");
    assert.equal(started.stored.key_sent_at, retryAt);
    assert.equal(started.stored.trial_started_at, retryAt);
  });

  it("keeps the frozen series after an ambiguous send and a later 429", async () => {
    const { env, shared } = await makeEnv();
    const first = mockMail(env, "network");
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    await signup(env, "ambig-429@example.com");
    const row = await licenseFor(env, "ambig-429@example.com");
    const hash = await sha256Hex(row.key);
    await shared.db.run(
      `UPDATE trial_key_send_claims SET claimed_at = ? WHERE license_key_hash = ?`,
      [new Date(Date.parse(AFTER_OPEN) - TRIAL_SEND_CLAIM_STALE_MS - 1000).toISOString(), hash],
    );

    const limited = mockMail(env, 429);
    const limitedSend = await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:20:00.000Z"), dryRun: false });
    assert.equal(limitedSend.sent, 0);
    assert.equal(limited.length, 1);
    assert.equal(idempotencyOf(limited[0]), idempotencyOf(first[0]));
    assert.equal(limited[0].body, first[0].body);
    const after429 = (await shared.db.all(
      `SELECT lock_held, series, trial_started_at, sent_at FROM trial_key_send_claims WHERE license_key_hash = ?`,
      [hash],
    ))[0];
    assert.equal(Number(after429.lock_held), 0);
    assert.equal(Number(after429.series), 1);
    assert.equal(after429.trial_started_at, AFTER_OPEN);
    assert.equal(after429.sent_at, null);

    const retryMail = mockMail(env, 200);
    const retry = await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:25:00.000Z"), dryRun: false });
    assert.equal(retry.sent, 1);
    assert.equal(idempotencyOf(retryMail[0]), idempotencyOf(first[0]));
    assert.equal(retryMail[0].body, first[0].body);
    const started = await licenseFor(env, "ambig-429@example.com");
    assert.equal(started.stored.key_sent_at, "2027-01-02T17:25:00.000Z");
  });
});
