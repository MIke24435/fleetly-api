import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, { runTrialMaintenance, sendHeldTrialKeys } from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { TRIAL_MS } from "../v1/plans.js";
import {
  newYorkCalendarDate,
  trialKeySendDateReached,
  trialKeySendGate,
} from "../v1/trial-hold.js";

const PUBLIC = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We'll email your license key when trials open. The 30 days start when the key is sent.",
};

async function signup(env, email, extra) {
  const headers = Object.assign({
    "content-type": extra && extra.contentType || "application/json",
    "cf-connecting-ip": extra && extra.ip || "203.0.113.50",
  }, extra && extra.headers || {});
  const body = extra && extra.rawBody != null
    ? extra.rawBody
    : JSON.stringify(Object.assign({ email, name: extra && extra.name || "Held User" }, extra && extra.body || {}));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
    method: "POST",
    headers,
    body,
  }), env);
  return { status: res.status, body: await res.json(), headers: res.headers };
}

function mockMail(env) {
  const sent = [];
  env.RESEND_API_KEY = "re_test";
  env.fetch = async (url, init) => {
    sent.push({ url: String(url), body: init && init.body ? String(init.body) : "" });
    return new Response("{}", { status: 200 });
  };
  return sent;
}

describe("held trial keys", () => {
  it("stores the signup request and sends no key", async () => {
    const { env, shared } = await makeEnv();
    const sent = mockMail(env);
    const created = await signup(env, "Hold.Me@Example.com", { name: "Ada Hold" });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    assert.equal(JSON.stringify(created.body).includes("FL-"), false);
    assert.equal(sent.length, 0);
    const key = await env.LICENSES.get("license-email:hold.me@example.com");
    assert.match(key, /^FL-/);
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.email, "hold.me@example.com");
    assert.equal(stored.name, "Ada Hold");
    assert.equal(stored.plan_status, "held");
    const pending = await env.LICENSES.get("trial-signup:hold.me@example.com", "json");
    assert.equal(pending.email, "hold.me@example.com");
    assert.equal(pending.name, "Ada Hold");
    assert.equal(pending.key_held, true);
    const row = (await shared.db.all(`SELECT email, plan_status FROM licenses`))[0];
    assert.equal(row.email, "hold.me@example.com");
    assert.equal(row.plan_status, "held");
  });

  it("does not start the 30-day clock at signup", async () => {
    const { env, shared } = await makeEnv();
    const before = Date.now();
    await signup(env, "clock@example.com");
    const key = await env.LICENSES.get("license-email:clock@example.com");
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "held");
    assert.equal(stored.trial_started_at, null);
    assert.equal(stored.trial_ends_at, null);
    assert.equal(stored.key_sent_at, null);
    assert.ok(Date.parse(stored.signed_up_at) >= before - 1000);
    const row = (await shared.db.all(
      `SELECT plan_status, trial_started_at, trial_ends_at FROM licenses`,
    ))[0];
    assert.equal(row.plan_status, "held");
    assert.equal(row.trial_started_at, null);
    assert.equal(row.trial_ends_at, null);
    const blocked = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(blocked.status === 401 || blocked.status === 403, true);
    const header = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-fleetly-key": key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(header.status === 401 || header.status === 403, true);
    const exported = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/export", {
      headers: { authorization: "Bearer " + key },
    }), env);
    assert.equal(exported.status === 401 || exported.status === 403, true);
    const open = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/open-tasks", {
      headers: { authorization: "Bearer " + key },
    }), env);
    assert.equal(open.status === 401 || open.status === 403, true);
  });

  it("blocks sending before January 1, 2027 America/New_York", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    await signup(env, "date-gate@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    assert.equal(trialKeySendDateReached(new Date("2026-12-31T23:00:00.000Z")), false);
    assert.equal(newYorkCalendarDate(new Date("2027-01-01T04:59:59.000Z")), "2026-12-31");
    assert.equal(trialKeySendDateReached(new Date("2027-01-01T05:00:00.000Z")), true);

    const beforeEt = await sendHeldTrialKeys(env, {
      now: new Date("2027-01-01T04:59:59.000Z"),
      dryRun: false,
    });
    assert.equal(beforeEt.blocked, true);
    assert.equal(beforeEt.reason, "before_send_date");
    assert.equal(beforeEt.sent, 0);
    assert.equal(sent.length, 0);

    const admin = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/send-trial-keys", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ dry_run: false }),
    }), env);
    assert.equal(admin.status, 409);
    const adminBody = await admin.json();
    assert.equal(adminBody.reason, "before_send_date");
    assert.equal(sent.length, 0);
    const key = await env.LICENSES.get("license-email:date-gate@example.com");
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "held");
    assert.equal(stored.trial_started_at, null);
  });

  it("blocks sending while the hands-free release condition is off", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    await signup(env, "hands-free@example.com");
    const gate = await trialKeySendGate(env, new Date("2027-01-02T17:00:00.000Z"));
    assert.equal(gate.ok, false);
    assert.equal(gate.reason, "hands_free_polling_held");
    assert.equal(gate.date_reached, true);
    assert.equal(gate.hands_free_polling, false);

    const held = await sendHeldTrialKeys(env, {
      now: new Date("2027-01-02T17:00:00.000Z"),
      dryRun: false,
    });
    assert.equal(held.blocked, true);
    assert.equal(held.reason, "hands_free_polling_held");
    assert.equal(held.sent, 0);
    assert.equal(sent.length, 0);
    const key = await env.LICENSES.get("license-email:hands-free@example.com");
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "held");
    assert.equal(stored.trial_started_at, null);

    const release = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/trial-release", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    assert.equal(release.status, 200);
    const releaseBody = await release.json();
    assert.equal(releaseBody.hands_free_polling, false);
    assert.equal(releaseBody.send_allowed, false);
  });

  it("starts the 30-day clock when the key is sent", async () => {
    const { env, shared } = await makeEnv();
    const sent = mockMail(env);
    await signup(env, "send-clock@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const sendAt = new Date("2027-01-02T17:00:00.000Z");
    const dry = await sendHeldTrialKeys(env, { now: sendAt, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dry_run, true);
    assert.equal(dry.held, 1);
    assert.equal(dry.sent, 0);
    assert.equal(sent.length, 0);

    const result = await sendHeldTrialKeys(env, { now: sendAt, dryRun: false });
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /FleetlyBots/);
    assert.match(sent[0].body, /Your 30-day free Premium trial starts when this key is sent/);
    assert.equal(/Your Fleetly Premium trial has started/.test(sent[0].body), false);
    assert.equal(/Authorization: Bearer/.test(sent[0].body), false);
    const payload = JSON.parse(sent[0].body);
    assert.equal(payload.from, "FleetlyBots <hello@fleetlybots.com>");
    assert.equal(payload.subject, "Your FleetlyBots 30-day free Premium trial key");
    assert.equal(typeof payload.text, "string");
    assert.equal(payload.text.length > 0, true);
    assert.equal(Object.prototype.hasOwnProperty.call(payload, "reply_to"), false);

    const key = await env.LICENSES.get("license-email:send-clock@example.com");
    assert.match(sent[0].body, new RegExp(key));
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "trialing");
    assert.equal(stored.trial_started_at, sendAt.toISOString());
    assert.equal(stored.key_sent_at, sendAt.toISOString());
    assert.equal(Date.parse(stored.trial_ends_at) - Date.parse(stored.trial_started_at), TRIAL_MS);
    const row = (await shared.db.all(
      `SELECT plan_status, trial_started_at, trial_ends_at FROM licenses`,
    ))[0];
    assert.equal(row.plan_status, "trialing");
    assert.equal(row.trial_started_at, sendAt.toISOString());
    assert.equal(row.trial_ends_at, stored.trial_ends_at);

    const opened = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(opened.status, 200);

    const again = await sendHeldTrialKeys(env, { now: new Date("2027-01-03T17:00:00.000Z"), dryRun: false });
    assert.equal(again.sent, 0);
    const after = await env.LICENSES.get("license:" + key, "json");
    assert.equal(after.trial_started_at, sendAt.toISOString());
    assert.equal(after.trial_ends_at, stored.trial_ends_at);
  });

  it("refuses a key when D1 says trialing and KV still says held", async () => {
    const { env, shared } = await makeEnv();
    mockMail(env);
    await signup(env, "d1-ahead@example.com");
    const key = await env.LICENSES.get("license-email:d1-ahead@example.com");
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "held");
    await shared.db.run(
      `UPDATE licenses SET plan_status = 'trialing', plan_tier = 'premium', trial_started_at = ?, trial_ends_at = ?`,
      ["2027-01-02T17:00:00.000Z", "2027-02-01T17:00:00.000Z"],
    );
    assert.equal((await shared.db.all(`SELECT plan_status FROM licenses`))[0].plan_status, "trialing");
    const blocked = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(blocked.status, 401);
    assert.equal((await env.LICENSES.get("license:" + key, "json")).plan_status, "held");
  });

  it("repairs a sent trial key when D1 stays held after the KV clock starts", async () => {
    const { env, shared } = await makeEnv();
    mockMail(env);
    await signup(env, "repair-hold@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const sendAt = new Date("2027-01-02T17:00:00.000Z");
    const result = await sendHeldTrialKeys(env, { now: sendAt, dryRun: false });
    assert.equal(result.sent, 1);
    const key = await env.LICENSES.get("license-email:repair-hold@example.com");
    await shared.db.run(`UPDATE licenses SET plan_status = 'held', plan_tier = 'premium'`);
    const opened = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(opened.status, 200);
    const row = (await shared.db.all(`SELECT plan_status, plan_tier FROM licenses`))[0];
    assert.equal(row.plan_status, "trialing");
    assert.equal(row.plan_tier, "premium");
  });

  it("stores the intended Premium tier on a held signup", async () => {
    const { env, shared } = await makeEnv();
    await signup(env, "held-tier@example.com");
    const row = (await shared.db.all(`SELECT plan_tier, plan_status FROM licenses`))[0];
    assert.equal(row.plan_status, "held");
    assert.equal(row.plan_tier, "premium");
    const key = await env.LICENSES.get("license-email:held-tier@example.com");
    const blocked = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(blocked.status === 401 || blocked.status === 403, true);
  });

  it("keeps a sent key usable when the D1 billing sync fails", async () => {
    const { env, shared } = await makeEnv();
    mockMail(env);
    await signup(env, "sync-fail@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const orig = shared.syncBilling.bind(shared);
    shared.syncBilling = async () => { throw new Error("d1_down"); };
    const result = await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:00:00.000Z"), dryRun: false });
    shared.syncBilling = orig;
    assert.equal(result.sent, 1);
    const key = await env.LICENSES.get("license-email:sync-fail@example.com");
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "trialing");
    assert.equal((await shared.db.all(`SELECT plan_status FROM licenses`))[0].plan_status, "held");

    const opened = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(opened.status, 200);
    assert.equal((await shared.db.all(`SELECT plan_status FROM licenses`))[0].plan_status, "trialing");
  });

  it("repairs a lagged D1 held row during nightly trial maintenance", async () => {
    const { env, shared } = await makeEnv();
    mockMail(env);
    await signup(env, "nightly-repair@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const sendAt = new Date("2027-01-02T17:00:00.000Z");
    await sendHeldTrialKeys(env, { now: sendAt, dryRun: false });
    const key = await env.LICENSES.get("license-email:nightly-repair@example.com");
    await shared.db.run(`UPDATE licenses SET plan_status = 'held', trial_started_at = NULL, trial_ends_at = NULL`);
    await runTrialMaintenance(env, new Date("2027-01-03T17:00:00.000Z"));
    const row = (await shared.db.all(`SELECT plan_status, trial_started_at FROM licenses`))[0];
    assert.equal(row.plan_status, "trialing");
    assert.equal(row.trial_started_at, sendAt.toISOString());
    const opened = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(opened.status, 200);
  });

  it("accepts a form post and answers the browser preflight", async () => {
    const { env } = await makeEnv();
    const preflight = await worker.fetch(new Request("https://api.fleetlybots.com/api/signup", {
      method: "OPTIONS",
      headers: {
        Origin: "https://fleetlybots.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    }), env);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(preflight.headers.get("Access-Control-Allow-Methods") || "", /POST/);
    assert.match(preflight.headers.get("Access-Control-Allow-Headers") || "", /content-type/i);

    const form = await signup(env, "form@example.com", {
      contentType: "application/x-www-form-urlencoded",
      rawBody: "email=form%40example.com&name=Form+User",
    });
    assert.equal(form.status, 200);
    assert.deepEqual(form.body, PUBLIC);
    const stored = await env.LICENSES.get("trial-signup:form@example.com", "json");
    assert.equal(stored.name, "Form User");
  });
});
