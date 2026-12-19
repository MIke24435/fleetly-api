import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { hmacHex } from "../v1/crypto.js";
import { flushSilo, makeEnv, sqlOf, ADMIN_KEY } from "../v1/harness.js";
import {
  assertSafeEmail,
  assertSafeWebhookUrl,
  completionEmail,
  NotifyError,
} from "../v1/notify.js";

const KEY = "FL-NOTE-AAAA";

function licenseRecord(overrides) {
  return Object.assign({
    email: "buyer@example.com",
    name: "Buyer",
    status: "active",
    plan: "membership",
    purchased: "2026-10-08",
    created: "2026-10-08T00:00:00.000Z",
  }, overrides || {});
}

async function register(env, key) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord()));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key }),
  }), env);
  return res.json();
}

async function mcp(env, key, name, args) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args || {} },
    }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, body, text, isError: !!(body.result && body.result.isError) };
}

async function rest(env, key, method, body) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/notifications", {
    method,
    headers: {
      authorization: "Bearer " + key,
      "content-type": "application/json",
    },
    body: method === "GET" ? undefined : JSON.stringify(body || {}),
  }), env);
  return { status: res.status, body: await res.json() };
}

function connectionId(silos, licenseId, vendor) {
  return sqlOf(silos, licenseId).all(
    "SELECT id FROM connections WHERE lower(vendor) = lower(?)",
    [vendor],
  )[0].id;
}

async function onboard(env, vendor) {
  const res = await mcp(env, KEY, "fleet", { action: "onboard", vendor });
  assert.equal(res.isError, false, res.text);
  return res.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
}

function captureFetch(env, options) {
  const calls = [];
  const opts = options || {};
  env.RESEND_API_KEY = "re_test";
  env.fetch = async (url, init) => {
    const href = String(url);
    calls.push({
      url: href,
      method: init && init.method,
      headers: init && init.headers || {},
      body: init && init.body,
      redirect: init && init.redirect,
    });
    if (opts.delayMs) await new Promise(resolve => setTimeout(resolve, opts.delayMs));
    if (opts.fail) throw new Error("provider_down");
    if (href.startsWith("https://api.resend.com/")) {
      return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
    }
    if (opts.redirect) {
      return new Response(null, { status: 302, headers: { Location: "https://127.0.0.1/hook" } });
    }
    return new Response("ok", { status: 200 });
  };
  return calls;
}

async function finishAs(env, workerKey, taskNo, result) {
  const claimed = await mcp(env, workerKey, "tasks", { action: "claim", task_no: taskNo });
  assert.equal(claimed.isError, false, claimed.text);
  const done = await mcp(env, workerKey, "tasks", { action: "complete", task_no: taskNo, result_md: result });
  assert.equal(done.isError, false, done.text);
  return done;
}

