import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";

const KEY = "FL-COUNT-AAAA";
const OTHER = "FL-COUNT-BBBB";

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

async function register(env, key) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord()));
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
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args || {} } }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, text, data: body.result && body.result.data, isError: !!(body.result && body.result.isError) };
}

describe("owner task counts and pagination", { concurrency: false }, () => {
  it("counts queued and working tasks beyond 20 and pages until the cursor ends", async () => {
    const { env } = await makeEnv();
    await register(env, KEY);
    await register(env, OTHER);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    for (let i = 1; i <= 23; i++) {
      const queued = await mcp(env, KEY, "tasks", { action: "queue", request: "Count task " + i, assigned_ai: "Claude" });
      assert.equal(queued.isError, false, queued.text);
    }
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });

    const anon = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/task-counts"), env);
    assert.equal(anon.status, 401);
    const perAi = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/task-counts", {
      headers: { authorization: "Bearer " + connectionKey },
    }), env);
    assert.equal(perAi.status, 403);

    const counts = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/task-counts?vendor=Claude", {
      headers: { authorization: "Bearer " + KEY },
    }), env);
    const countBody = await counts.json();
    assert.equal(counts.status, 200);
    assert.equal(countBody.counts.queued, 22);
    assert.equal(countBody.counts.working, 1);
    assert.equal(countBody.counts.queued_working, 23);

    const other = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/task-counts", {
      headers: { authorization: "Bearer " + OTHER },
    }), env);
    const otherBody = await other.json();
    assert.equal(otherBody.counts.queued_working, 0);

    const listed = await mcp(env, KEY, "tasks", { action: "list", vendor: "Claude" });
    assert.match(listed.text, /Queued\+working: 23/);
    assert.equal(listed.data.counts.queued_working, 23);
    assert.ok(listed.data.next_cursor);

    const seen = [];
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const url = "https://mcp.fleetlybots.com/api/v1/tasks?vendor=Claude&limit=10" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      const res = await worker.fetch(new Request(url, { headers: { authorization: "Bearer " + KEY } }), env);
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.counts.queued_working, 23);
      for (const task of body.tasks) seen.push(task.task_no);
      if (!body.next_cursor) {
        cursor = "";
        break;
      }
      cursor = body.next_cursor;
    }
    assert.equal(cursor, "");
    assert.equal(seen.length, 23);
    assert.equal(new Set(seen).size, 23);
  });
});
