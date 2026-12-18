import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { runSweeps } from "../v1/server.js";
import { makeEnv, sqlOf, ADMIN_KEY } from "../v1/harness.js";

const KEY = "FL-CONNQ-AAAA";
const KEY_B = "FL-CONNQ-BBBB";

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

async function register(env, key) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord()));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key }),
  }), env);
  return { status: res.status, body: await res.json() };
}

async function mcp(env, key, name, args) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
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

async function onboard(env, vendor) {
  const res = await mcp(env, KEY, "fleet", { action: "onboard", vendor });
  assert.equal(res.isError, false, res.text);
  const key = res.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
  return key;
}

async function buildChain(env, silos, licenseId) {
  const keys = {
    Claude: await onboard(env, "Claude"),
    Muse: await onboard(env, "Muse"),
    Grok: await onboard(env, "Grok"),
    ChatGPT: await onboard(env, "ChatGPT"),
  };
  const grouped = rowsByVendor(silos, licenseId);
  const id = (vendor) => grouped.get(vendor)[0].id;
  const sql = sqlOf(silos, licenseId);
  const hops = [["Claude", "Muse"], ["Muse", "Grok"], ["Grok", "ChatGPT"]];
  for (let i = 0; i < hops.length; i++) {
    const [caller, assignee] = hops[i];
    const queued = await mcp(env, keys[caller], "tasks", {
      action: "queue",
      request: "linked hop " + (i + 1),
      assigned_ai: id(assignee),
    });
    assert.equal(queued.isError, false, queued.text);
    const claimed = await mcp(env, keys[assignee], "tasks", { action: "claim", task_no: i + 1 });
    assert.equal(claimed.isError, false, claimed.text);
  }
  return { keys, id, sql };
}

function rowsByVendor(silos, licenseId) {
  const grouped = new Map();
  const rows = sqlOf(silos, licenseId).all(`SELECT id, vendor, status FROM connections ORDER BY created_at, id`);
  for (const row of rows) {
    if (!grouped.has(row.vendor)) grouped.set(row.vendor, []);
    grouped.get(row.vendor).push(row);
  }
  return grouped;
}

