import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { assertReadOnlySql, SqlReadError, usesEncryptedTextSearch } from "../v1/sql-read.js";

const DAY = 24 * 60 * 60 * 1000;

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

describe("mcp search, sql, and task writes", { concurrency: false }, () => {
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

  it("runs read-only SQL, discovers schema, and rejects writes and secrets", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-QRY02-BBBB";
    const created = await register(env, key);
    const { claudeKey } = await seedFleet(env, key);
    const taskNo = await finishTask(env, key, claudeKey, "Joinable prompt", "Joinable result");
    await mcp(env, claudeKey, "usage", { action: "log", pct_used: 41 });
    await mcp(env, key, "tasks", {
      action: "append",
      task_no: taskNo,
      subject: "Join note",
      content: "Append row for SQL.",
      ai: "Muse",
    });

    const schema = await mcp(env, key, "query", { action: "schema" });
    assert.equal(schema.isError, false, schema.text);
    assert.match(schema.text, /tasks · /);
    assert.match(schema.text, /task_entries/);
    assert.match(schema.text, /usage_snapshots/);
    assert.match(schema.text, /connections/);
    assert.equal(schema.text.includes("request_hash"), false);
    assert.equal(schema.text.includes("settings"), false);
    assert.equal(schema.text.includes("sqlite_"), false);

    const selected = await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT task_no, status, assigned_ai FROM tasks WHERE task_no = ?",
      params: [taskNo],
    });
    assert.equal(selected.isError, false, selected.text);
    assert.match(selected.text, /task_no=/);
    assert.match(selected.text, /done/);

    const withJoin = await mcp(env, key, "query", {
      action: "sql",
      sql: `WITH latest AS (
              SELECT connection_id, pct_used FROM usage_snapshots
            )
            SELECT t.task_no, t.assigned_ai, c.vendor, u.pct_used, e.subject, e.ai
            FROM tasks t
            LEFT JOIN connections c ON lower(c.vendor) = lower(t.assigned_ai)
            LEFT JOIN latest u ON u.connection_id = c.id
            LEFT JOIN task_entries e ON e.task_no = t.task_no
            WHERE t.task_no = ?`,
      params: [taskNo],
    });
    assert.equal(withJoin.isError, false, withJoin.text);
    assert.match(withJoin.text, /Join note/);
    assert.match(withJoin.text, /Muse/);
    assert.match(withJoin.text, /41/);

    for (const sql of [
      "INSERT INTO tasks (id, task_no) VALUES ('x', 99)",
      "UPDATE tasks SET status = 'inbox'",
      "DELETE FROM tasks",
      "DROP TABLE tasks",
      "ALTER TABLE tasks ADD COLUMN x TEXT",
      "CREATE TABLE nope (id TEXT)",
      "REPLACE INTO tasks (id, task_no) VALUES ('x', 1)",
      "ATTACH DATABASE 'x' AS other",
      "DETACH DATABASE other",
      "PRAGMA table_info(tasks)",
      "VACUUM",
      "REINDEX",
      "BEGIN",
      "COMMIT",
      "ROLLBACK",
      "SELECT task_no FROM tasks; SELECT 1",
      "SELECT request_hash FROM tasks",
      "SELECT * FROM settings",
      "SELECT name FROM sqlite_master",
    ]) {
      const denied = await mcp(env, key, "query", { action: "sql", sql });
      assert.equal(denied.isError, true, sql + " :: " + denied.text);
    }

    assert.throws(() => assertReadOnlySql("SELECT 1; DROP TABLE tasks"), SqlReadError);
    const sql = sqlOf(silos, created.license_id);
    const stored = sql.all("SELECT content FROM task_entries")[0];
    assert.equal(String(stored.content).startsWith("enc:"), true);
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
    const freeSql = await mcp(free.env, free.key, "query", { action: "sql", sql: "SELECT task_no FROM tasks ORDER BY task_no" });
    assert.match(freeSql.text, /task_no="?1"?|task_no=1/);
    assert.equal(/task_no=2\b/.test(freeSql.text), false);
    assert.match(freeSql.text, /last 30 days on Free/);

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
      const sql = await mcp(paid.env, paid.key, "query", { action: "sql", sql: "SELECT task_no FROM tasks ORDER BY task_no" });
      assert.match(sql.text, /task_no=1/);
      assert.match(sql.text, /task_no=2/);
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
    const queried = await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT task_no, subject, ai, content FROM task_entries WHERE subject = ?",
      params: ["Extra analysis"],
    });
    assert.equal(queried.isError, false, queried.text);
    assert.match(queried.text, /Second pass details/);

    const got = await mcp(env, key, "tasks", { action: "get", task_no: taskNo });
    assert.match(got.text, /Original finished result/);
    assert.match(got.text, /### Extra analysis/);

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

  it("rejects quoted identifier bypasses, pragma functions, recursive CTEs, and blob bombs", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-QRY05-SAFE";
    const created = await register(env, key, { plan: "free", plan_tier: "free", plan_status: "free" });
    const { claudeKey } = await seedFleet(env, key);
    const recent = await finishTask(env, key, claudeKey, "Recent safe prompt", "Recent safe result");
    const old = await finishTask(env, key, claudeKey, "Ancient safe prompt", "Ancient safe result");
    const sql = sqlOf(silos, created.license_id);
    sql.run(`UPDATE tasks SET created_at = ? WHERE task_no = ?`, [new Date(Date.now() - 40 * DAY).toISOString(), old]);

    for (const statement of [
      "SELECT * FROM \"settings\"",
      "SELECT * FROM `sqlite_master`",
      "SELECT \"request_hash\" FROM tasks",
      "SELECT * FROM \"main\".tasks",
      "SELECT * FROM main.tasks",
      "SELECT * FROM pragma_table_info('settings')",
      "SELECT * FROM pragma_database_list",
      "WITH RECURSIVE n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 5) SELECT x FROM n",
      "SELECT zeroblob(1000000)",
      "SELECT randomblob(1000000)",
    ]) {
      const denied = await mcp(env, key, "query", { action: "sql", sql: statement });
      assert.equal(denied.isError, true, statement + " :: " + denied.text);
      assert.equal(denied.text.includes("wrapped_data_key"), false, statement);
    }

    const windowed = await mcp(env, key, "query", { action: "sql", sql: "SELECT task_no FROM tasks ORDER BY task_no" });
    assert.equal(windowed.isError, false, windowed.text);
    assert.match(windowed.text, /task_no=1/);
    assert.equal(/task_no=2\b/.test(windowed.text), false);

    assert.throws(() => assertReadOnlySql("SELECT * FROM \"settings\""), SqlReadError);
    assert.throws(() => assertReadOnlySql("SELECT * FROM \"main\".tasks"), SqlReadError);
    assert.throws(() => assertReadOnlySql("SELECT * FROM pragma_table_info('settings')"), SqlReadError);
    assert.equal(recent, 1);
  });

  it("strips blocked columns from SELECT * and keeps reports and append attribution owner-safe", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-QRY06-GATE";
    const created = await register(env, key);
    const { claudeKey, museKey } = await seedFleet(env, key);
    const taskNo = await finishTask(env, key, museKey, "Gate prompt", "Gate result", { assigned_ai: "Muse" });
    await mcp(env, key, "reports", { action: "save", name: "Owner only", spec: "Secret owner report phrase xyzzy." });

    const connections = await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM connections" });
    assert.equal(connections.isError, false, connections.text);
    for (const leak of ["webhook_url", "schedule_json", "ping_token_hash", "request_hash", "name_hash", "result_r2_key", "wrapped_data_key"]) {
      assert.equal(connections.text.includes(leak), false, leak);
    }
    const tasks = await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM tasks" });
    assert.equal(tasks.isError, false, tasks.text);
    assert.equal(tasks.text.includes("request_hash"), false);
    assert.equal(tasks.text.includes("result_r2_key"), false);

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

  it("decrypts enc: text cells in query.sql after stripping blocked columns", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-QRY07-DEC1";
    const created = await register(env, key);
    const { claudeKey, museKey } = await seedFleet(env, key);
    const prompt = "Readable nebula prompt for SQL decrypt";
    const result = "Readable comet result for SQL decrypt";
    const taskNo = await finishTask(env, key, claudeKey, prompt, result);
    await mcp(env, key, "tasks", { action: "note", task_no: taskNo, body: "Readable note body for SQL decrypt." });
    await mcp(env, key, "tasks", {
      action: "append",
      task_no: taskNo,
      subject: "SQL decrypt append",
      content: "Readable append content for SQL decrypt.",
      ai: "Claude",
    });
    await mcp(env, key, "reports", { action: "save", name: "Decrypt notes", spec: "Readable saved report spec." });
    await mcp(env, key, "fleet", {
      action: "update",
      ai: "Claude",
      webhook_url: "https://hooks.example/secret-decrypt",
      account_label: "Claude desk",
    });

    const sql = sqlOf(silos, created.license_id);
    assert.equal(String(sql.all("SELECT request FROM tasks WHERE task_no = ?", [taskNo])[0].request).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT result_md FROM tasks WHERE task_no = ?", [taskNo])[0].result_md).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT content FROM task_entries")[0].content).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT body_md FROM notes")[0].body_md).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT spec_md FROM saved_reports")[0].spec_md).startsWith("enc:"), true);

    const selected = await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT task_no, request, result_md FROM tasks ORDER BY task_no DESC LIMIT 10",
    });
    assert.equal(selected.isError, false, selected.text);
    assert.match(selected.text, /Readable nebula prompt for SQL decrypt/);
    assert.match(selected.text, /Readable comet result for SQL decrypt/);
    assert.equal(selected.text.includes("enc:"), false, selected.text);
    assert.equal(/request=\s*(·|$)/m.test(selected.text), false, selected.text);
    assert.match(selected.text, /query\.sql returns them decrypted/);

    const bare = await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT request, result_md FROM tasks",
    });
    assert.equal(bare.isError, false, bare.text);
    assert.match(bare.text, /Readable nebula prompt for SQL decrypt/);
    assert.match(bare.text, /Readable comet result for SQL decrypt/);
    assert.equal(bare.text.includes("enc:"), false, bare.text);

    const aliased = await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT request AS body FROM tasks",
    });
    assert.equal(aliased.isError, false, aliased.text);
    assert.match(aliased.text, /Readable nebula prompt for SQL decrypt/);
    assert.equal(aliased.text.includes("enc:"), false, aliased.text);

    for (const statement of [
      "SELECT * FROM task_entries",
      "SELECT * FROM notes",
      "SELECT * FROM saved_reports",
    ]) {
      const opened = await mcp(env, key, "query", { action: "sql", sql: statement });
      assert.equal(opened.isError, false, statement + " :: " + opened.text);
      assert.equal(opened.text.includes("enc:"), false, statement + " :: " + opened.text);
    }
    const entries = await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM task_entries" });
    assert.match(entries.text, /Readable append content for SQL decrypt/);
    const notes = await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM notes" });
    assert.match(notes.text, /Readable note body for SQL decrypt/);
    const reports = await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM saved_reports" });
    assert.match(reports.text, /Readable saved report spec/);
    assert.match(reports.text, /Decrypt notes/);

    const tasks = await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM tasks" });
    assert.equal(tasks.isError, false, tasks.text);
    assert.match(tasks.text, /Readable nebula prompt for SQL decrypt/);
    for (const leak of ["request_hash", "result_r2_key", "wrapped_data_key", "webhook_url", "ping_token_hash"]) {
      assert.equal(tasks.text.includes(leak), false, leak);
    }
    const connections = await mcp(env, key, "query", { action: "sql", sql: "SELECT * FROM connections" });
    assert.equal(connections.isError, false, connections.text);
    assert.match(connections.text, /Claude desk/);
    assert.equal(connections.text.includes("webhook_url"), false);
    assert.equal(connections.text.includes("https://hooks.example/secret-decrypt"), false);
    assert.equal(connections.text.includes("schedule_json"), false);
    assert.equal(connections.text.includes("enc:"), false, connections.text);

    const schema = await mcp(env, key, "query", { action: "schema" });
    assert.equal(schema.isError, false, schema.text);
    assert.match(schema.text, /encrypted at rest/);
    assert.match(schema.text, /tasks\.search/);
    assert.match(schema.text, /kb search/);

    const museReports = await mcp(env, museKey, "query", { action: "sql", sql: "SELECT * FROM saved_reports" });
    assert.equal(museReports.isError, true, museReports.text);
    assert.match(museReports.text, /Only the license owner/);
    assert.equal(museReports.text.includes("Readable saved report spec"), false);

    assert.equal(String(sql.all("SELECT request FROM tasks WHERE task_no = ?", [taskNo])[0].request).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT spec_md FROM saved_reports")[0].spec_md).startsWith("enc:"), true);
  });

  it("hints when LIKE, INSTR, or GLOB miss encrypted text and caps decrypted bytes", async () => {
    const { env } = await makeEnv();
    const key = "FL-QRY08-CAP1";
    await register(env, key);
    const { claudeKey } = await seedFleet(env, key);
    const taskNo = await finishTask(env, key, claudeKey, "Keyword nebula prompt", "Keyword comet result");

    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE request LIKE '%nebula%'"), true);
    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE INSTR(result_md, 'comet')"), true);
    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE prompt GLOB '*nebula*'"), true);
    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE status = 'done'"), false);

    for (const statement of [
      "SELECT task_no FROM tasks WHERE request LIKE '%nebula%'",
      "SELECT task_no FROM tasks WHERE INSTR(result_md, 'comet') > 0",
      "SELECT task_no FROM tasks WHERE prompt GLOB '*nebula*'",
    ]) {
      const missed = await mcp(env, key, "query", { action: "sql", sql: statement });
      assert.equal(missed.isError, false, statement + " :: " + missed.text);
      assert.match(missed.text, /0 rows/);
      assert.match(missed.text, /tasks\.search or kb search/);
    }

    const found = await mcp(env, key, "tasks", { action: "search", query: "nebula prompt" });
    assert.match(found.text, /Keyword nebula prompt/);

    const bulky = "D".repeat(16000);
    for (let i = 0; i < 12; i++) {
      const appended = await mcp(env, key, "tasks", {
        action: "append",
        task_no: taskNo,
        subject: "Bulk " + i,
        content: bulky + i,
        ai: "Claude",
      });
      assert.equal(appended.isError, false, appended.text);
    }
    const oversized = await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT content FROM task_entries",
    });
    assert.equal(oversized.isError, true, oversized.text);
    assert.match(oversized.text, /too much data/);
    assert.match(oversized.text, /Add LIMIT or select fewer columns/);
    assert.equal(oversized.text.includes("enc:"), false, oversized.text);
    assert.equal(oversized.text.includes(bulky), false, oversized.text);
  });

  it("keeps the Free 30-day SQL window and read-only guards after decryption", async () => {
    const { env, silos } = await makeEnv();
    const key = "FL-QRY09-FREE";
    const created = await register(env, key, { plan: "free", plan_tier: "free", plan_status: "free" });
    const { claudeKey } = await seedFleet(env, key);
    const recent = await finishTask(env, key, claudeKey, "Recent decrypt prompt", "Recent decrypt result");
    const old = await finishTask(env, key, claudeKey, "Ancient decrypt prompt", "Ancient decrypt result");
    const sql = sqlOf(silos, created.license_id);
    sql.run(`UPDATE tasks SET created_at = ? WHERE task_no = ?`, [new Date(Date.now() - 40 * DAY).toISOString(), old]);

    const windowed = await mcp(env, key, "query", {
      action: "sql",
      sql: "SELECT task_no, request, result_md FROM tasks ORDER BY task_no",
    });
    assert.equal(windowed.isError, false, windowed.text);
    assert.match(windowed.text, /Recent decrypt prompt/);
    assert.equal(windowed.text.includes("Ancient decrypt prompt"), false, windowed.text);
    assert.match(windowed.text, /last 30 days on Free/);
    assert.equal(windowed.text.includes("enc:"), false, windowed.text);
    assert.equal(recent, 1);

    for (const statement of [
      "INSERT INTO tasks (id, task_no) VALUES ('x', 99)",
      "SELECT request_hash FROM tasks",
      "SELECT wrapped_data_key FROM settings",
      "SELECT * FROM settings",
      "SELECT * FROM \"settings\"",
      "SELECT name FROM sqlite_master",
      "WITH RECURSIVE n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 5) SELECT x FROM n",
    ]) {
      const denied = await mcp(env, key, "query", { action: "sql", sql: statement });
      assert.equal(denied.isError, true, statement + " :: " + denied.text);
      assert.equal(denied.text.includes("wrapped_data_key"), false, statement);
      assert.equal(denied.text.includes("Ancient decrypt prompt"), false, statement);
    }
  });

  it("does not decrypt Free out-of-window ciphertext replayed through query.sql", async () => {
    async function agedLicense(key, record) {
      const { env, silos } = await makeEnv();
      const created = await register(env, key, record);
      const { claudeKey } = await seedFleet(env, key);
      const recent = await finishTask(env, key, claudeKey, "In window replay prompt", "In window replay result");
      const old = await finishTask(env, key, claudeKey, "Out of window replay prompt XYZ", "Out of window replay result XYZ");
      await mcp(env, key, "tasks", { action: "note", task_no: old, body: "Out of window note XYZ" });
      await mcp(env, key, "tasks", {
        action: "append",
        task_no: old,
        subject: "Old replay append",
        content: "Out of window append XYZ",
        ai: "Claude",
      });
      await mcp(env, key, "reports", { action: "save", name: "Old replay report", spec: "Out of window report XYZ" });
      const sql = sqlOf(silos, created.license_id);
      const oldIso = new Date(Date.now() - 45 * DAY).toISOString();
      sql.run(`UPDATE tasks SET created_at = ? WHERE task_no = ?`, [oldIso, old]);
      sql.run(`UPDATE saved_reports SET updated_at = ?`, [oldIso]);
      return {
        env,
        key,
        recent,
        old,
        requestCipher: String(sql.all("SELECT request FROM tasks WHERE task_no = ?", [old])[0].request),
        resultCipher: String(sql.all("SELECT result_md FROM tasks WHERE task_no = ?", [old])[0].result_md),
        noteCipher: String(sql.all("SELECT body_md FROM notes")[0].body_md),
        entryCipher: String(sql.all("SELECT content FROM task_entries")[0].content),
        reportCipher: String(sql.all("SELECT spec_md FROM saved_reports")[0].spec_md),
        recentRequest: String(sql.all("SELECT request FROM tasks WHERE task_no = ?", [recent])[0].request),
      };
    }

    const free = await agedLicense("FL-QRY10-FRE", { plan: "free", plan_tier: "free", plan_status: "free" });
    const leakedExpr = await mcp(free.env, free.key, "query", {
      action: "sql",
      sql: "SELECT 'p=' || request FROM tasks WHERE task_no = " + free.old,
    });
    assert.equal(leakedExpr.isError, false, leakedExpr.text);
    assert.equal(leakedExpr.text.includes("Out of window replay prompt XYZ"), false, leakedExpr.text);
    assert.match(leakedExpr.text, /0 rows/);

    const inWindow = await mcp(free.env, free.key, "query", {
      action: "sql",
      sql: "SELECT task_no, request, result_md FROM tasks WHERE task_no = " + free.recent,
    });
    assert.equal(inWindow.isError, false, inWindow.text);
    assert.match(inWindow.text, /In window replay prompt/);
    assert.match(inWindow.text, /In window replay result/);
    assert.equal(inWindow.text.includes("enc:"), false, inWindow.text);

    const recentReplay = await mcp(free.env, free.key, "query", {
      action: "sql",
      sql: "SELECT '" + free.recentRequest.replace(/'/g, "''") + "' AS c",
    });
    assert.equal(recentReplay.isError, false, recentReplay.text);
    assert.match(recentReplay.text, /In window replay prompt/);

    for (const [cipher, secret] of [
      [free.requestCipher, "Out of window replay prompt XYZ"],
      [free.resultCipher, "Out of window replay result XYZ"],
      [free.noteCipher, "Out of window note XYZ"],
      [free.entryCipher, "Out of window append XYZ"],
      [free.reportCipher, "Out of window report XYZ"],
    ]) {
      assert.equal(cipher.startsWith("enc:"), true, cipher);
      const replay = await mcp(free.env, free.key, "query", {
        action: "sql",
        sql: "SELECT '" + cipher.replace(/'/g, "''") + "' AS c",
      });
      assert.equal(replay.isError, false, replay.text);
      assert.equal(replay.text.includes(secret), false, secret + " :: " + replay.text);
      const tagged = await mcp(free.env, free.key, "query", {
        action: "sql",
        sql: "SELECT " + free.old + " AS task_no, '" + cipher.replace(/'/g, "''") + "' AS c",
      });
      assert.equal(tagged.isError, false, tagged.text);
      assert.equal(tagged.text.includes(secret), false, secret + " tagged :: " + tagged.text);
    }

    for (const [key, record] of [
      ["FL-QRY10-PREM", { plan: "premium", plan_tier: "premium", plan_status: "active", paid_tier: "premium" }],
      ["FL-QRY10-TRIL", {
        plan: "premium", plan_tier: "premium", plan_status: "trialing",
        trial_started_at: new Date().toISOString(),
        trial_ends_at: new Date(Date.now() + 10 * DAY).toISOString(),
      }],
    ]) {
      const paid = await agedLicense(key, record);
      const opened = await mcp(paid.env, paid.key, "query", {
        action: "sql",
        sql: "SELECT task_no, request, result_md FROM tasks WHERE task_no = " + paid.old,
      });
      assert.equal(opened.isError, false, key + " " + opened.text);
      assert.match(opened.text, /Out of window replay prompt XYZ/, key);
      assert.match(opened.text, /Out of window replay result XYZ/, key);
      const replay = await mcp(paid.env, paid.key, "query", {
        action: "sql",
        sql: "SELECT '" + paid.requestCipher.replace(/'/g, "''") + "' AS c",
      });
      assert.equal(replay.isError, false, key + " " + replay.text);
      assert.match(replay.text, /Out of window replay prompt XYZ/, key);
    }
  });
});
