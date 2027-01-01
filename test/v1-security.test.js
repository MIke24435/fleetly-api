import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { bytesToB64, decodeMasterKey, sha256Hex } from "../v1/crypto.js";
import { ADMIN_KEY, BOOTSTRAP, MASTER, PEPPER, makeEnv } from "../v1/harness.js";
import { runSweeps } from "../v1/server.js";

const QA_MASTER = bytesToB64(new Uint8Array(32).fill(7));
const QA_PEPPER = "test-pepper";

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

  it("shred purges update send rows for the license key hash", async () => {
    const { env } = await makeEnv();
    const { DatabaseSync } = await import("node:sqlite");
    const { ensureUpdateSendSchema } = await import("../update-sends.js");
    const created = await register(env);
    const db = new DatabaseSync(":memory:");
    env.DB = {
      prepare(sql) {
        const run = (params) => db.prepare(sql).run(...params);
        const all = (params) => db.prepare(sql).all(...params);
        const first = (params) => db.prepare(sql).get(...params) ?? null;
        return {
          bind(...params) {
            return {
              async run() {
                const info = run(params);
                return { success: true, meta: { changes: info && info.changes || 0 } };
              },
              async all() { return { results: all(params) }; },
              async first() { return first(params); },
            };
          },
          async run() {
            const info = run([]);
            return { success: true, meta: { changes: info && info.changes || 0 } };
          },
          async all() { return { results: all([]) }; },
          async first() { return first([]); },
        };
      },
    };
    await ensureUpdateSendSchema(env.DB);
    const hash = await sha256Hex(KEY);
    const now = new Date().toISOString();
    const buyer = "buyer-shred@example.com";
    const coordinator = "coord-shred@example.com";
    await env.DB.prepare(
      `INSERT INTO update_licenses (license_key_hash, coordinator_email, email, status, updated_at)
       VALUES (?, ?, ?, 'active', ?)`
    ).bind(hash, coordinator, buyer, now).run();
    await env.DB.prepare(
      `INSERT INTO update_purge_retries (license_key_hash, coordinator_email, email, status, updated_at)
       VALUES (?, ?, ?, 'active', ?)`
    ).bind(hash, coordinator, buyer, now).run();
    await env.DB.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
         status, attempts, queued_at, updated_at
       ) VALUES ('batch-shred', 'h', 1, 1, 'FU-1', ?, ?, 'sent', 1, ?, ?)`
    ).bind(coordinator, hash, now, now).run();
    await env.DB.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
         status, attempts, queued_at, updated_at
       ) VALUES ('batch-keep', 'h', 1, 1, 'FU-2', 'other@example.com', ?, 'sent', 1, ?, ?)`
    ).bind("f".repeat(64), now, now).run();
    const shred = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal((await shred.json()).shredded, true);
    const left = await env.DB.prepare("SELECT batch_id FROM update_send_parts ORDER BY batch_id").all();
    assert.deepEqual(left.results.map(row => row.batch_id), ["batch-keep"]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    for (const table of tables) {
      const rows = db.prepare("SELECT * FROM " + table.name).all();
      const dump = JSON.stringify(rows);
      assert.equal(dump.includes(buyer), false, table.name);
      assert.equal(dump.includes(coordinator), false, table.name);
    }
  });

  it("clears the wrapped key before blob deletion and a retry finishes", async () => {
    const { env, shared, blobs, silos } = await makeEnv();
    const created = await register(env);
    await mcp(env, KEY, "tasks", { action: "queue", request: "HASH-ME", assigned_ai: "Claude" });
    await mcp(env, KEY, "reports", { action: "save", name: "Hash Report", spec: "spec" });
    await blobs.put(created.license_id + "/results/keep", new Uint8Array([1, 2, 3]));
    const original = env.__testBlobs.deletePrefix.bind(env.__testBlobs);
    let fail = true;
    env.__testBlobs.deletePrefix = async (prefix) => {
      if (fail) {
        fail = false;
        throw new Error("s3_list_failed");
      }
      return original(prefix);
    };
    const shred = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(shred.status, 500);
    const row = await shared.db.all("SELECT status, wrapped_data_key, shred_state FROM licenses WHERE id = ?", [created.license_id]);
    assert.equal(row[0].status, "inactive");
    assert.equal(row[0].wrapped_data_key, null);
    assert.equal(row[0].shred_state, "key_cleared");
    const { sqlOf } = await import("../v1/harness.js");
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT request_hash FROM tasks")[0].request_hash, null);
    assert.equal(sql.all("SELECT name_hash FROM saved_reports")[0].name_hash, null);
    const retry = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal((await retry.json()).shredded, true);
    const after = await shared.db.all("SELECT wrapped_data_key, shred_state FROM licenses WHERE id = ?", [created.license_id]);
    assert.equal(after[0].wrapped_data_key, null);
    assert.equal(after[0].shred_state, "done");
    assert.equal(blobs.objects.has(created.license_id + "/results/keep"), false);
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

  it("revokes connection keys and oauth tokens in D1 before KV, and a missing KV record stays on D1", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const minted = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST", headers: { authorization: "Bearer " + KEY },
    }), env)).json();
    const revoke = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/revoke", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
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
    assert.equal((await mcp(env, other, "help", {})).status, 200);
    assert.equal((await shared.db.all("SELECT status FROM licenses WHERE id = ?", [second.license_id]))[0].status, "active");
  });

  it("does not lock a buyer out when KV errors, and returns 503 when D1 fails", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    const originalGet = env.LICENSES.get.bind(env.LICENSES);
    env.LICENSES.get = async (key, type) => {
      if (String(key).startsWith("license:")) throw new Error("kv_down");
      return originalGet(key, type);
    };
    const started = Date.now();
    const hung = await mcp(env, KEY, "help", {});
    assert.equal(hung.status, 200);
    assert.ok(Date.now() - started < 1000);
    assert.equal((await shared.db.all("SELECT status, ended_at FROM licenses WHERE id = ?", [created.license_id]))[0].status, "active");
    env.LICENSES.get = async (key, type) => {
      if (String(key).startsWith("license:")) return new Promise(() => {});
      return originalGet(key, type);
    };
    const slowStart = Date.now();
    const slow = await mcp(env, KEY, "help", {});
    assert.equal(slow.status, 200);
    assert.ok(Date.now() - slowStart < 1200);
    assert.equal((await shared.db.all("SELECT status FROM licenses WHERE id = ?", [created.license_id]))[0].status, "active");
    const originalAuth = shared.getAuth.bind(shared);
    shared.getAuth = async () => { throw new Error("d1_down"); };
    const down = await mcp(env, KEY, "help", {});
    assert.equal(down.status, 503);
    assert.equal(down.body.error, "unavailable");
    shared.getAuth = originalAuth;
    env.LICENSES.get = originalGet;
    await env.LICENSES.put("license:" + KEY, JSON.stringify({ ...licenseRecord(), status: "revoked" }));
    assert.equal((await mcp(env, KEY, "help", {})).status, 401);
    assert.equal((await shared.db.all("SELECT status, ended_at FROM licenses WHERE id = ?", [created.license_id]))[0].status, "revoked");
    assert.ok((await shared.db.all("SELECT ended_at FROM licenses WHERE id = ?", [created.license_id]))[0].ended_at);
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
    assert.equal(sql.all("SELECT request_hash FROM tasks WHERE task_no = 1")[0].request_hash, null);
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

  it("sweeps every license status, paginates past 50, and deletes R2 objects", async () => {
    const { env, shared, silos, blobs } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    await mcp(env, KEY, "help", {});
    const sql = sqlOf(silos, created.license_id);
    const resultKey = created.license_id + "/results/bulk";
    const attachKey = created.license_id + "/attachments/note";
    await blobs.put(resultKey, new Uint8Array([1, 2, 3]));
    await blobs.put(attachKey, new Uint8Array([4]));
    for (let i = 1; i <= 55; i++) {
      sql.run(
        `INSERT INTO tasks (id, task_no, status, retain_until, result_r2_key, request)
         VALUES (?, ?, 'done', '2000-01-01T00:00:00.000Z', ?, NULL)`,
        ["t" + i, i, i === 1 ? resultKey : created.license_id + "/results/" + i],
      );
    }
    sql.run(
      `INSERT INTO attachments (id, task_id, filename, bytes, r2_key, created_at)
       VALUES ('a1', 't1', 'enc:skip', 1, ?, '2000-01-01T00:00:00.000Z')`,
      [attachKey],
    );
    await shared.db.run(`UPDATE licenses SET status = 'ended' WHERE id = ?`, [created.license_id]);
    for (let i = 0; i < 55; i++) {
      const status = i % 3 === 0 ? "ended" : (i % 3 === 1 ? "archived" : "shredded-pending");
      await shared.insertLicense({
        id: "page-" + String(i).padStart(3, "0"),
        plan_tier: "template",
        channel: "stable",
        addons_json: "{}",
        notify_prefs_json: "{}",
        status,
        internal: 0,
        created_at: "2026-12-15T00:00:00.000Z",
      });
    }
    const logs = [];
    const orig = console.log;
    console.log = (...args) => { logs.push(args.map(String).join(" ")); };
    let result;
    try {
      result = await runSweeps(env, { stuck: false, retention: true });
    } finally {
      console.log = orig;
    }
    assert.ok(result.licenses >= 56);
    assert.ok(result.pages >= 2);
    assert.ok(result.expired >= 55);
    assert.ok(result.blobs >= 2);
    assert.equal(sql.all("SELECT status FROM tasks WHERE status != 'expired'").length, 0);
    assert.equal(blobs.objects.has(resultKey), false);
    assert.equal(blobs.objects.has(attachKey), false);
    const line = logs.find(item => item.includes("sweep_complete"));
    const parsed = JSON.parse(line);
    assert.ok(parsed.expired >= 55);
    assert.ok(parsed.blobs >= 2);
    assert.equal(line.includes(created.license_id), false);
  });

  it("retries shred after a KV failure and after a D1 failure", async () => {
    const { env, shared, kv } = await makeEnv();
    const created = await register(env);
    await kv.put("open:" + created.license_id, "{\"Claude\":1}");
    const originalDelete = kv.delete.bind(kv);
    let failKv = true;
    kv.delete = async (key) => {
      if (failKv) {
        failKv = false;
        throw new Error("kv_down");
      }
      return originalDelete(key);
    };
    const first = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(first.status, 500);
    const mid = await shared.db.all("SELECT wrapped_data_key, shred_state FROM licenses WHERE id = ?", [created.license_id]);
    assert.equal(mid[0].wrapped_data_key, null);
    assert.equal(mid[0].shred_state, "silo");
    const retry = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal((await retry.json()).shredded, true);
    assert.equal(await kv.get("open:" + created.license_id), null);
    const done = await shared.db.all("SELECT wrapped_data_key, shred_state FROM licenses WHERE id = ?", [created.license_id]);
    assert.equal(done[0].wrapped_data_key, null);
    assert.equal(done[0].shred_state, "done");

    const other = "FL-SEC03-CCCC";
    await env.LICENSES.put("license:" + other, JSON.stringify(licenseRecord()));
    const second = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key: other }),
    }), env)).json();
    const originalStatus = shared.setLicenseStatus.bind(shared);
    let failD1 = true;
    shared.setLicenseStatus = async (...args) => {
      if (failD1) {
        failD1 = false;
        throw new Error("d1_down");
      }
      return originalStatus(...args);
    };
    const d1 = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: second.license_id }),
    }), env);
    assert.equal(d1.status, 500);
    const held = await shared.db.all("SELECT wrapped_data_key, shred_state FROM licenses WHERE id = ?", [second.license_id]);
    assert.ok(held[0].wrapped_data_key);
    assert.equal(held[0].shred_state, null);
    const d1retry = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: second.license_id }),
    }), env);
    assert.equal((await d1retry.json()).shredded, true);
    const cleared = await shared.db.all("SELECT wrapped_data_key, shred_state, status FROM licenses WHERE id = ?", [second.license_id]);
    assert.equal(cleared[0].wrapped_data_key, null);
    assert.equal(cleared[0].shred_state, "done");
    assert.equal(cleared[0].status, "inactive");
  });

  it("keeps admin_audit append-only", async () => {
    const { env, shared } = await makeEnv();
    await register(env);
    const rows = await shared.db.all("SELECT id, result FROM admin_audit");
    assert.ok(rows.length >= 1);
    await assert.rejects(() => shared.db.run(
      `UPDATE admin_audit SET result = 'tampered' WHERE id = ?`,
      [rows[0].id],
    ));
    await assert.rejects(() => shared.db.run(`DELETE FROM admin_audit WHERE id = ?`, [rows[0].id]));
    const after = await shared.db.all("SELECT result FROM admin_audit WHERE id = ?", [rows[0].id]);
    assert.equal(after[0].result, rows[0].result);
    assert.equal(shared.updateAudit, undefined);
    assert.equal(shared.deleteAudit, undefined);
  });

  it("seals labels, account names, and saved query names", async () => {
    const { env, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", {
      action: "onboard",
      vendor: "Claude",
      account_label: "BUYER-LABEL",
      webhook_url: "https://buyer.example/hook",
      capability_tags: ["editing"],
      schedule: { when: "night" },
    });
    assert.match(onboard.text, /shown once/);
    const roster = await mcp(env, KEY, "fleet", { action: "roster" });
    assert.match(roster.text, /BUYER-LABEL/);
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "plain request",
      assigned_ai: "Claude",
      external_ref: "BUYER-REF",
      required_tags: ["editing"],
    });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, connectionKey, "tasks", {
      action: "complete",
      task_no: 1,
      result_md: "ok",
      attachments: [{ filename: "BUYER-FILE.txt", content_base64: btoa("hi") }],
    });
    const saved = await mcp(env, KEY, "reports", {
      action: "save",
      name: "BUYER-REPORT",
      spec: "spec body",
      query: { q: "hidden" },
    });
    assert.match(saved.text, /BUYER-REPORT/);
    const loaded = await mcp(env, KEY, "reports", { action: "load", name: "BUYER-REPORT" });
    assert.match(loaded.text, /BUYER-REPORT/);
    const styled = await mcp(env, KEY, "reports", { action: "style", style: "BUYER-STYLE" });
    assert.match(styled.text, /Report style saved/);
    const shown = await mcp(env, KEY, "reports", { action: "style" });
    assert.match(shown.text, /BUYER-STYLE/);
    const sql = sqlOf(silos, created.license_id);
    const dump = JSON.stringify(sql.all("SELECT * FROM tasks"))
      + JSON.stringify(sql.all("SELECT * FROM connections"))
      + JSON.stringify(sql.all("SELECT * FROM saved_reports"))
      + JSON.stringify(sql.all("SELECT * FROM saved_queries"))
      + JSON.stringify(sql.all("SELECT * FROM attachments"))
      + JSON.stringify(sql.all("SELECT * FROM settings"));
    for (const secret of ["BUYER-LABEL", "buyer.example", "BUYER-REF", "editing", "BUYER-FILE", "BUYER-REPORT", "BUYER-STYLE", "night"]) {
      assert.equal(dump.includes(secret), false, secret);
    }
    assert.equal(String(sql.all("SELECT account_label FROM connections")[0].account_label).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT name FROM saved_queries")[0].name).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT filename FROM attachments")[0].filename).startsWith("enc:"), true);
    assert.equal(String(sql.all("SELECT external_ref FROM tasks")[0].external_ref).startsWith("enc:"), true);
    assert.ok(sql.all("SELECT name_hash FROM saved_reports")[0].name_hash);
  });

  it("puts legacy admin routes behind named keys, audit, and RL_ADMIN", async () => {
    const { env, shared } = await makeEnv();
    const secret = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/lookup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": "test-admin-secret" },
      body: JSON.stringify({ key: KEY }),
    }), env);
    assert.equal(secret.status, 401);
    const blocked = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/lookup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key: KEY }),
    }), Object.assign({}, env, { RL_ADMIN: { async limit() { return { success: false }; } } }));
    assert.equal(blocked.status, 429);
    const created = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/create-key", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ email: "buyer@example.com", plan: "template" }),
    }), env);
    assert.equal(created.status, 200);
    const audits = await shared.db.all("SELECT action, result FROM admin_audit WHERE action LIKE 'legacy.%'");
    assert.equal(audits.some(row => row.action === "legacy.auth" && row.result === "unauthorized"), true);
    assert.equal(audits.some(row => row.action === "legacy.create-key" && row.result === "ok"), true);
    assert.equal(JSON.stringify(audits).includes("buyer@example.com"), false);
  });

  it("rejects the QA master key on staging", async () => {
    const { env } = await makeEnv();
    const staging = Object.assign({}, env, { FLEETLY_ENV: "staging", DATA_KEY_MASTER: QA_MASTER, METRICS_PEPPER: QA_PEPPER });
    const res = await worker.fetch(new Request("https://staging.mcp.fleetlybots.com/api/v1/health"), staging);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, "qa_secret_rejected");
    const fresh = Object.assign({}, staging, {
      DATA_KEY_MASTER: "09".repeat(32),
      METRICS_PEPPER: "staging-pepper-not-the-fixture",
      AUDIT_CHAIN_KEY: "staging-audit-chain-key",
    });
    const ok = await worker.fetch(new Request("https://staging.mcp.fleetlybots.com/api/v1/health"), fresh);
    assert.equal(ok.status, 200);
    const logs = [];
    const origLog = console.log;
    console.log = (line) => { logs.push(String(line)); return origLog(line); };
    const withDigest = Object.assign({}, env, {
      FLEETLY_ENV: "production",
      DATA_KEY_MASTER: "09".repeat(32),
      METRICS_PEPPER: "production-pepper-not-the-fixture",
      AUDIT_CHAIN_KEY: "production-audit-chain-key",
      AUDIT_DIGEST_TO: "ops@fleetlybots.com",
    });
    const quiet = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), withDigest);
    assert.equal(quiet.status, 200);
    assert.equal(logs.some(line => line.includes("audit_digest_unset")), false);
    const production = Object.assign({}, env, { FLEETLY_ENV: "production", DATA_KEY_MASTER: QA_MASTER, METRICS_PEPPER: QA_PEPPER });
    const blocked = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), production);
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).error, "qa_secret_rejected");
    const pepperOnly = Object.assign({}, env, {
      FLEETLY_ENV: "production",
      DATA_KEY_MASTER: "09".repeat(32),
      METRICS_PEPPER: QA_PEPPER,
    });
    const pepperBlocked = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), pepperOnly);
    assert.equal(pepperBlocked.status, 503);
    const live = Object.assign({}, env, {
      FLEETLY_ENV: "production",
      DATA_KEY_MASTER: "09".repeat(32),
      METRICS_PEPPER: "production-pepper-not-the-fixture",
      AUDIT_CHAIN_KEY: "production-audit-chain-key",
      AUDIT_DIGEST_TO: "",
    });
    const open = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), live);
    assert.equal(open.status, 200);
    const missingAudit = Object.assign({}, live, { AUDIT_CHAIN_KEY: "" });
    const missing = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), missingAudit);
    assert.equal(missing.status, 503);
    const qaAudit = Object.assign({}, live, { AUDIT_CHAIN_KEY: "qa-audit-chain-key" });
    const qaAuditBlocked = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), qaAudit);
    assert.equal(qaAuditBlocked.status, 503);
    const garbage = Object.assign({}, env, {
      FLEETLY_ENV: "production",
      DATA_KEY_MASTER: "not-a-key",
      METRICS_PEPPER: "production-pepper-not-the-fixture",
    });
    const closed = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/health"), garbage);
    assert.equal(closed.status, 503);
    console.log = origLog;
    assert.equal(logs.filter(line => line.includes("audit_digest_unset")).length, 1);
    const toml = (await import("node:fs")).readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    assert.equal(toml.includes(MASTER), false);
    assert.match(toml, /wrangler secret put DATA_KEY_MASTER --env staging/);
    assert.match(toml, /staging\.mcp\.fleetlybots\.com/);
    assert.match(toml, /\[previews\.vars\]/);
    assert.match(toml, /FLEETLY_ENV = "preview"/);
    assert.match(toml, /\[exports\.LicenseSilo\]/);
    assert.match(toml, /storage = "sqlite"/);
    assert.equal(toml.includes("new_sqlite_classes"), false);
    assert.equal(toml.includes("durable_objects"), false);
  });

  it("shreds a license 90 days after it ends, including reports, notes, and settings", async () => {
    const { env, shared, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const { KEY_ENDED_RETENTION_DAYS } = await import("../v1/silo.js");
    assert.equal(KEY_ENDED_RETENTION_DAYS, 90);
    const created = await register(env);
    await mcp(env, KEY, "tasks", { action: "queue", request: "keep until the key ends", assigned_ai: "Claude" });
    await mcp(env, KEY, "tasks", { action: "note", task_no: 1, body: "a note" });
    await mcp(env, KEY, "reports", { action: "save", name: "Ended report", spec: "spec", query: { q: "x" } });
    await mcp(env, KEY, "reports", { action: "style", style: "narrow" });
    const recent = new Date(Date.now() - 2 * 86400000).toISOString();
    await shared.endLicense(created.license_id, "revoked", recent);
    await runSweeps(env, { stuck: false, retention: false });
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks")[0].n, 1);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM notes")[0].n, 1);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM saved_reports")[0].n, 1);
    await shared.reactivateLicense(created.license_id);
    assert.equal((await shared.db.all("SELECT ended_at, status FROM licenses WHERE id = ?", [created.license_id]))[0].ended_at, null);
    const old = new Date(Date.now() - 100 * 86400000).toISOString();
    await shared.endLicense(created.license_id, "revoked", old);
    const swept = await runSweeps(env, { stuck: false, retention: false });
    assert.ok(swept.ended >= 1);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM notes")[0].n, 0);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM saved_reports")[0].n, 0);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM saved_queries")[0].n, 0);
    assert.equal(sql.all("SELECT value FROM settings WHERE key = 'shredded'")[0].value, "1");
    assert.equal(sql.all("SELECT value FROM settings WHERE key = 'report_style'").length, 0);
    assert.equal((await shared.db.all("SELECT wrapped_data_key, shred_state FROM licenses WHERE id = ?", [created.license_id]))[0].wrapped_data_key, null);
  });

  it("revokes connection keys on dispute and carries the silo across a key rotation", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const minted = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST", headers: { authorization: "Bearer " + KEY },
    }), env)).json();
    await mcp(env, KEY, "tasks", { action: "queue", request: "survives rotation", assigned_ai: "Claude" });
    await env.LICENSES.put("stripe-payment:pi_qa_dispute", JSON.stringify({ key: KEY, product: "template" }));
    env.STRIPE_WEBHOOK_SECRET = "whsec_qa";
    const payload = JSON.stringify({
      id: "evt_qa_dispute",
      livemode: true,
      type: "charge.dispute.created",
      data: { object: { payment_intent: "pi_qa_dispute" } },
    });
    const t = Math.floor(Date.now() / 1000);
    const macKey = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode("whsec_qa"),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", macKey, new TextEncoder().encode(t + "." + payload));
    const hex = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
    const dispute = await worker.fetch(new Request("https://api.fleetlybots.com/api/stripe-webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=" + t + ",v1=" + hex, "content-type": "application/json" },
      body: payload,
    }), env);
    assert.equal(dispute.status, 200);
    assert.equal((await mcp(env, connectionKey, "tasks", { action: "list" })).status, 401);
    assert.equal((await mcp(env, minted.access_token, "help", {})).status, 401);
    assert.equal((await shared.db.all("SELECT status FROM licenses WHERE id = ?", [created.license_id]))[0].status, "disputed");
    assert.ok((await shared.db.all("SELECT ended_at FROM licenses WHERE id = ?", [created.license_id]))[0].ended_at);
    await shared.reactivateLicense(created.license_id);
    await env.LICENSES.put("license:" + KEY, JSON.stringify(licenseRecord()));
    const rotated = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/rotate-key", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key: KEY }),
    }), env);
    const body = await rotated.json();
    assert.equal(rotated.status, 200);
    assert.equal((await mcp(env, KEY, "tasks", { action: "list" })).status, 401);
    assert.equal((await mcp(env, connectionKey, "tasks", { action: "list" })).status, 401);
    const listed = await mcp(env, body.key, "tasks", { action: "list" });
    assert.equal(listed.status, 200);
    assert.match(listed.text, /survives rotation/);
    const keys = await shared.db.all("SELECT kind, status FROM api_keys WHERE license_id = ?", [created.license_id]);
    assert.equal(keys.filter(row => row.kind === "license_key" && row.status === "active").length, 1);
    assert.equal(keys.filter(row => row.kind !== "license_key" && row.status === "active").length, 0);
  });

  it("requeues from the connection schedule and falls back to 30 minutes", async () => {
    const { env, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY, "tasks", { action: "queue", request: "soon", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });
    await mcp(env, KEY, "tasks", { action: "queue", request: "late", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 2 });
    const sql = sqlOf(silos, created.license_id);
    const recent = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    sql.run(`UPDATE tasks SET started_at = ? WHERE task_no = 1`, [recent]);
    sql.run(`UPDATE tasks SET started_at = ? WHERE task_no = 2`, [old]);
    sql.run(
      `UPDATE connections SET schedule_json = ?, last_check_at = ?`,
      [JSON.stringify({ every_minutes: 60 }), recent],
    );
    await runSweeps(env, { stuck: true, retention: false });
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "working");
    sql.run(`UPDATE connections SET last_check_at = ?`, [old]);
    sql.run(`UPDATE tasks SET started_at = ? WHERE task_no = 1`, [old]);
    await runSweeps(env, { stuck: true, retention: false });
    assert.equal(sql.all("SELECT status, routing_reason FROM tasks WHERE task_no = 1")[0].routing_reason, "stuck");
  });

  it("upgrades the 8e34bd5 audit trigger before backfilling the hash chain", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { sqlFromNodeDatabase, asyncSql } = await import("../v1/sql.js");
    const { migrateShared, createShared } = await import("../v1/shared.js");
    const { QA_AUDIT_CHAIN_KEY } = await import("../v1/crypto.js");
    const raw = new DatabaseSync(":memory:");
    const db = asyncSql(sqlFromNodeDatabase(raw));
    await db.run(`CREATE TABLE admin_audit (
      id TEXT PRIMARY KEY,
      operator_name TEXT NOT NULL,
      action TEXT NOT NULL,
      target_ref TEXT,
      result TEXT NOT NULL,
      ip_hash TEXT,
      created_at TEXT NOT NULL
    )`);
    await db.run(`CREATE TRIGGER admin_audit_no_update
      BEFORE UPDATE ON admin_audit
      BEGIN
        SELECT RAISE(ABORT, 'admin_audit_append_only');
      END`);
    await db.run(`CREATE TRIGGER admin_audit_no_delete
      BEFORE DELETE ON admin_audit
      BEGIN
        SELECT RAISE(ABORT, 'admin_audit_append_only');
      END`);
    await db.run(
      `INSERT INTO admin_audit (id, operator_name, action, target_ref, result, ip_hash, created_at)
       VALUES ('old-1', 'qa', 'register', 'ref', 'ok', 'ip', '2026-12-15T00:00:00.000Z')`,
    );
    await assert.rejects(() => db.run(`UPDATE admin_audit SET result = 'x' WHERE id = 'old-1'`));
    await db.run(`ALTER TABLE admin_audit ADD COLUMN seq INTEGER`);
    await db.run(`ALTER TABLE admin_audit ADD COLUMN prev_hash TEXT`);
    await db.run(`ALTER TABLE admin_audit ADD COLUMN row_hash TEXT`);
    await db.run(
      `INSERT INTO admin_audit (id, operator_name, action, target_ref, result, ip_hash, created_at, seq, prev_hash, row_hash)
       VALUES ('kept-2', 'qa', 'later', 'ref', 'ok', 'ip', '2026-12-15T02:00:00.000Z', 2, 'pending', 'abc')`,
    );
    await db.run(
      `INSERT INTO admin_audit (id, operator_name, action, target_ref, result, ip_hash, created_at)
       VALUES ('early-null', 'qa', 'early', 'ref', 'ok', 'ip', '2026-12-14T00:00:00.000Z')`,
    );
    await migrateShared(db, QA_AUDIT_CHAIN_KEY);
    const upgraded = (await db.all(`SELECT seq, prev_hash, row_hash, result FROM admin_audit WHERE id = 'old-1'`))[0];
    assert.equal(upgraded.result, "ok");
    assert.equal(typeof upgraded.row_hash, "string");
    assert.equal(upgraded.row_hash.length, 64);
    const order = await db.all(`SELECT id, seq FROM admin_audit ORDER BY seq`);
    assert.deepEqual(order.map(row => row.id), ["kept-2", "early-null", "old-1"]);
    assert.deepEqual(order.map(row => row.seq), [2, 3, 4]);
    const trigger = (await db.all(`SELECT sql FROM sqlite_master WHERE name = 'admin_audit_no_update'`))[0].sql;
    assert.match(trigger, /audit_seal/);
    assert.equal((await db.all(`SELECT sealed FROM audit_seal WHERE id = 1`))[0].sealed, 1);
    await assert.rejects(() => db.run(`UPDATE admin_audit SET result = 'tampered' WHERE id = 'old-1'`));
    await assert.rejects(() => db.run(`UPDATE admin_audit SET row_hash = NULL WHERE id = 'early-null'`));
    await migrateShared(db, QA_AUDIT_CHAIN_KEY);
    const again = (await db.all(`SELECT row_hash, result FROM admin_audit WHERE id = 'old-1'`))[0];
    assert.equal(again.row_hash, upgraded.row_hash);
    assert.equal(again.result, "ok");
    const shared = createShared(db, { auditKey: QA_AUDIT_CHAIN_KEY });
    const report = await shared.verifyAudit();
    assert.equal(report.ok, true);
    assert.equal(report.checked, 3);
  });

  it("chains admin audit rows and rejects a replace", async () => {
    const { env, shared } = await makeEnv();
    await register(env);
    const verified = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/audit/verify", {
      method: "POST",
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    const report = await verified.json();
    assert.equal(verified.status, 200);
    assert.equal(report.ok, true);
    assert.ok(report.checked >= 1);
    const row = (await shared.db.all("SELECT id, result FROM admin_audit ORDER BY seq LIMIT 1"))[0];
    await assert.rejects(() => shared.db.run(
      `INSERT OR REPLACE INTO admin_audit (id, operator_name, action, target_ref, result, ip_hash, created_at, seq, prev_hash, row_hash)
       VALUES (?, 'qa', 'register', '', 'tampered', '', '2026-12-15T00:00:00.000Z', 1, 'genesis', 'nope')`,
      [row.id],
    ));
    await shared.db.run(`DROP TRIGGER admin_audit_no_update`);
    await shared.db.run(`UPDATE admin_audit SET result = 'tampered' WHERE id = ?`, [row.id]);
    const broken = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/audit/verify", {
      method: "POST",
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    assert.equal(broken.status, 409);
    assert.equal((await broken.json()).ok, false);
  });

  it("keys request and name hashes with the license data key and clears them", async () => {
    const { contentHashHex, deriveHashKey, sha256Hex, unwrapLicenseKeys } = await import("../v1/crypto.js");
    const { migrateContentHashes } = await import("../v1/silo.js");
    const { migrateDo } = await import("../v1/schema.js");
    const { DatabaseSync } = await import("node:sqlite");
    const { sqlFromNodeDatabase } = await import("../v1/sql.js");
    const { env, shared, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    await mcp(env, KEY, "tasks", { action: "queue", request: "HASH-REQUEST", assigned_ai: "Claude" });
    await mcp(env, KEY, "reports", { action: "save", name: "Hash Name", spec: "body" });
    const sql = sqlOf(silos, created.license_id);
    const requestHash = sql.all("SELECT request_hash FROM tasks")[0].request_hash;
    const nameHash = sql.all("SELECT name_hash FROM saved_reports")[0].name_hash;
    const unsaltedRequest = await sha256Hex("hash-request");
    const unsaltedName = await sha256Hex("hash name");
    assert.notEqual(requestHash, unsaltedRequest);
    assert.notEqual(nameHash, unsaltedName);
    const wrapped = (await shared.db.all("SELECT wrapped_data_key FROM licenses WHERE id = ?", [created.license_id]))[0].wrapped_data_key;
    const keys = await unwrapLicenseKeys(wrapped, MASTER);
    assert.equal(requestHash, await contentHashHex(keys.hashKey, "hash-request"));
    assert.equal(nameHash, await contentHashHex(keys.hashKey, "hash name"));
    assert.equal(keys.dataKey.extractable, false);
    assert.equal(keys.hashKey.extractable, false);

    const db = new DatabaseSync(":memory:");
    const legacy = sqlFromNodeDatabase(db);
    migrateDo(legacy, "lic-legacy");
    const old = await sha256Hex("old request");
    legacy.run(
      `INSERT INTO tasks (id, task_no, request, request_hash, status, created_at) VALUES ('t-old', 1, 'Old request', ?, 'inbox', '2026-12-15T00:00:00.000Z')`,
      [old],
    );
    legacy.run(
      `INSERT INTO saved_reports (id, name, name_hash, spec_md) VALUES ('r-old', 'Weekly', ?, 'spec')`,
      [await sha256Hex("weekly")],
    );
    const raw = new Uint8Array(32).fill(9);
    const hashKey = await deriveHashKey(raw);
    const ctx = {
      sql: legacy,
      hashKey,
      dataKey: keys.dataKey,
      license: { id: "lic-legacy", dek_version: 1 },
      shredded: false,
    };
    const first = await migrateContentHashes(ctx);
    assert.equal(first.tasks, 1);
    assert.equal(first.reports, 1);
    const rewritten = legacy.all("SELECT request_hash FROM tasks WHERE id = 't-old'")[0].request_hash;
    assert.equal(rewritten, await contentHashHex(hashKey, "old request"));
    assert.notEqual(rewritten, old);
    assert.equal(legacy.all("SELECT name_hash FROM saved_reports")[0].name_hash, await contentHashHex(hashKey, "weekly"));
    assert.equal(legacy.all("SELECT scheme FROM content_hash_meta")[0].scheme, "fleetly-hash-v1");
    const second = await migrateContentHashes(ctx);
    assert.equal(second.skipped, true);
    assert.equal(legacy.all("SELECT request_hash FROM tasks WHERE id = 't-old'")[0].request_hash, rewritten);
  });

  it("requires a named admin key for ticket notify and hides the buyer email", async () => {
    const { env, shared } = await makeEnv();
    const buyer = "buyer-notify@example.com";
    const calls = [];
    env.NOTION_TOKEN = "ntn_test";
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
      if (String(url).includes("notion.com")) {
        return new Response(JSON.stringify({
          results: [{
            id: "page-1",
            properties: {
              Ticket: { title: [{ plain_text: "T-100" }] },
              Buyer: { rich_text: [{ plain_text: "Buyer (" + buyer + ")" }] },
              Resolution: { rich_text: [{ plain_text: "Fixed." }] },
            },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
    };
    const open = await worker.fetch(new Request("https://api.fleetlybots.com/api/tickets/notify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket: "T-100" }),
    }), env);
    assert.equal(open.status, 401);
    const secret = await worker.fetch(new Request("https://api.fleetlybots.com/api/tickets/notify", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": "test-admin-secret" },
      body: JSON.stringify({ ticket: "T-100" }),
    }), env);
    assert.equal(secret.status, 401);
    const limited = await worker.fetch(new Request("https://api.fleetlybots.com/api/tickets/notify", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ ticket: "T-100" }),
    }), Object.assign({}, env, { RL_ADMIN: { async limit() { return { success: false }; } } }));
    assert.equal(limited.status, 429);
    const sent = await worker.fetch(new Request("https://api.fleetlybots.com/api/tickets/notify", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ ticket: "T-100" }),
    }), env);
    const body = await sent.json();
    assert.equal(sent.status, 200);
    assert.equal(body.ok, true);
    assert.equal(JSON.stringify(body).includes(buyer), false);
    assert.equal(Object.prototype.hasOwnProperty.call(body, "notified"), false);
    const resend = calls.find(call => call.url.includes("api.resend.com"));
    assert.deepEqual(resend.body.to, [buyer]);
    const audits = await shared.db.all("SELECT action, result FROM admin_audit WHERE action = 'legacy.ticket-notify'");
    assert.equal(audits.some(row => row.result === "ok"), true);
    assert.equal(JSON.stringify(audits).includes(buyer), false);
  });

  it("keeps a rotated key dead after a subscription update", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    const record = Object.assign(licenseRecord(), {
      stripe_customer: "cus_rotate",
      stripe_subscription: "sub_rotate",
      plan: "template",
      status: "active",
    });
    await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
    await env.LICENSES.put("license-customer:cus_rotate", KEY);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const rotated = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/rotate-key", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key: KEY }),
    }), env);
    const body = await rotated.json();
    assert.equal(rotated.status, 200);
    env.STRIPE_WEBHOOK_SECRET = "whsec_qa";
    const payload = JSON.stringify({
      id: "evt_sub_after_rotate",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_rotate", customer: "cus_rotate", status: "active" } },
    });
    const t = Math.floor(Date.now() / 1000);
    const macKey = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode("whsec_qa"),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", macKey, new TextEncoder().encode(t + "." + payload));
    const hex = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
    const updated = await worker.fetch(new Request("https://api.fleetlybots.com/api/stripe-webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=" + t + ",v1=" + hex, "content-type": "application/json" },
      body: payload,
    }), env);
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).membership_restored, true);
    assert.equal((await mcp(env, KEY, "tasks", { action: "list" })).status, 401);
    assert.equal((await mcp(env, connectionKey, "tasks", { action: "list" })).status, 401);
    assert.equal((await mcp(env, body.key, "tasks", { action: "list" })).status, 200);
    const keys = await shared.db.all(
      `SELECT kind, status FROM api_keys WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(keys.filter(row => row.kind === "license_key" && row.status === "active").length, 1);
    assert.equal(keys.filter(row => row.kind === "license_key" && row.status === "retired").length, 1);
    assert.equal(keys.filter(row => row.kind === "connection" && row.status === "active").length, 0);
    await shared.db.run(
      `UPDATE api_keys SET status = 'active' WHERE license_id = ? AND kind = 'license_key' AND status = 'retired'`,
      [created.license_id],
    );
    assert.equal((await mcp(env, KEY, "tasks", { action: "list" })).status, 401);
    const retiredAgain = await shared.db.all(
      `SELECT status FROM api_keys WHERE license_id = ? AND kind = 'license_key' AND status = 'retired'`,
      [created.license_id],
    );
    assert.equal(retiredAgain.length, 1);
  });

  it("does not requeue a task that was completed or claimed again", async () => {
    const { env, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const { requeueStuckTask } = await import("../v1/silo.js");
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY, "tasks", { action: "queue", request: "finish first", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });
    const sql = sqlOf(silos, created.license_id);
    const claimed = sql.all("SELECT * FROM tasks WHERE task_no = 1")[0];
    assert.equal(claimed.status, "working");
    assert.ok(claimed.claimed_at);
    await mcp(env, connectionKey, "tasks", { action: "complete", task_no: 1, result_md: "done" });
    assert.equal(requeueStuckTask(sql, claimed), 0);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    await mcp(env, KEY, "tasks", { action: "queue", request: "claim again", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 2 });
    const firstClaim = sql.all("SELECT * FROM tasks WHERE task_no = 2")[0];
    const later = new Date(Date.now() + 60000).toISOString();
    sql.run(
      `UPDATE tasks SET claimed_by_connection = ?, claimed_at = ? WHERE id = ?`,
      ["other-connection", later, firstClaim.id],
    );
    assert.equal(requeueStuckTask(sql, firstClaim), 0);
    const kept = sql.all("SELECT status, claimed_by_connection, claimed_at FROM tasks WHERE task_no = 2")[0];
    assert.equal(kept.status, "working");
    assert.equal(kept.claimed_by_connection, "other-connection");
    assert.equal(kept.claimed_at, later);
  });

  it("seals the audit chain with an HMAC and retries a seq clash", async () => {
    const { env, shared } = await makeEnv();
    const { sha256Hex } = await import("../v1/crypto.js");
    const { anchorAuditChain } = await import("../v1/server.js");
    await register(env);
    const row = (await shared.db.all(`SELECT seq, prev_hash, row_hash, operator_name, action, target_ref, result, ip_hash, created_at FROM admin_audit ORDER BY seq LIMIT 1`))[0];
    const plain = [row.prev_hash, row.operator_name, row.action, row.target_ref || "", row.result, row.ip_hash || "", row.created_at].join("\n");
    assert.notEqual(row.row_hash, await sha256Hex(plain));
    const index = await shared.db.all(`SELECT name FROM sqlite_master WHERE name = 'idx_admin_audit_seq'`);
    assert.equal(index.length, 1);
    await assert.rejects(() => shared.db.run(
      `INSERT INTO admin_audit (id, operator_name, action, target_ref, result, ip_hash, created_at, seq, prev_hash, row_hash)
       VALUES ('dup-seq', 'qa', 'x', '', 'ok', '', '2026-12-15T00:00:00.000Z', ?, 'genesis', 'abc')`,
      [row.seq],
    ));
    let clashes = 0;
    const orig = shared.db.run.bind(shared.db);
    shared.db.run = async (sql, params) => {
      if (clashes === 0 && String(sql).includes("INSERT INTO admin_audit")) {
        clashes += 1;
        throw new Error("UNIQUE constraint failed: admin_audit.seq");
      }
      return orig(sql, params);
    };
    await shared.audit({
      id: "retry-row",
      operator_name: "qa",
      action: "retry",
      target_ref: "",
      result: "ok",
      ip_hash: "",
      created_at: "2026-12-15T03:00:00.000Z",
    });
    shared.db.run = orig;
    assert.equal(clashes, 1);
    const report = await shared.verifyAudit();
    assert.equal(report.ok, true);
    const calls = [];
    env.RESEND_API_KEY = "re_test";
    env.AUDIT_DIGEST_TO = "ops@fleetlybots.com";
    env.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    };
    const anchored = await anchorAuditChain(env);
    assert.equal(anchored.ok, true);
    assert.equal(anchored.digest.sent, true);
    assert.match(calls[0].text, new RegExp("seq: " + anchored.seq));
    assert.equal(calls[0].text.includes(anchored.row_hash), true);
    const stored = await env.LICENSES.get("audit-chain-head", "json");
    assert.equal(stored.seq, anchored.seq);
    assert.equal(stored.row_hash, anchored.row_hash);
    await shared.db.run(`DROP TRIGGER admin_audit_no_update`);
    await shared.db.run(`UPDATE admin_audit SET result = 'tampered' WHERE seq = ?`, [row.seq]);
    const broken = await anchorAuditChain(env);
    assert.equal(broken.ok, false);
    assert.match(calls[1].subject, /broken/);
    const toml = (await import("node:fs")).readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    assert.match(toml, /0 \* \* \* \*/);
    assert.match(toml, /AUDIT_CHAIN_KEY/);
  });

  it("skips a current shared migration and backfills a missing ended_at", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { sqlFromNodeDatabase, asyncSql } = await import("../v1/sql.js");
    const { migrateShared, SHARED_VERSION } = await import("../v1/shared.js");
    const { QA_AUDIT_CHAIN_KEY } = await import("../v1/crypto.js");
    const db = asyncSql(sqlFromNodeDatabase(new DatabaseSync(":memory:")));
    await migrateShared(db, QA_AUDIT_CHAIN_KEY);
    let runs = 0;
    const orig = db.run.bind(db);
    db.run = async (sql, params) => {
      runs += 1;
      return orig(sql, params);
    };
    assert.equal(await migrateShared(db, QA_AUDIT_CHAIN_KEY), SHARED_VERSION);
    assert.equal(runs, 0);
    db.run = orig;
    await db.run(`UPDATE shared_schema SET version = 1`);
    await db.run(
      `INSERT INTO licenses (
        id, plan_tier, channel, addons_json, notify_prefs_json, status, internal, created_at, ended_at
      ) VALUES ('old-revoked', 'template', 'stable', '{}', '{}', 'revoked', 0, '2026-01-01T00:00:00.000Z', NULL)`,
    );
    await migrateShared(db, QA_AUDIT_CHAIN_KEY);
    const stamped = (await db.all(`SELECT ended_at, status FROM licenses WHERE id = 'old-revoked'`))[0];
    assert.equal(stamped.status, "revoked");
    assert.equal(typeof stamped.ended_at, "string");
    assert.ok(stamped.ended_at.length > 0);
    await migrateShared(db, QA_AUDIT_CHAIN_KEY);
    const again = (await db.all(`SELECT ended_at FROM licenses WHERE id = 'old-revoked'`))[0];
    assert.equal(again.ended_at, stamped.ended_at);
  });

  it("returns 503 when revoke, rotate, or lookup cannot read KV", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    env.LICENSES.get = async () => { throw new Error("kv down"); };
    for (const path of ["lookup", "revoke", "rotate-key"]) {
      const res = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/" + path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
        body: JSON.stringify({ key: KEY, reason: "kv" }),
      }), env);
      const body = await res.json();
      assert.equal(res.status, 503, path);
      assert.equal(body.error, "unavailable");
      assert.equal(body.retry, true);
    }
    const keys = await shared.db.all(
      `SELECT status FROM api_keys WHERE license_id = ? AND kind = 'license_key'`,
      [created.license_id],
    );
    assert.equal(keys.length, 1);
    assert.equal(keys[0].status, "active");
    const license = (await shared.db.all(`SELECT status FROM licenses WHERE id = ?`, [created.license_id]))[0];
    assert.equal(license.status, "active");
  });

  it("does not requeue on a past absolute next_check_at", async () => {
    const { env, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, KEY, "tasks", { action: "queue", request: "stale clock", assigned_ai: "Claude" });
    await mcp(env, connectionKey, "tasks", { action: "claim", task_no: 1 });
    const sql = sqlOf(silos, created.license_id);
    const past = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    sql.run(`UPDATE tasks SET started_at = ? WHERE task_no = 1`, [new Date().toISOString()]);
    sql.run(
      `UPDATE connections SET schedule_json = ?`,
      [JSON.stringify({ next_check_at: past })],
    );
    await runSweeps(env, { stuck: true, retention: false });
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "working");
    sql.run(
      `UPDATE connections SET schedule_json = ?`,
      [JSON.stringify({ next_check_at: past, every_minutes: 60 })],
    );
    await runSweeps(env, { stuck: true, retention: false });
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "working");
  });

  it("keeps every parallel audit row and rejects a seal change", async () => {
    const { env, shared } = await makeEnv();
    await register(env);
    const before = Number((await shared.db.all(`SELECT COUNT(*) AS n FROM admin_audit`))[0].n);
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/audit/verify", {
        method: "POST",
        headers: { "x-admin-key": ADMIN_KEY },
      }), env),
    ));
    for (const res of results) assert.equal(res.status, 200);
    const after = Number((await shared.db.all(`SELECT COUNT(*) AS n FROM admin_audit`))[0].n);
    assert.equal(after - before, 12);
    const chain = await shared.verifyAudit();
    assert.equal(chain.ok, true);
    assert.equal(chain.checked, after);
    await assert.rejects(() => shared.db.run(`UPDATE audit_seal SET sealed = 0 WHERE id = 1`));
    await assert.rejects(() => shared.db.run(`DELETE FROM audit_seal`));
    await shared.db.run(`DROP TRIGGER audit_seal_no_delete`);
    await shared.db.run(`DELETE FROM audit_seal`);
    const missing = await shared.verifyAudit();
    assert.equal(missing.ok, false);
    assert.equal(missing.broken_at, "audit_seal_missing");
  });

  it("sends the deactivate response after the D1 and KV deny, then writes the audit", async () => {
    const { env, shared } = await makeEnv();
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const tokens = [];
    for (let n = 0; n < 3; n++) {
      const minted = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
        method: "POST",
        headers: { authorization: "Bearer " + connectionKey },
      }), env)).json();
      tokens.push(minted.access_token);
    }
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const orig = shared.audit.bind(shared);
    shared.audit = (row) => gate.then(() => orig(row));
    const pending = [];
    const before = Number((await shared.db.all(
      `SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'fleet.deactivate'`,
    ))[0].n);
    const started = performance.now();
    const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + KEY,
        "x-admin-key": ADMIN_KEY,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "fleet", arguments: { action: "deactivate", vendor: "Claude" } },
      }),
    }), env, { waitUntil(promise) { pending.push(promise); } });
    const elapsed = Math.round(performance.now() - started);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.match(body.result.content[0].text, /Deactivated Claude/);
    assert.match(res.headers.get("x-fleetly-timing") || "", /d1_batch=/);
    assert.equal((res.headers.get("x-fleetly-timing") || "").includes("kv_deny"), false);
    const keys = await shared.db.all(
      `SELECT key_hash, kind, status FROM api_keys WHERE license_id = ? AND kind != 'license_key'`,
      [created.license_id],
    );
    assert.equal(keys.length, 4);
    assert.equal(keys.every(row => row.status === "retired"), true);
    assert.equal((await mcp(env, connectionKey, "tasks", { action: "list" })).status, 401);
    for (const token of tokens) {
      assert.equal((await mcp(env, token, "help", {})).status, 401);
    }
    const mid = Number((await shared.db.all(
      `SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'fleet.deactivate'`,
    ))[0].n);
    assert.equal(mid, before);
    assert.ok(elapsed < 1000);
    release();
    await Promise.all(pending);
    const after = Number((await shared.db.all(
      `SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'fleet.deactivate' AND result = 'ok'`,
    ))[0].n);
    assert.equal(after, before + 1);
    const quiet = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "fleet", arguments: { action: "deactivate", vendor: "Nobody" } },
      }),
    }), env);
    assert.equal(quiet.headers.get("x-fleetly-timing"), null);
  });

  it("still writes the audit, metric, and DO update when KV put throws", async () => {
    const { env, shared, silos } = await makeEnv();
    const { sqlOf } = await import("../v1/harness.js");
    const created = await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    assert.match(onboard.text, /FC-/);
    env.LICENSES.put = async () => { throw new Error("kv down"); };
    const pending = [];
    const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "fleet", arguments: { action: "deactivate", vendor: "Claude" } },
      }),
    }), env, { waitUntil(promise) { pending.push(promise); } });
    assert.equal(res.status, 200);
    await Promise.all(pending);
    const audits = await shared.db.all(
      `SELECT result FROM admin_audit WHERE action = 'fleet.deactivate'`,
    );
    assert.equal(audits.some(row => row.result === "ok"), true);
    const metrics = await shared.db.all(
      `SELECT stage, status FROM metrics_events WHERE stage = 'deactivate'`,
    );
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].status, "inactive");
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all(`SELECT status FROM connections WHERE lower(vendor) = 'claude'`)[0].status, "inactive");
    const logs = [];
    const origLog = console.log;
    console.log = (line) => { logs.push(String(line)); return origLog(line); };
    const origMetric = shared.insertMetric.bind(shared);
    shared.insertMetric = async () => { throw new Error("metric down"); };
    try {
      await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Muse" });
      const again = [];
      await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 2, method: "tools/call",
          params: { name: "fleet", arguments: { action: "deactivate", vendor: "Muse" } },
        }),
      }), env, { waitUntil(promise) { again.push(promise); } });
      await Promise.all(again);
    } finally {
      shared.insertMetric = origMetric;
      console.log = origLog;
    }
    assert.equal(logs.some(line => line.includes("revoke_deferred_failed") && line.includes("metric")), true);
    const museAudits = await shared.db.all(
      `SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'fleet.deactivate' AND result = 'ok'`,
    );
    assert.ok(Number(museAudits[0].n) >= 2);
    assert.equal(sql.all(`SELECT status FROM connections WHERE lower(vendor) = 'muse'`)[0].status, "inactive");
  });

  it("bumps revoke_epoch on revoke, refund, shred, oauth revoke, and deactivate", async () => {
    const { env, shared } = await makeEnv();
    const { markLicenseInactive } = await import("../v1/server.js");
    const created = await register(env);
    const epochOf = async () => Number((await shared.db.all(
      `SELECT revoke_epoch FROM licenses WHERE id = ?`,
      [created.license_id],
    ))[0].revoke_epoch);
    assert.equal(await epochOf(), 0);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const minted = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + connectionKey },
    }), env)).json();
    const oauth = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
      body: JSON.stringify({ token: minted.access_token }),
    }), env);
    assert.equal(oauth.status, 200);
    assert.equal(await epochOf(), 1);
    const deactivated = await mcp(env, KEY, "fleet", { action: "deactivate", vendor: "Claude" });
    assert.match(deactivated.text, /Deactivated Claude/);
    assert.equal(await epochOf(), 2);
    await markLicenseInactive(env, KEY, "refunded");
    assert.equal(await epochOf(), 3);
    const admin = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/revoke", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ key: KEY, reason: "epoch" }),
    }), env);
    assert.equal(admin.status, 200);
    assert.match(admin.headers.get("x-fleetly-timing") || "", /d1=/);
    assert.equal(await epochOf(), 4);
    const shred = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/shred", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
      body: JSON.stringify({ license_id: created.license_id }),
    }), env);
    assert.equal(shred.status, 200);
    assert.equal(await epochOf(), 5);
    const { readFileSync } = await import("node:fs");
    const preview = readFileSync(new URL("../scripts/preview-ended-at-backfill.sql", import.meta.url), "utf8");
    assert.equal(/\bUPDATE\b/i.test(preview), false);
    assert.match(preview, /ended_at IS NULL/);
    await shared.db.run(
      `INSERT INTO licenses (
        id, plan_tier, channel, addons_json, notify_prefs_json, status, internal, created_at, ended_at
      ) VALUES ('preview-me', 'template', 'stable', '{}', '{}', 'revoked', 0, '2026-01-01T00:00:00.000Z', NULL)`,
    );
    const listed = await shared.db.all(preview.split("\n").filter(line => !line.trim().startsWith("--")).join("\n"));
    assert.equal(listed.some(row => row.id === "preview-me"), true);
    assert.equal((await shared.db.all(`SELECT ended_at FROM licenses WHERE id = 'preview-me'`))[0].ended_at, null);
    assert.equal(listed.some(row => row.id === created.license_id), false);
  });
});
