import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { toolDefinitions } from "../v1/mcp.js";
import { charLen } from "../v1/reply.js";

const KEY = "FL-FULL-AAAA";
const KEY_B = "FL-FULL-BBBB";
const CUE = "Display the server's pre-formatted reply verbatim, without reformatting it into a table or dropping the footer.";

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
  return res.json();
}

async function rpc(env, key, method, params) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || {} }),
  }), env);
  const raw = await res.text();
  const body = JSON.parse(raw);
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, body, raw, text, isError: !!(body.result && body.result.isError) };
}

function mcp(env, key, name, args) {
  return rpc(env, key, "tools/call", { name, arguments: args || {} });
}

function phoneLines(text) {
  return String(text || "").split("\n").filter(line => line.trim() !== "");
}

describe("full task text and reply polish", { concurrency: false }, () => {
  it("returns the full prompt on claim and the full result from results and get", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await register(env, KEY_B);
    const claude = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    const claudeKey = claude.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const muse = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Muse", plan: "free" });
    const museKey = muse.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];

    const prompt = ("Please write a thorough briefing. ".repeat(20)).trim();
    const result = ("Finished section with the full analysis and sources. ".repeat(16)).trim();
    assert.ok(prompt.length >= 600, String(prompt.length));
    assert.ok(result.length >= 600, String(result.length));
    assert.equal(prompt === result, false);

    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: prompt,
      assigned_ai: "Claude",
    });
    assert.equal(queued.isError, false, queued.text);
    const noted = await mcp(env, KEY, "tasks", { action: "note", task_no: 1, note: "Keep the sources." });
    assert.equal(noted.isError, false, noted.text);

    const listed = await mcp(env, claudeKey, "my tasks", {});
    assert.match(listed.text, /^\*\*Fleetly · My Tasks\*\*/);
    assert.match(listed.text, /🔵 #1 /);
    assert.equal(listed.text.includes(prompt), false);
    assert.match(listed.text, /Next: say claim #N or get #N/);
    for (const line of phoneLines(listed.text)) assert.ok(charLen(line) <= 60, line);

    const claimed = await mcp(env, claudeKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(claimed.isError, false, claimed.text);
    assert.match(claimed.text, /^\*\*Fleetly · Claimed\*\*/);
    assert.match(claimed.text, /Claimed task 1/);
    assert.match(claimed.text, /Assignee: Claude/);
    assert.match(claimed.text, /Status: working/);
    assert.match(claimed.text, /Notes: Keep the sources\./);
    assert.ok(claimed.text.includes(prompt), "claim dropped part of the prompt");
    assert.equal(claimed.text.includes("…"), false);
    assert.equal(claimed.text.includes(result), false);

    const hidden = await mcp(env, museKey, "tasks", { action: "get", task_no: 1 });
    assert.equal(hidden.isError, true, hidden.text);
    assert.equal(hidden.text.includes(prompt.slice(0, 48)), false);
    const foreign = await mcp(env, KEY_B, "tasks", { action: "get", task_no: 1 });
    assert.equal(foreign.isError, true, foreign.text);
    assert.equal(foreign.text.includes(prompt.slice(0, 48)), false);

    const done = await mcp(env, claudeKey, "tasks", { action: "complete", task_no: 1, result_md: result });
    assert.equal(done.isError, false, done.text);

    const compact = await mcp(env, KEY, "tasks", { action: "results" });
    assert.equal(compact.isError, false, compact.text);
    assert.match(compact.text, /^\*\*Fleetly · Results\*\*/);
    assert.match(compact.text, /🟢 #1 /);
    assert.equal(compact.text.includes(result), false);
    assert.match(compact.text, /Next: say results #N or get #N for the full report/);
    for (const line of phoneLines(compact.text)) assert.ok(charLen(line) <= 60, line);

    const full = await mcp(env, KEY, "tasks", { action: "results", task_no: 1 });
    assert.equal(full.isError, false, full.text);
    assert.match(full.text, /#1 · Claude · done/);
    assert.match(full.text, /Completed: \d{1,2}:\d{2} [AP]M ET/);
    assert.ok(full.text.includes(result), "results #N dropped part of the result");
    assert.match(full.text, /Server \d+ ms · Updated /);

    const byTask = await mcp(env, claudeKey, "tasks", { action: "results", task: "#1" });
    assert.ok(byTask.text.includes(result));
    const museResults = await mcp(env, museKey, "tasks", { action: "results", task_no: 1 });
    assert.equal(museResults.isError, true, museResults.text);
    assert.equal(museResults.text.includes(result.slice(0, 48)), false);

    const got = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.equal(got.isError, false, got.text);
    assert.match(got.text, /^\*\*Fleetly · Task #1\*\*/);
    assert.match(got.text, /Status: done/);
    assert.match(got.text, /Assignee: Claude/);
    assert.match(got.text, /Notes: Keep the sources\./);
    assert.ok(got.text.includes(prompt), "get dropped part of the prompt");
    assert.ok(got.text.includes(result), "get dropped part of the result");
    assert.match(got.text, /Server \d+ ms · Updated /);
    assert.equal(got.text.includes("…"), false);

    const sql = sqlOf(silos, created.license_id);
    const id = sql.all("SELECT id FROM tasks WHERE task_no = 1")[0].id;
    for (const action of ["read", "show", "view", "fetch"]) {
      const alias = await mcp(env, KEY, "tasks", { action, id });
      assert.equal(alias.isError, false, action + " " + alias.text);
      assert.match(alias.text, /^\*\*Fleetly · Task #1\*\*/);
      assert.ok(alias.text.includes(prompt));
      assert.ok(alias.text.includes(result));
    }
  });

  it("keeps hostile task text sanitized without cutting off the rest", async () => {
    const { env } = await makeEnv();
    await register(env, KEY);
    const claude = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const claudeKey = claude.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const head = ("Keep the opening intact. ".repeat(30)).trim();
    const nasty = head + " <script>alert(1)</script> ```nope``` |cell| Tail stays visible.";
    assert.ok(head.length >= 600);
    await mcp(env, KEY, "tasks", { action: "queue", request: nasty, assigned_ai: "Claude" });
    const claimed = await mcp(env, claudeKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(claimed.isError, false, claimed.text);
    assert.ok(claimed.text.includes(head));
    assert.ok(claimed.text.includes("Tail stays visible."));
    assert.equal(claimed.text.includes("<script"), false);
    assert.equal(claimed.text.includes("`"), false);
    assert.equal(claimed.text.includes("|"), false);
    const result = head + " Result tail stays visible. <img src=x onerror=alert(1)>";
    await mcp(env, claudeKey, "tasks", { action: "complete", task_no: 1, result_md: result });
    const got = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.ok(got.text.includes(head));
    assert.ok(got.text.includes("Result tail stays visible."));
    assert.equal(got.text.includes("<img"), false);
    assert.equal(got.text.includes("`"), false);
    const one = await mcp(env, KEY, "tasks", { action: "results", task_no: 1 });
    assert.ok(one.text.includes("Result tail stays visible."));
    assert.equal(one.text.includes("<img"), false);
  });

  it("hides inactive roster rows and the internal id, unset, and poll jargon", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Muse", plan: "free" });
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Gemini" });
    await mcp(env, KEY, "fleet", { action: "update", vendor: "Claude", connect_method: "webhook" });
    await mcp(env, KEY, "fleet", { action: "deactivate", vendor: "Muse" });
    await mcp(env, KEY, "fleet", { action: "deactivate", vendor: "Gemini" });
    const sql = sqlOf(silos, created.license_id);
    const ids = sql.all("SELECT id, vendor FROM connections");
    assert.equal(ids.length, 3);

    const roster = await mcp(env, KEY, "fleet", { action: "roster" });
    assert.match(roster.text, /^\*\*Fleetly · Roster\*\*/);
    assert.match(roster.text, /1 active · 2 inactive/);
    assert.match(roster.text, /Claude · pro · active · webhook/);
    assert.equal(roster.text.includes("Muse"), false);
    assert.equal(roster.text.includes("Gemini"), false);
    assert.equal(roster.text.includes("unset"), false);
    assert.equal(roster.text.includes("poll"), false);
    for (const row of ids) assert.equal(roster.text.includes(row.id), false, row.vendor);
    assert.equal(/[0-9A-HJKMNP-TV-Z]{26}/.test(roster.text), false);
    for (const line of phoneLines(roster.text)) assert.ok(charLen(line) <= 60, line);

    for (const args of [
      { action: "roster", include_inactive: true },
      { action: "roster", all: true },
      { action: "roster", scope: "all" },
    ]) {
      const all = await mcp(env, KEY, "fleet", args);
      assert.match(all.text, /1 active · 2 inactive/);
      assert.match(all.text, /Muse · free · inactive/);
      assert.match(all.text, /Gemini · inactive/);
      assert.equal(all.text.includes("unset"), false);
      assert.equal(all.text.includes("poll"), false);
      for (const row of ids) assert.equal(all.text.includes(row.id), false);
    }

    await mcp(env, KEY, "fleet", { action: "update", vendor: "Claude", connect_method: "bearer", wakeable: true });
    const pushed = await mcp(env, KEY, "fleet", { action: "roster" });
    assert.match(pushed.text, /Claude · pro · active · push/);
    assert.equal(pushed.text.includes("poll"), false);
  });

  it("keeps everyday help to five commands and expands help all", async () => {
    const { env } = await makeEnv();
    await register(env, KEY);
    const help = await mcp(env, KEY, "help", {});
    assert.match(help.text, /^\*\*Fleetly · Help\*\*/);
    assert.match(help.text, /1\. quota board · how full each AI is now/);
    assert.match(help.text, /2\. my tasks · see what is open right now/);
    assert.match(help.text, /3\. onboard · add an AI to the fleet/);
    assert.match(help.text, /4\. roster · see which AIs are connected/);
    assert.match(help.text, /5\. help · show these commands again/);
    assert.match(help.text, /Next: say quota board, my tasks, or help all/);
    assert.equal(help.text.includes("claim #N"), false);
    assert.equal(help.text.includes("health check"), false);
    for (const line of phoneLines(help.text)) assert.ok(charLen(line) <= 60, line);

    for (const args of [
      { action: "all" },
      { topic: "all" },
      { query: "all" },
      { action: "show", query: "all" },
    ]) {
      const all = await mcp(env, KEY, "help", args);
      assert.equal(all.isError, false, all.text);
      assert.match(all.text, /^\*\*Fleetly · Help\*\*/);
      assert.match(all.text, /get #N/);
      assert.match(all.text, /claim #N/);
      assert.match(all.text, /complete #N/);
      assert.match(all.text, /results #N/);
      assert.match(all.text, /assign · send a task to an AI/);
      assert.match(all.text, /log usage/);
      assert.match(all.text, /reports · save or load a report/);
      assert.match(all.text, /health check/);
      assert.equal(all.text.includes("query"), false);
      assert.equal(all.text.includes("1. quota board"), false);
      for (const line of phoneLines(all.text)) assert.ok(charLen(line) <= 60, line);
    }
  });

  it("keeps tools/list byte-stable and cues four tools to echo the reply", async () => {
    const cueTools = ["tasks", "fleet", "usage", "help"];
    const firstDefs = JSON.stringify(toolDefinitions());
    const secondDefs = JSON.stringify(toolDefinitions());
    assert.equal(firstDefs, secondDefs);
    assert.equal(firstDefs.includes("2026"), false);
    for (const name of cueTools) {
      const tool = toolDefinitions().find(item => item.name === name);
      assert.ok(tool.description.includes(CUE), name);
    }
    assert.equal(toolDefinitions().find(item => item.name === "reports").description.includes(CUE), false);
    const tasks = toolDefinitions().find(item => item.name === "tasks");
    assert.ok(tasks.inputSchema.properties.action.enum.includes("get"));
    assert.equal(tasks.inputSchema.properties.action.enum.includes("read"), false);
    const help = toolDefinitions().find(item => item.name === "help");
    assert.ok(help.inputSchema.properties.action.enum.includes("all"));

    const { env } = await makeEnv();
    await register(env, KEY);
    await register(env, KEY_B);
    const raws = [];
    for (const key of [KEY, KEY, KEY_B]) {
      const listed = await rpc(env, key, "tools/list");
      raws.push(listed.raw);
      assert.equal(JSON.stringify(listed.body.result.tools), firstDefs);
    }
    assert.equal(raws[0], raws[1]);
    assert.equal(raws[0], raws[2]);
  });
});
