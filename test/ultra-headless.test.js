import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { flushSilo, makeEnv, sqlOf, ADMIN_KEY } from "../v1/harness.js";
import {
  CAP_REACHED_MESSAGE,
  CLAIM_LEASE_MS,
  PAST_DUE_MESSAGE,
  REQUIRES_ULTRA_MESSAGE,
  TEMP_UNAVAILABLE_MESSAGE,
  claimHeadlessCredits,
  releaseHeadlessCredits,
  utcMonthKey,
} from "../v1/headless-ultra.js";

const KEY = "FL-ULTRA-AAAA";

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

function mockAi(handler) {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input });
      if (handler) return handler(model, input, calls.length);
      return {
        choices: [{ message: { content: "Ultra deliverable" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 21, completion_tokens: 8 },
      };
    },
  };
}

async function fireAlarm(silos, licenseId) {
  await silos.get(licenseId).silo.alarm();
  await flushSilo(silos, licenseId);
}

async function seedDueIndex(env, sql, licenseId, nextRunAt) {
  const rows = sql.all("SELECT id, status FROM tasks");
  for (const row of rows) {
    await env.__testShared.upsertCron({
      license_id: licenseId,
      task_id: row.id,
      status: row.status,
      next_run_at: nextRunAt,
    });
  }
}

async function makeUltra(env, key, created) {
  const record = await env.LICENSES.get("license:" + key, "json");
  record.plan_status = "active";
  record.paid_tier = "ultra";
  record.plan = "ultra";
  record.plan_tier = "ultra";
  await env.LICENSES.put("license:" + key, JSON.stringify(record));
  await env.__testShared.setPlanTier(created.license_id, "ultra");
  await env.__testShared.db.run(
    `UPDATE licenses SET plan_status = 'active', paid_tier = 'ultra', plan_tier = 'ultra' WHERE id = ?`,
    [created.license_id],
  );
}

