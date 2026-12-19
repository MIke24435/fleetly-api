import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { QUERY_DISABLED_CODE, QUERY_DISABLED_MESSAGE, toolDefinitions } from "../v1/mcp.js";

const DAY = 24 * 60 * 60 * 1000;
const INTERNAL_NAMES = [
  "usage_snapshots", "task_audit", "saved_queries", "notify_log", "webhook_secret",
  "request_hash", "result_r2_key", "sqlite_master", "schema_version", "wrapped_data_key",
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
  return { status: res.status, body, text, isError: !!(body.result && body.result.isError), data: body.result && body.result.data };
}

async function seedFleet(env, key) {
  const claude = await mcp(env, key, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
  const muse = await mcp(env, key, "fleet", { action: "onboard", vendor: "Muse", plan: "plus" });
  return {
    claudeKey: claude.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0],
    museKey: muse.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0],
  };
}

async function finishTask(env, ownerKey, connectionKey, request, result, extra) {
  const queued = await mcp(env, ownerKey, "tasks", Object.assign({
    action: "queue",
    request,
    assigned_ai: "Claude",
    category: "research",
  }, extra || {}));
  assert.equal(queued.isError, false, queued.text);
  const taskNo = Number((queued.text.match(/Queued task (\d+)/) || [])[1]);
  const claimed = await mcp(env, connectionKey, "tasks", { action: "claim", task_no: taskNo });
  assert.equal(claimed.isError, false, claimed.text);
  const completed = await mcp(env, connectionKey, "tasks", { action: "complete", task_no: taskNo, result_md: result });
  assert.equal(completed.isError, false, completed.text);
  return taskNo;
}

function assertQueryDisabled(result, label) {
  assert.equal(result.isError, true, (label || "") + " " + result.text);
  assert.match(result.text, new RegExp(QUERY_DISABLED_CODE));
  assert.match(result.text, /Raw SQL queries are not enabled/);
  assert.match(result.text, /tasks\.list/);
  assert.match(result.text, /tasks\.search/);
  assert.match(result.text, /tasks\.bulk_get/);
  for (const name of INTERNAL_NAMES) {
    assert.equal(result.text.includes(name), false, name + " leaked in " + result.text);
  }
}

