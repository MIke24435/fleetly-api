import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { sqlFromNodeDatabase } from "../v1/sql.js";
import { MIGRATIONS, currentVersion, migrateDo } from "../v1/schema.js";
import { hmacHex, sha256Hex, wrapDataKey, unwrapDataKey, generateDataKey, deriveHashKey } from "../v1/crypto.js";
import { runTool } from "../v1/silo.js";
import { exportLicense, restoreLicense, exportZip, readZipJson } from "../v1/backup.js";
import { signS3Request } from "../v1/blobs.js";
import { versionFor } from "../v1/version.js";
import { ADMIN_KEY, MASTER, PEPPER, makeEnv, sqlOf } from "../v1/harness.js";

const KEY_A = "FL-TESTA-AAAA";
const KEY_B = "FL-TESTB-BBBB";

function licenseRecord(overrides) {
  return Object.assign({
    email: "buyer@example.com",
    name: "Buyer",
    status: "active",
    plan: "template",
    purchased: "2026-10-08",
    created: "2026-10-08T00:00:00.000Z",
  }, overrides || {});
}

async function register(env, key, record, extra) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord(record)));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify(Object.assign({ key }, extra || {})),
  }), env);
  return { status: res.status, body: await res.json() };
}

async function mcp(env, key, name, args) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp?key=" + encodeURIComponent(KEY_B), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + key,
    },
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

function freshDb() {
  return sqlFromNodeDatabase(new DatabaseSync(":memory:"));
}

