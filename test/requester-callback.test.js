import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { runSweeps } from "../v1/server.js";

const KEY = "FL-CALLBACK-AAAA";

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

async function pingOpen(env, url) {
  const res = await worker.fetch(new Request(url), env);
  assert.equal(res.status, 200);
  return JSON.parse(await res.text()).open;
}

describe("requester callback delivery", { concurrency: false }, () => {
  it("wakes the assigning AI's ping when an assigned task finishes, and hands the result back on my tasks", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const anti = await onboard(env, "Antigravity");
    const musePing = pingUrlFrom((await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" })).text);
    const codexPing = pingUrlFrom((await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Codex" })).text);
    assert.ok(musePing && codexPing);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all(`SELECT version FROM schema_version WHERE id = 1`)[0].version, 14);

    // Owner gives Muse a two-part task, like #383.
    await mcp(env, KEY, "tasks", { action: "queue", request: "Two-part look at 2050", assigned_ai: "Muse" });
    assert.equal(await pingOpen(env, musePing), 1);
    await mcp(env, muse, "tasks", { action: "claim", task_no: 1 });
    // Muse finishes its own part of the work? No: keep #1 working and assign halves.
    const a = await mcp(env, muse, "tasks", { action: "queue", request: "Dystopian 2050", assigned_ai: "Codex" });
    assert.equal(a.isError, false, a.text);
    const b = await mcp(env, muse, "tasks", { action: "queue", request: "Utopian 2050", assigned_ai: "Antigravity" });
    assert.equal(b.isError, false, b.text);
    const rows = sql.all(`SELECT task_no, created_by_connection, assigned_ai FROM tasks ORDER BY task_no`);
    assert.equal(rows.length, 3);
    assert.ok(rows[1].created_by_connection, "connection-queued task records its requester");
    assert.equal(rows[1].created_by_connection, rows[2].created_by_connection);

    await mcp(env, codex, "tasks", { action: "claim", task_no: 2 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 2, result_md: "The Quiet Ration" });
    await mcp(env, anti, "tasks", { action: "claim", task_no: 3 });
    await mcp(env, anti, "tasks", { action: "complete", task_no: 3, result_md: "The Scaffolding Came Down" });

    // Muse's own #1 is still working, so its ping was already > 0; close it to isolate the callback.
    await mcp(env, muse, "tasks", { action: "complete", task_no: 1, result_md: "placeholder" });
    await mcp(env, muse, "tasks", { action: "reopen", task_no: 1 }).catch(() => {});
    sql.run(`UPDATE tasks SET status = 'done' WHERE task_no = 1`);

    assert.equal(await pingOpen(env, musePing), 2, "Muse ping counts the two finished results it requested");
    assert.equal(await pingOpen(env, codexPing), 0, "Codex did not request anything");

    // The requester can read a task it assigned.
    const got = await mcp(env, muse, "tasks", { action: "get", task_no: 2 });
    assert.equal(got.isError, false, got.text);
    assert.match(got.text, /The Quiet Ration/);

    const mine = await mcp(env, muse, "tasks", { action: "list" });
    assert.equal(mine.isError, false, mine.text);
    assert.match(mine.text, /2 finished tasks you assigned to other AIs/);
    assert.match(mine.text, /#2 · done · Codex/);
    assert.match(mine.text, /The Quiet Ration/);
    assert.match(mine.text, /#3 · done · Antigravity/);
    assert.match(mine.text, /The Scaffolding Came Down/);

    const delivered = sql.all(`SELECT task_no, result_delivered_at FROM tasks WHERE task_no IN (2, 3) ORDER BY task_no`);
    assert.ok(delivered[0].result_delivered_at && delivered[1].result_delivered_at);
    assert.equal(await pingOpen(env, musePing), 0, "after Muse reads them, the ping goes back to zero");

    const again = await mcp(env, muse, "tasks", { action: "list" });
    assert.doesNotMatch(again.text, /finished task/);
  });

  it("does not count finished tasks the owner queued, and a third AI cannot read them", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = pingUrlFrom((await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" })).text);
    await mcp(env, KEY, "tasks", { action: "queue", request: "Owner task", assigned_ai: "Codex" });
    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "owner result" });
    assert.equal(await pingOpen(env, musePing), 0);
    const peek = await mcp(env, muse, "tasks", { action: "get", task_no: 1 });
    assert.match(peek.text, /No task|not found/i);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all(`SELECT created_by_connection FROM tasks WHERE task_no = 1`)[0].created_by_connection, null);
  });

  it('records the requesting AI when an owner-level queue names it, and hands the finished result back', async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    await onboard(env, 'Muse');
    const codex = await onboard(env, 'Codex');
    const musePing = pingUrlFrom((await mcp(env, KEY, 'fleet', { action: 'ping_url', vendor: 'Muse' })).text);
    const sql = sqlOf(silos, created.license_id);
    const museId = sql.all(`SELECT id FROM connections WHERE vendor = 'Muse'`)[0].id;

    // Muse on the owner license key queues a part for Codex and names itself as requester.
    const q = await mcp(env, KEY, 'tasks', { action: 'queue', request: 'Dystopian 2050', assigned_ai: 'Codex', requested_by: 'Muse' });
    assert.equal(q.isError, false, q.text);
    const row = sql.all(`SELECT created_by_connection, routing_reason FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.created_by_connection, museId);
    assert.equal(row.routing_reason, 'ai:Muse');
    assert.equal(await pingOpen(env, musePing), 0, 'still open, nothing finished yet');

    await mcp(env, codex, 'tasks', { action: 'claim', task_no: 1 });
    await mcp(env, codex, 'tasks', { action: 'complete', task_no: 1, result_md: 'The Quiet Ration' });
    assert.equal(await pingOpen(env, musePing), 1, 'Muse ping sees the finished result it requested');

    // Muse asks my tasks naming itself, so the owner-level call acts for Muse.
    const mine = await mcp(env, KEY, 'tasks', { action: 'list', ai: 'Muse' });
    assert.equal(mine.isError, false, mine.text);
    assert.match(mine.text, /1 finished task you assigned to other AIs/);
    assert.match(mine.text, /The Quiet Ration/);
    assert.ok(sql.all(`SELECT result_delivered_at FROM tasks WHERE task_no = 1`)[0].result_delivered_at);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it('leaves an owner-queued task with no named requester unattributed, and rejects an unknown requester', async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    await onboard(env, 'Muse');
    const codex = await onboard(env, 'Codex');
    const musePing = pingUrlFrom((await mcp(env, KEY, 'fleet', { action: 'ping_url', vendor: 'Muse' })).text);
    const sql = sqlOf(silos, created.license_id);

    const q = await mcp(env, KEY, 'tasks', { action: 'queue', request: 'Owner task for Codex', assigned_ai: 'Codex' });
    assert.equal(q.isError, false, q.text);
    assert.equal(sql.all(`SELECT created_by_connection FROM tasks WHERE task_no = 1`)[0].created_by_connection, null);
    await mcp(env, codex, 'tasks', { action: 'claim', task_no: 1 });
    await mcp(env, codex, 'tasks', { action: 'complete', task_no: 1, result_md: 'owner result' });
    assert.equal(await pingOpen(env, musePing), 0, 'no AI requested it, so nobody is woken');

    const bad = await mcp(env, KEY, 'tasks', { action: 'queue', request: 'Bad requester', assigned_ai: 'Codex', requested_by: 'Nobody' });
    assert.match(bad.text, /requested_by must name one active AI/);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n, 1);
  });

  it("rejects an owner self-request, records panel requested_by, and delivers on owner my tasks without ai", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    await onboard(env, "Claude");
    const musePing = pingUrlFrom((await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" })).text);
    const sql = sqlOf(silos, created.license_id);

    const self = await mcp(env, KEY, "tasks", { action: "queue", request: "Self work", assigned_ai: "Muse", requested_by: "Muse" });
    assert.match(self.text, /requested_by cannot be the same AI/);

    const panel = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Panel look",
      mode: "panel",
      assignees: ["Codex", "Claude"],
      requested_by: "Muse",
    });
    assert.equal(panel.isError, false, panel.text);
    const kids = sql.all(`SELECT created_by_connection, assigned_ai FROM tasks WHERE parent_task_id IS NOT NULL ORDER BY task_no`);
    assert.equal(kids.length, 2);
    assert.ok(kids[0].created_by_connection);
    assert.equal(kids[0].created_by_connection, kids[1].created_by_connection);

    await mcp(env, KEY, "tasks", { action: "queue", request: "Hand back", assigned_ai: "Codex", requested_by: "Muse" });
    const taskNo = sql.all(`SELECT task_no FROM tasks WHERE request IS NOT NULL ORDER BY task_no DESC`)[0].task_no;
    await mcp(env, codex, "tasks", { action: "claim", task_no: taskNo });
    await mcp(env, codex, "tasks", { action: "complete", task_no: taskNo, result_md: "Owner list delivery" });
    assert.equal(await pingOpen(env, musePing), 1);
    const mine = await mcp(env, KEY, "tasks", { action: "list" });
    assert.match(mine.text, /Owner list delivery/);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("marks archived and expired unread results delivered so the ping does not stick", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = pingUrlFrom((await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" })).text);
    const sql = sqlOf(silos, created.license_id);
    await mcp(env, muse, "tasks", { action: "queue", request: "Archive me", assigned_ai: "Codex" });
    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "done" });
    assert.equal(await pingOpen(env, musePing), 1);
    await mcp(env, KEY, "tasks", { action: "archive", task_no: 1 });
    assert.equal(sql.all(`SELECT result_delivered_at FROM tasks WHERE task_no = 1`)[0].result_delivered_at, null);
    assert.equal(await pingOpen(env, musePing), 1);
    const archivedList = await mcp(env, muse, "tasks", { action: "list" });
    assert.match(archivedList.text, /finished task/);
    assert.equal(await pingOpen(env, musePing), 0);

    await mcp(env, muse, "tasks", { action: "queue", request: "Expire me", assigned_ai: "Codex" });
    await mcp(env, codex, "tasks", { action: "claim", task_no: 2 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 2, result_md: "expire" });
    assert.equal(await pingOpen(env, musePing), 1);
    sql.run(`UPDATE tasks SET retain_until = '2020-01-01T00:00:00.000Z' WHERE task_no = 2`);
    await runSweeps(env, { stuck: false, retention: true });
    assert.equal(sql.all(`SELECT status FROM tasks WHERE task_no = 2`)[0].status, "expired");
    assert.ok(sql.all(`SELECT result_delivered_at FROM tasks WHERE task_no = 2`)[0].result_delivered_at);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("does not count a free-tier unread result older than 30 days", async () => {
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
    const musePing = pingUrlFrom((await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" })).text);
    await mcp(env, muse, "tasks", { action: "queue", request: "Old result", assigned_ai: "Codex" });
    await mcp(env, codex, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, codex, "tasks", { action: "complete", task_no: 1, result_md: "old" });
    const sql = sqlOf(silos, created.license_id);
    sql.run(`UPDATE tasks SET created_at = '2026-01-01T00:00:00.000Z' WHERE task_no = 1`);
    assert.equal(await pingOpen(env, musePing), 0);
  });

  it("hands back more than 20 unread requested results in one my tasks call", async () => {
    const { env } = await makeEnv();
    await register(env);
    const muse = await onboard(env, "Muse");
    const codex = await onboard(env, "Codex");
    const musePing = pingUrlFrom((await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" })).text);
    for (let i = 1; i <= 21; i++) {
      const queued = await mcp(env, KEY, "tasks", { action: "queue", request: "Batch " + i, assigned_ai: "Codex", requested_by: "Muse" });
      assert.equal(queued.isError, false, queued.text);
      const claimed = await mcp(env, codex, "tasks", { action: "claim", task_no: i });
      assert.equal(claimed.isError, false, claimed.text);
      const done = await mcp(env, codex, "tasks", { action: "complete", task_no: i, result_md: "result " + i });
      assert.equal(done.isError, false, done.text);
    }
    assert.equal(await pingOpen(env, musePing), 21);
    const mine = await mcp(env, muse, "tasks", { action: "list" });
    assert.match(mine.text, /21 finished tasks you assigned/);
    assert.equal(await pingOpen(env, musePing), 0);
  });
});
