import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, MASTER, makeEnv, sqlOf } from "../v1/harness.js";
import { b64ToBytes, contentAad, decryptBytes, unwrapDataKey } from "../v1/crypto.js";

const KEY = "FL-IMPORT-AAAA";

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
  return { status: res.status, body, text, isError: !!(body.result && body.result.isError) };
}

function importCall(env, payload, headers) {
  return worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/tasks/import", {
    method: "POST",
    headers: Object.assign({ "content-type": "application/json", "x-admin-key": ADMIN_KEY }, headers || {}),
    body: JSON.stringify(payload),
  }), env);
}

function snapTasks(sql) {
  return JSON.stringify(sql.all(
    `SELECT id, task_no, created_at, status, request, prompt, result_md, result_r2_key, external_ref
     FROM tasks ORDER BY id`,
  ));
}

async function dataKeyFor(shared, licenseId) {
  const wrapped = (await shared.db.all(
    `SELECT wrapped_data_key FROM licenses WHERE id = ?`,
    [licenseId],
  ))[0].wrapped_data_key;
  return unwrapDataKey(wrapped, MASTER);
}

async function openField(licenseId, row, field, dataKey) {
  const stored = String(row[field] || "");
  assert.equal(stored.startsWith("enc:"), true);
  const opened = await decryptBytes(b64ToBytes(stored.slice(4)), dataKey, {
    aad: contentAad(licenseId, "tasks:" + row.id + ":" + field, 1),
  });
  return new TextDecoder().decode(opened.plain);
}

