import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { normalizeCall, toolDefinitions } from "../v1/mcp.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";

const OWNER = "FL-USAGE-AAAA";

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

describe("owner and oauth usage log", { concurrency: false }, () => {
  it("logs for the only AI, by name, by id, and for an oauth caller", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, OWNER);
    const onboard = await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    assert.equal(onboard.isError, false, onboard.text);
    const sql = sqlOf(silos, created.license_id);
    const claudeId = sql.all("SELECT id FROM connections WHERE vendor = 'Claude'")[0].id;

    const implied = await mcp(env, OWNER, "usage", { pct_used: "40%" });
    assert.equal(implied.isError, false, implied.text);
    assert.match(implied.text, /Logged Claude at 40%/);
    assert.equal(normalizeCall("usage", { pct: "12%" }).action, "log");
    assert.equal(normalizeCall("usage", { percent: 8 }).action, "log");
    assert.equal(normalizeCall("usage", { usage_pct: "3%" }).action, "log");
    assert.equal(normalizeCall("usage", {}).action, "board");

    await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Muse" });
    const museId = sql.all("SELECT id FROM connections WHERE vendor = 'Muse'")[0].id;
    const byName = await mcp(env, OWNER, "usage", { action: "log", ai: "muse", percent: "15%" });
    assert.equal(byName.isError, false, byName.text);
    assert.match(byName.text, /Logged Muse at 15%/);
    const byId = await mcp(env, OWNER, "usage", { action: "log", connection_id: claudeId, usage_pct: 22 });
    assert.equal(byId.isError, false, byId.text);
    assert.match(byId.text, /Logged Claude at 22%/);
    const nameAsId = await mcp(env, OWNER, "usage", { action: "log", connection_id: "Claude", pct: "9%" });
    assert.equal(nameAsId.isError, false, nameAsId.text);
    assert.match(nameAsId.text, /Logged Claude at 9%/);

    const missing = await mcp(env, OWNER, "usage", { action: "log", pct_used: 5 });
    assert.equal(missing.isError, true, missing.text);
    assert.match(missing.text, /Pass connection_id/);
    assert.match(missing.text, new RegExp("Claude \\(" + claudeId + "\\)"));
    assert.match(missing.text, new RegExp("Muse \\(" + museId + "\\)"));
    const unknown = await mcp(env, OWNER, "usage", { action: "log", vendor: "Nope", pct_used: 5 });
    assert.equal(unknown.isError, true, unknown.text);
    assert.match(unknown.text, /Pass connection_id/);
    assert.match(unknown.text, /No active connection named "Nope"/);
    assert.match(unknown.text, new RegExp("Claude \\(" + claudeId + "\\)"));
    assert.match(unknown.text, new RegExp("Muse \\(" + museId + "\\)"));

    const token = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + OWNER },
    }), env)).json();
    const viaOauth = await mcp(env, token.access_token, "usage", {
      action: "log",
      name: "Muse",
      pct_used: "7%",
      resets_at: "2027-01-01",
    });
    assert.equal(viaOauth.isError, false, viaOauth.text);
    assert.match(viaOauth.text, /Logged Muse at 7%/);

    await mcp(env, OWNER, "fleet", { action: "deactivate", vendor: "Muse" });
    const inactive = await mcp(env, OWNER, "usage", { action: "log", vendor: "Muse", pct_used: 50 });
    assert.equal(inactive.isError, true, inactive.text);
    assert.match(inactive.text, /Pass connection_id/);
    assert.match(inactive.text, new RegExp("Claude \\(" + claudeId + "\\)"));
    assert.equal(inactive.text.includes(museId), false);
    const museRows = sql.all(
      `SELECT COUNT(*) AS n FROM usage_snapshots WHERE connection_id = ? AND pct_used = 50`,
      [museId],
    );
    assert.equal(Number(museRows[0].n), 0);

    const badUsage = await mcp(env, OWNER, "usage", { action: "frob" });
    assert.equal(badUsage.isError, true, badUsage.text);
    assert.match(badUsage.text, /Unknown usage action/);
    assert.match(badUsage.text, /board, mine, log/);
    assert.doesNotMatch(badUsage.text, /does not include usage/);
    const badFleet = await mcp(env, OWNER, "fleet", { action: "frob" });
    assert.match(badFleet.text, /Unknown fleet action/);
    assert.match(badFleet.text, /roster, onboard, deactivate, update, rotate/);
    assert.doesNotMatch(badFleet.text, /does not include fleet/);
    const badReports = await mcp(env, OWNER, "reports", { action: "frob" });
    assert.match(badReports.text, /Unknown reports action/);
    assert.match(badReports.text, /save, load, style/);

    const usageTool = toolDefinitions().find(tool => tool.name === "usage");
    const props = usageTool.inputSchema.properties;
    for (const name of ["pct_used", "connection_id", "ai", "name", "resets_at"]) {
      assert.ok(props[name], name);
    }
    const taskTool = toolDefinitions().find(tool => tool.name === "tasks");
    for (const name of ["task_no", "task", "id", "connection_id", "result_md", "ai", "name"]) {
      assert.ok(taskTool.inputSchema.properties[name], name);
    }
  });
});
