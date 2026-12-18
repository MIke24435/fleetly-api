import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { PING_IP_LIMIT, PING_TOKEN_LIMIT } from "../v1/ping.js";

const KEY = "FL-PING-AAAA";

function licenseRecord() {
  return {
    email: "buyer@example.com",
    name: "Buyer",
    status: "active",
    plan: "membership",
    purchased: "2026-10-08",
    created: "2026-10-08T00:00:00.000Z",
  };
}

async function register(env) {
  await env.LICENSES.put("license:" + KEY, JSON.stringify(licenseRecord()));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key: KEY }),
  }), env);
  return res.json();
}

async function mcp(env, name, args, key = KEY) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args || {} } }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, text, isError: !!(body.result && body.result.isError) };
}

function pingUrlFrom(text) {
  const match = String(text || "").match(/https:\/\/mcp\.fleetlybots\.com\/api\/v1\/ping\/(fp_[A-Za-z0-9_-]{43})/);
  return match ? { url: match[0], token: match[1] } : null;
}

async function getPing(env, tokenOrUrl) {
  const url = String(tokenOrUrl).startsWith("http")
    ? tokenOrUrl
    : "https://mcp.fleetlybots.com/api/v1/ping/" + tokenOrUrl;
  const res = await worker.fetch(new Request(url), env);
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}

describe("open-task ping", { concurrency: false }, () => {
  it("mints a hashed token and counts only that AI's open work", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env);
    const onboard = await mcp(env, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const minted = await mcp(env, "fleet", { action: "ping_url", vendor: "Claude" });
    assert.equal(minted.isError, false, minted.text);
    const ping = pingUrlFrom(minted.text);
    assert.ok(ping, minted.text);
    const sql = sqlOf(silos, created.license_id);
    const stored = sql.all(`SELECT id FROM connections WHERE vendor = 'Claude'`)[0];
    const hashRow = (await shared.db.all(
      `SELECT ping_token_hash FROM connections WHERE id = ?`,
      [stored.id],
    ))[0];
    assert.equal(hashRow.ping_token_hash.length, 64);
    assert.equal(hashRow.ping_token_hash.includes(ping.token), false);
    assert.equal(JSON.stringify(hashRow).includes(ping.token), false);

    const empty = await getPing(env, ping.url);
    assert.equal(empty.status, 200);
    assert.equal(empty.text, "{\"open\":0}");
    assert.equal(empty.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(empty.headers.get("cache-control"), "no-store");
    assert.equal(empty.headers.get("x-content-type-options"), "nosniff");

    const queued = await mcp(env, "tasks", { action: "queue", request: "Ping me", assigned_ai: "Claude" });
    assert.match(queued.text, /Queued task 1/);
    const one = await getPing(env, ping.token);
    assert.equal(one.status, 200);
    assert.equal(one.text, "{\"open\":1}");

    await mcp(env, "tasks", { action: "claim", task_no: 1 }, connectionKey);
    await mcp(env, "tasks", { action: "complete", task_no: 1, result_md: "done" }, connectionKey);
    const done = await getPing(env, ping.token);
    assert.equal(done.status, 200);
    assert.equal(done.text, "{\"open\":0}");

    const rotated = await mcp(env, "fleet", { action: "ping_url", vendor: "Claude", rotate: true });
    const next = pingUrlFrom(rotated.text);
    assert.ok(next);
    assert.notEqual(next.token, ping.token);
    assert.equal((await getPing(env, ping.token)).status, 404);
    assert.equal((await getPing(env, ping.token)).text, "{\"error\":\"not_found\"}");
    assert.equal((await getPing(env, next.token)).status, 200);

    const revoked = await mcp(env, "fleet", { action: "ping_url", vendor: "Claude", revoke: true });
    assert.match(revoked.text, /revoked/);
    assert.equal((await getPing(env, next.token)).status, 404);
    assert.equal((await getPing(env, "fp_not-a-real-token")).status, 404);
    assert.equal((await getPing(env, "nope")).status, 404);

    const audit = await shared.db.all(`SELECT result FROM admin_audit`);
    assert.equal(audit.some(row => String(row.result).includes(ping.token)), false);
    assert.equal(audit.some(row => String(row.result).includes(next.token)), false);
  });

  it("lets an operator mint a ping URL and rate limits abuse", async () => {
    assert.equal(PING_TOKEN_LIMIT, 120);
    assert.equal(PING_IP_LIMIT, 300);
    const { env, shared } = await makeEnv();
    const created = await register(env);
    await mcp(env, "fleet", { action: "onboard", vendor: "Muse", plan: "free" });
    const denied = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/connections/ping-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ license_id: created.license_id, vendor: "Muse" }),
    }), env);
    assert.equal(denied.status, 401);

    const minted = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/connections/ping-token", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id, vendor: "Muse" }),
    }), env);
    const body = await minted.json();
    assert.equal(minted.status, 200);
    const ping = pingUrlFrom(body.ping_url);
    assert.ok(ping);
    env.PING_TOKEN_LIMIT = "2";
    assert.equal((await getPing(env, ping.token)).text, "{\"open\":0}");
    assert.equal((await getPing(env, ping.token)).status, 200);
    const limited = await getPing(env, ping.token);
    assert.equal(limited.status, 429);
    assert.equal(limited.text, "{\"error\":\"rate_limited\"}");
    const audit = await shared.db.all(
      `SELECT action, result FROM admin_audit WHERE action = 'ping-token'`,
    );
    assert.equal(audit.length, 1);
    assert.match(audit[0].result, /^minted:/);
    assert.equal(audit[0].result.includes(ping.token), false);
  });

  it("rate limits an IP that probes malformed tokens", async () => {
    const { env } = await makeEnv();
    env.PING_IP_LIMIT = "2";
    assert.equal((await getPing(env, "fp_short")).status, 404);
    assert.equal((await getPing(env, "fp_also-short")).status, 404);
    const ipLimited = await getPing(env, "fp_still-bad");
    assert.equal(ipLimited.status, 429);
    assert.equal(ipLimited.text, "{\"error\":\"rate_limited\"}");
  });
});
