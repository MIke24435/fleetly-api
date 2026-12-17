import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { sha256Hex } from "../v1/crypto.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { markLicenseActive, markLicenseInactive, rotateStoredLicense } from "../v1/server.js";

const LIVE = "FL-LAZY1-LIVE";
const LIVE_B = "FL-LAZY2-LIVE";
const ROTATED = "FL-LAZY1-NEXT";
const OWNER = "FL-OWNR1-AAAA";
const OTHER = "FL-OWNR2-BBBB";

function licenseRecord(overrides) {
  return Object.assign({
    email: "buyer@example.com",
    name: "Buyer",
    status: "active",
    plan: "membership",
    updates_until: "2027-04-08",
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

async function toolsList(env, key) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + key,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env);
  let body = {};
  try { body = await res.json(); } catch (e) { body = {}; }
  return { status: res.status, body };
}

function countGets(env) {
  let n = 0;
  const orig = env.LICENSES.get.bind(env.LICENSES);
  env.LICENSES.get = async (key, type) => {
    n += 1;
    return orig(key, type);
  };
  return () => n;
}

async function licenseRows(shared) {
  return shared.db.all("SELECT * FROM licenses");
}

async function keyRows(shared) {
  return shared.db.all("SELECT * FROM api_keys");
}

describe("lazy license registration", { concurrency: false }, () => {
  it("registers an active live key on the first authenticated request", async () => {
    const { env, shared } = await makeEnv();
    await env.LICENSES.put("license:" + LIVE, JSON.stringify(licenseRecord()));
    const reads = countGets(env);
    const listed = await toolsList(env, LIVE);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.result.tools.length);
    assert.equal(reads(), 1);

    const keys = await keyRows(shared);
    const licenses = await licenseRows(shared);
    assert.equal(keys.length, 1);
    assert.equal(keys[0].kind, "license_key");
    assert.equal(keys[0].connection_id, null);
    assert.equal(keys[0].status, "active");
    assert.equal(keys[0].key_hash, await sha256Hex(LIVE));
    assert.equal(licenses.length, 1);
    assert.equal(licenses[0].plan_tier, "membership");
    assert.equal(licenses[0].updates_until, "2027-04-08");
    assert.equal(licenses[0].channel, "stable");
    assert.equal(licenses[0].status, "active");
    assert.equal(licenses[0].current_key_hash, keys[0].key_hash);
    assert.equal(licenses[0].addons_json, "{}");
    assert.equal(licenses[0].notify_prefs_json, "{}");
    assert.ok(licenses[0].wrapped_data_key);
    const stored = JSON.stringify(licenses) + JSON.stringify(keys);
    assert.equal(stored.includes(LIVE), false);
    assert.equal(stored.includes("buyer@example.com"), false);

    const again = await toolsList(env, LIVE);
    assert.equal(again.status, 200);
    assert.equal((await licenseRows(shared)).length, 1);
    assert.equal((await keyRows(shared)).length, 1);
    assert.equal(reads(), 2);

    const opened = await mcp(env, LIVE, "tasks", { action: "list" });
    assert.equal(opened.status, 200);
    assert.equal(opened.isError, false);
    assert.match(opened.text, /0 tasks/);

    const audits = await shared.db.all(
      "SELECT operator_name, action, target_ref, result FROM admin_audit WHERE action = 'register'",
    );
    assert.equal(audits.length, 1);
    assert.equal(audits[0].operator_name, "first-use");
    assert.equal(audits[0].result, "ok");
    assert.equal(audits[0].target_ref.includes(LIVE), false);
    assert.equal(audits[0].target_ref.includes("buyer@example.com"), false);
    assert.notEqual(audits[0].target_ref, licenses[0].id);
  });

  it("rejects test-mode, revoked, and inactive keys without writing D1", async () => {
    const { env, shared } = await makeEnv();
    await env.LICENSES.put("test:license:" + LIVE, JSON.stringify(licenseRecord({ test: true })));
    await env.LICENSES.put("license:" + LIVE_B, JSON.stringify(licenseRecord({ status: "revoked" })));
    await env.LICENSES.put("license:FL-INACT-IVE1", JSON.stringify(licenseRecord({ status: "inactive" })));
    await env.LICENSES.put("license:FL-DEACT-IVE1", JSON.stringify(licenseRecord({ status: "deactivated" })));
    const missing = await toolsList(env, "FL-NOSUCH-KEY1");
    const seen = [];
    for (const key of [LIVE, LIVE_B, "FL-INACT-IVE1", "FL-DEACT-IVE1", "FL-NOSUCH-KEY1"]) {
      const res = key === "FL-NOSUCH-KEY1" ? missing : await toolsList(env, key);
      assert.equal(res.status, 401, key);
      assert.equal(res.body.error, "unauthorized");
      assert.match(res.body.message, /Authorization: Bearer/);
      assert.match(res.body.message, /X-Fleetly-Key/);
      assert.match(res.body.message, /OAuth/);
      assert.match(res.body.message, /revoked or inactive/);
      assert.equal(res.body.message.includes(key), false);
      seen.push(res.body.message);
    }
    assert.equal(new Set(seen).size, 1);
    assert.equal((await licenseRows(shared)).length, 0);
    assert.equal((await keyRows(shared)).length, 0);
    const audits = await shared.db.all("SELECT action FROM admin_audit WHERE action = 'register'");
    assert.equal(audits.length, 0);
  });

  it("does not provision a connection key or an OAuth token from KV", async () => {
    const { env, shared } = await makeEnv();
    const connectionKey = "FC-AAAAA-BBBBB";
    await env.LICENSES.put("license:" + connectionKey, JSON.stringify(licenseRecord()));
    const reads = countGets(env);
    const connection = await toolsList(env, connectionKey);
    assert.equal(connection.status, 401);
    assert.equal(reads(), 0);
    const oauth = await toolsList(env, "oauth-token-not-a-license");
    assert.equal(oauth.status, 401);
    assert.equal((await licenseRows(shared)).length, 0);
    assert.equal((await keyRows(shared)).length, 0);
  });

  it("skips the KV read when the bearer rate limit already refused the request", async () => {
    const { env, shared } = await makeEnv();
    await env.LICENSES.put("license:" + LIVE, JSON.stringify(licenseRecord()));
    env.RL_BEARER = { async limit() { return { success: false }; } };
    const reads = countGets(env);
    const res = await toolsList(env, LIVE);
    assert.equal(res.status, 429);
    assert.equal(reads(), 0);
    assert.equal((await licenseRows(shared)).length, 0);
  });

  it("returns retryable unavailable when KV cannot be read, and does not insert", async () => {
    const { env, shared } = await makeEnv();
    await env.LICENSES.put("license:" + LIVE, JSON.stringify(licenseRecord()));
    env.LICENSES.get = async () => { throw new Error("kv down"); };
    const res = await toolsList(env, LIVE);
    assert.equal(res.status, 503);
    assert.equal(res.body.retry, true);
    assert.equal((await licenseRows(shared)).length, 0);
  });

  it("re-reads the winning row when two first requests insert the same key", async () => {
    const { env, shared } = await makeEnv();
    await env.LICENSES.put("license:" + LIVE, JSON.stringify(licenseRecord()));
    const orig = shared.insertLicense.bind(shared);
    let entered = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    shared.insertLicense = async (row) => {
      entered += 1;
      if (entered === 1) {
        await Promise.race([
          gate,
          new Promise((_, reject) => setTimeout(() => reject(new Error("race gate timed out")), 3000)),
        ]);
      } else {
        release();
      }
      return orig(row);
    };
    try {
      const both = await Promise.all([toolsList(env, LIVE), toolsList(env, LIVE)]);
      assert.equal(both[0].status, 200);
      assert.equal(both[1].status, 200);
    } finally {
      shared.insertLicense = orig;
    }
    assert.equal(entered, 2);
    const licenses = await licenseRows(shared);
    const keys = await keyRows(shared);
    assert.equal(licenses.length, 1);
    assert.equal(keys.length, 1);
    assert.equal(keys[0].license_id, licenses[0].id);
    assert.equal(keys[0].kind, "license_key");
    assert.equal(keys[0].connection_id, null);
    const audits = await shared.db.all("SELECT action, result FROM admin_audit WHERE action = 'register'");
    assert.equal(audits.length, 1);
    assert.equal(audits[0].result, "ok");
    assert.equal(JSON.stringify(audits).includes(LIVE), false);
  });

  it("lets lifecycle hooks revoke, restore, and rotate a lazily registered license", async () => {
    const { env, shared } = await makeEnv();
    await env.LICENSES.put("license:" + LIVE, JSON.stringify(licenseRecord()));
    assert.equal((await toolsList(env, LIVE)).status, 200);
    const before = (await licenseRows(shared))[0];

    assert.equal(await markLicenseInactive(env, LIVE, "revoked"), true);
    const revoked = (await licenseRows(shared))[0];
    assert.equal(revoked.id, before.id);
    assert.equal(revoked.status, "revoked");
    assert.ok(revoked.ended_at);
    const inactiveKey = (await keyRows(shared))[0];
    assert.equal(inactiveKey.status, "inactive");
    assert.equal((await toolsList(env, LIVE)).status, 401);
    assert.equal((await licenseRows(shared)).length, 1);

    assert.equal(await markLicenseActive(env, LIVE), true);
    const restored = (await licenseRows(shared))[0];
    assert.equal(restored.status, "active");
    assert.equal(restored.ended_at, null);
    assert.equal((await keyRows(shared))[0].status, "active");
    assert.equal((await toolsList(env, LIVE)).status, 200);

    assert.equal(await rotateStoredLicense(env, LIVE, ROTATED), true);
    const rotated = (await licenseRows(shared))[0];
    const oldHash = await sha256Hex(LIVE);
    const newHash = await sha256Hex(ROTATED);
    assert.equal(rotated.id, before.id);
    assert.equal(rotated.current_key_hash, newHash);
    const keys = await keyRows(shared);
    assert.equal(keys.find(row => row.key_hash === oldHash).status, "retired");
    assert.equal(keys.find(row => row.key_hash === newHash).status, "active");
    assert.equal(keys.find(row => row.key_hash === newHash).kind, "license_key");
    // KV still says the old key is active. The retired D1 row must win.
    assert.equal((await toolsList(env, LIVE)).status, 401);
    assert.equal((await toolsList(env, ROTATED)).status, 200);
    assert.equal((await licenseRows(shared)).length, 1);
  });
});

