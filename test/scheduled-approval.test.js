import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { runDueCrons } from "../v1/server.js";

const KEY_A = "FL-SCHED-AAAA";
const KEY_B = "FL-SCHED-BBBB";
const FUTURE = "2999-01-01T00:00:00.000Z";
const PAST_A = "2000-01-01T00:00:00.000Z";
const PAST_B = "2000-01-02T00:00:00.000Z";

function licenseRecord(email) {
  return {
    email,
    name: "Buyer",
    status: "active",
    plan: "membership",
    purchased: "2026-10-08",
    created: "2026-10-08T00:00:00.000Z",
  };
}

async function register(env, key, email) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord(email)));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key }),
  }), env);
  return res.json();
}

async function mcp(env, key, name, args, bearer) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + (bearer || key) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args || {} } }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, text, isError: !!(body.result && body.result.isError) };
}

function pingUrlFrom(text) {
  const match = String(text || "").match(/https:\/\/mcp\.fleetlybots\.com\/api\/v1\/ping\/(fp_[A-Za-z0-9_-]{43})/);
  return match ? match[1] : "";
}

async function getPing(env, token) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/ping/" + token), env);
  return { status: res.status, text: await res.text() };
}

async function markDue(env, sql, licenseId, taskNo, when) {
  sql.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = ?`, [when, taskNo]);
  const task = sql.all(`SELECT id, status FROM tasks WHERE task_no = ?`, [taskNo])[0];
  await env.__testShared.db.run(
    `INSERT INTO cron_index (license_id, task_id, status, next_run_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(license_id, task_id) DO UPDATE SET
       status = excluded.status,
       next_run_at = excluded.next_run_at`,
    [licenseId, task.id, task.status, when],
  );
  return task;
}

describe("scheduled task approval", { concurrency: false }, () => {
  it("leaves an unapproved due task unchanged and does not change the ping count", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-a@example.com");
    await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const minted = await mcp(env, KEY_A, "fleet", { action: "ping_url", vendor: "Claude" });
    const token = pingUrlFrom(minted.text);
    assert.ok(token, minted.text);
    assert.equal((await getPing(env, token)).text, "{\"open\":0}");

    const queued = await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Wait for approval",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: FUTURE,
    });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    const before = sql.all(`SELECT * FROM tasks WHERE task_no = 1`)[0];
    assert.equal(before.status, "needs_approval");
    await markDue(env, sql, created.license_id, 1, PAST_A);
    const dueBefore = sql.all(`SELECT * FROM tasks WHERE task_no = 1`)[0];

    const result = await runDueCrons(env);
    assert.equal(result.due, 1);
    const after = sql.all(`SELECT * FROM tasks WHERE task_no = 1`)[0];
    assert.equal(after.status, "needs_approval");
    assert.equal(Number(after.needs_approval), 1);
    assert.equal(after.approved_at, null);
    assert.equal(after.next_run_at, PAST_A);
    assert.equal(after.round, dueBefore.round);
    assert.equal((await getPing(env, token)).text, "{\"open\":0}");
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
    const metrics = await shared.db.all(`SELECT stage FROM metrics_events WHERE stage = 'cron'`);
    assert.equal(metrics.length, 0);
  });

  it("skips an archived due task and leaves the row unchanged", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-arch@example.com");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Archive me later",
      assigned_ai: "Claude",
      next_run_at: FUTURE,
    });
    const sql = sqlOf(silos, created.license_id);
    const archived = await mcp(env, KEY_A, "tasks", { action: "archive", task_no: 1 });
    assert.equal(archived.isError, false, archived.text);
    await markDue(env, sql, created.license_id, 1, PAST_A);
    const before = sql.all(`SELECT status, next_run_at, round FROM tasks WHERE task_no = 1`)[0];
    assert.equal(before.status, "archived");

    await runDueCrons(env);
    const after = sql.all(`SELECT status, next_run_at, round FROM tasks WHERE task_no = 1`)[0];
    assert.equal(after.status, "archived");
    assert.equal(after.next_run_at, PAST_A);
    assert.equal(after.round, before.round);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);

    const restored = await mcp(env, KEY_A, "tasks", { action: "unarchive", task_no: 1 });
    assert.equal(restored.isError, false, restored.text);
    const row = sql.all(`SELECT status, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.status, "scheduled");
    const index = await shared.db.all(`SELECT status, next_run_at FROM cron_index WHERE license_id = ?`, [created.license_id]);
    assert.equal(index.length, 1);
    assert.equal(index[0].next_run_at, PAST_A);
  });

  it("does not let 50 overdue unapproved tasks on one license delay another license", async () => {
    const { env, silos } = await makeEnv();
    const a = await register(env, KEY_A, "sched-block-a@example.com");
    const b = await register(env, KEY_B, "sched-block-b@example.com");
    for (let i = 1; i <= 50; i++) {
      const queued = await mcp(env, KEY_A, "tasks", {
        action: "queue",
        request: "Unapproved overdue " + i,
        assigned_ai: "Claude",
        needs_approval: true,
        next_run_at: FUTURE,
        force: true,
      });
      assert.equal(queued.isError, false, queued.text);
      await markDue(env, sqlOf(silos, a.license_id), a.license_id, i, PAST_A);
    }
    const queuedB = await mcp(env, KEY_B, "tasks", {
      action: "queue",
      request: "Approved and due",
      assigned_ai: "Claude",
      next_run_at: FUTURE,
    });
    assert.equal(queuedB.isError, false, queuedB.text);
    const sqlA = sqlOf(silos, a.license_id);
    const sqlB = sqlOf(silos, b.license_id);
    await markDue(env, sqlB, b.license_id, 1, PAST_B);

    await runDueCrons(env);
    await runDueCrons(env);
    assert.equal(sqlB.all(`SELECT status FROM tasks WHERE task_no = 1`)[0].status, "inbox");
    assert.equal(sqlA.all(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'needs_approval'`)[0].n, 50);
    assert.equal(sqlA.all(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'inbox'`)[0].n, 0);
  });

  it("fires a past-due unapproved task once when it is approved", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-past@example.com");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Approve after due",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: FUTURE,
    });
    const sql = sqlOf(silos, created.license_id);
    await markDue(env, sql, created.license_id, 1, PAST_A);
    await runDueCrons(env);
    assert.equal(sql.all(`SELECT status FROM tasks WHERE task_no = 1`)[0].status, "needs_approval");

    const approved = await mcp(env, KEY_A, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved now",
      approve: true,
    });
    assert.equal(approved.isError, false, approved.text);
    const after = sql.all(`SELECT status, needs_approval, approved_at, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(after.status, "inbox");
    assert.equal(Number(after.needs_approval), 0);
    assert.equal(!!after.approved_at, true);
    assert.equal(after.next_run_at, null);

    await runDueCrons(env);
    const again = sql.all(`SELECT status, round, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(again.status, "inbox");
    assert.equal(Number(again.round), 1);
    assert.equal(again.next_run_at, null);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'inbox'`)[0].n, 1);
  });

  it("advances an overdue recurring task to the next future occurrence on approval", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-recur@example.com");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Daily after approval",
      assigned_ai: "Claude",
      needs_approval: true,
      recurrence_rule: "daily",
      next_run_at: FUTURE,
    });
    const sql = sqlOf(silos, created.license_id);
    await markDue(env, sql, created.license_id, 1, PAST_A);
    await runDueCrons(env);
    const approved = await mcp(env, KEY_A, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved daily",
      approve: true,
    });
    assert.equal(approved.isError, false, approved.text);
    const after = sql.all(`SELECT status, next_run_at, recurrence_rule FROM tasks WHERE task_no = 1`)[0];
    assert.equal(after.status, "inbox");
    assert.equal(after.recurrence_rule, "daily");
    assert.equal(!!after.next_run_at, true);
    assert.equal(String(after.next_run_at) > new Date().toISOString(), true);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);

    await runDueCrons(env);
    const again = sql.all(`SELECT status, round, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(again.status, "inbox");
    assert.equal(Number(again.round), 1);
    assert.equal(again.next_run_at, after.next_run_at);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'inbox'`)[0].n, 1);
  });

  it("does not re-index an unapproved task when it is unarchived", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-unarch@example.com");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Unapproved archive",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: FUTURE,
    });
    const archived = await mcp(env, KEY_A, "tasks", { action: "archive", task_no: 1 });
    assert.equal(archived.isError, false, archived.text);
    const restored = await mcp(env, KEY_A, "tasks", { action: "unarchive", task_no: 1 });
    assert.equal(restored.isError, false, restored.text);
    const sql = sqlOf(silos, created.license_id);
    const row = sql.all(`SELECT status, needs_approval, approved_at, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.status, "needs_approval");
    assert.equal(Number(row.needs_approval), 1);
    assert.equal(row.approved_at, null);
    assert.equal(row.next_run_at, FUTURE);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
  });

  it("leaves a newly approved future task scheduled", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-future@example.com");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Approve but keep scheduled",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: FUTURE,
    });
    const approved = await mcp(env, KEY_A, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved for later",
      approve: true,
    });
    assert.equal(approved.isError, false, approved.text);
    const sql = sqlOf(silos, created.license_id);
    const row = sql.all(`SELECT status, needs_approval, approved_at, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.status, "scheduled");
    assert.equal(Number(row.needs_approval), 0);
    assert.equal(!!row.approved_at, true);
    assert.equal(row.next_run_at, FUTURE);
    const index = await shared.db.all(`SELECT status, next_run_at FROM cron_index WHERE license_id = ?`, [created.license_id]);
    assert.equal(index.length, 1);
    assert.equal(index[0].status, "scheduled");
    assert.equal(index[0].next_run_at, FUTURE);
    await runDueCrons(env);
    assert.equal(sql.all(`SELECT status FROM tasks WHERE task_no = 1`)[0].status, "scheduled");
  });

  it("runs a one-time task created with a past schedule exactly once", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-past-create@example.com");
    const queued = await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Already due when created",
      assigned_ai: "Claude",
      next_run_at: PAST_A,
    });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    const row = sql.all(`SELECT status, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.status, "inbox");
    assert.equal(row.next_run_at, null);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
    await runDueCrons(env);
    const again = sql.all(`SELECT status, round, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(again.status, "inbox");
    assert.equal(Number(again.round), 1);
    assert.equal(again.next_run_at, null);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n, 1);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
  });

  it("runs an overdue task once when approve and another_round arrive together", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-both@example.com");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Approve and rerun",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: FUTURE,
    });
    const sql = sqlOf(silos, created.license_id);
    await markDue(env, sql, created.license_id, 1, PAST_A);
    await runDueCrons(env);
    const noted = await mcp(env, KEY_A, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved and start another round",
      approve: true,
      another_round: true,
    });
    assert.equal(noted.isError, false, noted.text);
    const after = sql.all(`SELECT status, round, next_run_at, needs_approval FROM tasks WHERE task_no = 1`)[0];
    assert.equal(after.status, "inbox");
    assert.equal(Number(after.round), 2);
    assert.equal(after.next_run_at, null);
    assert.equal(Number(after.needs_approval), 0);
    await runDueCrons(env);
    const again = sql.all(`SELECT status, round, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(again.status, "inbox");
    assert.equal(Number(again.round), 2);
    assert.equal(again.next_run_at, null);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'inbox'`)[0].n, 1);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
  });

  it("expires an approved due task whose content was removed by retention", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-retain@example.com");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Will be wiped",
      assigned_ai: "Claude",
      next_run_at: FUTURE,
    });
    const sql = sqlOf(silos, created.license_id);
    await markDue(env, sql, created.license_id, 1, PAST_A);
    sql.run(`UPDATE tasks SET request = NULL, prompt = NULL WHERE task_no = 1`);
    await runDueCrons(env);
    const row = sql.all(`SELECT status, request, prompt, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.status, "expired");
    assert.equal(row.request, null);
    assert.equal(row.prompt, null);
    assert.equal(row.next_run_at, null);
    assert.equal((await shared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
    const got = await mcp(env, KEY_A, "tasks", { action: "get", task_no: 1 });
    assert.equal(got.isError, false, got.text);
    assert.match(got.text, /content was removed by retention/);
    await runDueCrons(env);
    assert.equal(sql.all(`SELECT status FROM tasks WHERE task_no = 1`)[0].status, "expired");
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'inbox'`)[0].n, 0);
  });

  it("does not move an unapproved task to the inbox on another_round alone", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-round@example.com");
    await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const minted = await mcp(env, KEY_A, "fleet", { action: "ping_url", vendor: "Claude" });
    const token = pingUrlFrom(minted.text);
    assert.ok(token, minted.text);
    assert.equal((await getPing(env, token)).text, "{\"open\":0}");
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Still needs approval",
      assigned_ai: "Claude",
      needs_approval: true,
    });
    const noted = await mcp(env, KEY_A, "tasks", {
      action: "note",
      task_no: 1,
      body: "Please start another round",
      another_round: true,
    });
    assert.equal(noted.isError, false, noted.text);
    const sql = sqlOf(silos, created.license_id);
    const row = sql.all(`SELECT status, needs_approval, approved_at, round FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.status, "needs_approval");
    assert.equal(Number(row.needs_approval), 1);
    assert.equal(row.approved_at, null);
    assert.equal(Number(row.round), 1);
    assert.equal((await getPing(env, token)).text, "{\"open\":0}");
  });

  it("keeps a completed recurring task repeating after a stale due entry", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-recur-stale@example.com");
    const onboard = await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Daily repeat",
      assigned_ai: "Claude",
      recurrence_rule: "daily",
    });
    await mcp(env, KEY_A, "tasks", { action: "claim", task_no: 1 }, connectionKey);
    const completed = await mcp(env, KEY_A, "tasks", {
      action: "complete",
      task_no: 1,
      result_md: "done once",
    }, connectionKey);
    assert.equal(completed.isError, false, completed.text);
    const sql = sqlOf(silos, created.license_id);
    const done = sql.all(`SELECT id, status, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(done.status, "done");
    assert.equal(!!done.next_run_at, true);
    assert.equal(String(done.next_run_at) > new Date().toISOString(), true);
    await env.__testShared.db.run(
      `INSERT INTO cron_index (license_id, task_id, status, next_run_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(license_id, task_id) DO UPDATE SET
         status = excluded.status,
         next_run_at = excluded.next_run_at`,
      [created.license_id, done.id, "done", PAST_A],
    );
    await runDueCrons(env);
    const kept = await shared.db.all(
      `SELECT status, next_run_at FROM cron_index WHERE license_id = ? AND task_id = ?`,
      [created.license_id, done.id],
    );
    assert.equal(kept.length, 1);
    assert.equal(kept[0].next_run_at, done.next_run_at);
    assert.equal(sql.all(`SELECT status FROM tasks WHERE task_no = 1`)[0].status, "done");

    await markDue(env, sql, created.license_id, 1, PAST_A);
    await runDueCrons(env);
    const fired = sql.all(`SELECT status, round, next_run_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(fired.status, "inbox");
    assert.equal(Number(fired.round), 2);
    assert.equal(fired.next_run_at, null);
  });

  it("does not let an owner edit queue an unapproved scheduled task for headless", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY_A, "sched-headless@example.com");
    env.AI = { async run() { throw new Error("AI.run must not be called"); } };
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Unapproved scheduled headless",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: FUTURE,
    });
    const sql = sqlOf(silos, created.license_id);
    await markDue(env, sql, created.license_id, 1, PAST_A);
    await runDueCrons(env);
    const updated = await mcp(env, KEY_A, "tasks", {
      action: "update",
      task_no: 1,
      assigned_ai: "CloudDeepSeek",
    });
    assert.equal(updated.isError, false, updated.text);
    const row = sql.all(`SELECT status, assigned_ai, needs_approval, approved_at FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.status, "needs_approval");
    assert.equal(row.assigned_ai, "CloudDeepSeek");
    assert.equal(Number(row.needs_approval), 1);
    assert.equal(row.approved_at, null);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM headless_jobs`)[0].n, 0);
  });
});
