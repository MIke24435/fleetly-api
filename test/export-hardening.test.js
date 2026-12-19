import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN, ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { EXPORT_TABLES, exportLicense, restoreLicense, exportZip, readZipJson, readZipTasksJson } from "../v1/backup.js";

const DAY = 24 * 60 * 60 * 1000;
const INTERNAL_LEAKS = [
  "usage_snapshots", "task_audit", "saved_queries", "notify_log", "webhook_secret",
  "request_hash", "result_r2_key", "connections", "attachments", "settings",
  "fleetly-license-backup", "sqlite_",
];
const TASK_FIELDS = [
  "task_no", "status", "assigned_ai", "category", "priority", "project", "tags",
  "request", "result", "notes", "created_at", "completed_at", "due_at",
];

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

async function register(env, key, record) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord(record)));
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

async function seedFleet(env, key) {
  const claude = await mcp(env, key, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
  return { claudeKey: claude.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0] };
}

async function finishTask(env, ownerKey, connectionKey, request, result) {
  const queued = await mcp(env, ownerKey, "tasks", {
    action: "queue",
    request,
    assigned_ai: "Claude",
    category: "research",
  });
  assert.equal(queued.isError, false, queued.text);
  const taskNo = Number((queued.text.match(/Queued task (\d+)/) || [])[1]);
  const claimed = await mcp(env, connectionKey, "tasks", { action: "claim", task_no: taskNo });
  assert.equal(claimed.isError, false, claimed.text);
  const completed = await mcp(env, connectionKey, "tasks", { action: "complete", task_no: taskNo, result_md: result });
  assert.equal(completed.isError, false, completed.text);
  return taskNo;
}

function assertCleanExport(payload) {
  assert.equal(payload.format, "fleetly-tasks-export");
  assert.ok(payload.exported_at);
  assert.equal(Array.isArray(payload.tasks), true);
  const dumped = JSON.stringify(payload);
  for (const leak of INTERNAL_LEAKS) {
    assert.equal(dumped.includes(leak), false, leak);
  }
  for (const task of payload.tasks) {
    assert.deepEqual(Object.keys(task).sort(), TASK_FIELDS.slice().sort());
    for (const note of task.notes) {
      assert.deepEqual(Object.keys(note).sort(), ["ai", "author", "content", "created_at", "subject"]);
    }
  }
}

