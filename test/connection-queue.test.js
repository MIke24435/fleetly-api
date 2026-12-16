import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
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
    const fuzzy = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "By name",
      assigned_ai: "Muse",
    });
    assert.equal(fuzzy.isError, true);
    assert.match(fuzzy.text, /active connection id on this license/);
    const folded = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "By folded name",
      assigned_ai: "muse",
    });
    assert.match(folded.text, /active connection id on this license/);
    const prefix = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "By prefix",
      assigned_ai: museId.slice(0, 8),
    });
    assert.match(prefix.text, /active connection id on this license/);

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

  it("allows 20 queued tasks in an hour and rejects the next", async () => {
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
        `INSERT INTO tasks (id, task_no, status, created_at, created_by_connection)
         VALUES (?, ?, 'archived', ?, ?)`,
        ["old-" + i, 1000 + i, old, claudeId],
      );
    }
    const allowed = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Inside the hour budget",
      assigned_ai: museId,
    });
    assert.equal(allowed.isError, false, allowed.text);
    const recent = new Date().toISOString();
    for (let i = 0; i < 19; i++) {
      sql.run(
        `INSERT INTO tasks (id, task_no, status, created_at, created_by_connection)
         VALUES (?, ?, 'archived', ?, ?)`,
        ["new-" + i, 2000 + i, recent, claudeId],
      );
    }
    const blocked = await mcp(env, claudeKey, "tasks", {
      action: "queue",
      request: "Over the hour budget",
      assigned_ai: museId,
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /20 tasks per hour/);
    const created = sql.all(
      `SELECT request_hash FROM tasks WHERE created_by_connection = ? AND status = 'inbox'`,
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
      const row = sql.all(`SELECT chain_depth, created_by_connection FROM tasks WHERE task_no = ?`, [depth])[0];
      assert.equal(Number(row.chain_depth), depth);
      assert.equal(row.created_by_connection, id(caller));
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
    const fresh = sql.all(`SELECT chain_depth FROM tasks WHERE task_no = 4`)[0];
    assert.equal(Number(fresh.chain_depth), 1);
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
    assert.match(mine.text, /#1 inbox Claude from Muse — Trace the source/);
    assert.match(mine.text, /#2 inbox Claude — Buyer wrote this/);
    assert.doesNotMatch(mine.text, /owner/i);
    const other = await mcp(env, secondKey, "tasks", { action: "list" });
    assert.match(other.text, /Buyer wrote this/);
    assert.doesNotMatch(other.text, /Trace the source/);
    const stolen = await mcp(env, secondKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(stolen.isError, true);
    assert.match(stolen.text, /assigned to another AI/);
    const claimed = await mcp(env, firstKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(claimed.isError, false, claimed.text);
    assert.match(claimed.text, /^Claimed task 1 from Muse\.\n/);
    assert.doesNotMatch(claimed.text, /owner/i);
    const ownerClaim = await mcp(env, firstKey, "tasks", { action: "claim", task_no: 2 });
    assert.match(ownerClaim.text, /^Claimed task 2\.\n/);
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
    assert.match(noted.text, /No task with that id/);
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