describe("v1 phase 1", { concurrency: false }, () => {
  it("resolves a hashed key, copies plan, and stores no email or raw key", async () => {
    const { env, shared } = await makeEnv();
    const denied = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY_A },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }), env);
    assert.equal(denied.status, 401);

    const created = await register(env, KEY_A, {
      plan: "membership",
      updates_until: "2027-04-08",
      email: "buyer@example.com",
    }, { channel: "beta" });
    assert.equal(created.status, 200);
    assert.equal(created.body.created, true);
    assert.equal(created.body.plan_tier, "membership");
    assert.equal(created.body.license_ending, "AAAA");
    assert.equal(JSON.stringify(created.body).includes(KEY_A), false);
    assert.equal(JSON.stringify(created.body).includes("buyer@example.com"), false);

    const keys = await shared.db.all("SELECT * FROM api_keys");
    const licenses = await shared.db.all("SELECT * FROM licenses");
    assert.equal(keys.length, 1);
    assert.equal(keys[0].key_hash, await sha256Hex(KEY_A));
    assert.equal(keys[0].kind, "license_key");
    assert.equal(JSON.stringify(keys).includes(KEY_A), false);
    assert.equal(licenses[0].plan_tier, "membership");
    assert.equal(licenses[0].updates_until, "2027-04-08");
    assert.equal(licenses[0].channel, "beta");
    assert.equal(JSON.stringify(licenses).includes("buyer@example.com"), false);
    assert.ok(licenses[0].wrapped_data_key);
    const dataKey = await unwrapDataKey(licenses[0].wrapped_data_key, MASTER);
    assert.equal(dataKey instanceof CryptoKey, true);
    assert.equal(dataKey.extractable, false);
  });

  it("keeps a key for license A from reading license B", async () => {
    const { env, silos } = await makeEnv();
    const a = await register(env, KEY_A, { plan: "template" });
    const b = await register(env, KEY_B, { plan: "template" });
    const sentinel = "SENTINEL-ONLY-A";
    const queued = await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: sentinel,
      assigned_ai: "Claude",
      key: KEY_B,
      license_id: b.body.license_id,
      email: "buyer@example.com",
    });
    assert.equal(queued.isError, false);
    assert.match(queued.text, /Queued task 1 for Claude/);
    assert.match(queued.text, /^\*\*Fleetly · Queued\*\*/);
    assert.match(queued.text, /Server \d+ ms · \d{1,2}:\d{2} [AP]M ET/);
    assert.equal(queued.text.includes("Page:"), false);
    assert.equal(queued.text.includes("Fleetly 1.0"), false);

    const seen = await mcp(env, KEY_B, "my tasks", {});
    assert.equal(seen.isError, false);
    assert.match(seen.text, /0 tasks/);
    assert.equal(seen.text.includes(sentinel), false);

    const stolen = await mcp(env, KEY_B, "tasks", { action: "complete", task_no: 1, result_md: "nope" });
    assert.equal(stolen.isError, true);

    const dumpB = JSON.stringify(sqlOf(silos, b.body.license_id).all("SELECT request, result_md FROM tasks"));
    assert.equal(dumpB.includes(sentinel), false);
    const dumpA = JSON.stringify(sqlOf(silos, a.body.license_id).all("SELECT request FROM tasks"));
    assert.equal(dumpA.includes(sentinel), false);
    const listedA = await mcp(env, KEY_A, "tasks", { action: "list" });
    assert.match(listedA.text, new RegExp(sentinel));

    const siloA = env.LICENSE_SILO.get(env.LICENSE_SILO.idFromName(a.body.license_id));
    const crossed = await siloA.fetch(new Request("https://silo.internal/", {
      method: "POST",
      body: JSON.stringify({ op: "tool", license_id: b.body.license_id, tool: "tasks", action: "list", args: {} }),
    }));
    assert.equal(crossed.status, 403);
  });

  it("accepts an OAuth bearer and a fleet connection key, and never stores either raw", async () => {
    const { env, shared, silos } = await makeEnv();
    const a = await register(env, KEY_A, { plan: "membership" });
    const tokenRes = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + KEY_A },
    }), env);
    const tokenBody = await tokenRes.json();
    assert.equal(tokenRes.status, 200);
    assert.ok(tokenBody.access_token);
    const viaOauth = await mcp(env, tokenBody.access_token, "tasks", { action: "queue", request: "oauth task", assigned_ai: "Claude" });
    assert.match(viaOauth.text, /Queued task 1/);

    const onboard = await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Claude", plan: "pro", capability_tags: ["edit"] });
    const keyMatch = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/);
    assert.ok(keyMatch);
    const connectionKey = keyMatch[0];
    const listed = await mcp(env, connectionKey, "tasks", { action: "list" });
    assert.match(listed.text, /oauth task/);
    const roster = await mcp(env, connectionKey, "fleet", { action: "roster" });
    assert.equal(roster.isError, true);

    const blob = JSON.stringify(await shared.db.all("SELECT * FROM api_keys"))
      + JSON.stringify(sqlOf(silos, a.body.license_id).all("SELECT * FROM connections"));
    assert.equal(blob.includes(tokenBody.access_token), false);
    assert.equal(blob.includes(connectionKey), false);
    assert.equal(blob.includes(KEY_A), false);
  });

  it("drops a key when the KV license is no longer active", async () => {
    const { env } = await makeEnv();
    await register(env, KEY_A, { plan: "template" });
    await register(env, KEY_B, { plan: "template" });
    const rec = await env.LICENSES.get("license:" + KEY_A, "json");
    rec.status = "revoked";
    await env.LICENSES.put("license:" + KEY_A, JSON.stringify(rec));
    const denied = await mcp(env, KEY_A, "tasks", { action: "list" });
    assert.equal(denied.status, 401);
    const ok = await mcp(env, KEY_B, "tasks", { action: "list" });
    assert.equal(ok.status, 200);
    assert.equal(ok.isError, false);
  });

  it("migrates a fresh database and a previous-version database", async () => {
    const fresh = freshDb();
    assert.equal(migrateDo(fresh, "lic-fresh"), 12);
    assert.equal(currentVersion(fresh), 12);
    const indexes = fresh.all(`SELECT name FROM sqlite_master WHERE type = 'index'`).map(row => row.name);
    for (const name of [
      "idx_tasks_status_created",
      "idx_tasks_claimed_status",
      "idx_tasks_parent",
      "idx_tasks_request_hash",
      "idx_tasks_status_next",
      "idx_entries_task_round_seq",
      "idx_usage_conn_asof",
      "idx_queue_attempts_conn_at",
    ]) {
      assert.equal(indexes.includes(name), true, name);
    }
    const unique = fresh.all(`PRAGMA index_list(saved_queries)`);
    assert.equal(unique.some(row => Number(row.unique) === 1), true);

    const previous = freshDb();
    migrateDo(previous, "lic-prev", MIGRATIONS.filter(step => step.version === 1));
    assert.equal(currentVersion(previous), 1);
    const shared = (await makeEnv()).shared;
    const dataKey = await generateDataKey();
    const rawKey = new Uint8Array(await crypto.subtle.exportKey("raw", dataKey));
    const hashKey = await deriveHashKey(rawKey);
    rawKey.fill(0);
    const ctx = {
      sql: previous,
      shared,
      blobs: null,
      kv: null,
      dataKey,
      hashKey,
      license: { id: "lic-prev", plan_tier: "template", channel: "stable", internal: 0, dek_version: 1 },
      actor: { kind: "owner", connection_id: null, vendor: null },
      now: () => "2026-12-15T00:00:00.000Z",
      version: versionFor("stable"),
      pepper: PEPPER,
      publicBase: "https://mcp.fleetlybots.com",
    };
    const queued = await runTool(ctx, "tasks", "queue", { request: "from v1", assigned_ai: "Claude" });
    assert.match(queued.summary, /Queued task 1/);
    const listed = await runTool(ctx, "tasks", "list", {});
    assert.match(listed.summary, /from v1/);
    migrateDo(previous, "lic-prev");
    const kept = previous.all("SELECT prompt_len, ai_model FROM tasks");
    assert.equal(kept[0].prompt_len, null);
    assert.equal(kept[0].ai_model, null);
    await runTool(ctx, "tasks", "queue", { request: "from v2", prompt: "expanded prompt", assigned_ai: "Muse" });
    const newer = previous.all("SELECT prompt_len FROM tasks ORDER BY task_no");
    assert.equal(newer[1].prompt_len, "expanded prompt".length);
  });

  it("logs a failed migration by license and version", () => {
    const sql = freshDb();
    const sentinel = "SENTINEL-DO-NOT-LOG";
    migrateDo(sql, "lic-fail", [MIGRATIONS[0]]);
    sql.run(`INSERT INTO tasks (id, task_no, request, status, created_at) VALUES ('t1', 1, ?, 'inbox', '2026-12-15')`, [sentinel]);
    const bad = [MIGRATIONS[0], { version: 2, statements: ["ALTER TABLE missing_table ADD COLUMN x INTEGER"] }];
    assert.throws(() => migrateDo(sql, "lic-fail", bad), /migration_failed/);
    assert.equal(currentVersion(sql), 1);
    const log = sql.all("SELECT license_id, version, error FROM migration_log");
    assert.equal(log[0].license_id, "lic-fail");
    assert.equal(log[0].version, 2);
    assert.equal(JSON.stringify(log).includes(sentinel), false);
    assert.equal(sql.all("SELECT request FROM tasks")[0].request, sentinel);
  });

  it("runs each tool's happy path", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY_A, { plan: "membership" });
    const beta = await register(env, KEY_B, { plan: "template" }, { channel: "beta" });
    const betaInit = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY_B },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }), env);
    const betaBody = await betaInit.json();
    assert.equal(betaBody.result.serverInfo.version, "Fleetly 1.1 beta");
    const betaHelp = await mcp(env, KEY_B, "help", {});
    assert.match(betaHelp.text, /^\*\*Fleetly · Help\*\*/);
    assert.equal(betaHelp.text.includes("Fleetly 1.1 beta"), false);

    const onboard = await mcp(env, KEY_A, "onboard:", { vendor: "Claude", plan: "pro", tags: "edit" });
    assert.match(onboard.text, /Onboarded Claude/);
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Muse", plan: "free" });
    const roster = await mcp(env, KEY_A, "fleet:", {});
    assert.match(roster.text, /Claude · pro · active/);
    assert.match(roster.text, /Muse · free · active/);

    const queued = await mcp(env, KEY_A, "Agent", { request: "Draft the memo", assigned_ai: "Claude", category: "draft" });
    assert.match(queued.text, /Queued task 1 for Claude/);
    const again = await mcp(env, KEY_A, "tasks", { action: "queue", request: "Draft the memo", assigned_ai: "Claude" });
    assert.match(again.text, /already open/);
    const second = await mcp(env, KEY_A, "tasks", { action: "agent:", request: "Second memo", assigned_ai: "Claude" });
    assert.match(second.text, /Queued task 2/);

    const mine = await mcp(env, connectionKey, "my tasks:", {});
    assert.match(mine.text, /2 tasks for Claude/);
    assert.match(mine.text, /Draft the memo/);
    const sql = sqlOf(silos, owner.body.license_id);
    const checks = sql.all("SELECT checks_total, checks_empty FROM connections WHERE vendor = 'Claude'")[0];
    assert.equal(Number(checks.checks_total), 1);
    assert.equal(Number(checks.checks_empty), 0);

    const claim = await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });
    assert.match(claim.text, /Claimed task 1/);
    const done = await mcp(env, connectionKey, "tasks", {
      action: "complete",
      task_no: 1,
      result_md: "Memo is ready",
      ai_model: "claude-test",
      ai_difficulty: 3,
      requester_difficulty: 2,
      ai_tool_calls: 4,
      sources_count: 1,
    });
    assert.match(done.text, /Completed task 1/);
    const stored = sql.all("SELECT status, ai_model, ai_difficulty, requester_difficulty, ai_tool_calls, result_md FROM tasks WHERE task_no = 1")[0];
    assert.equal(stored.status, "done");
    assert.equal(stored.ai_model, "claude-test");
    assert.equal(Number(stored.ai_difficulty), 3);
    assert.equal(Number(stored.requester_difficulty), 2);
    assert.equal(String(stored.result_md).startsWith("enc:"), true);
    assert.equal(String(stored.result_md).includes("Memo is ready"), false);
    const badDifficulty = await mcp(env, connectionKey, "tasks", { action: "complete", task_no: 2, result_md: "x", ai_difficulty: 9 });
    assert.equal(badDifficulty.isError, true);

    const results = await mcp(env, KEY_A, "results for me", {});
    assert.match(results.text, /Memo is ready/);

    const noted = await mcp(env, KEY_A, "note:", { task_no: 2, body: "Try a shorter opening", another_round: true });
    assert.match(noted.text, /started round 2/);

    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 2 });
    await mcp(env, connectionKey, "tasks", { action: "complete", task_no: 2, result_md: "Shorter opening" });
    const archived = await mcp(env, KEY_A, "tasks", { action: "archive", task_no: 2 });
    assert.match(archived.text, /Archived task 2/);
    const restored = await mcp(env, KEY_A, "tasks", { action: "unarchive", task_no: 2 });
    assert.match(restored.text, /Restored task 2/);

    sql.run(
      `INSERT INTO usage_snapshots (id, connection_id, pct_used, resets_at, source, as_of)
       VALUES ('old', (SELECT id FROM connections WHERE vendor = 'Claude'), 20, '2026-12-20', 'owner', '2026-12-14T00:00:00.000Z')`,
    );
    const logged = await mcp(env, KEY_A, "usage", { action: "log", vendor: "Claude", pct_used: 50, resets_at: "2026-12-20", source: "owner" });
    assert.match(logged.text, /Logged Claude at 50%/);
    await mcp(env, KEY_A, "log usage", { vendor: "Muse", pct_used: 95, source: "owner" });
    const board = await mcp(env, KEY_A, "quota board:", {});
    assert.match(board.text, /Claude: 50% used, updated \d{1,2}:\d{2} [AP]M ET 🟢/);
    assert.match(board.text, /Muse: 95% used, updated \d{1,2}:\d{2} [AP]M ET 🔴/);
    assert.match(board.text, /🟢 <70% · 🟡 70–89% · 🔴 90%\+ · ⚪ stale/);
    assert.equal(board.text.includes("|"), false);
    const myUsage = await mcp(env, connectionKey, "my usage", {});
    assert.match(myUsage.text, /Claude: 50%/);

    const moved = await mcp(env, KEY_A, "triage:", {});
    assert.match(moved.text, /Nothing to move|Moved/);

    await mcp(env, KEY_A, "tasks", { action: "queue", request: "Heavy research", assigned_ai: "Muse", category: "research" });
    const rebalance = await mcp(env, KEY_A, "rebalance", {});
    assert.match(rebalance.text, /Moved 1 task/);
    assert.match(rebalance.text, /Muse → Claude \(quota\)/);

    const panel = await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Review the draft",
      mode: "panel",
      assignees: ["Claude", "Muse"],
      category: "review",
    });
    assert.match(panel.text, /panel task/);
    assert.match(panel.text, /Claude, Muse/);
    const children = sql.all("SELECT mode, assigned_ai FROM tasks WHERE parent_task_id IS NOT NULL");
    assert.equal(children.length >= 2, true);

    const relay = await mcp(env, KEY_A, "tasks", { action: "queue", request: "Pass it on", mode: "relay" });
    assert.match(relay.text, /Relay mode is not available/);

    const saved = await mcp(env, KEY_A, "save:", { name: "Morning", spec: "Columns: AI, tasks.", query: { status: "inbox" } });
    assert.match(saved.text, /Saved Morning/);
    const loaded = await mcp(env, KEY_A, "load:", { name: "morning" });
    assert.match(loaded.text, /Columns: AI, tasks/);
    const style = await mcp(env, KEY_A, "automatic:", { style: "Tables only." });
    assert.match(style.text, /Report style saved/);
    const shown = await mcp(env, KEY_A, "reports", { action: "style" });
    assert.match(shown.text, /Tables only/);

    const health = await mcp(env, KEY_A, "health check:", {});
    assert.match(health.text, /schema v12/);
    const help = await mcp(env, KEY_A, "help:", {});
    assert.match(help.text, /quota board/);
    const setup = await mcp(env, KEY_A, "setup", {});
    assert.match(setup.text, /Authorization: Bearer/);
    const kb = await mcp(env, KEY_A, "kb", {});
    assert.match(kb.text, /Pass query or q to search/);
    for (const text of [health.text, help.text, setup.text, kb.text]) {
      assert.match(text, /Server \d+ ms · Updated \d{1,2}:\d{2} [AP]M ET/);
      assert.equal(text.includes("Page:"), false);
      assert.equal(text.includes("Fleetly 1.0"), false);
    }

    const updated = await mcp(env, KEY_A, "update fleet:", { vendor: "Muse", plan: "plus", wakeable: true });
    assert.match(updated.text, /Updated Muse/);
    const deactivated = await mcp(env, KEY_A, "deactivate:", { vendor: "Muse" });
    assert.match(deactivated.text, /Deactivated Muse/);
    assert.equal(beta.body.channel, "beta");
  });

  it("checks entitlements from plan_features", async () => {
    const { env, shared } = await makeEnv();
    await register(env, KEY_A, { plan: "template" });
    const blocked = await mcp(env, KEY_A, "tasks", {
      action: "queue", request: "Panel this", mode: "panel", assignees: ["Claude", "Muse"],
    });
    assert.match(blocked.text, /tasks\.mode\.panel/);

    const rec = await env.LICENSES.get("license:" + KEY_A, "json");
    rec.plan = "membership";
    await env.LICENSES.put("license:" + KEY_A, JSON.stringify(rec));
    const allowed = await mcp(env, KEY_A, "tasks", {
      action: "queue", request: "Panel this", mode: "panel", assignees: ["Claude", "Muse"],
    });
    assert.match(allowed.text, /panel task/);

    await shared.db.run(`DELETE FROM plan_features WHERE feature_key = 'tasks.mode.panel' AND plan_tier = 'membership'`);
    const removed = await mcp(env, KEY_A, "tasks", {
      action: "queue", request: "Panel again", mode: "panel", assignees: ["Claude", "Muse"],
    });
    assert.match(removed.text, /tasks\.mode\.panel/);

    const pilotKey = "FL-PILOT-PPPP";
    const now = "2026-12-15T00:00:00.000Z";
    const pilotId = "pilot-license";
    await shared.insertLicense({
      id: pilotId, plan_tier: "pilot", channel: "stable", status: "active",
      addons_json: "{}", notify_prefs_json: "{}", internal: 1, created_at: now,
    });
    await shared.insertKey({
      key_hash: await sha256Hex(pilotKey), license_id: pilotId, kind: "license_key",
      status: "active", created_at: now,
    });
    await env.LICENSES.put("license:" + pilotKey, JSON.stringify(licenseRecord({ plan: "pilot" })));
    await shared.db.run(
      `INSERT INTO plan_features (feature_key, plan_tier, enabled) VALUES ('tasks.list', 'pilot', 1)`,
    );
    const list = await mcp(env, pilotKey, "tasks", { action: "list" });
    assert.match(list.text, /0 tasks/);
    const queue = await mcp(env, pilotKey, "tasks", { action: "queue", request: "not allowed" });
    assert.match(queue.text, /tasks\.queue/);
    assert.equal(queue.text.includes("membership"), false);
    assert.equal(queue.text.includes("template"), false);
  });

  it("emits content-free metrics and cheap open-task counts", async () => {
    const { env, shared, fetches } = await makeEnv();
    const created = await register(env, KEY_A, { plan: "template", test: true });
    const before = fetches.n;
    const pollEmpty = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/open-tasks", {
      headers: { authorization: "Bearer " + KEY_A },
    }), env);
    const empty = await pollEmpty.json();
    assert.equal(empty.summary, "0 tasks");
    assert.equal(fetches.n, before);

    await mcp(env, KEY_A, "tasks", { action: "queue", request: "SENTINEL-METRIC-TEXT", assigned_ai: "Claude", category: "code" });
    await mcp(env, KEY_A, "tasks", { action: "queue", request: "Another coding task", assigned_ai: "Claude", category: "code" });
    const afterQueue = fetches.n;
    const poll = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/open-tasks", {
      headers: { authorization: "Bearer " + KEY_A },
    }), env);
    const body = await poll.json();
    assert.equal(body.summary, "2 tasks for Claude");
    assert.equal(body.counts.Claude, 2);
    assert.equal(JSON.stringify(body).includes("SENTINEL-METRIC-TEXT"), false);
    assert.equal(fetches.n, afterQueue);

    const events = await shared.listMetrics();
    assert.ok(events.length >= 1);
    const source = await hmacHex(PEPPER, created.body.license_id);
    assert.equal(events.every(event => event.source_id === source), true);
    assert.equal(events.some(event => event.task_category === "code" && event.stage === "queue"), true);
    assert.equal(events.every(event => Number(event.internal) === 1), true);
    const dumped = JSON.stringify(events);
    assert.equal(dumped.includes("SENTINEL-METRIC-TEXT"), false);
    assert.equal(dumped.includes(KEY_A), false);
    assert.equal(dumped.includes("buyer@example.com"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(events[0], "license_id"), false);
  });

  it("encrypts a large result and shreds the data key", async () => {
    const { env, blobs, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, { plan: "membership" });
    const onboard = await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY_A, "tasks", { action: "queue", request: "Long one", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });
    const marker = "SENTINEL-RESULT";
    const result = "x".repeat(9000) + marker;
    const done = await mcp(env, connectionKey, "tasks", {
      action: "complete",
      task_no: 1,
      result_md: result,
      attachments: [{ filename: "note.txt", content_base64: btoa("hello-attach") }],
    });
    assert.equal(done.isError, false);
    const sql = sqlOf(silos, created.body.license_id);
    const task = sql.all("SELECT result_md, result_r2_key, attachments_count FROM tasks WHERE task_no = 1")[0];
    assert.ok(task.result_r2_key);
    assert.equal(String(task.result_md).includes(marker), false);
    assert.equal(Number(task.attachments_count), 1);
    const cipher = await blobs.get(task.result_r2_key);
    assert.equal(new TextDecoder().decode(cipher).includes(marker), false);
    const envWithKey = Object.assign({}, env, { DATA_KEY_MASTER: MASTER });
    const wrapped = (await shared.db.all("SELECT wrapped_data_key FROM licenses WHERE id = ?", [created.body.license_id]))[0].wrapped_data_key;
    const dataKey = await unwrapDataKey(wrapped, MASTER);
    const { decryptBytes, contentAad } = await import("../v1/crypto.js");
    const opened = await decryptBytes(cipher, dataKey, {
      aad: contentAad(created.body.license_id, "r2:" + task.result_r2_key, 1),
    });
    const plain = new TextDecoder().decode(opened.plain);
    assert.equal(plain.endsWith(marker), true);
    assert.equal(opened.version, 1);
    assert.equal(envWithKey.DATA_KEY_MASTER, MASTER);

    const shred = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.body.license_id }),
    }), env);
    assert.equal((await shred.json()).shredded, true);
    assert.equal(blobs.objects.has(task.result_r2_key), false);
    const cleared = await shared.db.all("SELECT wrapped_data_key FROM licenses WHERE id = ?", [created.body.license_id]);
    assert.equal(cleared[0].wrapped_data_key, null);
  });

  it("round-trips a license backup as JSON and zip", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY_A, { plan: "template" });
    await mcp(env, KEY_A, "tasks", { action: "queue", request: "Keep me", assigned_ai: "Claude" });
    await mcp(env, KEY_A, "reports", { action: "save", name: "Weekly", spec: "Show open tasks." });
    const sql = sqlOf(silos, created.body.license_id);
    const sealed = sql.all("SELECT request FROM tasks WHERE task_no = 1")[0].request;
    const sealedName = sql.all("SELECT name FROM saved_reports")[0].name;
    assert.equal(String(sealed).startsWith("enc:"), true);
    assert.equal(String(sealed).includes("Keep me"), false);
    assert.equal(String(sealedName).startsWith("enc:"), true);
    assert.equal(String(sealedName).includes("Weekly"), false);
    const backup = exportLicense(sql);
    const zipped = exportZip(backup);
    assert.deepEqual(readZipJson(zipped), backup);
    sql.run(`UPDATE tasks SET request = 'changed' WHERE task_no = 1`);
    sql.run(`DELETE FROM saved_reports`);
    restoreLicense(sql, backup);
    assert.equal(sql.all("SELECT request FROM tasks WHERE task_no = 1")[0].request, sealed);
    assert.equal(sql.all("SELECT name FROM saved_reports")[0].name, sealedName);
    const loaded = await mcp(env, KEY_A, "reports", { action: "load", name: "Weekly" });
    assert.match(loaded.text, /Weekly/);
    const listed = await mcp(env, KEY_A, "tasks", { action: "list" });
    assert.match(listed.text, /Keep me/);
  });

  it("wakes a due cron without task text in the shared index", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, KEY_A, { plan: "template" });
    const future = "2999-01-01T00:00:00.000Z";
    await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "SENTINEL-CRON-TEXT",
      assigned_ai: "Claude",
      next_run_at: future,
    });
    const index = await shared.db.all("SELECT license_id, task_id, status, next_run_at FROM cron_index");
    assert.equal(index.length, 1);
    assert.equal(index[0].license_id, created.body.license_id);
    assert.equal(JSON.stringify(index).includes("SENTINEL-CRON-TEXT"), false);
    const past = "2000-01-01T00:00:00.000Z";
    const sql = sqlOf(silos, created.body.license_id);
    sql.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = 1`, [past]);
    await shared.db.run(`UPDATE cron_index SET next_run_at = ? WHERE license_id = ?`, [past, created.body.license_id]);
    const { runDueCrons } = await import("../v1/server.js");
    const result = await runDueCrons(env);
    assert.equal(result.due, 1);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "inbox");
    assert.equal((await shared.db.all("SELECT * FROM cron_index")).length, 0);
  });

  it("signs an S3-compatible blob request", async () => {
    const signed = await signS3Request({
      method: "PUT",
      endpoint: "https://example.r2.cloudflarestorage.com",
      bucket: "fleetly-blobs",
      key: "lic/results/task",
      region: "auto",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret",
      body: new TextEncoder().encode("hello"),
      now: new Date("2026-12-15T00:00:00.000Z"),
    });
    assert.equal(signed.url, "https://example.r2.cloudflarestorage.com/fleetly-blobs/lic/results/task");
    assert.match(signed.headers.Authorization, /^AWS4-HMAC-SHA256 /);
    assert.match(signed.headers.Authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date/);
    assert.equal(signed.headers["x-amz-date"], "20261215T000000Z");
    assert.equal(signed.headers["x-amz-content-sha256"], await sha256Hex("hello"));
    const wrapped = await wrapDataKey(await generateDataKey(), MASTER);
    assert.equal((await unwrapDataKey(wrapped, MASTER)) instanceof CryptoKey, true);
  });

  it("serves v1 health without touching the license API", async () => {
    const { env } = await makeEnv();
    const health = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/health"), env);
    const body = await health.json();
    assert.equal(body.ok, true);
    assert.equal(body.version, "Fleetly 1.0");
    assert.equal(body.bindings, undefined);
    assert.equal(body.service, undefined);
    const legacy = await worker.fetch(new Request("https://api.fleetlybots.com/api/health"), env);
    assert.equal((await legacy.json()).service, "fleetly-api");
  });
});