describe("buyer export and admin backup", { concurrency: false }, () => {
  it("exports decrypted tasks and results without internal tables", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-EXP01-AAAA";
    const created = await register(env, key);
    const { claudeKey } = await seedFleet(env, key);
    const taskNo = await finishTask(env, key, claudeKey, "Export nebula prompt", "Export comet result");
    await mcp(env, key, "tasks", { action: "note", task_no: taskNo, body: "Export note body." });
    await mcp(env, key, "tasks", {
      action: "append",
      task_no: taskNo,
      subject: "Export append",
      content: "Export append content.",
      ai: "Claude",
    });
    await mcp(env, key, "tasks", {
      action: "update",
      task_no: taskNo,
      priority: "high",
      project: "sky-survey",
      tags: "nebula",
      due_at: "2026-12-31",
    });

    const stored = sqlOf(silos, created.license_id).all("SELECT request, result_md FROM tasks WHERE task_no = ?", [taskNo])[0];
    assert.equal(String(stored.request).startsWith("enc:"), true);
    assert.equal(String(stored.result_md).startsWith("enc:"), true);

    const jsonRes = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/export", {
      headers: { authorization: "Bearer " + key },
    }), env);
    assert.equal(jsonRes.status, 200);
    const payload = await jsonRes.json();
    assertCleanExport(payload);
    assert.equal(payload.tasks.length, 1);
    assert.equal(payload.tasks[0].task_no, taskNo);
    assert.equal(payload.tasks[0].request, "Export nebula prompt");
    assert.equal(payload.tasks[0].result, "Export comet result");
    assert.equal(payload.tasks[0].priority, "high");
    assert.equal(payload.tasks[0].project, "sky-survey");
    assert.equal(payload.tasks[0].tags, "nebula");
    assert.equal(payload.tasks[0].notes.some(note => note.content === "Export note body."), true);
    assert.equal(payload.tasks[0].notes.some(note => note.subject === "Export append" && note.content === "Export append content."), true);
    assert.equal(JSON.stringify(payload).includes("enc:"), false);

    const zipRes = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/export?format=zip", {
      headers: { authorization: "Bearer " + key },
    }), env);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");
    const zipped = readZipTasksJson(new Uint8Array(await zipRes.arrayBuffer()));
    assertCleanExport(zipped);
    assert.equal(zipped.tasks[0].request, "Export nebula prompt");

    const backupAlias = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/backup", {
      headers: { authorization: "Bearer " + key },
    }), env);
    assert.equal(backupAlias.status, 200);
    assertCleanExport(await backupAlias.json());

    const connectionDenied = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/export", {
      headers: { authorization: "Bearer " + claudeKey },
    }), env);
    assert.equal(connectionDenied.status, 403);

    const restoreDenied = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/restore", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ format: "fleetly-license-backup", tables: {} }),
    }), env);
    assert.equal(restoreDenied.status, 403);
    assert.equal((await restoreDenied.json()).error, "restore_admin_only");
  });

  it("enforces the Free 30-day history window on buyer export", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-EXP02-FREE";
    const created = await register(env, key, { plan: "free", plan_tier: "free", plan_status: "free" });
    const { claudeKey } = await seedFleet(env, key);
    const recent = await finishTask(env, key, claudeKey, "Recent export prompt", "Recent export result");
    const old = await finishTask(env, key, claudeKey, "Ancient export prompt", "Ancient export result");
    sqlOf(silos, created.license_id).run(
      `UPDATE tasks SET created_at = ? WHERE task_no = ?`,
      [new Date(Date.now() - 40 * DAY).toISOString(), old],
    );

    const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/export", {
      headers: { authorization: "Bearer " + key },
    }), env);
    const payload = await res.json();
    assertCleanExport(payload);
    assert.deepEqual(payload.tasks.map(task => task.task_no), [recent]);
    assert.equal(JSON.stringify(payload).includes("Ancient export prompt"), false);
    assert.equal(payload.tasks[0].request, "Recent export prompt");
  });

  it("keeps the 11-table backup and restore admin-only with ADMIN_SECRET", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-EXP03-ADMN";
    const created = await register(env, key);
    const { claudeKey } = await seedFleet(env, key);
    await finishTask(env, key, claudeKey, "Admin backup prompt", "Admin backup result");
    await mcp(env, key, "reports", { action: "save", name: "Weekly", spec: "Show open tasks." });
    const sql = sqlOf(silos, created.license_id);
    const sealed = sql.all("SELECT request FROM tasks WHERE task_no = 1")[0].request;

    const customerBackup = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/backup", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(customerBackup.status, 401);

    const namedKeyOnly = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/backup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(namedKeyOnly.status, 401);

    const wrongSecret = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/backup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": "nope" },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(wrongSecret.status, 401);

    const backupRes = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/backup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": ADMIN },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(backupRes.status, 200);
    const backupBody = await backupRes.json();
    assert.equal(backupBody.ok, true);
    assert.equal(backupBody.backup.format, "fleetly-license-backup");
    assert.equal(Object.keys(backupBody.backup.tables).sort().join(","), [
      "attachments", "connections", "entries", "notes", "saved_queries", "saved_reports",
      "settings", "task_audit", "task_entries", "tasks", "usage_snapshots",
    ].sort().join(","));
    assert.equal(backupBody.backup.tables.tasks[0].request, sealed);

    const zipRes = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/backup?format=zip&license_id=" + created.license_id, {
      headers: { "x-admin-secret": ADMIN },
    }), env);
    assert.equal(zipRes.status, 200);
    const zipBackup = readZipJson(new Uint8Array(await zipRes.arrayBuffer()));
    assert.equal(zipBackup.format, "fleetly-license-backup");

    sql.run(`UPDATE tasks SET request = 'changed' WHERE task_no = 1`);
    sql.run(`DELETE FROM saved_reports`);
    const restoreDenied = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/restore", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ license_id: created.license_id, backup: backupBody.backup }),
    }), env);
    assert.equal(restoreDenied.status, 401);
    assert.equal(sql.all("SELECT request FROM tasks WHERE task_no = 1")[0].request, "changed");

    const restored = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/restore", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": ADMIN },
      body: JSON.stringify({ license_id: created.license_id, backup: backupBody.backup }),
    }), env);
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).restored, true);
    assert.equal(sql.all("SELECT request FROM tasks WHERE task_no = 1")[0].request, sealed);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM saved_reports")[0].n, 1);

    const library = exportLicense(sql);
    const zipped = exportZip(library);
    assert.deepEqual(readZipJson(zipped), library);
    sql.run(`UPDATE tasks SET request = 'changed-again' WHERE task_no = 1`);
    restoreLicense(sql, library);
    assert.equal(sql.all("SELECT request FROM tasks WHERE task_no = 1")[0].request, sealed);
  });

  it("rejects incomplete admin restores before deleting any workspace tables", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-EXP04-BADB";
    const created = await register(env, key);
    const { claudeKey } = await seedFleet(env, key);
    await finishTask(env, key, claudeKey, "Keep this backup prompt", "Keep this backup result");
    const sql = sqlOf(silos, created.license_id);
    const before = snapshotWorkspace(sql);
    const valid = exportLicense(sql);

    const cors = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "OPTIONS",
    }), env);
    assert.equal(String(cors.headers.get("access-control-allow-headers") || "").includes("x-admin-secret"), false);

    const limited = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/restore", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": ADMIN },
      body: JSON.stringify({ license_id: created.license_id, backup: valid }),
    }), Object.assign({}, env, { RL_ADMIN: { async limit() { return { success: false }; } } }));
    assert.equal(limited.status, 429);

    const cases = [
      { format: "fleetly-license-backup" },
      { format: "fleetly-license-backup", tables: {} },
      { format: "fleetly-license-backup", tables: "x" },
      omitTable(valid, "notes"),
    ];
    for (const backup of cases) {
      const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/restore", {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-secret": ADMIN },
        body: JSON.stringify({ license_id: created.license_id, backup }),
      }), env);
      assert.equal(res.status, 400, JSON.stringify(backup.tables));
      assert.equal((await res.json()).error, "bad_backup");
      assert.deepEqual(snapshotWorkspace(sql), before);
    }

    const restored = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/restore", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": ADMIN },
      body: JSON.stringify({ license_id: created.license_id, backup: valid }),
    }), env);
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).restored, true);
    assert.deepEqual(snapshotWorkspace(sql), before);
  });

  it("rejects restoring license A into license B and leaves B intact", async () => {
    const { env, silos } = await makeEnv();
    const keyA = "FL-EXP05-AAAA";
    const keyB = "FL-EXP05-BBBB";
    const createdA = await register(env, keyA);
    const createdB = await register(env, keyB);
    const fleetA = await seedFleet(env, keyA);
    const fleetB = await seedFleet(env, keyB);
    await finishTask(env, keyA, fleetA.claudeKey, "License A prompt", "License A result");
    await finishTask(env, keyB, fleetB.claudeKey, "License B prompt", "License B result");
    const sqlA = sqlOf(silos, createdA.license_id);
    const sqlB = sqlOf(silos, createdB.license_id);
    const backupA = exportLicense(sqlA);
    const beforeB = snapshotWorkspace(sqlB);

    const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/restore", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": ADMIN },
      body: JSON.stringify({ license_id: createdB.license_id, backup: backupA }),
    }), env);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "license_mismatch");
    assert.deepEqual(snapshotWorkspace(sqlB), beforeB);
    assert.equal(sqlB.all("SELECT value FROM settings WHERE key = 'license_id'")[0].value, createdB.license_id);
  });
});

function omitTable(backup, name) {
  const copy = JSON.parse(JSON.stringify(backup));
  delete copy.tables[name];
  return copy;
}

function snapshotWorkspace(sql) {
  const snap = {};
  for (const name of EXPORT_TABLES) {
    snap[name] = sql.all(`SELECT * FROM ${name}`);
  }
  return snap;
}