describe("mcp unauthorized responses", { concurrency: false }, () => {
  it("uses one body, and headers differ only by whether a credential was presented", async () => {
    const { env, shared } = await makeEnv();
    await env.LICENSES.put("license:" + LIVE_B, JSON.stringify(licenseRecord({ status: "revoked" })));
    await env.LICENSES.put("license:FL-INACT-IVE1", JSON.stringify(licenseRecord({ status: "inactive" })));
    await env.LICENSES.put("test:license:" + LIVE, JSON.stringify(licenseRecord({ test: true })));
    await register(env, OWNER, { plan: "template" });
    const minted = await (await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + OWNER },
    }), env)).json();
    await shared.db.run(
      `UPDATE api_keys SET expires_at = ? WHERE key_hash = ?`,
      ["2000-01-01T00:00:00.000Z", await sha256Hex(minted.access_token)],
    );

    async function post(url, headers) {
      const res = await worker.fetch(new Request(url, {
        method: "POST",
        headers: Object.assign({ "content-type": "application/json" }, headers || {}),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }), env);
      const text = await res.text();
      const listed = [...res.headers.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      return { status: res.status, text, headers: listed };
    }

    const base = "https://mcp.fleetlybots.com/mcp";
    // No token was sent. "Authorization: Bearer" with nothing after it is not a token.
    const absent = [
      await post(base, {}),
      await post(base, { authorization: "Bearer" }),
    ];
    // Malformed, unknown, revoked, inactive, test-mode, connection key, expired OAuth.
    const presented = [
      await post(base, { "x-fleetly-key": "FL-XX-not-a-key" }),
      await post(base, { authorization: "Bearer FL-XX-not-a-key" }),
      await post(base, { authorization: "Bearer not-a-token" }),
      await post(base, { "x-fleetly-key": "FL-NOSUCH-KEY1" }),
      await post(base, { authorization: "Bearer " + LIVE_B }),
      await post(base, { authorization: "Bearer FL-INACT-IVE1" }),
      await post(base, { "x-fleetly-key": LIVE }),
      await post(base, { authorization: "Bearer FC-AAAAA-BBBBB" }),
      await post(base, { "x-fleetly-key": "FC-ZZZZZ-YYYYY" }),
      await post(base, { authorization: "Bearer " + minted.access_token }),
      await post("https://mcp.fleetlybots.com/api/v1/mcp", { "x-fleetly-key": "FL-XX-not-a-key" }),
    ];
    const expected = '{"ok":false,"error":"unauthorized","message":"Send a Fleetly key in the Authorization: Bearer header or the X-Fleetly-Key header, or sign in with OAuth. A revoked or inactive key will not work."}';
    for (const row of absent.concat(presented)) {
      assert.equal(row.status, 401);
      assert.equal(row.text, expected);
      assert.equal(row.text.includes("FL-"), false);
      assert.equal(row.text.includes(minted.access_token), false);
    }
    for (const row of absent) assert.deepEqual(row.headers, absent[0].headers);
    for (const row of presented) assert.deepEqual(row.headers, presented[0].headers);
    const authOf = (row) => row.headers.find(([name]) => name === "www-authenticate")[1];
    const absentAuth = authOf(absent[0]);
    const presentedAuth = authOf(presented[0]);
    assert.equal(absentAuth.includes("invalid_token"), false);
    assert.equal(
      presentedAuth,
      absentAuth + ', error="invalid_token", error_description="Invalid or expired access token"',
    );
    const rest = (row) => row.headers.filter(([name]) => name !== "www-authenticate");
    assert.deepEqual(rest(absent[0]), rest(presented[0]));
  });

  it("skips the first-use audit when METRICS_PEPPER is unset", async () => {
    const { env, shared } = await makeEnv();
    delete env.METRICS_PEPPER;
    await env.LICENSES.put("license:" + LIVE, JSON.stringify(licenseRecord()));
    const logs = [];
    const orig = console.log;
    console.log = (line) => { logs.push(String(line)); };
    try {
      const listed = await toolsList(env, LIVE);
      assert.equal(listed.status, 200);
    } finally {
      console.log = orig;
    }
    const audits = await shared.db.all("SELECT target_ref FROM admin_audit WHERE action = 'register'");
    assert.equal(audits.length, 0);
    assert.equal(logs.some(line => line.includes("first_use_audit_skipped") && line.includes("metrics_pepper_missing")), true);
    assert.equal(logs.some(line => line.includes(LIVE)), false);
  });
});