describe("ultra headless DeepSeek and GLM", { concurrency: false }, () => {
  it("refuses flag-off DeepSeek and GLM queueing with 503 and creates no task", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    const refused = await mcp(env, KEY, "tasks", { action: "queue", request: "Flag off ultra", assigned_ai: "CloudDeepSeek" });
    assert.equal(refused.isError, true, refused.text);
    assert.equal(refused.status, 503);
    assert.match(refused.text, /temporarily unavailable/);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
  });

  it("refuses a non-Ultra license when the flag is on", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    const refused = await mcp(env, KEY, "tasks", { action: "queue", request: "Premium refused", assigned_ai: "CloudDeepSeek" });
    assert.equal(refused.isError, true, refused.text);
    assert.equal(refused.status, 403);
    assert.match(refused.text, /DeepSeek and GLM are included with FleetlyBots Ultra/);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
  });

  it("allows an Ultra license when the flag is on", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi();
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "Ultra run", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
  });

  it("keeps the owner allowlist override with the flag off and on", async () => {
    const off = await makeEnv();
    const createdOff = await register(off.env, KEY);
    off.env.AI = mockAi();
    off.env.HEADLESS_AI_ALLOWED_LICENSES = createdOff.license_id;
    await mcp(off.env, KEY, "tasks", { action: "queue", request: "Owner off", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(off.silos, createdOff.license_id);
    assert.equal(sqlOf(off.silos, createdOff.license_id).all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");

    const on = await makeEnv();
    const createdOn = await register(on.env, KEY);
    on.env.HEADLESS_AI_ULTRA_ENABLED = "on";
    on.env.AI = mockAi();
    on.env.HEADLESS_AI_ALLOWED_LICENSES = createdOn.license_id;
    await mcp(on.env, KEY, "tasks", { action: "queue", request: "Owner on", assigned_ai: "CloudGLM" });
    await fireAlarm(on.silos, createdOn.license_id);
    assert.equal(sqlOf(on.silos, createdOn.license_id).all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
  });

  it("refuses a run when the monthly cap is reached and does not call the model", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    env.HEADLESS_AI_MONTHLY_TASK_CAP = "1";
    const ai = mockAi();
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "First credit", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    const over = await mcp(env, KEY, "tasks", { action: "queue", request: "Over cap", assigned_ai: "CloudGLM" });
    assert.equal(over.isError, true, over.text);
    assert.equal(over.status, 429);
    assert.match(over.text, /Monthly DeepSeek\/GLM limit reached for this license/);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks")[0].n, 1);
    const usage = await env.__testShared.db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(Number(usage[0].credits_used), 1);
    assert.equal(CAP_REACHED_MESSAGE.includes("Monthly DeepSeek/GLM limit reached"), true);
  });

  it("counts optional per-AI weights against the cap", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    env.HEADLESS_AI_MONTHLY_TASK_CAP = "2";
    env.HEADLESS_AI_WEIGHT_GLM = "2";
    const ai = mockAi();
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "GLM weighted", assigned_ai: "CloudGLM" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    const usage = await env.__testShared.db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(Number(usage[0].credits_used), 2);
    const over = await mcp(env, KEY, "tasks", { action: "queue", request: "DeepSeek after GLM", assigned_ai: "CloudDeepSeek" });
    assert.equal(over.isError, true, over.text);
    assert.equal(over.status, 429);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sqlOf(silos, created.license_id).all("SELECT COUNT(*) AS n FROM tasks")[0].n, 1);
  });

  it("rolls the monthly counter over at the next UTC month", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    env.HEADLESS_AI_MONTHLY_TASK_CAP = "1";
    const ai = mockAi();
    env.AI = ai;
    const previous = utcMonthKey(new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString());
    await env.__testShared.db.run(
      `INSERT INTO headless_monthly_usage (license_id, month_utc, credits_used, tasks_run, updated_at)
       VALUES (?, ?, 1, 1, ?)`,
      [created.license_id, previous, new Date().toISOString()],
    );
    await mcp(env, KEY, "tasks", { action: "queue", request: "New month", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sqlOf(silos, created.license_id).all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
  });

  it("fails closed when the D1 counter cannot be read", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "D1 down", assigned_ai: "CloudDeepSeek" });
    const orig = env.__testShared.db.run.bind(env.__testShared.db);
    env.__testShared.db.run = async (sql, params) => {
      if (/headless_/i.test(String(sql))) throw new Error("d1_down");
      return orig(sql, params);
    };
    const origAll = env.__testShared.db.all.bind(env.__testShared.db);
    env.__testShared.db.all = async (sql, params) => {
      if (/headless_/i.test(String(sql))) throw new Error("d1_down");
      return origAll(sql, params);
    };
    await fireAlarm(silos, created.license_id);
    env.__testShared.db.run = orig;
    env.__testShared.db.all = origAll;
    assert.equal(ai.calls.length, 0);
    assert.equal(sqlOf(silos, created.license_id).all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "blocked");
  });

  it("prevents concurrent claims from exceeding the cap", async () => {
    const { env } = await makeEnv();
    const created = await register(env, KEY);
    const db = env.__testShared.db;
    const month = utcMonthKey();
    const first = claimHeadlessCredits(db, {
      jobId: "job-a",
      licenseId: created.license_id,
      monthUtc: month,
      credits: 1,
      cap: 1,
      nowIso: new Date().toISOString(),
    });
    const second = claimHeadlessCredits(db, {
      jobId: "job-b",
      licenseId: created.license_id,
      monthUtc: month,
      credits: 1,
      cap: 1,
      nowIso: new Date().toISOString(),
    });
    const results = await Promise.all([first, second]);
    const wins = results.filter(row => row.ok).length;
    assert.equal(wins, 1);
    const usage = await db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ? AND month_utc = ?`,
      [created.license_id, month],
    );
    assert.equal(Number(usage[0].credits_used), 1);
  });

  it("does not double count a retry of the same job claim", async () => {
    const { env } = await makeEnv();
    const created = await register(env, KEY);
    const db = env.__testShared.db;
    const month = utcMonthKey();
    const claim = {
      jobId: "job-retry",
      licenseId: created.license_id,
      monthUtc: month,
      credits: 1,
      cap: 5,
      nowIso: new Date().toISOString(),
    };
    assert.equal((await claimHeadlessCredits(db, claim)).ok, true);
    const retry = await claimHeadlessCredits(db, claim);
    assert.equal(retry.ok, true);
    assert.equal(retry.reused, true);
    const usage = await db.all(
      `SELECT credits_used, tasks_run FROM headless_monthly_usage WHERE license_id = ? AND month_utc = ?`,
      [created.license_id, month],
    );
    assert.equal(Number(usage[0].credits_used), 1);
    assert.equal(Number(usage[0].tasks_run), 1);
  });

  it("writes cost rows without prompt or result content", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    env.AI = mockAi();
    const secret = "SECRET-PROMPT-SHOULD-NOT-BE-STORED";
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: secret,
      prompt: "SECRET-INSTRUCTIONS",
      assigned_ai: "CloudDeepSeek",
    });
    await fireAlarm(silos, created.license_id);
    const rows = await env.__testShared.db.all(`SELECT * FROM headless_cost_log`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].license_id, created.license_id);
    assert.equal(rows[0].ai, "CloudDeepSeek");
    assert.equal(rows[0].model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    assert.equal(Number(rows[0].input_tokens), 21);
    assert.equal(Number(rows[0].output_tokens), 8);
    assert.equal(Number(rows[0].estimated_cost_usd) > 0, true);
    const blob = JSON.stringify(rows);
    assert.equal(blob.includes(secret), false);
    assert.equal(blob.includes("SECRET-INSTRUCTIONS"), false);
    assert.equal(blob.includes("Ultra deliverable"), false);

    const admin = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/headless-usage", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    assert.equal(admin.status, 200);
    const adminBody = await admin.json();
    assert.equal(adminBody.ok, true);
    assert.equal(adminBody.report.licenses.some(row => row.license_id === created.license_id), true);

    const owner = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/headless-usage", {
      headers: { authorization: "Bearer " + KEY },
    }), env);
    assert.equal(owner.status, 200);
    const ownerBody = await owner.json();
    assert.equal(ownerBody.report.licenses[0].license_id, created.license_id);
  });

  it("does not consume a cap slot when the prompt is too large", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    env.HEADLESS_AI_PROMPT_CHAR_CAP = "8";
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "This prompt is too large", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
    const usage = await env.__testShared.db.all(`SELECT credits_used FROM headless_monthly_usage`);
    assert.equal(usage.length, 0);
  });

  it("keeps the atomic cap from being exceeded for one cap value under concurrency", async () => {
    const { env } = await makeEnv();
    const created = await register(env, KEY);
    const db = env.__testShared.db;
    const month = utcMonthKey();
    const claims = [];
    for (let i = 0; i < 8; i++) {
      claims.push(claimHeadlessCredits(db, {
        jobId: "job-cap-" + i,
        licenseId: created.license_id,
        monthUtc: month,
        credits: 1,
        cap: 2,
        nowIso: new Date().toISOString(),
      }));
    }
    const results = await Promise.all(claims);
    assert.equal(results.filter(row => row.ok).length, 2);
    const usage = await db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ? AND month_utc = ?`,
      [created.license_id, month],
    );
    assert.equal(Number(usage[0].credits_used), 2);
    const stored = await db.all(`SELECT cap FROM headless_usage_claims WHERE status = 'claimed'`);
    assert.equal(stored.length, 2);
    assert.equal(stored.every(row => Number(row.cap) === 2), true);
  });

  it("reads cap, flag, and weights from KV before env", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "off";
    env.HEADLESS_AI_MONTHLY_TASK_CAP = "100";
    await env.LICENSES.put("headless-ai:ultra-enabled", "on");
    await env.LICENSES.put("headless-ai:monthly-cap", "1");
    await env.LICENSES.put("headless-ai:credit-weights", JSON.stringify({ CloudDeepSeek: 1, CloudGLM: 2 }));
    const ai = mockAi();
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "KV cap first", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    const over = await mcp(env, KEY, "tasks", { action: "queue", request: "KV cap blocks", assigned_ai: "CloudDeepSeek" });
    assert.equal(over.isError, true, over.text);
    assert.equal(over.status, 429);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    await env.LICENSES.put("headless-ai:ultra-enabled", "off");
    const flagOff = await mcp(env, KEY, "tasks", { action: "queue", request: "KV flag off", assigned_ai: "CloudDeepSeek" });
    assert.equal(flagOff.isError, true, flagOff.text);
    assert.equal(flagOff.status, 503);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
  });

  it("applies the Ultra max token guard and leaves the owner override on the global max", async () => {
    const ultra = await makeEnv();
    const createdUltra = await register(ultra.env, KEY);
    await makeUltra(ultra.env, KEY, createdUltra);
    ultra.env.HEADLESS_AI_ULTRA_ENABLED = "on";
    ultra.env.HEADLESS_AI_MAX_TOKENS = "48000";
    const ultraAi = mockAi();
    ultra.env.AI = ultraAi;
    await mcp(ultra.env, KEY, "tasks", { action: "queue", request: "Ultra tokens", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(ultra.silos, createdUltra.license_id);
    assert.equal(ultraAi.calls[0].input.max_tokens, 8000);

    const owner = await makeEnv();
    const createdOwner = await register(owner.env, KEY);
    owner.env.HEADLESS_AI_ALLOWED_LICENSES = createdOwner.license_id;
    owner.env.HEADLESS_AI_MAX_TOKENS = "12000";
    const ownerAi = mockAi();
    owner.env.AI = ownerAi;
    await mcp(owner.env, KEY, "tasks", { action: "queue", request: "Owner tokens", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(owner.silos, createdOwner.license_id);
    assert.equal(ownerAi.calls[0].input.max_tokens, 12000);
  });

  it("releases a stale claimed row after the lease and does not count it twice", async () => {
    const { env } = await makeEnv();
    const created = await register(env, KEY);
    const db = env.__testShared.db;
    const month = utcMonthKey();
    const old = new Date(Date.now() - CLAIM_LEASE_MS - 1000).toISOString();
    await claimHeadlessCredits(db, {
      jobId: "job-stale",
      licenseId: created.license_id,
      monthUtc: month,
      credits: 1,
      cap: 1,
      nowIso: old,
    });
    await db.run(`UPDATE headless_usage_claims SET claimed_at = ? WHERE job_id = 'job-stale'`, [old]);
    const next = await claimHeadlessCredits(db, {
      jobId: "job-fresh",
      licenseId: created.license_id,
      monthUtc: month,
      credits: 1,
      cap: 1,
      nowIso: new Date().toISOString(),
    });
    assert.equal(next.ok, true);
    const stale = await db.all(`SELECT status FROM headless_usage_claims WHERE job_id = 'job-stale'`);
    assert.equal(stale[0].status, "released");
    const usage = await db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ? AND month_utc = ?`,
      [created.license_id, month],
    );
    assert.equal(Number(usage[0].credits_used), 1);
  });

  it("does not treat a D1-only plan_tier write as Ultra", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    await env.__testShared.setPlanTier(created.license_id, "ultra");
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    const refused = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "D1 only",
      assigned_ai: "CloudDeepSeek",
      plan_tier: "ultra",
    });
    assert.equal(refused.isError, true, refused.text);
    assert.equal(refused.status, 403);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
    assert.equal(sqlOf(silos, created.license_id).all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0);
    assert.equal(sqlOf(silos, created.license_id).all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
  });

  async function refuseQueuedAfterLicenseChange(change) {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "Queued while Ultra", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs WHERE status = 'queued'")[0].n, 1);
    const queuedRecord = await env.LICENSES.get("license:" + KEY, "json");
    change(queuedRecord);
    await env.LICENSES.put("license:" + KEY, JSON.stringify(queuedRecord));
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
    const usage = await env.__testShared.db.all(`SELECT credits_used FROM headless_monthly_usage`);
    assert.equal(usage.length, 0);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "blocked");
    const record = await env.LICENSES.get("license:" + KEY, "json");
    const authed = String(record.status || "").toLowerCase() === "active";
    const got = authed
      ? await mcp(env, KEY, "tasks", { action: "get", task_no: 1 })
      : await siloTool(env, silos, created.license_id, "get", { task_no: 1 });
    const listed = authed
      ? await mcp(env, KEY, "tasks", { action: "list" })
      : await siloTool(env, silos, created.license_id, "list", {});
    assert.match(got.text, /blocked/);
    assert.match(listed.text, /blocked/);
    return { env, created, got, listed };
  }

  async function siloTool(env, silos, licenseId, action, args) {
    env.LICENSE_SILO.get(env.LICENSE_SILO.idFromName(licenseId));
    const res = await silos.get(licenseId).silo.fetch(new Request("https://silo.internal/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "tool",
        license_id: licenseId,
        tool: "tasks",
        action,
        args: args || {},
      }),
    }));
    const body = await res.json();
    return { status: res.status, body, text: body.text || "", isError: body.ok === false, error: body.error };
  }

  it("refuses an already queued task after the license is revoked", async () => {
    const result = await refuseQueuedAfterLicenseChange(record => { record.status = "revoked"; });
    assert.match(result.got.text, /DeepSeek and GLM are included with FleetlyBots Ultra/);
  });

  it("refuses an already queued task after the license is expired", async () => {
    const result = await refuseQueuedAfterLicenseChange(record => { record.status = "expired"; });
    assert.match(result.got.text, /DeepSeek and GLM are included with FleetlyBots Ultra/);
  });

  it("refuses an already queued task after the license is refunded", async () => {
    const result = await refuseQueuedAfterLicenseChange(record => { record.status = "refunded"; });
    assert.match(result.got.text, /DeepSeek and GLM are included with FleetlyBots Ultra/);
  });

  it("refuses an already queued task when the Ultra plan is past_due", async () => {
    const result = await refuseQueuedAfterLicenseChange(record => { record.plan_status = "past_due"; });
    assert.match(result.got.text, /payment is past due/);
  });

  it("refunds a claim only once when two releases race", async () => {
    const { env } = await makeEnv();
    const created = await register(env, KEY);
    const db = env.__testShared.db;
    const month = utcMonthKey();
    assert.equal((await claimHeadlessCredits(db, {
      jobId: "job-double-release",
      licenseId: created.license_id,
      monthUtc: month,
      credits: 1,
      cap: 5,
      nowIso: new Date().toISOString(),
    })).ok, true);
    const first = releaseHeadlessCredits(db, "job-double-release", new Date().toISOString());
    const second = releaseHeadlessCredits(db, "job-double-release", new Date().toISOString());
    const results = await Promise.all([first, second]);
    assert.equal(results.filter(Boolean).length, 1);
    const usage = await db.all(
      `SELECT credits_used, tasks_run FROM headless_monthly_usage WHERE license_id = ? AND month_utc = ?`,
      [created.license_id, month],
    );
    assert.equal(Number(usage[0].credits_used), 0);
    assert.equal(Number(usage[0].tasks_run), 0);
    const claim = await db.all(`SELECT status FROM headless_usage_claims WHERE job_id = 'job-double-release'`);
    assert.equal(claim[0].status, "released");
  });

  it("logs the AI and model that actually ran after a mid-flight reassignment", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    env.AI = mockAi(async () => {
      const moved = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "CloudGLM" });
      assert.equal(moved.isError, false, moved.text);
      return {
        choices: [{ message: { content: "DeepSeek ran this" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 11, completion_tokens: 4 },
      };
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "Run then reassign", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    const rows = await env.__testShared.db.all(`SELECT ai, model FROM headless_cost_log`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ai, "CloudDeepSeek");
    assert.equal(rows[0].model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
  });

  async function restQueue(env, key, args) {
    const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tasks", arguments: args || {} },
      }),
    }), env);
    const body = await res.json();
    const text = body.result && body.result.content ? body.result.content[0].text : "";
    return { status: res.status, body, text, isError: !!(body.result && body.result.isError) };
  }

  it("refuses Premium, Free, past_due, revoked, expired, and refunded creates with the Bob wording", async () => {
    const cases = [
      { name: "premium", setup: async () => {}, status: 403, code: "headless_ai_requires_ultra", message: REQUIRES_ULTRA_MESSAGE },
      { name: "free", setup: async (env, created) => {
        const record = await env.LICENSES.get("license:" + KEY, "json");
        record.plan = "free";
        record.plan_tier = "free";
        record.paid_tier = "free";
        await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
        await env.__testShared.setPlanTier(created.license_id, "free");
      }, status: 403, code: "headless_ai_requires_ultra", message: REQUIRES_ULTRA_MESSAGE },
      { name: "past_due", setup: async (env, created) => {
        await makeUltra(env, KEY, created);
        const record = await env.LICENSES.get("license:" + KEY, "json");
        record.plan_status = "past_due";
        await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
      }, status: 403, code: "headless_ai_payment_past_due", message: PAST_DUE_MESSAGE },
      { name: "revoked", setup: async (env, created) => {
        await makeUltra(env, KEY, created);
        const record = await env.LICENSES.get("license:" + KEY, "json");
        record.status = "revoked";
        await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
      }, status: 403, code: "headless_ai_requires_ultra", message: REQUIRES_ULTRA_MESSAGE },
      { name: "expired", setup: async (env, created) => {
        await makeUltra(env, KEY, created);
        const record = await env.LICENSES.get("license:" + KEY, "json");
        record.status = "expired";
        await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
      }, status: 403, code: "headless_ai_requires_ultra", message: REQUIRES_ULTRA_MESSAGE },
      { name: "refunded", setup: async (env, created) => {
        await makeUltra(env, KEY, created);
        const record = await env.LICENSES.get("license:" + KEY, "json");
        record.status = "refunded";
        await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
      }, status: 403, code: "headless_ai_requires_ultra", message: REQUIRES_ULTRA_MESSAGE },
    ];
    for (const item of cases) {
      const { env, silos } = await makeEnv();
      const created = await register(env, KEY);
      env.HEADLESS_AI_ULTRA_ENABLED = "on";
      env.AI = mockAi(() => { throw new Error("AI.run must not be called"); });
      await item.setup(env, created);
      const ended = item.name === "revoked" || item.name === "expired" || item.name === "refunded";
      if (ended) {
        // Auth rejects a revoked key, so initialize the silo while the key is
        // still usable, then re-apply the ended status for the queue check.
        const record = await env.LICENSES.get("license:" + KEY, "json");
        const endedStatus = record.status;
        record.status = "active";
        await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
        await mcp(env, KEY, "tasks", { action: "list" });
        record.status = endedStatus;
        await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
      }
      const mcpRefused = ended
        ? await siloTool(env, silos, created.license_id, "queue", { request: item.name + " deepseek", assigned_ai: "CloudDeepSeek" })
        : await mcp(env, KEY, "tasks", { action: "queue", request: item.name + " deepseek", assigned_ai: "CloudDeepSeek" });
      assert.equal(mcpRefused.isError, true, item.name + " " + mcpRefused.text);
      assert.equal(mcpRefused.status, item.status, item.name);
      if (!ended) assert.equal(mcpRefused.body.result.data.error, item.code, item.name);
      else assert.equal(mcpRefused.error, item.code, item.name);
      const visible = item.message.replace(/\s+/g, "\\s+");
      assert.match(mcpRefused.text, new RegExp(visible));
      if (!ended) {
        const restRefused = await restQueue(env, KEY, { action: "queue", request: item.name + " glm", assigned_ai: "CloudGLM" });
        assert.equal(restRefused.status, item.status, item.name + " rest");
        assert.equal(restRefused.body.result.data.error, item.code, item.name + " rest");
        assert.match(restRefused.text, new RegExp(visible));
      }
      assert.equal(sqlOf(silos, created.license_id).all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0, item.name);
    }
  });

  it("returns 503 when the AI binding is missing and creates no task", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    delete env.AI;
    const refused = await mcp(env, KEY, "tasks", { action: "queue", request: "No binding", assigned_ai: "CloudDeepSeek" });
    assert.equal(refused.isError, true, refused.text);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.result.data.error, "headless_ai_unavailable");
    assert.match(refused.text, /temporarily unavailable/);
    const rest = await restQueue(env, KEY, { action: "queue", request: "No binding rest", assigned_ai: "CloudGLM" });
    assert.equal(rest.status, 503);
    assert.match(rest.text, /temporarily unavailable/);
    assert.equal(sqlOf(silos, created.license_id).all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0);
  });

  it("blocks a queued Ultra task when the flag turns off or the worker disappears", async () => {
    const flagOff = await makeEnv();
    const createdFlag = await register(flagOff.env, KEY);
    await makeUltra(flagOff.env, KEY, createdFlag);
    flagOff.env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const flagAi = mockAi(() => { throw new Error("AI.run must not be called"); });
    flagOff.env.AI = flagAi;
    await mcp(flagOff.env, KEY, "tasks", { action: "queue", request: "Queued then flag off", assigned_ai: "CloudDeepSeek" });
    flagOff.env.HEADLESS_AI_ULTRA_ENABLED = "off";
    await fireAlarm(flagOff.silos, createdFlag.license_id);
    assert.equal(flagAi.calls.length, 0);
    const flagSql = sqlOf(flagOff.silos, createdFlag.license_id);
    assert.equal(flagSql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "blocked");
    const flagGet = await mcp(flagOff.env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(flagGet.text, /temporarily unavailable/);

    const missing = await makeEnv();
    const createdMissing = await register(missing.env, KEY);
    await makeUltra(missing.env, KEY, createdMissing);
    missing.env.HEADLESS_AI_ULTRA_ENABLED = "on";
    missing.env.AI = mockAi(() => { throw new Error("AI.run must not be called"); });
    await mcp(missing.env, KEY, "tasks", { action: "queue", request: "Queued then worker gone", assigned_ai: "CloudGLM" });
    delete missing.env.AI;
    await fireAlarm(missing.silos, createdMissing.license_id);
    const missingSql = sqlOf(missing.silos, createdMissing.license_id);
    assert.equal(missingSql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "blocked");
    const missingGet = await mcp(missing.env, KEY, "tasks", { action: "get", task_no: 1 });
    const missingList = await mcp(missing.env, KEY, "tasks", { action: "list" });
    assert.match(missingGet.text, /temporarily unavailable/);
    assert.match(missingList.text, /blocked/);
    const usage = await missing.env.__testShared.db.all(`SELECT credits_used FROM headless_monthly_usage`);
    assert.equal(usage.length, 0);
  });

  it("leaves Claude, Codex, and Gemini queueing unchanged", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    env.AI = mockAi(() => { throw new Error("AI.run must not be called"); });
    for (const vendor of ["Claude", "Codex", "Gemini"]) {
      const queued = await mcp(env, KEY, "tasks", {
        action: "queue",
        request: vendor + " stays queued",
        assigned_ai: vendor,
      });
      assert.equal(queued.isError, false, queued.text);
      assert.equal(queued.status, 200);
    }
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks")[0].n, 3);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks WHERE status = 'inbox'")[0].n, 3);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
  });

  it("does not run or charge an unapproved scheduled Ultra DeepSeek task", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    const future = "2999-01-01T00:00:00.000Z";
    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Unapproved scheduled DeepSeek",
      assigned_ai: "CloudDeepSeek",
      needs_approval: true,
      next_run_at: future,
    });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    const before = sql.all("SELECT status, needs_approval, approved_at, next_run_at FROM tasks WHERE task_no = 1")[0];
    assert.equal(before.status, "needs_approval");
    assert.equal(Number(before.needs_approval), 1);
    assert.equal(before.approved_at, null);
    const past = "2000-01-01T00:00:00.000Z";
    sql.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = 1`, [past]);
    await seedDueIndex(env, sql, created.license_id, past);
    const { runDueCrons } = await import("../v1/server.js");
    await runDueCrons(env);
    await fireAlarm(silos, created.license_id);
    const after = sql.all("SELECT status, needs_approval, approved_at, next_run_at FROM tasks WHERE task_no = 1")[0];
    assert.equal(after.status, "needs_approval");
    assert.equal(Number(after.needs_approval), 1);
    assert.equal(after.approved_at, null);
    assert.equal(after.next_run_at, past);
    assert.equal((await env.__testShared.db.all(
      `SELECT * FROM cron_index WHERE license_id = ?`,
      [created.license_id],
    )).length, 0);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
    assert.equal(ai.calls.length, 0);
    const usage = await env.__testShared.db.all(`SELECT credits_used FROM headless_monthly_usage`);
    assert.equal(usage.length, 0);
  });

  it("keeps an approved future scheduled task scheduled instead of running it", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    const future = "2999-01-01T00:00:00.000Z";
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Approve but keep scheduled",
      assigned_ai: "CloudDeepSeek",
      needs_approval: true,
      next_run_at: future,
    });
    const approved = await mcp(env, KEY, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved for later",
      approve: true,
    });
    assert.equal(approved.isError, false, approved.text);
    const sql = sqlOf(silos, created.license_id);
    const row = sql.all("SELECT status, needs_approval, approved_at, next_run_at FROM tasks WHERE task_no = 1")[0];
    assert.equal(row.status, "scheduled");
    assert.equal(Number(row.needs_approval), 0);
    assert.equal(!!row.approved_at, true);
    assert.equal(row.next_run_at, future);
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "scheduled");
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
    assert.equal(ai.calls.length, 0);
    const usage = await env.__testShared.db.all(`SELECT credits_used FROM headless_monthly_usage`);
    assert.equal(usage.length, 0);
  });

  it("does not let 50 overdue unapproved tasks on one license delay another license", async () => {
    const { env, silos } = await makeEnv();
    const createdA = await register(env, KEY);
    const keyB = "FL-ULTRA-BBBB";
    const createdB = await register(env, keyB);
    const older = "2000-01-01T00:00:00.000Z";
    const newer = "2000-01-02T00:00:00.000Z";
    const future = "2999-01-01T00:00:00.000Z";
    for (let i = 0; i < 50; i++) {
      const queued = await mcp(env, KEY, "tasks", {
        action: "queue",
        request: "Unapproved overdue " + i,
        assigned_ai: "Claude",
        needs_approval: true,
        next_run_at: future,
        force: true,
      });
      assert.equal(queued.isError, false, queued.text);
    }
    const sqlA = sqlOf(silos, createdA.license_id);
    sqlA.run(`UPDATE tasks SET next_run_at = ?`, [older]);
    await seedDueIndex(env, sqlA, createdA.license_id, older);
    const queuedB = await mcp(env, keyB, "tasks", {
      action: "queue",
      request: "Approved due on B",
      assigned_ai: "Claude",
      next_run_at: future,
    });
    assert.equal(queuedB.isError, false, queuedB.text);
    const sqlB = sqlOf(silos, createdB.license_id);
    sqlB.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = 1`, [newer]);
    await env.__testShared.db.run(
      `UPDATE cron_index SET next_run_at = ? WHERE license_id = ?`,
      [newer, createdB.license_id],
    );
    const { runDueCrons } = await import("../v1/server.js");
    const first = await runDueCrons(env);
    assert.equal(first.due, 50);
    assert.equal(sqlB.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "scheduled");
    const second = await runDueCrons(env);
    assert.equal(second.due, 1);
    assert.equal(sqlB.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "inbox");
    assert.equal(sqlA.all("SELECT COUNT(*) AS n FROM tasks WHERE status = 'needs_approval'")[0].n, 50);
  });

  it("fires an unapproved overdue task after it is approved", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi();
    env.AI = ai;
    const future = "2999-01-01T00:00:00.000Z";
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Approve after due",
      assigned_ai: "CloudDeepSeek",
      needs_approval: true,
      next_run_at: future,
    });
    const sql = sqlOf(silos, created.license_id);
    const past = "2000-01-01T00:00:00.000Z";
    sql.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = 1`, [past]);
    await seedDueIndex(env, sql, created.license_id, past);
    const { runDueCrons } = await import("../v1/server.js");
    await runDueCrons(env);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "needs_approval");
    assert.equal((await env.__testShared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
    const approved = await mcp(env, KEY, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved after due",
      approve: true,
    });
    assert.equal(approved.isError, false, approved.text);
    await fireAlarm(silos, created.license_id);
    await runDueCrons(env);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    assert.equal(sql.all("SELECT next_run_at FROM tasks WHERE task_no = 1")[0].next_run_at, null);
    const claims = await env.__testShared.db.all(`SELECT status FROM headless_usage_claims`);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].status, "consumed");
    const usage = await env.__testShared.db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(Number(usage[0].credits_used), 1);
    assert.equal((await env.__testShared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
  });

  it("runs a one-time DeepSeek task created with a past schedule exactly once", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi();
    env.AI = ai;
    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "DeepSeek already due when created",
      assigned_ai: "CloudDeepSeek",
      next_run_at: "2000-01-01T00:00:00.000Z",
    });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    const row = sql.all("SELECT status, next_run_at FROM tasks WHERE task_no = 1")[0];
    assert.equal(row.status, "inbox");
    assert.equal(row.next_run_at, null);
    assert.equal((await env.__testShared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
    await fireAlarm(silos, created.license_id);
    const { runDueCrons } = await import("../v1/server.js");
    await runDueCrons(env);
    await fireAlarm(silos, created.license_id);
    await runDueCrons(env);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    assert.equal(sql.all("SELECT next_run_at FROM tasks WHERE task_no = 1")[0].next_run_at, null);
    const claims = await env.__testShared.db.all(`SELECT status FROM headless_usage_claims`);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].status, "consumed");
    const usage = await env.__testShared.db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(Number(usage[0].credits_used), 1);
    assert.equal((await env.__testShared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
  });

  it("runs an overdue DeepSeek task once when approve and another_round arrive together", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi();
    env.AI = ai;
    const future = "2999-01-01T00:00:00.000Z";
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "DeepSeek approve and rerun",
      assigned_ai: "CloudDeepSeek",
      needs_approval: true,
      next_run_at: future,
    });
    const sql = sqlOf(silos, created.license_id);
    const past = "2000-01-01T00:00:00.000Z";
    sql.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = 1`, [past]);
    await seedDueIndex(env, sql, created.license_id, past);
    const { runDueCrons } = await import("../v1/server.js");
    await runDueCrons(env);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "needs_approval");
    const noted = await mcp(env, KEY, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved and start another round",
      approve: true,
      another_round: true,
    });
    assert.equal(noted.isError, false, noted.text);
    const after = sql.all("SELECT status, round, next_run_at, needs_approval FROM tasks WHERE task_no = 1")[0];
    assert.equal(after.status, "inbox");
    assert.equal(Number(after.round), 2);
    assert.equal(after.next_run_at, null);
    assert.equal(Number(after.needs_approval), 0);
    await fireAlarm(silos, created.license_id);
    await runDueCrons(env);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    assert.equal(sql.all("SELECT next_run_at FROM tasks WHERE task_no = 1")[0].next_run_at, null);
    const claims = await env.__testShared.db.all(`SELECT status FROM headless_usage_claims`);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].status, "consumed");
    const usage = await env.__testShared.db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(Number(usage[0].credits_used), 1);
    assert.equal((await env.__testShared.db.all(`SELECT * FROM cron_index WHERE license_id = ?`, [created.license_id])).length, 0);
  });

  it("keeps only a future run when an overdue recurring task is approved", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi();
    env.AI = ai;
    const future = "2999-01-01T00:00:00.000Z";
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Recurring approve after due",
      assigned_ai: "CloudDeepSeek",
      needs_approval: true,
      next_run_at: future,
      recurrence_rule: "daily",
    });
    const sql = sqlOf(silos, created.license_id);
    const past = "2000-01-01T00:00:00.000Z";
    sql.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = 1`, [past]);
    const approved = await mcp(env, KEY, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved recurring",
      approve: true,
    });
    assert.equal(approved.isError, false, approved.text);
    const afterApprove = sql.all("SELECT status, next_run_at FROM tasks WHERE task_no = 1")[0];
    assert.equal(afterApprove.status, "inbox");
    assert.equal(String(afterApprove.next_run_at) > new Date().toISOString(), true);
    assert.notEqual(afterApprove.next_run_at, past);
    await fireAlarm(silos, created.license_id);
    const { runDueCrons } = await import("../v1/server.js");
    await runDueCrons(env);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    const done = sql.all("SELECT status, next_run_at FROM tasks WHERE task_no = 1")[0];
    assert.equal(done.status, "done");
    assert.equal(String(done.next_run_at) > new Date().toISOString(), true);
    const indexed = await env.__testShared.db.all(
      `SELECT next_run_at FROM cron_index WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(indexed.length, 1);
    assert.equal(String(indexed[0].next_run_at) > new Date().toISOString(), true);
    assert.notEqual(indexed[0].next_run_at, past);
  });

  it("reindexes an approved future task and an unarchived scheduled task", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const future = "2999-01-01T00:00:00.000Z";
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Approve future after skip",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: future,
    });
    const sql = sqlOf(silos, created.license_id);
    const approved = await mcp(env, KEY, "tasks", {
      action: "note",
      task_no: 1,
      body: "Approved for later",
      approve: true,
    });
    assert.equal(approved.isError, false, approved.text);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "scheduled");
    const taskId = sql.all("SELECT id FROM tasks WHERE task_no = 1")[0].id;
    const rows = await env.__testShared.db.all(
      `SELECT status, next_run_at FROM cron_index WHERE license_id = ? AND task_id = ?`,
      [created.license_id, taskId],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "scheduled");
    assert.equal(rows[0].next_run_at, future);

    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Archive then restore",
      assigned_ai: "Claude",
      next_run_at: future,
      force: true,
    });
    const archived = await mcp(env, KEY, "tasks", { action: "archive", task_no: 2 });
    assert.equal(archived.isError, false, archived.text);
    const restored = await mcp(env, KEY, "tasks", { action: "unarchive", task_no: 2 });
    assert.equal(restored.isError, false, restored.text);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "scheduled");
    const restoredId = sql.all("SELECT id FROM tasks WHERE task_no = 2")[0].id;
    const restoredIndex = await env.__testShared.db.all(
      `SELECT status, next_run_at FROM cron_index WHERE license_id = ? AND task_id = ?`,
      [created.license_id, restoredId],
    );
    assert.equal(restoredIndex.length, 1);
    assert.equal(restoredIndex[0].next_run_at, future);
  });

  it("does not reindex an overdue unapproved task when it is unarchived", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const future = "2999-01-01T00:00:00.000Z";
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "Unapproved overdue archive",
      assigned_ai: "Claude",
      needs_approval: true,
      next_run_at: future,
    });
    const sql = sqlOf(silos, created.license_id);
    const past = "2000-01-01T00:00:00.000Z";
    sql.run(`UPDATE tasks SET next_run_at = ? WHERE task_no = 1`, [past]);
    const archived = await mcp(env, KEY, "tasks", { action: "archive", task_no: 1 });
    assert.equal(archived.isError, false, archived.text);
    const restored = await mcp(env, KEY, "tasks", { action: "unarchive", task_no: 1 });
    assert.equal(restored.isError, false, restored.text);
    const row = sql.all("SELECT status, needs_approval, approved_at, next_run_at FROM tasks WHERE task_no = 1")[0];
    assert.equal(row.status, "needs_approval");
    assert.equal(Number(row.needs_approval), 1);
    assert.equal(row.approved_at, null);
    assert.equal(row.next_run_at, past);
    assert.equal((await env.__testShared.db.all(
      `SELECT * FROM cron_index WHERE license_id = ?`,
      [created.license_id],
    )).length, 0);
  });
});
