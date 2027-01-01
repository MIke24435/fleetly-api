import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";

const KEY = "FL-PINGR-AAAA";
const OTHER = "FL-PINGR-BBBB";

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
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args || {} } }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, text, data: body.result && body.result.data, isError: !!(body.result && body.result.isError) };
}

function pingUrlFrom(text) {
  const match = String(text || "").match(/https:\/\/mcp\.fleetlybots\.com\/api\/v1\/ping\/(fp_[A-Za-z0-9_-]{43})/);
  return match ? match[0] : null;
}

async function getPing(env, url) {
  const res = await worker.fetch(new Request(url), env);
  return { status: res.status, text: await res.text() };
}

describe("owner ping URL recover and rotate", { concurrency: false }, () => {
  it("requires the owner key, rejects another owner, and rotates only on request", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY);
    await register(env, OTHER);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Muse", plan: "pro" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const minted = await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" });
    const first = pingUrlFrom(minted.text);
    assert.ok(first, minted.text);

    const anon = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/connections/ping-url?vendor=Muse"), env);
    assert.equal(anon.status, 401);

    const perAi = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/connections/ping-url?vendor=Muse", {
      headers: { authorization: "Bearer " + connectionKey },
    }), env);
    assert.equal(perAi.status, 403);
    assert.equal((await perAi.json()).error, "owner_only");

    const fetched = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/connections/ping-url?vendor=Muse", {
      headers: { authorization: "Bearer " + KEY },
    }), env);
    const fetchedBody = await fetched.json();
    assert.equal(fetched.status, 200);
    assert.equal(fetchedBody.ping_url, first);
    assert.equal(fetchedBody.recoverable, true);

    const wrong = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/connections/ping-url?vendor=Muse", {
      headers: { authorization: "Bearer " + OTHER },
    }), env);
    assert.equal(wrong.status, 404);

    const again = await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" });
    assert.equal(again.isError, false, again.text);
    assert.equal(pingUrlFrom(again.text) || (again.data && again.data.ping_url), first);

    const still = await getPing(env, first);
    assert.equal(still.status, 200);

    const rotated = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/connections/ping-url", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
      body: JSON.stringify({ vendor: "Muse", rotate: true }),
    }), env);
    const rotatedBody = await rotated.json();
    assert.equal(rotated.status, 200);
    assert.equal(rotatedBody.rotated, true);
    assert.ok(rotatedBody.ping_url);
    assert.notEqual(rotatedBody.ping_url, first);
    assert.equal((await getPing(env, first)).status, 404);
    assert.equal((await getPing(env, rotatedBody.ping_url)).status, 200);

    const audit = await shared.db.all(`SELECT result FROM admin_audit WHERE action = 'ping-url'`);
    assert.equal(audit.some(row => String(row.result).includes("fp_")), false);
    assert.equal(JSON.stringify(audit).includes(first), false);
    assert.equal(JSON.stringify(audit).includes(rotatedBody.ping_url), false);

    const sql = sqlOf(silos, created.license_id);
    const enc = sql.all(`SELECT ping_token_enc FROM connections WHERE vendor = 'Muse'`)[0];
    assert.ok(enc.ping_token_enc);
    assert.equal(String(enc.ping_token_enc).includes("fp_"), false);
  });

  it("does not rotate when the owner only asks whether a link exists", async () => {
    const { env } = await makeEnv();
    await register(env, KEY);
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Codex", plan: "pro" });
    const minted = await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Codex" });
    const first = pingUrlFrom(minted.text);
    const status = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/connections/ping-url?vendor=Codex", {
      headers: { authorization: "Bearer " + KEY },
    }), env);
    const body = await status.json();
    assert.equal(body.ping_url, first);
    assert.equal((await getPing(env, first)).status, 200);
  });
});
