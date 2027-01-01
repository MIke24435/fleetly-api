import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";

const KEY = "FL-KVFAIL-AAA";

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

async function mcp(env, key, name, args) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args || {} } }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, text, isError: !!(body.result && body.result.isError), error: body.error || (body.result && body.result.error) };
}

function failKvPuts(kv, message) {
  const original = kv.put.bind(kv);
  kv.put = async () => {
    const err = new Error(message || "KV put failed: 429");
    err.status = 429;
    throw err;
  };
  return () => { kv.put = original; };
}

describe("open-count KV failures", { concurrency: false }, () => {
  it("keeps a saved queue successful when the count cache write fails", async () => {
    const { env, kv, silos } = await makeEnv();
    const created = await register(env);
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const restore = failKvPuts(kv, "KV put() limit exceeded for the key");
    const queued = await mcp(env, KEY, "tasks", { action: "queue", request: "Count test 1", assigned_ai: "Claude" });
    restore();
    assert.equal(queued.status, 200, queued.text);
    assert.equal(queued.isError, false, queued.text);
    assert.match(queued.text, /Queued task 1/);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n, 1);
  });

  it("returns finished results even when the count cache write fails, and does not hide them", async () => {
    const { env, kv, silos } = await makeEnv();
    const created = await register(env);
    const muse = (await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Muse", plan: "pro" })).text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const codex = (await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Codex", plan: "pro" })).text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const pingText = (await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" })).text;
    const ping = pingText.match(/https:\/\/mcp\.fleetlybots\.com\/api\/v1\/ping\/fp_[A-Za-z0-9_-]{43}/)[0];
    await mcp(env, muse, "tasks", { action: "queue", request: "Need result", assigned_ai: "Codex" });
    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "Kept result" });
    const before = await worker.fetch(new Request(ping), env);
    assert.equal(JSON.parse(await before.text()).open, 1);

    const restore = failKvPuts(kv);
    const mine = await mcp(env, muse, "tasks", { action: "list" });
    restore();
    assert.equal(mine.status, 200, mine.text);
    assert.equal(mine.isError, false, mine.text);
    assert.match(mine.text, /Kept result/);
    const sql = sqlOf(silos, created.license_id);
    assert.ok(sql.all(`SELECT result_delivered_at FROM tasks WHERE task_no = 1`)[0].result_delivered_at);
    const after = await worker.fetch(new Request(ping), env);
    assert.equal(JSON.parse(await after.text()).open, 0);
  });

  it("accepts overlapping queue writes when KV rejects rapid puts to the same key", async () => {
    const { env, kv, silos } = await makeEnv();
    const created = await register(env);
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const lastWrite = new Map();
    const original = kv.put.bind(kv);
    kv.put = async (key, value) => {
      const now = Date.now();
      const prev = lastWrite.get(key) || 0;
      if (now - prev < 1000) {
        const err = new Error("KV put() limit exceeded for the key");
        err.status = 429;
        throw err;
      }
      lastWrite.set(key, now);
      return original(key, value);
    };

    const jobs = [];
    for (let i = 1; i <= 22; i++) {
      jobs.push(mcp(env, KEY, "tasks", { action: "queue", request: "Count test " + i, assigned_ai: "Claude" }));
      if (jobs.length === 3) {
        const batch = await Promise.all(jobs.splice(0, jobs.length));
        for (const row of batch) {
          assert.equal(row.status, 200, row.text);
          assert.equal(row.isError, false, row.text);
          assert.equal(String(row.text).includes("internal"), false);
        }
      }
    }
    if (jobs.length) {
      const batch = await Promise.all(jobs);
      for (const row of batch) {
        assert.equal(row.status, 200, row.text);
        assert.equal(row.isError, false, row.text);
      }
    }
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n, 22);
  });
});
