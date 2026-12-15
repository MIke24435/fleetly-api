import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { decodeMasterKey, sha256Hex } from "../v1/crypto.js";
import { ADMIN, ADMIN_KEY, BOOTSTRAP, PEPPER, makeEnv } from "../v1/harness.js";
import { runSweeps } from "../v1/server.js";

const KEY = "FL-SEC01-AAAA";

function licenseRecord() {
  return {
    email: "buyer@example.com",
    status: "active",
    plan: "template",
    purchased: "2026-10-08",
    created: "2026-10-08",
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

async function mcp(env, key, name, args) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args || {} },
    }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, body, text, isError: !!(body.result && body.result.isError) };
}

describe("v1 security review", { concurrency: false }, () => {
  it("seals buyer content and rejects a raw master-key string", async () => {
    const { env, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    await mcp(env, KEY, "tasks", { action: "queue", request: "SECRET-REQUEST", prompt: "SECRET-PROMPT", assigned_ai: "Claude" });
    await mcp(env, KEY, "tasks", { action: "note", task_no: 1, body: "SECRET-NOTE" });
    await mcp(env, KEY, "reports", { action: "save", name: "Weekly", spec: "SECRET-SPEC", query: { q: "SECRET-QUERY" } });
    const sql = sqlOf(silos, created.license_id);
    const task = sql.all("SELECT request, prompt FROM tasks")[0];
    const note = sql.all("SELECT body_md FROM notes")[0];
    const report = sql.all("SELECT spec_md FROM saved_reports")[0];
    const query = sql.all("SELECT definition FROM saved_queries")[0];
    for (const value of [task.request, task.prompt, note.body_md, report.spec_md, query.definition]) {
      assert.equal(String(value).startsWith("enc:"), true);
      assert.equal(String(value).includes("SECRET"), false);
    }
    const listed = await mcp(env, KEY, "tasks", { action: "list" });
    assert.match(listed.text, /SECRET-REQUEST/);
    assert.throws(() => decodeMasterKey("a".repeat(32)));
  });

  it("shreds keys first, purges residue, and refuses later writes", async () => {
    const { env, shared, kv, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY, "tasks", { action: "queue", request: "still here", assigned_ai: "Claude" });
    const shred = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY, "cf-connecting-ip": "203.0.113.8" },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal((await shred.json()).shredded, true);
    assert.equal(shred.headers.get("access-control-allow-origin"), null);
    const license = await shared.db.all("SELECT status, wrapped_data_key FROM licenses WHERE id = ?", [created.license_id]);
    assert.equal(license[0].status, "inactive");
    assert.equal(license[0].wrapped_data_key, null);
    const keys = await shared.db.all("SELECT status FROM api_keys WHERE license_id = ?", [created.license_id]);
    assert.equal(keys.every(row => row.status === "inactive"), true);
    assert.equal((await shared.db.all("SELECT * FROM cron_index WHERE license_id = ?", [created.license_id])).length, 0);
    assert.equal((await shared.db.all("SELECT * FROM connections WHERE license_id = ?", [created.license_id])).length, 0);
    assert.equal(await kv.get("open:" + created.license_id), null);
    assert.equal((await mcp(env, connectionKey, "tasks", { action: "list" })).status, 401);
    const again = await silos.get(created.license_id).silo.fetch(new Request("https://silo.internal/", {
      method: "POST",
      body: JSON.stringify({ op: "tool", license_id: created.license_id, tool: "tasks", action: "queue", args: { request: "nope" } }),
    }));
    assert.equal((await again.json()).error, "shredded");
    const raw = JSON.stringify(sqlOf(silos, created.license_id).all("SELECT * FROM tasks"));
    assert.equal(raw.includes("still here"), false);
    const audit = await shared.db.all("SELECT action, result, operator_name FROM admin_audit WHERE action = 'shred'");
    assert.equal(audit[0].result, "ok");
    assert.equal(audit[0].operator_name, "qa");
    assert.equal(JSON.stringify(audit).includes("203.0.113.8"), false);
  });

  it("does not clear the wrapped key when blob deletion fails", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    env.__testBlobs.deletePrefix = async () => { throw new Error("s3_list_failed"); };
    const shred = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(shred.status, 500);
    const row = await shared.db.all("SELECT status, wrapped_data_key FROM licenses WHERE id = ?", [created.license_id]);
    assert.equal(row[0].status, "inactive");
    assert.ok(row[0].wrapped_data_key);
  });

  it("lists and deletes an S3 prefix", async () => {
    const { blobsFromS3 } = await import("../v1/blobs.js");
    const calls = [];
    const blobs = blobsFromS3({
      endpoint: "https://example.r2.cloudflarestorage.com",
      bucket: "fleetly-blobs",
      accessKeyId: "AKID",
      secretAccessKey: "secret",
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), method: init.method });
        if (String(url).includes("list-type=2")) {
          return new Response("<ListBucketResult><Key>lic/results/a</Key><Key>lic/results/b</Key></ListBucketResult>", { status: 200 });
        }
        return new Response("", { status: 200 });
      },
    });
    await blobs.deletePrefix("lic/");
    assert.equal(calls.filter(call => call.method === "DELETE").length, 2);
    assert.equal(calls.some(call => call.method === "GET" && call.url.includes("prefix=lic")), true);
  });

  it("rate limits bearer checks and stops an oauth token from minting another", async () => {
    const { env } = await makeEnv();
    let n = 0;
    env.RL_BEARER = { async limit() { n += 1; return { success: n <= 2 }; } };
    await register(env);
    const first = await mcp(env, KEY, "help", {});
    assert.equal(first.status, 200);
    const blocked = await mcp(env, KEY, "help", {});
    assert.equal(blocked.status, 429);
    env.RL_BEARER = { async limit() { return { success: true }; } };
    const minted = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + KEY },
    }), env);
    const token = (await minted.json()).access_token;
    const again = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    }), env);
    assert.equal(again.status, 403);
    const revoked = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
      body: JSON.stringify({ token }),
    }), env);
    assert.equal((await revoked.json()).revoked, true);
    assert.equal((await mcp(env, token, "help", {})).status, 401);
  });

  it("revokes connection keys and oauth tokens in D1 before KV, and a missing KV record is inactive", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const minted = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST", headers: { authorization: "Bearer " + KEY },
    }), env)).json();
    const revoke = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/revoke", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": ADMIN },
      body: JSON.stringify({ key: KEY, reason: "lost" }),
    }), env);
    assert.equal(revoke.status, 200);
    assert.equal((await shared.db.all("SELECT status FROM licenses WHERE id = ?", [created.license_id]))[0].status, "revoked");
    assert.equal((await mcp(env, connectionKey, "tasks", { action: "list" })).status, 401);
    assert.equal((await mcp(env, minted.access_token, "help", {})).status, 401);

    const other = "FL-SEC02-BBBB";
    await env.LICENSES.put("license:" + other, JSON.stringify(licenseRecord()));
    const second = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key: other }),
    }), env)).json();
    await env.LICENSES.store.delete("license:" + other);
    assert.equal((await mcp(env, other, "help", {})).status, 401);
    assert.equal((await shared.db.all("SELECT status FROM licenses WHERE id = ?", [second.license_id]))[0].status, "inactive");
  });

  it("restores the previous status, requeues stuck work, and expires retained content", async () => {
    const { env, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY, "tasks", { action: "queue", request: "Finish me", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, connectionKey, "tasks", { action: "complete", task_no: 1, result_md: "done text" });
    await mcp(env, KEY, "tasks", { action: "archive", task_no: 1 });
    await mcp(env, KEY, "tasks", { action: "unarchive", task_no: 1 });
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");

    await mcp(env, KEY, "tasks", { action: "queue", request: "Stuck job", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 2 });
    sql.run(`UPDATE tasks SET started_at = '2000-01-01T00:00:00.000Z' WHERE task_no = 2`);
    await runSweeps(env, { stuck: true, retention: false });
    const stuck = sql.all("SELECT status, reassigned_from, routing_reason FROM tasks WHERE task_no = 2")[0];
    assert.equal(stuck.status, "inbox");
    assert.equal(stuck.reassigned_from, "Claude");
    assert.equal(stuck.routing_reason, "stuck");

    sql.run(`UPDATE tasks SET retain_until = '2000-01-01T00:00:00.000Z' WHERE task_no = 1`);
    const soon = new Date(Date.now() + 3 * 86400000).toISOString();
    sql.run(`UPDATE tasks SET retain_until = ? WHERE task_no = 2`, [soon]);
    await runSweeps(env, { stuck: false, retention: true });
    assert.equal(sql.all("SELECT status, request FROM tasks WHERE task_no = 1")[0].status, "expired");
    assert.equal(sql.all("SELECT request FROM tasks WHERE task_no = 1")[0].request, null);
    assert.equal(Number(sql.all("SELECT retention_warned FROM tasks WHERE task_no = 2")[0].retention_warned), 1);
    assert.equal(String(sql.all("SELECT request FROM tasks WHERE task_no = 2")[0].request).startsWith("enc:"), true);
  });

  it("records admin audit rows and rotates a connection key once", async () => {
    const { env, shared } = await makeEnv();
    await register(env);
    const audits = await shared.db.all("SELECT action, operator_name, target_ref FROM admin_audit");
    assert.equal(audits.some(row => row.action === "register" && row.operator_name === "qa"), true);
    assert.equal(JSON.stringify(audits).includes(KEY), false);
    const fan = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/fan-out", {
      method: "POST",
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    assert.equal((await fan.json()).ok, true);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Muse" });
    assert.match(onboard.text, /shown once/);
    const first = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const rotated = await mcp(env, KEY, "fleet", { action: "rotate", vendor: "Muse" });
    const second = rotated.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    assert.notEqual(first, second);
    assert.equal((await mcp(env, first, "tasks", { action: "list" })).status, 401);
    assert.equal((await mcp(env, second, "tasks", { action: "list" })).status, 200);
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    assert.match(toml, /staging\.mcp\.fleetlybots\.com/);
    assert.match(toml, /"\* \* \* \* \*"/);
  });

  it("maps unknown metric vendors to other and guards connection upserts", async () => {
    const { env, shared } = await makeEnv();
    await register(env);
    await mcp(env, KEY, "tasks", { action: "queue", request: "odd", assigned_ai: "NotARealAI", category: "draft" });
    const events = await shared.listMetrics();
    assert.equal(events.some(row => row.stage === "queue" && row.vendor === "other"), true);
    await shared.upsertConnection({
      id: "c1", license_id: "lic-a", vendor: "Claude", status: "active", created_at: "2026-12-15T00:00:00.000Z",
    });
    await assert.rejects(() => shared.upsertConnection({
      id: "c1", license_id: "lic-b", vendor: "Muse", status: "active", created_at: "2026-12-15T00:00:00.000Z",
    }));
    assert.equal((await shared.db.all("SELECT license_id FROM connections WHERE id = 'c1'"))[0].license_id, "lic-a");
  });

  it("bootstraps a named admin key and can revoke it", async () => {
    const { env, shared } = await makeEnv();
    await shared.db.run(`DELETE FROM admin_operators`);
    const denied = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/operators", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": "nope" },
      body: JSON.stringify({ name: "ada" }),
    }), env);
    assert.equal(denied.status, 401);
    const created = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/operators", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": BOOTSTRAP },
      body: JSON.stringify({ name: "ada" }),
    }), env);
    const body = await created.json();
    assert.equal(body.name, "ada");
    assert.ok(body.admin_key);
    assert.equal(JSON.stringify(await shared.db.all("SELECT * FROM admin_operators")).includes(body.admin_key), false);
    const second = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/operators", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": body.admin_key },
      body: JSON.stringify({ name: "bea" }),
    }), env)).json();
    const revoked = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/operators/revoke", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": body.admin_key },
      body: JSON.stringify({ name: "bea" }),
    }), env);
    assert.equal((await revoked.json()).revoked, true);
    assert.equal((await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/fan-out", {
      method: "POST", headers: { "x-admin-key": second.admin_key },
    }), env)).status, 401);
    assert.equal(PEPPER.length > 0, true);
  });
});
