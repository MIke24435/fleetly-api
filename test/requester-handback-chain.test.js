import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";

const KEY = "FL-CHAIN-AAAA";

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
  return { status: res.status, text, isError: !!(body.result && body.result.isError) };
}

async function onboard(env, vendor) {
  const res = await mcp(env, KEY, "fleet", { action: "onboard", vendor });
  assert.equal(res.isError, false, res.text);
  return res.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
}

function pingUrlFrom(text) {
  const match = String(text || "").match(/https:\/\/mcp\.fleetlybots\.com\/api\/v1\/ping\/(fp_[A-Za-z0-9_-]{43})/);
  return match ? match[0] : null;
}

async function pingBody(env, url) {
  const res = await worker.fetch(new Request(url), env);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), ["open"]);
  assert.equal(text, JSON.stringify({ open: parsed.open }));
  return parsed;
}

async function pingOpen(env, url) {
  return (await pingBody(env, url)).open;
}

async function mintPing(env, vendor) {
  const minted = await mcp(env, KEY, "fleet", { action: "ping_url", vendor });
  assert.equal(minted.isError, false, minted.text);
  const url = pingUrlFrom(minted.text);
  assert.ok(url, minted.text);
  return url;
}

describe("requester hand-back chain", { concurrency: false }, () => {
  it("wakes Muse's public ping after Codex finishes a task Muse queued with the owner key and requested_by", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = await mintPing(env, "Muse");
    const sql = sqlOf(silos, created.license_id);
    const museId = sql.all(`SELECT id FROM connections WHERE vendor = 'Muse'`)[0].id;

    assert.equal(await pingOpen(env, musePing), 0);
    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Dystopian 2050",
      assigned_ai: "Codex",
      requested_by: "Muse",
    });
    assert.equal(queued.isError, false, queued.text);
    assert.equal(sql.all(`SELECT created_by_connection FROM tasks WHERE task_no = 1`)[0].created_by_connection, museId);
    assert.equal(await pingOpen(env, musePing), 0, "open assigned work for Codex does not raise Muse's ping");

    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "The Quiet Ration" });
    assert.equal(await pingOpen(env, musePing), 1, "Muse ping rises by 1 when the requested task finishes");

    const mine = await mcp(env, KEY, "tasks", { action: "list", ai: "Muse" });
    assert.equal(mine.isError, false, mine.text);
    assert.match(mine.text, /1 finished task you assigned to other AIs/);
    assert.match(mine.text, /#1 · done · Codex/);
    assert.match(mine.text, /The Quiet Ration/);
    assert.ok(sql.all(`SELECT result_delivered_at FROM tasks WHERE task_no = 1`)[0].result_delivered_at);
    assert.equal(await pingOpen(env, musePing), 0, "after Muse reads the result, the ping drops back");
  });

  it("wakes Muse's public ping after Codex finishes a task Muse queued with Muse's own connection key", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = await mintPing(env, "Muse");
    const sql = sqlOf(silos, created.license_id);

    const queued = await mcp(env, muse, "tasks", {
      action: "queue",
      request: "Utopian 2050",
      assigned_ai: "Codex",
    });
    assert.equal(queued.isError, false, queued.text);
    assert.ok(sql.all(`SELECT created_by_connection FROM tasks WHERE task_no = 1`)[0].created_by_connection);
    assert.equal(await pingOpen(env, musePing), 0);

    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "The Scaffolding Came Down" });
    assert.equal(await pingOpen(env, musePing), 1);

    const mine = await mcp(env, muse, "tasks", { action: "list" });
    assert.equal(mine.isError, false, mine.text);
    assert.match(mine.text, /1 finished task you assigned to other AIs/);
    assert.match(mine.text, /The Scaffolding Came Down/);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("counts a blocked requested task on the public ping and hands the block back on my tasks", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = await mintPing(env, "Muse");
    const sql = sqlOf(silos, created.license_id);

    const queued = await mcp(env, muse, "tasks", {
      action: "queue",
      request: "Needs a source file",
      assigned_ai: "Codex",
    });
    assert.equal(queued.isError, false, queued.text);
    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    const noted = await mcp(env, KEY, "tasks", {
      action: "note",
      task_no: 1,
      note: "Missing the source file.",
    });
    assert.equal(noted.isError, false, noted.text);
    sql.run(`UPDATE tasks SET status = 'blocked', result_delivered_at = NULL WHERE task_no = 1`);

    assert.equal(await pingOpen(env, musePing), 1, "a blocked requested task raises Muse's ping");
    const mine = await mcp(env, muse, "tasks", { action: "list" });
    assert.equal(mine.isError, false, mine.text);
    assert.match(mine.text, /1 finished task you assigned to other AIs/);
    assert.match(mine.text, /#1 · blocked · Codex/);
    assert.match(mine.text, /Missing the source file/);
    assert.ok(sql.all(`SELECT result_delivered_at FROM tasks WHERE task_no = 1`)[0].result_delivered_at);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("keeps an archived unread result on the requester ping until my tasks reads it", async () => {
    const { env } = await makeEnv();
    await register(env);
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = await mintPing(env, "Muse");
    await mcp(env, muse, "tasks", { action: "queue", request: "Archive after finish", assigned_ai: "Codex" });
    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "Keep this result" });
    assert.equal(await pingOpen(env, musePing), 1);
    const archived = await mcp(env, KEY, "tasks", { action: "archive", task_no: 1 });
    assert.equal(archived.isError, false, archived.text);
    assert.equal(await pingOpen(env, musePing), 1, "archive does not hide an unread requested result");
    const mine = await mcp(env, muse, "tasks", { action: "list" });
    assert.match(mine.text, /Keep this result/);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("does not pin a Free ping on an unread requested result outside the 30-day window", async () => {
    const { env, silos } = await makeEnv();
    await env.LICENSES.put("license:" + KEY, JSON.stringify(Object.assign(licenseRecord(), {
      plan: "free",
      plan_tier: "free",
      plan_status: "free",
    })));
    const created = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key: KEY }),
    }), env).then(res => res.json());
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = await mintPing(env, "Muse");
    await mcp(env, muse, "tasks", { action: "queue", request: "Old requested work", assigned_ai: "Codex" });
    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "Too old to list" });
    sqlOf(silos, created.license_id).run(
      `UPDATE tasks SET created_at = ? WHERE task_no = 1`,
      [new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()],
    );
    assert.equal(await pingOpen(env, musePing), 0);
    const mine = await mcp(env, muse, "tasks", { action: "list" });
    assert.doesNotMatch(mine.text, /Too old to list/);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("does not wake an AI for a task it requested and then did itself", async () => {
    const { env } = await makeEnv();
    await register(env);
    const muse = await onboard(env, "Muse");
    const musePing = await mintPing(env, "Muse");
    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Muse does its own work",
      assigned_ai: "Muse",
      requested_by: "Muse",
    });
    assert.equal(queued.isError, false, queued.text);
    await mcp(env, muse, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, muse, "tasks", { action: "complete", task_no: 1, result_md: "Self result" });
    assert.equal(await pingOpen(env, musePing), 0);
    const mine = await mcp(env, muse, "tasks", { action: "list" });
    assert.doesNotMatch(mine.text, /finished task/);
  });

  it("records requested_by on an owner panel queue and wakes the requester when a child finishes", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    await onboard(env, "Antigravity");
    const musePing = await mintPing(env, "Muse");
    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Panel look at 2050",
      mode: "panel",
      assignees: ["Codex", "Antigravity"],
      requested_by: "Muse",
    });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    const museId = sql.all(`SELECT id FROM connections WHERE vendor = 'Muse'`)[0].id;
    const children = sql.all(`SELECT task_no, created_by_connection, assigned_ai FROM tasks WHERE parent_task_id IS NOT NULL ORDER BY task_no`);
    assert.equal(children.length, 2);
    assert.equal(children[0].created_by_connection, museId);
    assert.equal(children[1].created_by_connection, museId);
    const childNo = children.find(row => row.assigned_ai === "Codex").task_no;
    await mcp(env, codex, "tasks", { action: "claim", task_no: childNo });
    await mcp(env, codex, "tasks", { action: "complete", task_no: childNo, result_md: "Panel child result" });
    assert.equal(await pingOpen(env, musePing), 1);
    const mine = await mcp(env, KEY, "tasks", { action: "list", ai: "Muse" });
    assert.match(mine.text, /Panel child result/);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("keeps held trial keys from using MCP", async () => {
    const { env } = await makeEnv();
    const created = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.77" },
      body: JSON.stringify({ email: "held-chain@example.com", name: "Held Chain" }),
    }), env);
    assert.equal(created.status, 200);
    const key = await env.LICENSES.get("license-email:held-chain@example.com");
    assert.match(key, /^FL-/);
    const stored = await env.LICENSES.get("license:" + key, "json");
    assert.equal(stored.plan_status, "held");

    const blocked = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks", arguments: { action: "list" } } }),
    }), env);
    assert.equal(blocked.status === 401 || blocked.status === 403, true);
  });
});