describe("owner key task work", { concurrency: false }, () => {
  it("claims, completes, and lists for the only active connection", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env, OWNER, { plan: "membership" });
    const onboard = await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, OWNER, "tasks", { action: "queue", request: "Write the brief", assigned_ai: "Claude" });
    await mcp(env, OWNER, "usage", { action: "log", vendor: "Claude", pct_used: 12, source: "owner" });

    const listed = await mcp(env, OWNER, "tasks", { action: "list" });
    assert.equal(listed.isError, false, listed.text);
    assert.match(listed.text, /1 task for the fleet/);
    assert.match(listed.text, /Write the brief/);
    const implied = await mcp(env, OWNER, "usage", { action: "mine" });
    assert.equal(implied.isError, true);
    assert.match(implied.text, /connection_id/);
    const mine = await mcp(env, OWNER, "usage", { action: "mine", name: "Claude" });
    assert.equal(mine.isError, false, mine.text);
    assert.match(mine.text, /Claude: 12%/);
    const mineList = await mcp(env, OWNER, "tasks", { action: "list", name: "Claude" });
    assert.match(mineList.text, /1 task for Claude/);

    const claim = await mcp(env, OWNER, "tasks", { action: "claim", task: "#1" });
    assert.equal(claim.isError, false, claim.text);
    assert.match(claim.text, /Claimed task 1/);
    assert.match(claim.text, /on behalf of Claude/);
    const sql = sqlOf(silos, created.body.license_id);
    const claimed = sql.all("SELECT id, status, claimed_by_connection, assigned_ai FROM tasks WHERE task_no = 1")[0];
    assert.equal(claimed.status, "working");
    assert.equal(claimed.assigned_ai, "Claude");
    const connectionId = sql.all("SELECT id FROM connections WHERE vendor = 'Claude'")[0].id;
    assert.equal(claimed.claimed_by_connection, connectionId);
    const claimAuthor = sql.all("SELECT author FROM entries WHERE task_id = ? AND kind = 'note'", [claimed.id]);
    assert.equal(claimAuthor[0].author, "owner");
    const claimAudit = await shared.db.all(
      "SELECT operator_name, action, target_ref, result FROM admin_audit WHERE action = 'tasks.claim'",
    );
    assert.equal(claimAudit.length, 1);
    assert.equal(claimAudit[0].operator_name, "owner");
    assert.equal(claimAudit[0].target_ref, connectionId);
    assert.equal(claimAudit[0].result, "on_behalf");
    assert.equal(JSON.stringify(claimAudit).includes(OWNER), false);

    const done = await mcp(env, OWNER, "tasks", { action: "complete", task: "#1", result_md: "Brief is ready" });
    assert.equal(done.isError, false, done.text);
    assert.match(done.text, /Completed task 1/);
    assert.match(done.text, /on behalf of Claude/);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    const resultAuthor = sql.all("SELECT author FROM entries WHERE task_id = ? AND kind = 'result'", [claimed.id]);
    assert.equal(resultAuthor[0].author, "owner");
    const completeAudit = await shared.db.all(
      "SELECT operator_name, target_ref, result FROM admin_audit WHERE action = 'tasks.complete'",
    );
    assert.equal(completeAudit[0].operator_name, "owner");
    assert.equal(completeAudit[0].target_ref, connectionId);
    assert.equal(completeAudit[0].result, "on_behalf");
    const listAudit = await shared.db.all(
      "SELECT operator_name, target_ref FROM admin_audit WHERE action = 'tasks.list'",
    );
    assert.equal(listAudit.length, 1);
    assert.equal(listAudit[0].operator_name, "owner");
    assert.equal(listAudit[0].target_ref, connectionId);

    const viaKey = await mcp(env, connectionKey, "tasks", { action: "list" });
    assert.match(viaKey.text, /0 tasks for Claude/);
  });

  it("accepts task, id, task_no, and #N when completing", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, OWNER, { plan: "template" });
    await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    for (const request of ["First brief", "Second brief", "Third brief", "Fourth brief"]) {
      await mcp(env, OWNER, "tasks", { action: "queue", request, assigned_ai: "Claude" });
    }
    for (let n = 1; n <= 4; n += 1) {
      const claim = await mcp(env, OWNER, "tasks", { action: "claim", task_no: "#" + n });
      assert.equal(claim.isError, false, claim.text);
    }
    const sql = sqlOf(silos, created.body.license_id);
    const id = sql.all("SELECT id FROM tasks WHERE task_no = 2")[0].id;
    const forms = [
      { task: "#1", result_md: "one" },
      { id, result_md: "two" },
      { task_no: 3, result_md: "three" },
      { id: "#4", result_md: "four" },
    ];
    for (const args of forms) {
      const done = await mcp(env, OWNER, "tasks", Object.assign({ action: "complete" }, args));
      assert.equal(done.isError, false, done.text);
    }
    const statuses = sql.all("SELECT task_no, status FROM tasks ORDER BY task_no");
    assert.deepEqual(statuses.map(row => row.status), ["done", "done", "done", "done"]);

    const missing = await mcp(env, OWNER, "tasks", { action: "complete", task: "#99", result_md: "nope" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /No task with that task_no/);
    assert.match(missing.text, /#N/);
    assert.match(missing.text, /task_no/);
    assert.match(missing.text, /\bid\b/);
    assert.match(missing.text, /List tasks/);
    const missingId = await mcp(env, OWNER, "tasks", { action: "claim", id: "not-a-task" });
    assert.equal(missingId.isError, true);
    assert.match(missingId.text, /No task with that task_no/);
  });

  it("claims and lists by connection_id or unique vendor name", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, OWNER, { plan: "membership" });
    await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Muse" });
    await mcp(env, OWNER, "tasks", { action: "queue", request: "Claude only", assigned_ai: "Claude" });
    await mcp(env, OWNER, "tasks", { action: "queue", request: "Muse only", assigned_ai: "Muse" });
    const sql = sqlOf(silos, created.body.license_id);
    const claudeId = sql.all("SELECT id FROM connections WHERE vendor = 'Claude'")[0].id;
    const museId = sql.all("SELECT id FROM connections WHERE vendor = 'Muse'")[0].id;

    const fleet = await mcp(env, OWNER, "tasks", { action: "list" });
    assert.match(fleet.text, /2 tasks for the fleet/);
    assert.match(fleet.text, /Claude only/);
    assert.match(fleet.text, /Muse only/);

    const claudeList = await mcp(env, OWNER, "tasks", { action: "list", name: "claude" });
    assert.match(claudeList.text, /1 task for Claude/);
    assert.match(claudeList.text, /Claude only/);
    assert.equal(claudeList.text.includes("Muse only"), false);
    const museList = await mcp(env, OWNER, "tasks", { action: "list", connection_id: museId });
    assert.match(museList.text, /1 task for Muse/);
    assert.equal(museList.text.includes("Claude only"), false);

    const needsOne = await mcp(env, OWNER, "tasks", { action: "claim", task_no: 1 });
    assert.equal(needsOne.isError, true);
    assert.match(needsOne.text, /connection_id/);
    assert.match(needsOne.text, /connection key/);

    const claimed = await mcp(env, OWNER, "tasks", { action: "claim", connection_id: claudeId, task: "#1" });
    assert.equal(claimed.isError, false, claimed.text);
    assert.match(claimed.text, /Claimed task 1/);
    assert.equal(sql.all("SELECT claimed_by_connection FROM tasks WHERE task_no = 1")[0].claimed_by_connection, claudeId);

    const byName = await mcp(env, OWNER, "tasks", { action: "claim", vendor: "muse", task_no: "#2" });
    assert.equal(byName.isError, false, byName.text);
    assert.equal(sql.all("SELECT claimed_by_connection FROM tasks WHERE task_no = 2")[0].claimed_by_connection, museId);

    const done = await mcp(env, OWNER, "tasks", {
      action: "complete",
      name: "Claude",
      id: sql.all("SELECT id FROM tasks WHERE task_no = 1")[0].id,
      result_md: "Claude done",
    });
    assert.equal(done.isError, false, done.text);
    const museDone = await mcp(env, OWNER, "tasks", {
      action: "complete",
      connection_id: museId,
      task_no: 2,
      result_md: "Muse done",
    });
    assert.equal(museDone.isError, false, museDone.text);
  });

  it("refuses a connection on another license", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, OWNER, { plan: "template" });
    const other = await register(env, OTHER, { plan: "template" });
    await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    await mcp(env, OTHER, "fleet", { action: "onboard", vendor: "Muse" });
    await mcp(env, OWNER, "tasks", { action: "queue", request: "Stay on A", assigned_ai: "Claude" });
    await mcp(env, OTHER, "tasks", { action: "queue", request: "Stay on B", assigned_ai: "Muse" });
    const sqlB = sqlOf(silos, other.body.license_id);
    const museId = sqlB.all("SELECT id FROM connections WHERE vendor = 'Muse'")[0].id;
    const sqlA = sqlOf(silos, owner.body.license_id);
    sqlA.run(
      `INSERT INTO connections (id, vendor, status, created_at) VALUES (?, 'Muse', 'active', ?)`,
      [museId, "2026-12-16T00:00:00.000Z"],
    );

    const stolen = await mcp(env, OWNER, "tasks", { action: "claim", connection_id: museId, task_no: 1 });
    assert.equal(stolen.isError, true);
    assert.match(stolen.text, /not on this license/);
    assert.match(stolen.text, /connection_id/);
    assert.equal(sqlA.all("SELECT status, claimed_by_connection FROM tasks WHERE task_no = 1")[0].status, "inbox");
    assert.equal(sqlA.all("SELECT claimed_by_connection FROM tasks WHERE task_no = 1")[0].claimed_by_connection, null);
    assert.equal(sqlB.all("SELECT status, request FROM tasks WHERE task_no = 1")[0].status, "inbox");
    assert.match(String(sqlB.all("SELECT request FROM tasks")[0].request), /^enc:/);

    const byName = await mcp(env, OWNER, "tasks", { action: "complete", vendor: "Muse", task_no: 1, result_md: "nope" });
    assert.equal(byName.isError, true);
    assert.equal(sqlB.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "inbox");
    const listed = await mcp(env, OWNER, "tasks", { action: "list", connection_id: museId });
    assert.equal(listed.isError, true);
    assert.equal(listed.text.includes("Stay on B"), false);
  });

  it("rejects an ambiguous vendor name and ignores a foreign connection_id on a connection key", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, OWNER, { plan: "template" });
    const first = await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    const second = await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    const muse = await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Muse" });
    const claudeKey = first.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const museKey = muse.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    assert.ok(second.text.includes("Onboarded Claude"));
    await mcp(env, OWNER, "tasks", { action: "queue", request: "For Muse", assigned_ai: "Muse" });
    const sql = sqlOf(silos, created.body.license_id);
    const museId = sql.all("SELECT id FROM connections WHERE vendor = 'Muse'")[0].id;

    const ambiguous = await mcp(env, OWNER, "tasks", { action: "claim", name: "Claude", task_no: 1 });
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.text, /more than one active connection/);
    assert.match(ambiguous.text, /connection_id/);

    const stolen = await mcp(env, claudeKey, "tasks", { action: "claim", connection_id: museId, task_no: 1 });
    assert.equal(stolen.isError, true);
    assert.match(stolen.text, /assigned to another AI/);
    assert.match(stolen.text, new RegExp("Muse \\(" + museId + "\\)"));
    assert.match(stolen.text, /owner on its behalf/);
    assert.equal(sql.all("SELECT claimed_by_connection FROM tasks WHERE task_no = 1")[0].claimed_by_connection, null);
    const byId = await mcp(env, OWNER, "tasks", {
      action: "queue",
      request: "Assigned by connection id",
      assigned_ai: museId,
    });
    assert.equal(byId.isError, false, byId.text);
    assert.match(byId.text, /for Muse/);
    const idTask = sql.all("SELECT task_no, assigned_ai, assigned_connection, status FROM tasks ORDER BY task_no DESC")[0];
    assert.equal(idTask.assigned_ai, "Muse");
    assert.equal(idTask.assigned_connection, museId);
    assert.equal(String(idTask.assigned_ai).includes(museId), false);
    const connectionClaim = await mcp(env, museKey, "tasks", { action: "claim", task_no: idTask.task_no });
    assert.equal(connectionClaim.isError, false, connectionClaim.text);
    await mcp(env, OWNER, "tasks", {
      action: "queue",
      request: "Owner claims the id assignment",
      assigned_ai: museId,
    });
    const ownerTask = sql.all("SELECT task_no, status FROM tasks ORDER BY task_no DESC")[0];
    const ownerClaim = await mcp(env, OWNER, "tasks", {
      action: "claim",
      connection_id: museId,
      task_no: ownerTask.task_no,
    });
    assert.equal(ownerClaim.isError, false, ownerClaim.text);
    assert.match(ownerClaim.text, /on behalf of Muse/);
    assert.equal(sql.all("SELECT status, claimed_by_connection FROM tasks WHERE task_no = ?", [ownerTask.task_no])[0].claimed_by_connection, museId);

    const museClaim = await mcp(env, museKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(museClaim.isError, false, museClaim.text);
    assert.equal(sql.all("SELECT claimed_by_connection FROM tasks WHERE task_no = 1")[0].claimed_by_connection, museId);
  });

  it("names the same-license AI and the next step, and hides another license", async () => {
    const { env, silos } = await makeEnv();
    const owner = await register(env, OWNER, { plan: "template" });
    const other = await register(env, OTHER, { plan: "template" });
    const claude = await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    const muse = await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Muse" });
    const claudeKey = claude.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const museKey = muse.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    await mcp(env, OTHER, "fleet", { action: "onboard", vendor: "Other" });
    await mcp(env, OWNER, "tasks", { action: "queue", request: "Claude work", assigned_ai: "Claude" });
    await mcp(env, OWNER, "tasks", { action: "queue", request: "Muse work", assigned_ai: "Muse" });
    const sql = sqlOf(silos, owner.body.license_id);
    const claudeId = sql.all("SELECT id FROM connections WHERE vendor = 'Claude'")[0].id;
    const museId = sql.all("SELECT id FROM connections WHERE vendor = 'Muse'")[0].id;
    const foreignId = sqlOf(silos, other.body.license_id).all("SELECT id FROM connections")[0].id;

    const claimed = await mcp(env, claudeKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(claimed.isError, false, claimed.text);
    const again = await mcp(env, claudeKey, "tasks", { action: "claim", task_no: 1 });
    assert.equal(again.isError, true);
    assert.match(again.text, /not waiting to be claimed/);
    assert.match(again.text, /working/);
    assert.match(again.text, new RegExp("Claude \\(" + claudeId + "\\)"));
    assert.match(again.text, /complete it/);
    assert.equal(again.text.includes(foreignId), false);

    const museComplete = await mcp(env, museKey, "tasks", { action: "complete", task_no: 1, result_md: "nope" });
    assert.equal(museComplete.isError, true);
    assert.match(museComplete.text, /Another connection claimed that task/);
    assert.match(museComplete.text, new RegExp("Claude \\(" + claudeId + "\\)"));
    assert.match(museComplete.text, /owner can complete it on that AI's behalf/);
    assert.equal(museComplete.text.includes(foreignId), false);

    const done = await mcp(env, claudeKey, "tasks", { action: "complete", task_no: 1, result_md: "done" });
    assert.equal(done.isError, false, done.text);
    const second = await mcp(env, claudeKey, "tasks", { action: "complete", task_no: 1, result_md: "again" });
    assert.equal(second.isError, true);
    assert.match(second.text, /already complete/);
    assert.match(second.text, new RegExp("Claude \\(" + claudeId + "\\)"));
    assert.match(second.text, /at /);
    assert.match(second.text, /queue a new task/);
    assert.equal(second.text.includes(foreignId), false);

    sql.run(`UPDATE tasks SET assigned_connection = ? WHERE task_no = 2`, [foreignId]);
    const hidden = await mcp(env, claudeKey, "tasks", { action: "claim", task_no: 2 });
    assert.equal(hidden.isError, true);
    assert.match(hidden.text, /assigned to another AI/);
    assert.match(hidden.text, /owner on its behalf/);
    assert.equal(hidden.text.includes(foreignId), false);

    const early = await mcp(env, museKey, "tasks", { action: "complete", task_no: 2, result_md: "nope" });
    assert.equal(early.isError, true);
    assert.match(early.text, /Claim the task before completing it/);
  });

  it("lists the fleet for an unknown name and the valid tasks actions", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, OWNER, { plan: "membership" });
    await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Claude" });
    await mcp(env, OWNER, "fleet", { action: "onboard", vendor: "Muse" });
    const sql = sqlOf(silos, created.body.license_id);
    const claudeId = sql.all("SELECT id FROM connections WHERE vendor = 'Claude'")[0].id;
    const museId = sql.all("SELECT id FROM connections WHERE vendor = 'Muse'")[0].id;
    const calls = [
      { action: "claim", vendor: "Nope", task_no: 1 },
      { action: "complete", ai: "Nope", task_no: 1, result_md: "x" },
      { action: "list", name: "Nope" },
      { action: "list", vendor: "Nope" },
    ];
    for (const args of calls) {
      const denied = await mcp(env, OWNER, "tasks", args);
      assert.equal(denied.isError, true, denied.text);
      assert.match(denied.text, /Pass connection_id/);
      assert.match(denied.text, /No active connection named "Nope"/);
      assert.match(denied.text, new RegExp("Claude \\(" + claudeId + "\\)"));
      assert.match(denied.text, new RegExp("Muse \\(" + museId + "\\)"));
    }
    const unknown = await mcp(env, OWNER, "tasks", { action: "frobnicate" });
    assert.equal(unknown.isError, true, unknown.text);
    assert.match(unknown.text, /Unknown action/);
    assert.match(unknown.text, /list, results, queue, claim, complete,\s+archive, unarchive, rebalance, note/);
    assert.doesNotMatch(unknown.text, /does not include tasks/);
  });
});
