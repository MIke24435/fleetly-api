import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { flushSilo, makeEnv, sqlOf, ADMIN_KEY } from "../v1/harness.js";
import {
  CAP_REACHED_MESSAGE,
  CLAIM_LEASE_MS,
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
  it("leaves flag-off behavior unchanged for Ultra and non-Ultra licenses", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    await makeUltra(env, KEY, created);
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "Flag off ultra", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "inbox");
  });

  it("refuses a non-Ultra license when the flag is on", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ULTRA_ENABLED = "on";
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    await mcp(env, KEY, "tasks", { action: "queue", request: "Premium refused", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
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
    await mcp(env, KEY, "tasks", { action: "queue", request: "Over cap", assigned_ai: "CloudGLM" });
    await fireAlarm(silos, created.license_id);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "blocked");
    const note = sql.all("SELECT body_md FROM notes ORDER BY created_at DESC LIMIT 1")[0];
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 2)")[0].error, "monthly_headless_cap_reached");
    const usage = await env.__testShared.db.all(
      `SELECT credits_used FROM headless_monthly_usage WHERE license_id = ?`,
      [created.license_id],
    );
    assert.equal(Number(usage[0].credits_used), 1);
    assert.equal(CAP_REACHED_MESSAGE.includes("Monthly DeepSeek/GLM limit reached"), true);
    void note;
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
    await mcp(env, KEY, "tasks", { action: "queue", request: "DeepSeek after GLM", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sqlOf(silos, created.license_id).all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "blocked");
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
    await mcp(env, KEY, "tasks", { action: "queue", request: "KV cap blocks", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    await env.LICENSES.put("headless-ai:ultra-enabled", "off");
    await mcp(env, KEY, "tasks", { action: "queue", request: "KV flag off", assigned_ai: "CloudDeepSeek" });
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
    await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "D1 only",
      assigned_ai: "CloudDeepSeek",
      plan_tier: "ultra",
    });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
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
    const record = await env.LICENSES.get("license:" + KEY, "json");
    change(record);
    await env.LICENSES.put("license:" + KEY, JSON.stringify(record));
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
    const usage = await env.__testShared.db.all(`SELECT credits_used FROM headless_monthly_usage`);
    assert.equal(usage.length, 0);
    assert.notEqual(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
  }

  it("refuses an already queued task after the license is revoked", async () => {
    await refuseQueuedAfterLicenseChange(record => { record.status = "revoked"; });
  });

  it("refuses an already queued task after the license is expired", async () => {
    await refuseQueuedAfterLicenseChange(record => { record.status = "expired"; });
  });

  it("refuses an already queued task after the license is refunded", async () => {
    await refuseQueuedAfterLicenseChange(record => { record.status = "refunded"; });
  });

  it("refuses an already queued task when the Ultra plan is past_due", async () => {
    await refuseQueuedAfterLicenseChange(record => { record.plan_status = "past_due"; });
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
});
