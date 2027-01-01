import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, { sendHeldTrialKeys } from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { guardedOutboundFetch, isProductionEnv } from "../env-guard.js";
import { postWebhook } from "../v1/notify.js";
import { sqlOf } from "../v1/harness.js";
import {
  POST_OPEN_AUTOSEND_KV,
  TRIALS_OPEN_KV,
} from "../v1/trial-hold.js";

const AFTER_OPEN = "2027-01-02T17:00:00.000Z";

function previewEnv(env) {
  env.FLEETLY_ENV = "preview";
  return env;
}

function mockMail(env) {
  const sent = [];
  env.RESEND_API_KEY = "re_test";
  env.fetch = async (url, init) => {
    sent.push({
      url: String(url),
      body: init && init.body ? String(init.body) : "",
    });
    return new Response("{}", { status: 200 });
  };
  return sent;
}

function kvSnapshot(env) {
  return [...env.LICENSES.store.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

async function signup(env, email) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.90",
    },
    body: JSON.stringify({ email, name: "Guard User" }),
  }), env);
  return { status: res.status, body: await res.json() };
}

describe("production env guard", () => {
  it("treats only FLEETLY_ENV=production as production", () => {
    assert.equal(isProductionEnv({ FLEETLY_ENV: "production" }), true);
    assert.equal(isProductionEnv({ FLEETLY_ENV: "preview" }), false);
    assert.equal(isProductionEnv({ FLEETLY_ENV: "staging" }), false);
    assert.equal(isProductionEnv({ FLEETLY_ENV: "Production" }), false);
    assert.equal(isProductionEnv({}), false);
    assert.equal(isProductionEnv(null), false);
  });

  it("returns 503 from signup in preview before reading the body or writing KV", async () => {
    const { env } = await makeEnv();
    previewEnv(env);
    const sent = mockMail(env);
    const before = kvSnapshot(env);
    let bodyRead = false;
    const request = new Request("https://mcp.fleetlybots.com/api/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "preview-signup@example.com" }),
    });
    const originalJson = request.json.bind(request);
    request.json = async () => {
      bodyRead = true;
      return originalJson();
    };
    const res = await worker.fetch(request, env);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: "preview_disabled" });
    assert.equal(bodyRead, false);
    assert.deepEqual(kvSnapshot(env), before);
    assert.equal(await env.LICENSES.get("license-email:preview-signup@example.com"), null);
    assert.equal(sent.length, 0);
  });

  it("does not send email from post-open autosend or admin send-trial-keys in preview", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const held = await signup(env, "held-preview@example.com");
    assert.equal(held.status, 200);
    const key = await env.LICENSES.get("license-email:held-preview@example.com");
    assert.ok(key);
    await env.LICENSES.put(POST_OPEN_AUTOSEND_KV, "on");
    await env.LICENSES.put(TRIALS_OPEN_KV, "on");
    sent.length = 0;

    previewEnv(env);
    const before = kvSnapshot(env);
    const autosend = await signup(env, "autosend-preview@example.com");
    assert.equal(autosend.status, 503);
    assert.deepEqual(autosend.body, { ok: false, error: "preview_disabled" });
    assert.equal(sent.length, 0);
    assert.deepEqual(kvSnapshot(env), before);

    const admin = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/send-trial-keys", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ dry_run: false }),
    }), env);
    assert.equal(admin.status, 503);
    assert.deepEqual(await admin.json(), { ok: false, error: "preview_disabled" });
    assert.equal(sent.length, 0);
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "held");
    assert.equal(stored.key_sent_at, null);

    const release = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/trial-release", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ hands_free_polling: true, post_open_autosend: true, trials_open: true }),
    }), env);
    assert.equal(release.status, 503);
    assert.deepEqual(await release.json(), { ok: false, error: "preview_disabled" });
  });

  it("no-ops crons outside production", async () => {
    const { env } = await makeEnv();
    const created = await signup(env, "cron-preview@example.com");
    assert.equal(created.status, 200);
    const key = await env.LICENSES.get("license-email:cron-preview@example.com");
    const record = await env.LICENSES.get("license:" + key, "json");
    record.plan_status = "trialing";
    record.trial_started_at = new Date(Date.now() - 31 * 86400000).toISOString();
    record.trial_ends_at = new Date(Date.now() - 86400000).toISOString();
    await env.LICENSES.put("license:" + key, JSON.stringify(record));

    previewEnv(env);
    const pending = [];
    await worker.scheduled({ cron: "0 3 * * *" }, env, {
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.all(pending);
    assert.equal(pending.length, 0);
    const after = await env.LICENSES.get("license:" + key, "json");
    assert.equal(after.plan_status, "trialing");
  });

  it("suppresses outbound email in preview and logs without an address", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    await signup(env, "mail-preview@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    previewEnv(env);
    const logs = [];
    const orig = console.log;
    console.log = (...args) => { logs.push(args.map(String).join(" ")); };
    try {
      const result = await sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false });
      assert.equal(result.sent, 0);
    } finally {
      console.log = orig;
    }
    assert.equal(sent.length, 0);
    assert.equal(logs.includes("preview: email suppressed"), true);
    assert.equal(logs.some(line => line.includes("mail-preview@example.com")), false);
  });

  it("sends preview email only to FLEETLY_EMAIL_SINK when that sink is set", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    await signup(env, "sink-preview@example.com");
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    previewEnv(env);
    env.FLEETLY_EMAIL_SINK = "sink@example.test";
    const result = await sendHeldTrialKeys(env, { now: new Date(AFTER_OPEN), dryRun: false });
    assert.equal(result.sent, 1);
    assert.equal(sent.length, 1);
    const payload = JSON.parse(sent[0].body);
    assert.deepEqual(payload.to, ["sink@example.test"]);
    assert.equal(JSON.stringify(payload).includes("sink-preview@example.com"), false);
  });

  it("keeps production signup, admin send, and cron behavior", async () => {
    const { env } = await makeEnv();
    assert.equal(env.FLEETLY_ENV, "production");
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    const created = await signup(env, "prod-guard@example.com");
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    const key = await env.LICENSES.get("license-email:prod-guard@example.com");
    assert.ok(key);

    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const admin = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/send-trial-keys", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ dry_run: false }),
    }), env);
    assert.equal(admin.status, 200);
    const adminBody = await admin.json();
    assert.equal(adminBody.sent, 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(JSON.parse(sent[0].body).to, ["prod-guard@example.com"]);

    const record = await env.LICENSES.get("license:" + key, "json");
    record.trial_started_at = new Date(Date.now() - 31 * 86400000).toISOString();
    record.trial_ends_at = new Date(Date.now() - 86400000).toISOString();
    await env.LICENSES.put("license:" + key, JSON.stringify(record));
    const pending = [];
    await worker.scheduled({ cron: "0 3 * * *" }, env, {
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.all(pending);
    const after = await env.LICENSES.get("license:" + key, "json");
    assert.equal(after.plan_status, "free");
  });

  it("no-ops license silo alarms outside production", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-ALARM-AAAA";
    await env.LICENSES.put("license:" + key, JSON.stringify({
      email: "alarm@example.com",
      name: "Alarm",
      status: "active",
      plan: "membership",
      purchased: "2026-10-08",
      created: "2026-10-08T00:00:00.000Z",
    }));
    const registered = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key }),
    }), env);
    const created = await registered.json();
    assert.equal(registered.status, 200);
    const queued = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tasks", arguments: { action: "queue", request: "stay put", assigned_ai: "Claude" } },
      }),
    }), env);
    assert.equal(queued.status, 200);
    const sql = sqlOf(silos, created.license_id);
    const beforeTasks = JSON.stringify(sql.all("SELECT * FROM tasks"));
    const beforeNotify = JSON.stringify(sql.all("SELECT * FROM notify_log"));
    const calls = [];
    env.fetch = async (url) => {
      calls.push(String(url));
      return new Response("{}", { status: 200 });
    };
    previewEnv(env);
    await silos.get(created.license_id).silo.alarm();
    assert.equal(JSON.stringify(sql.all("SELECT * FROM tasks")), beforeTasks);
    assert.equal(JSON.stringify(sql.all("SELECT * FROM notify_log")), beforeNotify);
    assert.equal(calls.length, 0);
  });

  it("returns 503 from preview admin rotate, revoke, and create-key with no KV or D1 change", async () => {
    const { env, shared } = await makeEnv();
    const created = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/create-key", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ email: "rotate-preview@example.com", plan: "template" }),
    }), env);
    assert.equal(created.status, 200);
    const createdBody = await created.json();
    const key = createdBody.key;
    assert.ok(key);
    previewEnv(env);
    const beforeKv = kvSnapshot(env);
    const beforeLicenses = JSON.stringify(await shared.db.all("SELECT * FROM licenses"));
    const beforeKeys = JSON.stringify(await shared.db.all("SELECT * FROM api_keys"));
    for (const path of ["/api/admin/rotate-key", "/api/admin/revoke", "/api/admin/create-key"]) {
      const res = await worker.fetch(new Request("https://api.fleetlybots.com" + path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
        body: JSON.stringify({ key, email: "new-preview@example.com", plan: "template" }),
      }), env);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { ok: false, error: "preview_disabled" });
    }
    assert.deepEqual(kvSnapshot(env), beforeKv);
    assert.equal(JSON.stringify(await shared.db.all("SELECT * FROM licenses")), beforeLicenses);
    assert.equal(JSON.stringify(await shared.db.all("SELECT * FROM api_keys")), beforeKeys);
  });

  it("makes no webhook, Notion write, or Stripe fetch outside production", async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      return new Response("{}", { status: 200 });
    };
    const preview = { FLEETLY_ENV: "preview", fetch: fetchImpl };
    const hook = await postWebhook(fetchImpl, "https://hooks.example/fleetly", "{}", "", 1, preview);
    assert.equal(hook.ok, false);
    const notion = await guardedOutboundFetch(preview, fetchImpl, "https://api.notion.com/v1/pages", {
      method: "POST",
      body: "{}",
    });
    assert.equal(notion.status, 503);
    const stripe = await guardedOutboundFetch(preview, fetchImpl, "https://api.stripe.com/v1/billing_portal/sessions", {
      method: "POST",
      body: "customer=cus_test",
    });
    assert.equal(stripe.status, 503);
    assert.equal(calls.length, 0);

    const production = { FLEETLY_ENV: "production", fetch: fetchImpl };
    const liveHook = await postWebhook(fetchImpl, "https://hooks.example/fleetly", "{}", "", 1, production);
    assert.equal(liveHook.ok, true);
    const liveNotion = await guardedOutboundFetch(production, fetchImpl, "https://api.notion.com/v1/pages", {
      method: "POST",
      body: "{}",
    });
    assert.equal(liveNotion.status, 200);
    const liveStripe = await guardedOutboundFetch(production, fetchImpl, "https://api.stripe.com/v1/billing_portal/sessions", {
      method: "POST",
      body: "customer=cus_test",
    });
    assert.equal(liveStripe.status, 200);
    assert.equal(calls.length, 3);
  });

  it("allows preview health and blocks preview MCP writes", async () => {
    const { env } = await makeEnv();
    previewEnv(env);
    const health = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), env);
    assert.equal(health.status, 200);
    const mcp = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "queue", request: "nope" } } }),
    }), env);
    assert.equal(mcp.status, 503);
    assert.deepEqual(await mcp.json(), { ok: false, error: "preview_disabled" });
  });

  it("disables version preview URLs in wrangler.toml and keeps preview vars", async () => {
    const toml = (await import("node:fs")).readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    assert.match(toml, /^preview_urls = false$/m);
    assert.match(toml, /\[vars\][\s\S]*FLEETLY_ENV = "production"/);
    assert.match(toml, /\[previews\.vars\][\s\S]*FLEETLY_ENV = "preview"/);
  });
});