describe("admin task import", { concurrency: false }, () => {
  it("rejects a missing or bad operator key", async () => {
    const { env } = await makeEnv();
    const missing = await importCall(env, { license_id: "none", tasks: [] }, { "x-admin-key": "" });
    assert.equal(missing.status, 401);
    const bad = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/tasks/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": "not-the-key" },
      body: JSON.stringify({ license_id: "none", tasks: [] }),
    }), env);
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error, "unauthorized");
  });

  it("dry-runs a plan, then preserves numbers, dates, and long text", async () => {
    const { env, shared, silos, blobs } = await makeEnv();
    const created = await register(env);
    const licenseId = created.license_id;
    await mcp(env, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const prompt = "P".repeat(50000);
    const result = "R".repeat(9000);
    const payload = {
      license_id: licenseId,
      dry_run: true,
      batch_id: "batch-dry",
      tasks: [{
        task_no: 10,
        external_ref: "notion:page-10",
        status: "done",
        assigned_ai: "Claude",
        category: "code",
        priority: "high",
        request: "Long historical task",
        prompt,
        result_md: result,
        created_at: "2024-01-02T03:04:05.000Z",
        updated_at: "2024-01-03T03:04:05.000Z",
        completed_at: "2024-02-03T04:05:06.000Z",
      }],
    };
    const sql = () => sqlOf(silos, licenseId);
    const before = snapTasks(sql());
    const dry = await importCall(env, payload);
    const dryBody = await dry.json();
    assert.equal(dry.status, 200);
    assert.deepEqual(dryBody, {
      ok: true,
      dry_run: true,
      batch_id: "batch-dry",
      planned: { insert: 1, skip: 0, renumber: 0, fold: 0 },
      conflicts: [],
    });
    assert.equal(snapTasks(sql()), before);
    assert.equal(blobs.objects.size, 0);

    payload.dry_run = false;
    const live = await importCall(env, payload);
    const liveBody = await live.json();
    assert.equal(live.status, 200);
    assert.equal(liveBody.inserted, 1);
    assert.equal(liveBody.skipped, 0);
    const row = sql().all(`SELECT * FROM tasks WHERE task_no = 10`)[0];
    const key = await dataKeyFor(shared, licenseId);
    assert.equal(row.created_at, "2024-01-02T03:04:05.000Z");
    assert.equal(row.completed_at, "2024-02-03T04:05:06.000Z");
    assert.equal(row.status, "done");
    assert.equal(row.assigned_ai, "Claude");
    assert.ok(row.assigned_connection);
    assert.equal(await openField(licenseId, row, "prompt", key), prompt);
    assert.equal(await openField(licenseId, row, "external_ref", key), "notion:page-10");
    assert.ok(row.result_r2_key);
    assert.equal(Number(row.result_len), 9000);
    const cipher = await blobs.get(row.result_r2_key);
    const opened = await decryptBytes(cipher, key, {
      aad: contentAad(licenseId, "r2:" + row.result_r2_key, 1),
    });
    assert.equal(new TextDecoder().decode(opened.plain), result);
    const audit = await shared.db.all(
      `SELECT result FROM admin_audit WHERE action = 'tasks.import' ORDER BY created_at`,
    );
    assert.match(audit.map(item => item.result).join("\n"), /batch_id=batch-dry;dry_run=true;inserted=1/);
    assert.match(audit[audit.length - 1].result, /dry_run=false;inserted=1;skipped=0/);
  });

  it("skips a repeated external_ref and refuses an occupied task number", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    const licenseId = created.license_id;
    const first = await importCall(env, {
      license_id: licenseId,
      batch_id: "batch-once",
      tasks: [
        { task_no: 4, external_ref: "notion:a", request: "Alpha", prompt: "alpha" },
        { task_no: 5, external_ref: "notion:b", request: "Beta", prompt: "beta" },
      ],
    });
    assert.equal((await first.json()).inserted, 2);
    const sql = sqlOf(silos, licenseId);
    const before = snapTasks(sql);
    const again = await importCall(env, {
      license_id: licenseId,
      tasks: [
        { task_no: 4, external_ref: "notion:a", request: "Alpha", prompt: "alpha" },
        { task_no: 5, external_ref: "notion:b", request: "Beta", prompt: "beta" },
      ],
    });
    const skipped = await again.json();
    assert.equal(again.status, 200);
    assert.equal(skipped.inserted, 0);
    assert.equal(skipped.skipped, 2);
    assert.equal(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n, 2);
    assert.equal(snapTasks(sql), before);

    const clash = await importCall(env, {
      license_id: licenseId,
      dry_run: true,
      tasks: [{ task_no: 4, external_ref: "notion:other", request: "Nope", prompt: "nope" }],
    });
    const clashBody = await clash.json();
    assert.equal(clash.status, 409);
    assert.deepEqual(clashBody.conflicts, [4]);
    assert.equal(snapTasks(sql), before);
    const clashLive = await importCall(env, {
      license_id: licenseId,
      tasks: [{ task_no: 4, external_ref: "notion:other", request: "Nope", prompt: "nope" }],
    });
    assert.equal(clashLive.status, 409);
    assert.equal(snapTasks(sql), before);
  });

  it("renumbers in place, folds after the target result exists, and queues max+1", async () => {
    const { env, shared, silos, blobs } = await makeEnv();
    const created = await register(env);
    const licenseId = created.license_id;
    await mcp(env, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const first = await mcp(env, "tasks", { action: "queue", request: "live-one", assigned_ai: "Claude" });
    const second = await mcp(env, "tasks", { action: "queue", request: "live-two", assigned_ai: "Claude" });
    assert.match(first.text, /Queued task 1/);
    assert.match(second.text, /Queued task 2/);
    const seeded = await importCall(env, {
      license_id: licenseId,
      tasks: [{
        task_no: 3,
        external_ref: "notion:3",
        status: "done",
        request: "Source",
        prompt: "source prompt",
        result_md: "SOURCE-RESULT",
        created_at: "2022-02-02T02:02:02.000Z",
      }],
    });
    assert.equal((await seeded.json()).inserted, 1);
    const sql = sqlOf(silos, licenseId);
    const original = sql.all(`SELECT id, task_no, created_at, request FROM tasks WHERE task_no IN (1, 2) ORDER BY task_no`);
    const before = snapTasks(sql);
    const plan = {
      license_id: licenseId,
      batch_id: "batch-move",
      tasks: [
        {
          task_no: 2,
          external_ref: "notion:new-2",
          status: "inbox",
          assigned_ai: "Claude",
          request: "Imported two",
          prompt: "P".repeat(50000),
          created_at: "2024-01-02T03:04:05.000Z",
        },
        {
          task_no: 284,
          external_ref: "notion:284",
          status: "done",
          request: "Merged",
          prompt: "merged prompt",
          result_md: "R".repeat(9000),
          created_at: "2023-05-05T05:05:05.000Z",
          completed_at: "2023-06-06T06:06:06.000Z",
        },
      ],
      renumber: [
        { from_task_no: 1, to_task_no: 285 },
        { from_task_no: 2, to_task_no: 286 },
      ],
      fold: [{ from_task_no: 3, into_task_no: 284 }],
    };
    const dry = await importCall(env, Object.assign({ dry_run: true }, plan));
    const dryBody = await dry.json();
    assert.equal(dry.status, 200);
    assert.deepEqual(dryBody.planned, { insert: 2, skip: 0, renumber: 2, fold: 1 });
    assert.deepEqual(dryBody.conflicts, []);
    assert.equal(snapTasks(sql), before);

    const live = await importCall(env, plan);
    const liveBody = await live.json();
    assert.equal(live.status, 200, JSON.stringify(liveBody));
    assert.equal(liveBody.inserted, 2);
    assert.equal(liveBody.renumbered, 2);
    assert.equal(liveBody.folded, 1);
    const kept = sql.all(`SELECT * FROM tasks WHERE id = ?`, [original[0].id])[0];
    assert.equal(kept.task_no, 285);
    assert.equal(kept.created_at, original[0].created_at);
    assert.equal(kept.request, original[0].request);
    const keptTwo = sql.all(`SELECT task_no, request FROM tasks WHERE id = ?`, [original[1].id])[0];
    assert.equal(keptTwo.task_no, 286);
    assert.equal(keptTwo.request, original[1].request);
    assert.equal(sql.all(`SELECT id FROM tasks WHERE task_no = 3`).length, 0);
    const key = await dataKeyFor(shared, licenseId);
    const imported = sql.all(`SELECT * FROM tasks WHERE task_no = 2 AND id != ?`, [original[1].id])[0];
    assert.equal(await openField(licenseId, imported, "prompt", key), "P".repeat(50000));
    assert.equal(imported.created_at, "2024-01-02T03:04:05.000Z");
    const folded = sql.all(`SELECT * FROM tasks WHERE task_no = 284`)[0];
    assert.equal(folded.completed_at, "2023-06-06T06:06:06.000Z");
    const cipher = await blobs.get(folded.result_r2_key);
    const opened = await decryptBytes(cipher, key, {
      aad: contentAad(licenseId, "r2:" + folded.result_r2_key, 1),
    });
    assert.equal(new TextDecoder().decode(opened.plain), "R".repeat(9000));

    const moved = await importCall(env, {
      license_id: licenseId,
      tasks: [
        { task_no: 4, external_ref: "notion:4", status: "done", request: "Move from", prompt: "from", result_md: "MOVE-ME", created_at: "2021-01-01T00:00:00.000Z" },
        { task_no: 5, external_ref: "notion:5", status: "inbox", request: "Move into", prompt: "into", created_at: "2021-01-02T00:00:00.000Z" },
      ],
    });
    assert.equal((await moved.json()).inserted, 2);
    const intoBefore = sql.all(`SELECT id, created_at FROM tasks WHERE task_no = 5`)[0];
    const foldMove = await importCall(env, {
      license_id: licenseId,
      tasks: [],
      fold: [{ from_task_no: 4, into_task_no: 5 }],
    });
    assert.equal(foldMove.status, 200, JSON.stringify(await foldMove.json()));
    assert.equal(sql.all(`SELECT id FROM tasks WHERE task_no = 4`).length, 0);
    const intoAfter = sql.all(`SELECT * FROM tasks WHERE task_no = 5`)[0];
    assert.equal(intoAfter.id, intoBefore.id);
    assert.equal(intoAfter.created_at, intoBefore.created_at);
    assert.equal(await openField(licenseId, intoAfter, "result_md", key), "MOVE-ME");

    const queued = await mcp(env, "tasks", { action: "queue", request: "after-the-import", assigned_ai: "Claude" });
    assert.match(queued.text, /Queued task 287/);
    const counts = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/open-tasks", {
      headers: { authorization: "Bearer " + KEY },
    }), env);
    const open = await counts.json();
    assert.equal(open.counts.Claude >= 1, true);
  });
});