describe("mcp search, disabled query, and task writes", { concurrency: false }, () => {
  it("searches prompts, results, appends, and reports with filters and bulk fetch", async () => {
    const { env } = await makeEnv();
    const key = "FL-QRY01-AAAA";
    await register(env, key);
    const { claudeKey } = await seedFleet(env, key);

    const first = await finishTask(env, key, claudeKey, "Alpha prompt about nebula charts", "Alpha result with comet dust");
    const second = await finishTask(env, key, claudeKey, "Beta prompt about orchard irrigation", "Beta result with soil sensors");
    await mcp(env, key, "tasks", { action: "note", task_no: first, body: "Remember the nebula appendix." });
    const appended = await mcp(env, key, "tasks", {
      action: "append",
      task_no: first,
      subject: "Follow-up sources",
      content: "Added the quasar catalog citation.",
      ai: "Claude",
    });
    assert.equal(appended.isError, false, appended.text);
    await mcp(env, key, "reports", { action: "save", name: "Sky notes", spec: "Report mentions nebula charts." });

    const byPrompt = await mcp(env, key, "tasks", { action: "search", query: "nebula charts", in: "prompt" });
    assert.equal(byPrompt.isError, false, byPrompt.text);
    assert.match(byPrompt.text, /#1 /);
    assert.equal(byPrompt.text.includes("#2 "), false);

    const byResult = await mcp(env, key, "kb", { q: "comet dust", in: "result" });
    assert.equal(byResult.isError, false, byResult.text);
    assert.match(byResult.text, /#1 /);

    const byAppend = await mcp(env, key, "tasks", { action: "search", q: "quasar catalog" });
    assert.match(byAppend.text, /#1 /);

    const byNote = await mcp(env, key, "tasks", { action: "search", query: "nebula appendix" });
    assert.match(byNote.text, /#1 /);

    const byReport = await mcp(env, key, "kb", { action: "search", query: "nebula charts" });
    assert.match(byReport.text, /Report · Sky notes/);

    const filtered = await mcp(env, key, "tasks", {
      action: "search",
      query: "prompt",
      ai: "Claude",
      status: "done",
      category: "research",
      limit: 50,
      offset: 0,
    });
    assert.equal(filtered.isError, false, filtered.text);
    assert.match(filtered.text, /#1 /);
    assert.match(filtered.text, /#2 /);

    const bulk = await mcp(env, key, "tasks", { action: "bulk_get", task_nos: [first, second] });
    assert.equal(bulk.isError, false, bulk.text);
    assert.match(bulk.text, /Alpha prompt about nebula charts/);
    assert.match(bulk.text, /Alpha result with comet dust/);
    assert.match(bulk.text, /Follow-up sources/);
    assert.match(bulk.text, /Beta prompt about orchard irrigation/);
    assert.match(bulk.text, /Beta result with soil sensors/);

    const bulkText = await mcp(env, key, "tasks", { action: "get", task: "#1, #2" });
    assert.match(bulkText.text, /Alpha prompt about nebula charts/);
    assert.match(bulkText.text, /Beta result with soil sensors/);
  });

  it("hides query from tools/list and rejects schema, SQL, and aliases", async () => {
    const { env } = await makeEnv();
    const key = "FL-QRY02-BBBB";
    await register(env, key);
    const listed = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }), env);
    const catalog = await listed.json();
    const names = catalog.result.tools.map(tool => tool.name);
    assert.equal(names.includes("query"), false);
    assert.deepEqual(names, toolDefinitions().map(tool => tool.name));
    const dumped = JSON.stringify(catalog.result.tools);
    for (const name of INTERNAL_NAMES.concat(["query.schema", "query.sql"])) {
      assert.equal(dumped.includes(name), false, name);
    }

    const help = await mcp(env, key, "help", { action: "all" });
    assert.equal(help.isError, false, help.text);
    assert.equal(help.text.includes("query"), false, help.text);
    for (const name of INTERNAL_NAMES) assert.equal(help.text.includes(name), false, name);

    for (const [name, args] of [
      ["query", { action: "schema" }],
      ["query", { action: "sql", sql: "SELECT task_no FROM tasks" }],
      ["query.schema", {}],
      ["query.sql", { sql: "SELECT * FROM tasks" }],
      ["sql", { sql: "SELECT * FROM connections" }],
      ["schema", {}],
    ]) {
      assertQueryDisabled(await mcp(env, key, name, args), name);
    }

    for (const path of ["/api/v1/query", "/api/v1/schema", "/api/v1/query/sql", "/api/v1/query/schema"]) {
      const res = await worker.fetch(new Request("https://mcp.fleetlybots.com" + path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        body: JSON.stringify({ sql: "SELECT * FROM tasks" }),
      }), env);
      const body = await res.json();
      assert.equal(res.status, 403, path);
      assert.equal(body.error, QUERY_DISABLED_CODE);
      assert.equal(body.message, QUERY_DISABLED_MESSAGE);
    }
  });

  it("windows Free history to 30 days and leaves Premium, trial, Ultra, and legacy open", async () => {
    async function agedLicense(key, record) {
      const { env, silos } = await makeEnv();
      const created = await register(env, key, record);
      const { claudeKey } = await seedFleet(env, key);
      const recent = await finishTask(env, key, claudeKey, "Recent window prompt", "Recent window result");
      const old = await finishTask(env, key, claudeKey, "Ancient window prompt", "Ancient window result");
      const sql = sqlOf(silos, created.license_id);
      const oldIso = new Date(Date.now() - 40 * DAY).toISOString();
      sql.run(`UPDATE tasks SET created_at = ? WHERE task_no = ?`, [oldIso, old]);
      return { env, key, recent, old };
    }

    const free = await agedLicense("FL-QRY03-FREE", { plan: "free", plan_tier: "free", plan_status: "free" });
    const freeSearch = await mcp(free.env, free.key, "tasks", { action: "search", query: "window prompt" });
    assert.match(freeSearch.text, /Recent window prompt/);
    assert.equal(freeSearch.text.includes("Ancient window prompt"), false);
    assert.match(freeSearch.text, /last 30 days on Free/);
    const freeBulk = await mcp(free.env, free.key, "tasks", { action: "bulk_get", task_nos: [free.recent, free.old] });
    assert.match(freeBulk.text, /Recent window prompt/);
    assert.match(freeBulk.text, /Older tasks are still saved/);
    assertQueryDisabled(await mcp(free.env, free.key, "query", { action: "sql", sql: "SELECT task_no FROM tasks ORDER BY task_no" }));

    for (const [key, record] of [
      ["FL-QRY03-PREM", { plan: "premium", plan_tier: "premium", plan_status: "active", paid_tier: "premium" }],
      ["FL-QRY03-TRIL", {
        plan: "premium", plan_tier: "premium", plan_status: "trialing",
        trial_started_at: new Date().toISOString(),
        trial_ends_at: new Date(Date.now() + 10 * DAY).toISOString(),
      }],
      ["FL-QRY03-ULTR", { plan: "ultra", plan_tier: "ultra", plan_status: "active", paid_tier: "ultra" }],
      ["FL-QRY03-LEGY", { plan: "membership" }],
    ]) {
      const paid = await agedLicense(key, record);
      const search = await mcp(paid.env, paid.key, "tasks", { action: "search", query: "Ancient window prompt" });
      assert.equal(search.isError, false, key + " " + search.text);
      assert.match(search.text, /Ancient window prompt/, key);
      assert.equal(search.text.includes("last 30 days on Free"), false, key);
      assertQueryDisabled(await mcp(paid.env, paid.key, "query", { action: "sql", sql: "SELECT task_no FROM tasks ORDER BY task_no" }), key);
    }
  });

  it("appends with a subject header, updates mutable fields, and reopens without losing the result", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-QRY04-CCCC";
    const created = await register(env, key);
    const { claudeKey } = await seedFleet(env, key);
    const taskNo = await finishTask(env, key, claudeKey, "Original prompt text", "Original finished result");

    const appended = await mcp(env, key, "tasks", {
      action: "append",
      task_no: taskNo,
      subject: "Extra analysis",
      content: "Second pass details.",
      ai: "Claude",
    });
    assert.equal(appended.isError, false, appended.text);
    assert.match(appended.text, /### Extra analysis/);
    assert.match(appended.text, /\*\*AI:\*\* Claude/);
    assert.match(appended.text, /\*\*Date:\*\*/);
    assert.match(appended.text, /\*\*Time:\*\*/);
    assert.match(appended.text, /Second pass details/);

    const sql = sqlOf(silos, created.license_id);
    const entry = sql.all("SELECT task_no, subject, ai, content, created_at FROM task_entries WHERE task_no = ?", [taskNo])[0];
    assert.equal(entry.subject, "Extra analysis");
    assert.equal(entry.ai, "Claude");
    assert.ok(entry.created_at);
    assertQueryDisabled(await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT task_no, subject, ai, content FROM task_entries WHERE subject = ?",
      params: ["Extra analysis"],
    }));

    const got = await mcp(env, key, "tasks", { action: "get", task_no: taskNo });
    assert.match(got.text, /Original finished result/);
    assert.match(got.text, /### Extra analysis/);
    assert.match(got.text, /Second pass details/);

    const updated = await mcp(env, key, "tasks", {
      action: "update",
      task_no: taskNo,
      assigned_ai: "Muse",
      priority: "high",
      project: "sky-survey",
      category: "research",
      tags: "nebula, follow-up",
      due_at: "2026-12-31",
      request: "Clarified original prompt text",
    });
    assert.equal(updated.isError, false, updated.text);
    const row = sql.all("SELECT assigned_ai, priority, project, category, tags, due_at, request, result_md, completed_at, task_no, updated_at FROM tasks WHERE task_no = ?", [taskNo])[0];
    assert.equal(row.assigned_ai, "Muse");
    assert.equal(row.priority, "high");
    assert.equal(row.project, "sky-survey");
    assert.equal(row.tags, "nebula, follow-up");
    assert.ok(row.updated_at);
    const audit = sql.all("SELECT action FROM task_audit WHERE task_no = ? AND action = 'update'", [taskNo]);
    assert.equal(audit.length, 1);
    const afterUpdate = await mcp(env, key, "tasks", { action: "get", task_no: taskNo });
    assert.match(afterUpdate.text, /Clarified original prompt text/);
    assert.match(afterUpdate.text, /Original finished result/);

    for (const patch of [
      { completed_at: "2020-01-01T00:00:00.000Z" },
      { completed_by: "Hacker" },
      { created_at: "2020-01-01T00:00:00.000Z" },
      { result_md: "overwrite" },
      { status: "inbox" },
    ]) {
      const denied = await mcp(env, key, "tasks", Object.assign({ action: "update", task_no: taskNo }, patch));
      assert.equal(denied.isError, true, JSON.stringify(patch) + " " + denied.text);
    }
    const unchanged = sql.all("SELECT completed_at, completed_by, result_md, status FROM tasks WHERE task_no = ?", [taskNo])[0];
    assert.equal(unchanged.status, "done");
    assert.ok(unchanged.completed_at);
    assert.equal(String(unchanged.result_md).startsWith("enc:"), true);

    const reopened = await mcp(env, key, "tasks", { action: "reopen", task_no: taskNo, assigned_ai: "Claude" });
    assert.equal(reopened.isError, false, reopened.text);
    const again = sql.all("SELECT status, assigned_ai, result_md, completed_at FROM tasks WHERE task_no = ?", [taskNo])[0];
    assert.equal(again.status, "inbox");
    assert.equal(again.assigned_ai, "Claude");
    assert.ok(again.completed_at);
    const shown = await mcp(env, key, "tasks", { action: "get", task_no: taskNo });
    assert.match(shown.text, /Original finished result/);
    assert.match(shown.text, /### Extra analysis/);
    assert.match(shown.text, /Status: inbox/);
  });

  it("keeps reports and append attribution owner-safe after query is disabled", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-QRY06-GATE";
    const created = await register(env, key);
    const { museKey } = await seedFleet(env, key);
    const taskNo = await finishTask(env, key, museKey, "Gate prompt", "Gate result", { assigned_ai: "Muse" });
    await mcp(env, key, "reports", { action: "save", name: "Owner only", spec: "Secret owner report phrase xyzzy." });

    assertQueryDisabled(await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM connections" }));
    assertQueryDisabled(await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM tasks" }));

    const ownerSearch = await mcp(env, key, "tasks", { action: "search", query: "xyzzy" });
    assert.match(ownerSearch.text, /Report · Owner only/);
    const museSearch = await mcp(env, museKey, "tasks", { action: "search", query: "xyzzy" });
    assert.equal(museSearch.text.includes("Report · Owner only"), false, museSearch.text);
    assert.equal(museSearch.text.includes("xyzzy"), false, museSearch.text);
    const museKb = await mcp(env, museKey, "kb", { action: "search", query: "xyzzy" });
    assert.equal(museKb.text.includes("Report · Owner only"), false, museKb.text);

    const spoof = await mcp(env, museKey, "tasks", {
      action: "append",
      task_no: taskNo,
      subject: "Spoof attempt",
      content: "Trying to look like Claude.",
      ai: "Claude",
    });
    assert.equal(spoof.isError, false, spoof.text);
    assert.match(spoof.text, /\*\*AI:\*\* Muse/);
    assert.equal(spoof.text.includes("**AI:** Claude"), false);
    const sql = sqlOf(silos, created.license_id);
    const entry = sql.all("SELECT ai FROM task_entries WHERE subject = ?", ["Spoof attempt"])[0];
    assert.equal(entry.ai, "Muse");
  });

  it("keeps keyword search working while encrypted SQL text search stays disabled", async () => {
    const { env } = await makeEnv();
    const key = "FL-QRY08-CAP1";
    await register(env, key);
    const { claudeKey } = await seedFleet(env, key);
    await finishTask(env, key, claudeKey, "Keyword nebula prompt", "Keyword comet result");

    for (const statement of [
      "SELECT task_no FROM tasks WHERE request LIKE '%nebula%'",
      "SELECT task_no FROM tasks WHERE INSTR(result_md, 'comet') > 0",
      "SELECT task_no FROM tasks WHERE prompt GLOB '*nebula*'",
    ]) {
      assertQueryDisabled(await mcp(env, key, "query", { action: "sql", sql: statement }), statement);
    }

    const found = await mcp(env, key, "tasks", { action: "search", query: "nebula prompt" });
    assert.match(found.text, /Keyword nebula prompt/);
  });
});