describe("connection tasks.queue", { concurrency: false }, () => {
  it("lets a connection set only request, prompt, assigned_ai, category, and type", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const claudeId = ids.get("Claude")[0].id;
    const museId = ids.get("Muse")[0].id;
    const queued = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Short request",
      prompt: "Write the longer brief",
      assigned_ai: museId,
      category: "draft",
      type: "memo",
    });
    assert.equal(queued.isError, false, queued.text);
    assert.match(queued.text, /Queued task 1 for Muse/);
    const row = sqlOf(silos, owner.body.license_id).all(`SELECT * FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.created_by_connection, claudeId);
    assert.equal(row.assigned_connection, museId);
    assert.equal(row.assigned_ai, "Muse");
    assert.equal(Number(row.chain_depth), 1);
    assert.equal(row.category, "draft");
    assert.equal(row.task_type, "memo");
    assert.equal(row.mode, "single");
    assert.equal(row.status, "inbox");
    assert.equal(row.routing_reason, "ai:Claude");
    assert.equal(row.expanded_by, "Claude");
    assert.equal(Number(row.needs_approval), 0);
    assert.equal(row.recurrence_rule, null);
    assert.equal(row.next_run_at, null);
    assert.equal(Number(row.prompt_len), "Write the longer brief".length);
    assert.equal(String(row.request).startsWith("enc:"), true);
    assert.equal(String(row.request).includes("Short request"), false);
  });

  it("rejects force, approval, recurrence, schedule, panel mode, expanded_by, and routing_reason", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    await onboard(env, "Muse");
    const museId = rowsByVendor(silos, owner.body.license_id).get("Muse")[0].id;
    const sql = sqlOf(silos, owner.body.license_id);
    const cases = [
      ["force", true, /cannot set force/],
      ["needs_approval", true, /cannot set needs_approval/],
      ["recurrence_rule", "daily", /cannot set recurrence_rule/],
      ["next_run_at", "2999-01-01T00:00:00.000Z", /cannot set next_run_at/],
      ["expanded_by", "owner", /cannot set expanded_by/],
      ["routing_reason", "because", /cannot set routing_reason/],
      ["mode", "panel", /cannot set panel mode/],
      ["external_ref", "ext-1", /cannot set external_ref/],
    ];
    for (const [field, value, pattern] of cases) {
      const before = Number(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n);
      const args = {
        action: "queue",
        request: "Denied " + field,
        assigned_ai: museId,
      };
      args[field] = value;
      const denied = await mcp(env, claudeKey, "tasks", args);
      assert.equal(denied.isError, true, field + " " + denied.text);
      assert.match(denied.text, pattern, field);
      assert.doesNotMatch(denied.text, /does not include/);
      const after = Number(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n);
      assert.equal(after, before, field);
    }
  });

  it("rejects a vendor name, an inactive connection, and a connection on another license", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const other = await register(env, KEY_B);
    const claudeKey = await onboard(env, "Claude");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const museId = ids.get("Muse")[0].id;
    const prefix = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "By prefix",
      assigned_ai: museId.slice(0, 8),
    });
    assert.equal(prefix.isError, true);
    assert.match(prefix.text, /No active connection named/);
    assert.match(prefix.text, /Claude/);
    assert.match(prefix.text, new RegExp(museId));

    const otherOnboard = await mcp(env, KEY_B, "fleet", { action: "onboard", vendor: "Grok" });
    assert.equal(otherOnboard.isError, false, otherOnboard.text);
    const otherId = rowsByVendor(silos, other.body.license_id).get("Grok")[0].id;
    const sqlA = sqlOf(silos, owner.body.license_id);
    sqlA.run(
      `INSERT INTO connections (id, vendor, status, created_at) VALUES (?, 'Spy', 'active', ?)`,
      [otherId, new Date().toISOString()],
    );
    const crossed = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Other license",
      assigned_ai: otherId,
    });
    assert.equal(crossed.isError, true);
    assert.match(crossed.text, /active connection id on this license/);
    assert.equal(Number(sqlA.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n), 0);

    await mcp(env, KEY, "fleet", { action: "deactivate", vendor: "Muse" });
    const inactive = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Inactive assignee",
      assigned_ai: museId,
    });
    assert.equal(inactive.isError, true);
    assert.match(inactive.text, /active connection id on this license/);
  });

  it("assigns by display name and rejects ambiguous and unknown names", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const other = await register(env, KEY_B);
    const claudeKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const claudeId = ids.get("Claude")[0].id;
    const museIds = ids.get("Muse").map(row => row.id);
    assert.equal(museIds.length, 2);
    const sql = sqlOf(silos, owner.body.license_id);

    const roster = await mcp(env, KEY, "fleet", { action: "roster" });
    assert.equal(roster.isError, false, roster.text);
    assert.match(roster.text, /Claude · active/);
    assert.match(roster.text, /Muse · active/);
    assert.equal(roster.text.includes(claudeId), false);
    for (const id of museIds) assert.equal(roster.text.includes(id), false);
    assert.equal(roster.text.includes("unset"), false);
    assert.equal(roster.text.includes("poll"), false);
    const hidden = await mcp(env, claudeKey, "fleet", { action: "roster" });
    assert.equal(hidden.isError, true);

    const named = await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Assign by name",
      assigned_ai: "claude",
    });
    assert.equal(named.isError, false, named.text);
    assert.match(named.text, /Queued task 1 for Claude/);
    const row = sql.all(`SELECT assigned_connection, assigned_ai FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.assigned_connection, claudeId);
    assert.equal(row.assigned_ai, "Claude");

    const ambiguous = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Two muses",
      assigned_ai: "Muse",
    });
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.text, /more than one active connection/);
    assert.match(ambiguous.text, new RegExp(museIds[0]));
    assert.match(ambiguous.text, new RegExp(museIds[1]));
    assert.equal(Number(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n), 1);

    const unknown = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Nobody home",
      assigned_ai: "Pixie",
    });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /No active connection named "Pixie"/);
    assert.match(unknown.text, /Claude \(/);
    assert.match(unknown.text, new RegExp(claudeId));
    assert.equal(Number(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n), 1);

    const otherOnboard = await mcp(env, KEY_B, "fleet", { action: "onboard", vendor: "Pixie" });
    assert.equal(otherOnboard.isError, false, otherOnboard.text);
    const foreign = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Other owner's Pixie",
      assigned_ai: "Pixie",
    });
    assert.equal(foreign.isError, true);
    assert.match(foreign.text, /No active connection named "Pixie"/);
    assert.equal(Number(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n), 1);
    const otherId = rowsByVendor(silos, other.body.license_id).get("Pixie")[0].id;
    sql.run(
      `INSERT INTO connections (id, vendor, status, created_at) VALUES (?, 'Pixie', 'active', ?)`,
      [otherId, new Date().toISOString()],
    );
    const copied = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Copied foreign name",
      assigned_ai: "Pixie",
    });
    assert.equal(copied.isError, true);
    assert.match(copied.text, /No active connection named "Pixie"/);
    assert.equal(Number(sql.all(`SELECT COUNT(*) AS n FROM tasks`)[0].n), 1);
  });

  it("blocks self-assignment", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    const claudeId = rowsByVendor(silos, owner.body.license_id).get("Claude")[0].id;
    const denied = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Do it myself",
      assigned_ai: claudeId,
    });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /cannot assign a task to itself/);
    assert.equal(Number(sqlOf(silos, owner.body.license_id).all(`SELECT COUNT(*) AS n FROM tasks`)[0].n), 0);
  });

  it("counts every queue attempt toward 20 per hour, including rejections", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const claudeId = ids.get("Claude")[0].id;
    const museId = ids.get("Muse")[0].id;
    const sql = sqlOf(silos, owner.body.license_id);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    for (let i = 0; i < 20; i++) {
      sql.run(
        `INSERT INTO connection_queue_attempts (id, connection_id, created_at) VALUES (?, ?, ?)`,
        ["old-try-" + i, claudeId, old],
      );
    }
    const allowed = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Inside the hour budget",
      assigned_ai: museId,
    });
    assert.equal(allowed.isError, false, allowed.text);
    const recent = new Date().toISOString();
    for (let i = 0; i < 18; i++) {
      sql.run(
        `INSERT INTO connection_queue_attempts (id, connection_id, created_at) VALUES (?, ?, ?)`,
        ["new-try-" + i, claudeId, recent],
      );
    }
    const rejected = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "A rejected attempt still counts",
      assigned_ai: claudeId,
    });
    assert.match(rejected.text, /cannot assign a task to itself/);
    assert.doesNotMatch(rejected.text, /20 tasks per hour/);
    const blocked = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Over the hour budget",
      assigned_ai: museId,
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /20 tasks per hour/);
    const created = sql.all(
      `SELECT id FROM tasks WHERE created_by_connection = ? AND status = 'inbox'`,
      [claudeId],
    );
    assert.equal(created.length, 1);
  });

  it("caps an AI-to-AI chain at depth 3", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const keys = {
      Claude: await onboard(env, "Claude"),
      Muse: await onboard(env, "Muse"),
      Grok: await onboard(env, "Grok"),
      ChatGPT: await onboard(env, "ChatGPT"),
    };
    const ids = rowsByVendor(silos, owner.body.license_id);
    const id = (vendor) => ids.get(vendor)[0].id;
    const sql = sqlOf(silos, owner.body.license_id);
    const hops = [
      ["Claude", "Muse", "depth hop 1", 1],
      ["Muse", "Grok", "depth hop 2", 2],
      ["Grok", "ChatGPT", "depth hop 3", 3],
    ];
    for (const [caller, assignee, request, depth] of hops) {
      const queued = await mcp(env, keys[caller], "tasks", {
        action: "queue",
        request,
        assigned_ai: id(assignee),
      });
      assert.equal(queued.isError, false, queued.text);
      const row = sql.all(
        `SELECT id, chain_depth, created_by_connection, parent_task_id, chain_parent_id FROM tasks WHERE task_no = ?`,
        [depth],
      )[0];
      assert.equal(Number(row.chain_depth), depth);
      assert.equal(row.created_by_connection, id(caller));
      assert.equal(row.parent_task_id, null);
      if (depth === 1) assert.equal(row.chain_parent_id, null);
      else {
        const parent = sql.all(`SELECT id FROM tasks WHERE task_no = ?`, [depth - 1])[0];
        assert.equal(row.chain_parent_id, parent.id);
      }
      const claimed = await mcp(env, keys[assignee], "tasks", { action: "claim", task_no: depth });
      assert.equal(claimed.isError, false, claimed.text);
    }
    const blocked = await mcp(env, keys.ChatGPT, "tasks", {
      action: "queue",
      request: "depth hop 4",
      assigned_ai: id("Claude"),
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /depth 3/);
    assert.equal(Number(sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE request_hash IS NOT NULL`)[0].n), 3);
    const again = await mcp(env, keys.Claude, "tasks", {
      action: "queue",
      request: "a fresh assignment",
      assigned_ai: id("Muse"),
    });
    assert.equal(again.isError, false, again.text);
    const fresh = sql.all(`SELECT chain_depth, parent_task_id, chain_parent_id FROM tasks WHERE task_no = 4`)[0];
    assert.equal(Number(fresh.chain_depth), 1);
    assert.equal(fresh.parent_task_id, null);
    assert.equal(fresh.chain_parent_id, null);
  });

  it("keeps chain depth after hops are completed and archived", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const keys = {
      Claude: await onboard(env, "Claude"),
      Muse: await onboard(env, "Muse"),
      Grok: await onboard(env, "Grok"),
      ChatGPT: await onboard(env, "ChatGPT"),
    };
    const ids = rowsByVendor(silos, owner.body.license_id);
    const id = (vendor) => ids.get(vendor)[0].id;
    const sql = sqlOf(silos, owner.body.license_id);
    const hops = [
      ["Claude", "Muse", "finished hop 1"],
      ["Muse", "Grok", "finished hop 2"],
      ["Grok", "ChatGPT", "finished hop 3"],
    ];
    let previousId = null;
    for (let i = 0; i < hops.length; i++) {
      const [caller, assignee, request] = hops[i];
      const queued = await mcp(env, keys[caller], "tasks", {
        action: "queue",
        request,
        assigned_ai: id(assignee),
      });
      assert.equal(queued.isError, false, queued.text);
      const taskNo = i + 1;
      const row = sql.all(
        `SELECT id, chain_depth, parent_task_id, chain_parent_id FROM tasks WHERE task_no = ?`,
        [taskNo],
      )[0];
      assert.equal(Number(row.chain_depth), taskNo);
      assert.equal(row.parent_task_id, null);
      assert.equal(row.chain_parent_id, previousId);
      previousId = row.id;
      const claimed = await mcp(env, keys[assignee], "tasks", { action: "claim", task_no: taskNo });
      assert.equal(claimed.isError, false, claimed.text);
      const done = await mcp(env, keys[assignee], "tasks", {
        action: "complete",
        task_no: taskNo,
        result_md: "done",
      });
      assert.equal(done.isError, false, done.text);
    }
    const archived = await mcp(env, KEY, "tasks", { action: "archive", task_no: 3 });
    assert.match(archived.text, /Archived task 3/);
    const blocked = await mcp(env, keys.ChatGPT, "tasks", {
      action: "queue",
      request: "finished hop 4",
      assigned_ai: id("Claude"),
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /depth 3/);
    assert.equal(Number(sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE task_no = 4`)[0].n), 0);
  });

  it("rejects hop 4 after the stuck sweep clears the claim", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const built = await buildChain(env, silos, owner.body.license_id);
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    built.sql.run(`UPDATE tasks SET started_at = ? WHERE task_no = 3`, [staleAt]);
    const before = built.sql.all(
      `SELECT chain_depth, chain_parent_id, assigned_connection, parent_task_id FROM tasks WHERE task_no = 3`,
    )[0];
    await runSweeps(env, { stuck: true, retention: false });
    const cleared = built.sql.all(
      `SELECT status, claimed_by_connection, chain_depth, chain_parent_id, assigned_connection, parent_task_id FROM tasks WHERE task_no = 3`,
    )[0];
    assert.equal(cleared.status, "inbox");
    assert.equal(cleared.claimed_by_connection, null);
    assert.equal(Number(cleared.chain_depth), 3);
    assert.equal(cleared.chain_parent_id, before.chain_parent_id);
    assert.equal(cleared.assigned_connection, before.assigned_connection);
    assert.equal(cleared.parent_task_id, null);
    const blocked = await mcp(env, built.keys.ChatGPT, "tasks", {
      action: "queue",
      request: "stale hop 4",
      assigned_ai: built.id("Claude"),
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /depth 3/);
    assert.equal(Number(built.sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE task_no = 4`)[0].n), 0);
  });

  it("rejects hop 4 after an owner note starts another round", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const built = await buildChain(env, silos, owner.body.license_id);
    const before = built.sql.all(
      `SELECT chain_depth, chain_parent_id, assigned_connection FROM tasks WHERE task_no = 3`,
    )[0];
    const noted = await mcp(env, KEY, "tasks", {
      action: "note",
      task_no: 3,
      body: "One more pass",
      another_round: true,
    });
    assert.match(noted.text, /started round 2/);
    const cleared = built.sql.all(
      `SELECT status, claimed_by_connection, chain_depth, chain_parent_id, assigned_connection, parent_task_id FROM tasks WHERE task_no = 3`,
    )[0];
    assert.equal(cleared.status, "inbox");
    assert.equal(cleared.claimed_by_connection, null);
    assert.equal(Number(cleared.chain_depth), Number(before.chain_depth));
    assert.equal(cleared.chain_parent_id, before.chain_parent_id);
    assert.equal(cleared.assigned_connection, before.assigned_connection);
    assert.equal(cleared.parent_task_id, null);
    const blocked = await mcp(env, built.keys.ChatGPT, "tasks", {
      action: "queue",
      request: "noted hop 4",
      assigned_ai: built.id("Claude"),
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /depth 3/);
    assert.equal(Number(built.sql.all(`SELECT COUNT(*) AS n FROM tasks WHERE task_no = 4`)[0].n), 0);
  });

  it("rebalances a chained hop the same way as any other open task", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    const grokKey = await onboard(env, "Grok");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const sql = sqlOf(silos, owner.body.license_id);
    await mcp(env, KEY, "usage", { action: "log", vendor: "Claude", pct_used: 10, source: "owner" });
    await mcp(env, KEY, "usage", { action: "log", vendor: "Muse", pct_used: 10, source: "owner" });
    await mcp(env, KEY, "usage", { action: "log", vendor: "Grok", pct_used: 95, source: "owner" });
    const first = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Hop that stays with Muse",
      assigned_ai: ids.get("Muse")[0].id,
    });
    assert.equal(first.isError, false, first.text);
    const claimed = await mcp(env, museKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(claimed.isError, false, claimed.text);
    const second = await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Chained hop for Grok",
      assigned_ai: ids.get("Grok")[0].id,
    });
    assert.equal(second.isError, false, second.text);
    const hop = sql.all(
      `SELECT id, parent_task_id, chain_parent_id, chain_depth, assigned_connection FROM tasks WHERE task_no = 2`,
    )[0];
    assert.equal(hop.parent_task_id, null);
    assert.equal(Number(hop.chain_depth), 2);
    assert.equal(hop.assigned_connection, ids.get("Grok")[0].id);
    const grokClaim = await mcp(env, grokKey, "tasks", { action: "claim", task_no: 2 });
    assert.equal(grokClaim.isError, false, grokClaim.text);
    const moved = await mcp(env, KEY, "tasks", { action: "rebalance" });
    assert.equal(moved.isError, false, moved.text);
    assert.match(moved.text, /Moved 1 task/);
    assert.match(moved.text, /2\. Grok →/);
    const after = sql.all(
      `SELECT assigned_ai, assigned_connection, claimed_by_connection, claimed_at, parent_task_id, chain_parent_id, chain_depth FROM tasks WHERE task_no = 2`,
    )[0];
    assert.notEqual(after.assigned_ai, "Grok");
    assert.equal(after.assigned_connection, ids.get(after.assigned_ai)[0].id);
    assert.equal(after.claimed_by_connection, null);
    assert.equal(after.claimed_at, null);
    assert.equal(after.parent_task_id, null);
    assert.equal(after.chain_parent_id, hop.chain_parent_id);
    assert.equal(Number(after.chain_depth), 2);
    const oldClaim = await mcp(env, grokKey, "tasks", { action: "claim", task_no: 2 });
    assert.equal(oldClaim.isError, true);
    assert.match(oldClaim.text, /assigned to another AI/);
    const newKey = after.assigned_ai === "Claude" ? claudeKey : museKey;
    const newClaim = await mcp(env, newKey, "tasks", { action: "claim", task_no: 2 });
    assert.equal(newClaim.isError, false, newClaim.text);
    const otherId = after.assigned_ai === "Claude" ? ids.get("Muse")[0].id : ids.get("Claude")[0].id;
    const follow = await mcp(env, newKey, "tasks", {
      action: "queue",
      request: "Depth follows the moved task",
      assigned_ai: otherId,
    });
    assert.equal(follow.isError, false, follow.text);
    const followRow = sql.all(`SELECT chain_depth, chain_parent_id FROM tasks WHERE task_no = 3`)[0];
    assert.equal(Number(followRow.chain_depth), Number(hop.chain_depth) + 1);
    assert.equal(followRow.chain_parent_id, hop.id);
  });

  it("pins a chain task with no connection when that connection claims it", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const claudeId = ids.get("Claude")[0].id;
    const museId = ids.get("Muse")[0].id;
    const sql = sqlOf(silos, owner.body.license_id);
    const queued = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Unpinned chain hop",
      assigned_ai: museId,
    });
    assert.equal(queued.isError, false, queued.text);
    sql.run(`UPDATE tasks SET assigned_connection = NULL WHERE task_no = 1`);
    const claimed = await mcp(env, museKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(claimed.isError, false, claimed.text);
    const pinned = sql.all(
      `SELECT assigned_connection, chain_depth FROM tasks WHERE task_no = 1`,
    )[0];
    assert.equal(pinned.assigned_connection, museId);
    assert.equal(Number(pinned.chain_depth), 1);
    const follow = await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Continues from the claimed hop",
      assigned_ai: claudeId,
    });
    assert.equal(follow.isError, false, follow.text);
    const next = sql.all(`SELECT chain_depth, chain_parent_id, id FROM tasks WHERE task_no = 1`)[0];
    const child = sql.all(`SELECT chain_depth, chain_parent_id FROM tasks WHERE task_no = 2`)[0];
    assert.equal(Number(child.chain_depth), 2);
    assert.equal(child.chain_parent_id, next.id);
    const ownerQueued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Owner task stays unpinned",
      assigned_ai: "Muse",
    });
    assert.equal(ownerQueued.isError, false, ownerQueued.text);
    const ownerClaim = await mcp(env, museKey, "tasks", { action: "claim", task_no: 3 });
    assert.equal(ownerClaim.isError, false, ownerClaim.text);
    const ownerRow = sql.all(
      `SELECT chain_depth, assigned_connection FROM tasks WHERE task_no = 3`,
    )[0];
    assert.equal(ownerRow.chain_depth, null);
    assert.equal(ownerRow.assigned_connection, null);
  });

  it("folds vendor case when rebalance pins a connection and leaves a tie unpinned", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    await onboard(env, "Claude");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const sql = sqlOf(silos, owner.body.license_id);
    sql.run(`UPDATE connections SET vendor = 'claude' WHERE id = ?`, [ids.get("Claude")[0].id]);
    await mcp(env, KEY, "usage", { action: "log", vendor: "claude", pct_used: 10, source: "owner" });
    await mcp(env, KEY, "usage", { action: "log", vendor: "Muse", pct_used: 95, source: "owner" });
    const moved = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Case folded assignee",
      assigned_ai: "MUSE",
    });
    assert.equal(moved.isError, false, moved.text);
    const rebalanced = await mcp(env, KEY, "tasks", { action: "rebalance" });
    assert.match(rebalanced.text, /Muse → claude/);
    const pinned = sql.all(`SELECT assigned_ai, assigned_connection FROM tasks WHERE task_no = 1`)[0];
    assert.equal(pinned.assigned_ai, "claude");
    assert.equal(pinned.assigned_connection, ids.get("Claude")[0].id);

    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "CLAUDE" });
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Two claudes share the name",
      assigned_ai: "Muse",
    });
    const tied = await mcp(env, KEY, "tasks", { action: "rebalance" });
    assert.match(tied.text, /Muse →/);
    const unpinned = sql.all(`SELECT assigned_connection FROM tasks WHERE task_no = 2`)[0];
    assert.equal(unpinned.assigned_connection, null);
  });

  it("drops queue attempts older than an hour during the license sweep", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    await onboard(env, "Claude");
    const claudeId = rowsByVendor(silos, owner.body.license_id).get("Claude")[0].id;
    const sql = sqlOf(silos, owner.body.license_id);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const recent = new Date().toISOString();
    sql.run(
      `INSERT INTO connection_queue_attempts (id, connection_id, created_at) VALUES ('old-try', ?, ?)`,
      [claudeId, old],
    );
    sql.run(
      `INSERT INTO connection_queue_attempts (id, connection_id, created_at) VALUES ('recent-try', ?, ?)`,
      [claudeId, recent],
    );
    await runSweeps(env, { stuck: false, retention: false });
    const left = sql.all(`SELECT id FROM connection_queue_attempts ORDER BY id`);
    assert.deepEqual(left.map(row => row.id), ["recent-try"]);
  });

  it("dedupes only the caller's own open tasks and still counts the attempt", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const claudeId = ids.get("Claude")[0].id;
    const museId = ids.get("Muse")[0].id;
    const ownerQueued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Probe phrase",
      assigned_ai: "Muse",
    });
    assert.match(ownerQueued.text, /Queued task 1/);
    const created = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Probe phrase",
      assigned_ai: museId,
    });
    assert.equal(created.isError, false, created.text);
    assert.match(created.text, /Queued task 2 for Muse/);
    assert.doesNotMatch(created.text, /already open/);
    const again = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Probe phrase",
      assigned_ai: museId,
    });
    assert.equal(again.isError, false, again.text);
    assert.match(again.text, /Task 2 is already open/);
    assert.doesNotMatch(again.text, /Task 1 is already open/);
    const sql = sqlOf(silos, owner.body.license_id);
    const attempts = sql.all(
      `SELECT COUNT(*) AS n FROM connection_queue_attempts WHERE connection_id = ?`,
      [claudeId],
    );
    assert.equal(Number(attempts[0].n), 2);
    const owned = sql.all(
      `SELECT COUNT(*) AS n FROM tasks WHERE created_by_connection = ?`,
      [claudeId],
    );
    assert.equal(Number(owned[0].n), 1);
  });

  it("caps open tasks from one connection at 50", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const claudeId = ids.get("Claude")[0].id;
    const museId = ids.get("Muse")[0].id;
    const sql = sqlOf(silos, owner.body.license_id);
    const now = new Date().toISOString();
    for (let i = 0; i < 10; i++) {
      sql.run(
        `INSERT INTO tasks (id, task_no, status, created_at, created_by_connection)
         VALUES (?, ?, 'done', ?, ?)`,
        ["done-" + i, 3000 + i, now, claudeId],
      );
    }
    for (let i = 0; i < 49; i++) {
      sql.run(
        `INSERT INTO tasks (id, task_no, status, created_at, created_by_connection)
         VALUES (?, ?, 'inbox', ?, ?)`,
        ["open-" + i, 4000 + i, now, claudeId],
      );
    }
    const allowed = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "The fiftieth open task",
      assigned_ai: museId,
    });
    assert.equal(allowed.isError, false, allowed.text);
    const blocked = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "One open task too many",
      assigned_ai: museId,
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /50 open tasks/);
    const open = sql.all(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE created_by_connection = ? AND status NOT IN ('done', 'archived', 'expired')`,
      [claudeId],
    );
    assert.equal(Number(open[0].n), 50);
  });

  it("writes an audit-chain entry with kind connection and the connection id", async () => {
    const { env, shared, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const before = Number((await shared.db.all(
      `SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'tasks.queue'`,
    ))[0].n);
    const ownerQueued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Owner task stays off the connection audit",
      assigned_ai: "Muse",
    });
    assert.equal(ownerQueued.isError, false, ownerQueued.text);
    const mid = Number((await shared.db.all(
      `SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'tasks.queue'`,
    ))[0].n);
    assert.equal(mid, before);
    const queued = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Audit this handoff",
      assigned_ai: ids.get("Muse")[0].id,
    });
    assert.equal(queued.isError, false, queued.text);
    const rows = await shared.db.all(
      `SELECT operator_name, action, target_ref, result, seq, prev_hash, row_hash
       FROM admin_audit WHERE action = 'tasks.queue'`,
    );
    assert.equal(rows.length, before + 1);
    assert.equal(rows[0].operator_name, "connection");
    assert.equal(rows[0].action, "tasks.queue");
    assert.equal(rows[0].target_ref, ids.get("Claude")[0].id);
    assert.equal(rows[0].result, "ok");
    assert.ok(rows[0].seq);
    assert.ok(rows[0].row_hash);
    assert.ok(rows[0].prev_hash);
    const report = await shared.verifyAudit();
    assert.equal(report.ok, true);
    assert.ok(report.checked >= rows[0].seq);
  });

  it("tells the assignee the task came from that AI", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const firstKey = await onboard(env, "Claude");
    const secondKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const firstId = ids.get("Claude")[0].id;
    const secondId = ids.get("Claude")[1].id;
    const museId = ids.get("Muse")[0].id;
    assert.notEqual(firstId, secondId);
    const handed = await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Trace the source",
      assigned_ai: firstId,
    });
    assert.equal(handed.isError, false, handed.text);
    const ownerTask = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Buyer wrote this",
      assigned_ai: "Claude",
    });
    assert.equal(ownerTask.isError, false, ownerTask.text);
    const mine = await mcp(env, firstKey, "tasks", { action: "list" });
    assert.match(mine.text, /#1 Trace the source · Claude · from Muse · inbox/);
    assert.match(mine.text, /#2 Buyer wrote this · Claude · inbox/);
    assert.doesNotMatch(mine.text, /owner/i);
    const other = await mcp(env, secondKey, "tasks", { action: "list" });
    assert.match(other.text, /Buyer wrote this/);
    assert.doesNotMatch(other.text, /Trace the source/);
    const stolen = await mcp(env, secondKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(stolen.isError, true);
    assert.match(stolen.text, /assigned to another AI/);
    const claimed = await mcp(env, firstKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(claimed.isError, false, claimed.text);
    assert.match(claimed.text, /Claimed task 1 from Muse/);
    assert.doesNotMatch(claimed.text, /owner/i);
    const ownerClaim = await mcp(env, firstKey, "tasks", { action: "claim", task_no: 2 });
    assert.match(ownerClaim.text, /Claimed task 2\./);
  });

  it("keeps note, rebalance, and archive owner-only", async () => {
    const { env } = await makeEnv();
    await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    for (const action of ["note", "rebalance", "archive"]) {
      const denied = await mcp(env, claudeKey, "tasks", { action, task_no: 1, body: "a note" });
      assert.equal(denied.isError, true, action);
      assert.match(denied.text, /Only the license owner can do that/, action);
    }
    const noted = await mcp(env, KEY, "tasks", { action: "note", task_no: 1, body: "a note" });
    assert.match(noted.text, /No task with that task_no/);
    const rebalanced = await mcp(env, KEY, "tasks", { action: "rebalance" });
    assert.match(rebalanced.text, /Nothing to move/);
  });

  it("rejects a deactivated connection key", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, KEY);
    const claudeKey = await onboard(env, "Claude");
    const museKey = await onboard(env, "Muse");
    const ids = rowsByVendor(silos, owner.body.license_id);
    const claudeId = ids.get("Claude")[0].id;
    const museId = ids.get("Muse")[0].id;
    const deactivated = await mcp(env, KEY, "fleet", { action: "deactivate", vendor: "Muse" });
    assert.match(deactivated.text, /Deactivated Muse/);
    const retired = await mcp(env, museKey, "tasks", {
      action: "queue",
      request: "Retired key",
      assigned_ai: claudeId,
    });
    assert.equal(retired.status, 401);
    assert.equal(retired.body.error, "unauthorized");
    const still = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Caller is still active",
      assigned_ai: claudeId,
    });
    assert.match(still.text, /cannot assign a task to itself|active connection id/);
    sqlOf(silos, owner.body.license_id).run(
      `UPDATE connections SET status = 'inactive' WHERE id = ?`,
      [claudeId],
    );
    const inactiveRow = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Inactive connection row",
      assigned_ai: museId,
    });
    assert.equal(inactiveRow.isError, true);
    assert.match(inactiveRow.text, /Unauthorized/);
  });

  it("keeps owner queue fields and does not stamp a connection", async () => {
    const { env, shared, silos } = await makeEnv();
    const owner = await register(env, KEY);
    await onboard(env, "Claude");
    await onboard(env, "Muse");
    const future = "2999-01-01T00:00:00.000Z";
    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Owner still decides",
      prompt: "Owner expanded",
      assigned_ai: "Claude",
      category: "draft",
      type: "memo",
      force: true,
      needs_approval: true,
      recurrence_rule: "daily",
      next_run_at: future,
      expanded_by: "owner-desk",
      routing_reason: "owner picked",
    });
    assert.equal(queued.isError, false, queued.text);
    assert.match(queued.text, /Queued task 1 for Claude/);
    const row = sqlOf(silos, owner.body.license_id).all(`SELECT * FROM tasks WHERE task_no = 1`)[0];
    assert.equal(row.created_by_connection, null);
    assert.equal(row.assigned_ai, "Claude");
    assert.equal(row.assigned_connection, null);
    assert.equal(row.chain_depth, null);
    assert.equal(row.routing_reason, "owner picked");
    assert.equal(row.expanded_by, "owner-desk");
    assert.equal(row.recurrence_rule, "daily");
    assert.equal(row.next_run_at, future);
    assert.equal(row.status, "needs_approval");
    assert.equal(Number(row.needs_approval), 1);
    const panel = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Owner panel",
      mode: "panel",
      assignees: ["Claude", "Muse"],
    });
    assert.equal(panel.isError, false, panel.text);
    assert.match(panel.text, /panel task/);
    const audits = await shared.db.all(
      `SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'tasks.queue'`,
    );
    assert.equal(Number(audits[0].n), 0);
  });
});