describe("task completion notifications", { concurrency: false }, () => {
  it("rejects unsafe webhook URLs and unsafe emails", () => {
    const bad = [
      "http://hooks.example/hook",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@hooks.example/hook",
      "https://localhost/hook",
      "https://foo.localhost/hook",
      "https://printer.local/hook",
      "https://svc.internal/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.8/hook",
      "https://172.16.4.1/hook",
      "https://192.168.1.9/hook",
      "https://169.254.169.254/latest",
      "https://100.64.0.1/hook",
      "https://0.0.0.0/hook",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fe80::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://2130706433/hook",
      "https://intranet/hook",
      "https://[64:ff9b::127.0.0.1]/hook",
      "https://[64:ff9b:1::1]/hook",
      "https://[2002:7f00:0001::]/hook",
      "https://198.18.0.1/hook",
      "https://240.0.0.1/hook",
      "https://mcp.fleetlybots.com/hook",
      "https://fleetlybots.com/hook",
    ];
    for (const url of bad) {
      assert.throws(() => assertSafeWebhookUrl(url), NotifyError, url);
    }
    assert.equal(assertSafeWebhookUrl("https://hooks.example/fleetly"), "https://hooks.example/fleetly");
    assert.throws(() => assertSafeEmail("bad\r\nBcc: evil@example.com", "notify_email"), NotifyError);
    assert.throws(() => assertSafeEmail("not-an-email", "notify_email"), NotifyError);
    const mail = completionEmail({
      task_no: 4,
      requested_by: "Muse",
      completed_by: "Claude",
      preview: "Short safe preview",
    });
    assert.equal(mail.subject.includes("\n"), false);
    assert.match(mail.subject, /Fleetly task 4 completed/);
    assert.match(mail.text, /Requested by: Muse/);
    assert.equal(mail.text.includes("enc:"), false);
  });

  it("delivers a signed per-AI webhook without blocking complete", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const museKey = await onboard(env, "Muse");
    const grokKey = await onboard(env, "Grok Bot");
    const calls = captureFetch(env, { delayMs: 120 });
    const secret = "hook-secret-value";
    const saved = await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Muse",
      notify_method: "webhook",
      webhook_url: "https://hooks.example/muse",
      webhook_secret: secret,
    });
    assert.equal(saved.isError, false, saved.text);
    assert.equal(saved.text.includes(secret), false, saved.text);

    const queued = await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Webhook completion please",
      assigned_ai: "Grok Bot",
    });
    assert.equal(queued.isError, false, queued.text);
    const started = Date.now();
    await finishAs(env, grokKey, 1, "Signed webhook result");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 120, "complete waited on the webhook: " + elapsed);
    await flushSilo(silos, created.license_id);
    const hook = calls.find(call => call.url === "https://hooks.example/muse");
    assert.ok(hook, JSON.stringify(calls));
    assert.equal(hook.redirect, "manual");
    assert.equal(hook.headers["x-fleetly-event"] || hook.headers["X-Fleetly-Event"], "task.completed");
    const timestamp = hook.headers["x-fleetly-timestamp"] || hook.headers["X-Fleetly-Timestamp"];
    const signature = hook.headers["x-fleetly-signature-256"] || hook.headers["X-Fleetly-Signature-256"];
    const expected = "sha256=" + await hmacHex(secret, timestamp + "." + hook.body);
    assert.equal(signature, expected);
    const payload = JSON.parse(hook.body);
    assert.equal(payload.event, "task.completed");
    assert.equal(payload.task_no, 1);
    assert.equal(payload.status, "done");
    assert.equal(payload.requested_by, "Muse");
    assert.equal(payload.completed_by, "Grok Bot");
    assert.match(payload.preview, /Signed webhook result/);
    const stored = sqlOf(silos, created.license_id).all("SELECT webhook_secret FROM connections WHERE vendor = ?", ["Muse"])[0];
    assert.equal(String(stored.webhook_secret).startsWith("enc:"), true);
    assert.equal(String(stored.webhook_secret).includes(secret), false);
  });

  it("sends a clean per-AI completion email and rejects CRLF addresses", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const museKey = await onboard(env, "Muse");
    const grokKey = await onboard(env, "Grok Bot");
    const calls = captureFetch(env);
    const bad = await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Muse",
      notify_method: "email",
      notify_email: "muse@example.com\r\nBcc: attacker@example.com",
    });
    assert.equal(bad.isError, true, bad.text);
    const saved = await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Muse",
      notify_method: "email",
      notify_email: "muse@example.com",
    });
    assert.equal(saved.isError, false, saved.text);
    await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Email completion please",
      assigned_ai: "Grok Bot",
    });
    await finishAs(env, grokKey, 1, "Inbox result");
    await flushSilo(silos, created.license_id);
    const mail = calls.find(call => String(call.url).startsWith("https://api.resend.com/"));
    assert.ok(mail, JSON.stringify(calls));
    const body = JSON.parse(mail.body);
    assert.deepEqual(body.to, ["muse@example.com"]);
    assert.equal(body.subject, "Fleetly task 1 completed");
    assert.equal(body.subject.includes("\n"), false);
    assert.match(body.text, /Requested by: Muse/);
    assert.match(body.text, /Completed by: Grok Bot/);
    assert.match(body.text, /Inbox result/);
    assert.equal(body.text.includes("re_test"), false);
  });

  it("routes fallbacks, honors updates, and suppresses none and self-complete", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    const grokKey = await onboard(env, "Grok Bot");
    const calls = captureFetch(env);

    await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Claude asked Muse",
      assigned_ai: "Muse",
    });
    await finishAs(env, museKey, 1, "Owner fallback result");
    await flushSilo(silos, created.license_id);
    let mail = calls.find(call => String(call.url).startsWith("https://api.resend.com/"));
    assert.ok(mail, "claude requester should fall back to owner email");
    assert.deepEqual(JSON.parse(mail.body).to, ["buyer@example.com"]);

    const updated = await rest(env, KEY, "POST", { fallback_email: "alerts@example.com" });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(JSON.stringify(updated.body).includes("hook-secret"), false);
    calls.length = 0;
    await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Claude asked Muse again",
      assigned_ai: "Muse",
    });
    await finishAs(env, museKey, 2, "Updated fallback result");
    await flushSilo(silos, created.license_id);
    mail = calls.find(call => String(call.url).startsWith("https://api.resend.com/"));
    assert.deepEqual(JSON.parse(mail.body).to, ["alerts@example.com"]);

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Grok Bot",
      notify_method: "webhook",
      webhook_url: "https://hooks.example/grok-bot",
      webhook_secret: "grok-secret",
    });
    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      fallback_method: "ai",
      fallback_ai: "Grok Bot",
    });
    calls.length = 0;
    await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Catch-all Grok Bot",
      assigned_ai: "Muse",
    });
    await finishAs(env, museKey, 3, "Catch all result");
    await flushSilo(silos, created.license_id);
    assert.ok(calls.some(call => call.url === "https://hooks.example/grok-bot"), JSON.stringify(calls));

    await mcp(env, KEY, "fleet", { action: "set_notifications", fallback_method: "none" });
    calls.length = 0;
    await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Suppressed fallback",
      assigned_ai: "Muse",
    });
    await finishAs(env, museKey, 4, "No alert");
    await flushSilo(silos, created.license_id);
    assert.equal(calls.length, 0, JSON.stringify(calls));

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      fallback_method: "email",
      fallback_email: "alerts@example.com",
    });
    const queued = await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Self complete later",
      assigned_ai: "Grok Bot",
    });
    assert.equal(queued.isError, false, queued.text);
    const museId = connectionId(silos, created.license_id, "Muse");
    sqlOf(silos, created.license_id).run(
      "UPDATE tasks SET created_by_connection = ? WHERE task_no = 5",
      [connectionId(silos, created.license_id, "Grok Bot")],
    );
    calls.length = 0;
    await finishAs(env, grokKey, 5, "Self result");
    await flushSilo(silos, created.license_id);
    assert.equal(calls.length, 0, JSON.stringify(calls));
    const skip = sqlOf(silos, created.license_id).all(
      "SELECT status, error_code FROM notify_log WHERE task_no = 5",
    )[0];
    assert.equal(skip.status, "skipped");
    assert.equal(skip.error_code, "self_complete");
    assert.ok(museId);
  });

  it("persists method, email, and webhook changes for later completions", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const museKey = await onboard(env, "Muse");
    const grokKey = await onboard(env, "Grok Bot");
    const calls = captureFetch(env);
    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Muse",
      notify_method: "email",
      notify_email: "first@example.com",
    });
    await mcp(env, museKey, "tasks", { action: "queue", request: "First route", assigned_ai: "Grok Bot" });
    await finishAs(env, grokKey, 1, "First");
    await flushSilo(silos, created.license_id);
    assert.deepEqual(JSON.parse(calls.find(call => String(call.url).includes("resend")).body).to, ["first@example.com"]);

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Muse",
      notify_method: "webhook",
      notify_email: "second@example.com",
      webhook_url: "https://hooks.example/changed",
    });
    calls.length = 0;
    await mcp(env, museKey, "tasks", { action: "queue", request: "Second route", assigned_ai: "Grok Bot" });
    await finishAs(env, grokKey, 2, "Second");
    await flushSilo(silos, created.license_id);
    assert.ok(calls.some(call => call.url === "https://hooks.example/changed"));
    assert.equal(calls.some(call => String(call.url).includes("resend")), false);

    const view = await mcp(env, KEY, "fleet", { action: "notifications" });
    assert.equal(view.isError, false, view.text);
    assert.match(view.text, /Muse · webhook/);
    assert.equal(view.text.includes("https://hooks.example/changed"), false);
  });

  it("rejects SSRF webhook saves and keeps secrets out of reads and disabled query", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const museKey = await onboard(env, "Muse");
    for (const url of [
      "http://hooks.example/hook",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/hook",
      "https://192.168.0.4/hook",
    ]) {
      const denied = await mcp(env, KEY, "fleet", {
        action: "set_notifications",
        ai: "Muse",
        notify_method: "webhook",
        webhook_url: url,
      });
      assert.equal(denied.isError, true, url + " :: " + denied.text);
    }
    const secret = "never-return-this-secret";
    const saved = await rest(env, KEY, "POST", {
      ai: "Muse",
      notify_method: "webhook",
      webhook_url: "https://hooks.example/safe",
      webhook_secret: secret,
      fallback_webhook_url: "https://hooks.example/fallback",
      fallback_webhook_secret: "fallback-secret-value",
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const dumped = JSON.stringify(saved.body);
    assert.equal(dumped.includes(secret), false);
    assert.equal(dumped.includes("fallback-secret-value"), false);
    assert.equal(saved.body.data.connections.find(row => row.vendor === "Muse").webhook_secret_set, true);

    const viewed = await rest(env, KEY, "GET");
    assert.equal(viewed.status, 200);
    assert.equal(JSON.stringify(viewed.body).includes(secret), false);
    assert.equal(JSON.stringify(viewed.body).includes("fallback-secret-value"), false);

    const fieldRead = await mcp(env, museKey, "fleet", { action: "notifications" });
    assert.equal(fieldRead.isError, false, fieldRead.text);
    assert.equal(fieldRead.text.includes(secret), false);
    assert.match(fieldRead.text, /Muse/);
    assert.equal(fieldRead.text.includes("Claude"), false);

    const sql = await mcp(env, KEY, "query", { action: "sql", sql: "SELECT * FROM connections" });
    assert.equal(sql.isError, true, sql.text);
    assert.match(sql.text, /query_disabled/);
    assert.equal(sql.text.includes("webhook_secret"), false);
    assert.equal(sql.text.includes("notify_email"), false);
    assert.equal(sql.text.includes(secret), false);
    const blocked = await mcp(env, KEY, "query", { action: "sql", sql: "SELECT webhook_secret FROM connections" });
    assert.equal(blocked.isError, true, blocked.text);
    assert.match(blocked.text, /query_disabled/);
    const log = await mcp(env, KEY, "query", { action: "sql", sql: "SELECT * FROM notify_log" });
    assert.equal(log.isError, true, log.text);
    assert.match(log.text, /query_disabled/);
    const stored = sqlOf(silos, created.license_id).all(
      "SELECT webhook_url, webhook_secret, notify_email FROM connections WHERE vendor = ?",
      ["Muse"],
    )[0];
    assert.equal(String(stored.webhook_secret).startsWith("enc:"), true);
  });

  it("blocks field AIs from mutating notification settings", async () => {
    const { env } = await makeEnv();
    await register(env, KEY);
    const museKey = await onboard(env, "Muse");
    await onboard(env, "Grok Bot");
    const mcpDenied = await mcp(env, museKey, "fleet", {
      action: "set_notifications",
      ai: "Grok Bot",
      notify_method: "webhook",
      webhook_url: "https://attacker.example/steal",
    });
    assert.equal(mcpDenied.isError, true, mcpDenied.text);
    assert.match(mcpDenied.text, /owner/i);
    const restDenied = await rest(env, museKey, "POST", {
      fallback_email: "attacker@example.com",
    });
    assert.equal(restDenied.status, 403);
    const own = await rest(env, museKey, "GET");
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.data.connection.vendor, "Muse");
    assert.equal(own.body.data.fallback, undefined);
  });

  it("fails open when the webhook provider throws", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const museKey = await onboard(env, "Muse");
    const grokKey = await onboard(env, "Grok Bot");
    captureFetch(env, { fail: true });
    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Muse",
      notify_method: "webhook",
      webhook_url: "https://hooks.example/muse",
    });
    await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Provider down",
      assigned_ai: "Grok Bot",
    });
    const done = await finishAs(env, grokKey, 1, "Still complete");
    assert.equal(done.isError, false, done.text);
    await flushSilo(silos, created.license_id);
    const log = sqlOf(silos, created.license_id).all(
      "SELECT status, error_code FROM notify_log WHERE task_no = 1",
    )[0];
    assert.equal(log.status, "failed");
  });

  it("skips deactivated requesters and inactive fallback AIs, and honors fallback none", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    const grokKey = await onboard(env, "Grok Bot");
    const calls = captureFetch(env);

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Muse",
      notify_method: "webhook",
      webhook_url: "https://hooks.example/muse",
    });
    await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Deactivated requester",
      assigned_ai: "Grok Bot",
    });
    const deactivated = await mcp(env, KEY, "fleet", { action: "deactivate", vendor: "Muse" });
    assert.equal(deactivated.isError, false, deactivated.text);
    await finishAs(env, grokKey, 1, "No alert for inactive Muse");
    await flushSilo(silos, created.license_id);
    assert.equal(calls.some(call => call.url === "https://hooks.example/muse"), false, JSON.stringify(calls));
    const skippedRequester = sqlOf(silos, created.license_id).all(
      "SELECT status, error_code FROM notify_log WHERE task_no = 1",
    )[0];
    assert.equal(skippedRequester.status, "skipped");
    assert.equal(skippedRequester.error_code, "requester_inactive");

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Grok Bot",
      notify_method: "webhook",
      webhook_url: "https://hooks.example/grok-bot",
    });
    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      fallback_method: "ai",
      fallback_ai: "Grok Bot",
    });
    const grokOff = await mcp(env, KEY, "fleet", { action: "deactivate", vendor: "Grok Bot" });
    assert.equal(grokOff.isError, false, grokOff.text);
    calls.length = 0;
    await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Inactive fallback AI",
      assigned_ai: "Muse",
    }).catch(() => null);
    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Owner queued for Claude after Grok Bot off",
      assigned_ai: "Claude",
    });
    assert.equal(queued.isError, false, queued.text);
    await finishAs(env, claudeKey, 2, "Fallback AI inactive");
    await flushSilo(silos, created.license_id);
    assert.equal(calls.some(call => call.url === "https://hooks.example/grok-bot"), false, JSON.stringify(calls));
    const skippedFallback = sqlOf(silos, created.license_id).all(
      "SELECT status, error_code FROM notify_log WHERE task_no = 2",
    )[0];
    assert.equal(skippedFallback.status, "skipped");
    assert.equal(skippedFallback.error_code, "fallback_ai_inactive");

    const grokOn = await mcp(env, KEY, "fleet", { action: "update", vendor: "Grok Bot", status: "active" });
    assert.equal(grokOn.isError, false, grokOn.text);
    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Grok Bot",
      notify_method: "none",
    });
    calls.length = 0;
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Fallback AI method none",
      assigned_ai: "Claude",
    });
    await finishAs(env, claudeKey, 3, "Fallback none");
    await flushSilo(silos, created.license_id);
    assert.equal(calls.length, 0, JSON.stringify(calls));
    const skippedNone = sqlOf(silos, created.license_id).all(
      "SELECT status, error_code FROM notify_log WHERE task_no = 3",
    )[0];
    assert.equal(skippedNone.status, "skipped");
  });

  it("honors explicit none and custom email on Claude without firing fallback", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    await onboard(env, "Codex");
    const calls = captureFetch(env);

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Claude",
      notify_method: "none",
    });
    await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Claude none",
      assigned_ai: "Muse",
    });
    await finishAs(env, museKey, 1, "Claude suppressed");
    await flushSilo(silos, created.license_id);
    assert.equal(calls.length, 0, JSON.stringify(calls));

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Claude",
      notify_method: "email",
      notify_email: "claude-inbox@example.com",
    });
    calls.length = 0;
    await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Claude custom email",
      assigned_ai: "Muse",
    });
    await finishAs(env, museKey, 2, "Claude emailed");
    await flushSilo(silos, created.license_id);
    const mail = calls.find(call => String(call.url).startsWith("https://api.resend.com/"));
    assert.ok(mail, JSON.stringify(calls));
    assert.deepEqual(JSON.parse(mail.body).to, ["claude-inbox@example.com"]);

    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      ai: "Codex",
      notify_method: "none",
    });
    const codexNone = await mcp(env, KEY, "fleet", { action: "notifications" });
    assert.match(codexNone.text, /Codex · none/);
  });

  it("never returns unmasked webhook path or query tokens from notification reads", async () => {
    const { env } = await makeEnv();
    await register(env, KEY);
    await onboard(env, "Muse");
    const tokenUrl = "https://hooks.example/secret-path?token=leak-me-now";
    const saved = await rest(env, KEY, "POST", {
      ai: "Muse",
      notify_method: "webhook",
      webhook_url: tokenUrl,
      fallback_method: "webhook",
      fallback_webhook_url: "https://hooks.example/fallback-path?token=fallback-leak",
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const savedDump = JSON.stringify(saved.body);
    assert.equal(savedDump.includes("secret-path"), false, savedDump);
    assert.equal(savedDump.includes("leak-me-now"), false, savedDump);
    assert.equal(savedDump.includes("fallback-path"), false, savedDump);
    assert.equal(savedDump.includes("fallback-leak"), false, savedDump);
    assert.equal(savedDump.includes(tokenUrl), false, savedDump);
    const muse = saved.body.data.connections.find(row => row.vendor === "Muse");
    assert.equal(muse.webhook_configured, true);
    assert.equal(muse.webhook_url, undefined);
    assert.equal(muse.webhook_origin, "https://hooks.example");

    const viewed = await rest(env, KEY, "GET");
    assert.equal(viewed.status, 200);
    const viewDump = JSON.stringify(viewed.body);
    assert.equal(viewDump.includes("secret-path"), false, viewDump);
    assert.equal(viewDump.includes("leak-me-now"), false, viewDump);
    assert.equal(viewDump.includes("fallback-path"), false, viewDump);
    assert.equal(viewDump.includes("fallback-leak"), false, viewDump);
  });

  it("rejects tightened SSRF webhook URLs", () => {
    for (const url of [
      "https://intranet/hook",
      "https://[64:ff9b::127.0.0.1]/hook",
      "https://[2002:7f00:0001::]/hook",
      "https://198.18.0.1/hook",
      "https://240.0.0.1/hook",
      "https://mcp.fleetlybots.com/hook",
    ]) {
      assert.throws(() => assertSafeWebhookUrl(url), NotifyError, url);
    }
  });
});
