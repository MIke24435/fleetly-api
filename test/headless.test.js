import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { flushSilo, makeEnv, sqlOf, ADMIN_KEY } from "../v1/harness.js";
import {
  canonicalHostedName,
  headlessModel,
  isHeadlessAllowed,
  isHeadlessAssignee,
  parseHeadlessResponse,
  stripThinkWrappers,
  headlessMaxTokens,
} from "../v1/headless.js";

const KEY = "FL-HEAD-AAAA";
const OTHER = "FL-HEAD-BBBB";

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
        choices: [{
          message: {
            content: "<think>internal reasoning</think>\nFinal deliverable text",
            reasoning_content: "must never be saved",
          },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 21, completion_tokens: 8 },
      };
    },
  };
}

function captureFetch(env) {
  const calls = [];
  env.RESEND_API_KEY = "re_test";
  env.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body });
    return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
  };
  return calls;
}

function siloOf(silos, licenseId) {
  return silos.get(licenseId).silo;
}

async function fireAlarm(silos, licenseId) {
  await siloOf(silos, licenseId).alarm();
  await flushSilo(silos, licenseId);
}

describe("headless CloudDeepSeek worker", { concurrency: false }, () => {
  it("gates on the AI binding and the env allowlist", () => {
    const ai = mockAi();
    assert.equal(isHeadlessAllowed({}, "lic-1"), false);
    assert.equal(isHeadlessAllowed({ AI: ai }, "lic-1"), false);
    assert.equal(isHeadlessAllowed({ AI: ai, HEADLESS_AI_ALLOWED_LICENSES: "" }, "lic-1"), false);
    assert.equal(isHeadlessAllowed({ AI: ai, HEADLESS_AI_ALLOWED_LICENSES: " lic-1 , lic-2 " }, "lic-1"), true);
    assert.equal(isHeadlessAllowed({ HEADLESS_AI_ALLOWED_LICENSES: "lic-1" }, "lic-1"), false);
    assert.equal(isHeadlessAllowed({ AI: ai, HEADLESS_AI_ALLOWED_LICENSES: "lic-1" }, "lic-9"), false);
    assert.equal(headlessMaxTokens({ HEADLESS_AI_MAX_TOKENS: "12" }), 1024);
    assert.equal(headlessMaxTokens({ HEADLESS_AI_MAX_TOKENS: "999999" }), 48000);
    assert.equal(stripThinkWrappers("<think>secret</think>\nAnswer"), "Answer");
    assert.equal(stripThinkWrappers("<think>reasoning without closing tag"), "");
    assert.equal(stripThinkWrappers("Keep this\n<THINK>truncated"), "Keep this");
    const parsed = parseHeadlessResponse({
      choices: [{ message: { content: "<think>x</think>\nDone work", reasoning_content: "nope" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    });
    assert.equal(parsed.text, "Done work");
    assert.equal(parsed.inputTokens, 3);
    assert.equal(parseHeadlessResponse({ response: "legacy" }).text, "legacy");
    assert.equal(canonicalHostedName("glm"), "CloudGLM");
    assert.equal(canonicalHostedName("CGLM"), "CloudGLM");
    assert.equal(canonicalHostedName("cds"), "CloudDeepSeek");
    assert.equal(canonicalHostedName("CDeepSeek"), "CloudDeepSeek");
    assert.equal(canonicalHostedName("Claude"), "Claude");
    assert.equal(isHeadlessAssignee({}, "GLM"), true);
    assert.equal(isHeadlessAssignee({}, "cds"), true);
    assert.equal(isHeadlessAssignee({ HEADLESS_AI_NAMES: "CloudDeepSeek" }, "CloudGLM"), false);
    assert.equal(headlessModel({}, "CloudDeepSeek"), "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    assert.equal(headlessModel({ HEADLESS_AI_MODEL: "@cf/custom/deepseek" }, "CDS"), "@cf/custom/deepseek");
    assert.equal(headlessModel({ HEADLESS_AI_MODEL: "@cf/custom/deepseek" }, "CloudGLM"), "@cf/zai-org/glm-5.3");
    assert.equal(headlessModel({ HEADLESS_AI_GLM_MODEL: "@cf/zai-org/glm-5.3-flash" }, "GLM"), "@cf/zai-org/glm-5.3-flash");
    assert.equal(parseHeadlessResponse({
      choices: [{ message: { content: "partial" }, finish_reason: "LENGTH" }],
    }).finishReason, "LENGTH");
    let nested = { text: "too deep" };
    for (let i = 0; i < 10; i++) nested = { content: nested };
    assert.equal(parseHeadlessResponse({
      choices: [{ message: { content: nested }, finish_reason: "stop" }],
    }).text, "");
    const glmParsed = parseHeadlessResponse({
      choices: [{
        message: {
          content: "<think>hidden</think>\nGLM deliverable",
          reasoning_content: "glm reasoning must never be saved",
          reasoning: "also hidden",
          thinking: "still hidden",
        },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 11, completion_tokens: 5, reasoning_tokens: 9 },
    });
    assert.equal(glmParsed.text, "GLM deliverable");
    assert.equal(glmParsed.inputTokens, 11);
    assert.equal(parseHeadlessResponse({
      choices: [{
        message: {
          content: [
            { type: "reasoning", text: "chain of thought" },
            { type: "text", text: "Visible GLM answer" },
          ],
          reasoning_content: "nope",
        },
        finish_reason: "stop",
      }],
    }).text, "Visible GLM answer");
    assert.equal(parseHeadlessResponse({
      choices: [{ message: { content: "", reasoning_content: "only reasoning" }, finish_reason: "stop" }],
    }).text, "");
  });

  it("does not enqueue or call AI.run for a non-allowed license", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    env.HEADLESS_AI_ALLOWED_LICENSES = "some-other-license";
    const queued = await mcp(env, KEY, "tasks", {
      action: "create",
      request: "Write a haiku",
      assigned_to: "CloudDeepSeek",
    });
    assert.equal(queued.isError, true, queued.text);
    assert.equal(queued.status, 503);
    assert.match(queued.text, /temporarily unavailable/);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
  });

  it("enqueues, decrypts, strips reasoning, completes, and alerts for an allowed license", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const ai = mockAi();
    env.AI = ai;
    env.HEADLESS_AI_ALLOWED_LICENSES = " " + created.license_id + " ";
    const fetches = captureFetch(env);
    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      fallback_method: "email",
      fallback_email: "alerts@example.com",
    });

    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "PLAINTEXT-TITLE",
      prompt: "PLAINTEXT-INSTRUCTIONS",
      assigned_ai: "clouddeepseek",
    });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    const stored = sql.all("SELECT request, prompt, status FROM tasks WHERE task_no = 1")[0];
    assert.equal(String(stored.request).startsWith("enc:"), true);
    assert.equal(String(stored.prompt).startsWith("enc:"), true);
    assert.equal(stored.status, "inbox");
    const jobs = sql.all("SELECT * FROM headless_jobs");
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, "queued");
    const alarmAt = await siloOf(silos, created.license_id).ctx.storage.getAlarm();
    assert.equal(typeof alarmAt, "number");
    assert.ok(alarmAt > Date.now() - 50);

    await mcp(env, KEY, "tasks", { action: "note", task_no: 1, body: "PLAINTEXT-NOTE" });
    await fireAlarm(silos, created.license_id);

    assert.equal(ai.calls.length, 1);
    assert.equal(ai.calls[0].model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    assert.equal(ai.calls[0].input.max_tokens, 48000);
    const user = ai.calls[0].input.messages.find(msg => msg.role === "user").content;
    const system = ai.calls[0].input.messages.find(msg => msg.role === "system").content;
    assert.match(system, /CloudDeepSeek/);
    assert.match(system, /ONLY the final deliverable/);
    assert.match(user, /PLAINTEXT-TITLE/);
    assert.match(user, /PLAINTEXT-INSTRUCTIONS/);
    assert.match(user, /PLAINTEXT-NOTE/);
    assert.equal(user.includes("enc:"), false);
    assert.equal(JSON.stringify(ai.calls[0]).includes("must never be saved"), false);

    const done = sql.all("SELECT status, result_md, completed_by FROM tasks WHERE task_no = 1")[0];
    assert.equal(done.status, "done");
    assert.equal(String(done.result_md).startsWith("enc:"), true);
    assert.equal(String(done.result_md).includes("Final deliverable text"), false);
    assert.equal(String(done.result_md).includes("internal reasoning"), false);
    const job = sql.all("SELECT * FROM headless_jobs")[0];
    assert.equal(job.status, "done");
    assert.equal(job.input_tokens, 21);
    assert.equal(job.output_tokens, 8);
    assert.ok(job.latency_ms >= 0);
    assert.ok(job.completed_at);

    const read = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(read.text, /Final deliverable text/);
    assert.equal(read.text.includes("internal reasoning"), false);
    assert.equal(read.text.includes("must never be saved"), false);

    assert.ok(fetches.some(call => String(call.url).includes("resend")), JSON.stringify(fetches));
    const log = sql.all("SELECT status, channel FROM notify_log WHERE task_no = 1")[0];
    assert.equal(log.status, "sent");
    assert.equal(log.channel, "email");
  });

  it("enqueues on update and reopen for CloudDeepSeek", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.AI = mockAi();
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    await mcp(env, KEY, "tasks", { action: "queue", request: "Reassign me", assigned_ai: "Claude" });
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);

    const updated = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "CloudDeepSeek" });
    assert.equal(updated.isError, false, updated.text);
    assert.equal(sql.all("SELECT status FROM headless_jobs")[0].status, "queued");

    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");

    const reopened = await mcp(env, KEY, "tasks", { action: "reopen", task_no: 1, assigned_ai: "CloudDeepSeek" });
    assert.equal(reopened.isError, false, reopened.text);
    const jobs = sql.all("SELECT status FROM headless_jobs ORDER BY created_at, id");
    assert.equal(jobs.length, 2);
    assert.equal(jobs[1].status, "queued");
  });

  it("marks empty and truncated responses failed and blocked, never done", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi((model, input, n) => {
      if (n === 1) {
        return { choices: [{ message: { content: "   " }, finish_reason: "stop" }] };
      }
      return {
        choices: [{ message: { content: "partial answer" }, finish_reason: "length" }],
        usage: { prompt_tokens: 4, completion_tokens: 9 },
      };
    });

    await mcp(env, KEY, "tasks", { action: "queue", request: "Empty please", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "blocked");
    assert.equal(sql.all("SELECT status, error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 1)")[0].error, "empty_response");

    await mcp(env, KEY, "tasks", { action: "queue", request: "Truncate please", assigned_ai: "CloudDeepSeek", force: true });
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "blocked");
    const truncated = sql.all("SELECT status, error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 2)")[0];
    assert.equal(truncated.status, "failed");
    assert.equal(truncated.error, "truncated_max_tokens");
    assert.equal(sql.all("SELECT status FROM tasks WHERE status = 'done'").length, 0);
  });

  it("fails monthly and prompt caps without calling AI.run", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.HEADLESS_AI_MONTHLY_TASK_CAP = "1";
    await mcp(env, KEY, "tasks", { action: "queue", request: "Cap seed", assigned_ai: "Claude" });
    const sql = sqlOf(silos, created.license_id);
    sql.run(
      `INSERT INTO headless_jobs (id, task_id, status, model, created_at, completed_at)
       VALUES ('seed-done', 'seed-task', 'done', 'model', ?, ?)`,
      [new Date().toISOString(), new Date().toISOString()],
    );
    await mcp(env, KEY, "tasks", { action: "queue", request: "Over cap", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "blocked");
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE status = 'failed'")[0].error, "monthly_headless_cap_reached");

    env.HEADLESS_AI_MONTHLY_TASK_CAP = "100";
    env.HEADLESS_AI_PROMPT_CHAR_CAP = "8";
    await mcp(env, KEY, "tasks", { action: "queue", request: "This prompt is too large", assigned_ai: "CloudDeepSeek", force: true });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 0);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 3")[0].status, "blocked");
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 3)")[0].error, "prompt_too_large");
  });

  it("deduplicates active jobs and recovers when AI.run throws", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi(() => { throw new Error("provider_down"); });
    await mcp(env, KEY, "tasks", { action: "queue", request: "Dedupe me", assigned_ai: "CloudDeepSeek" });
    await mcp(env, KEY, "tasks", { action: "update", task_no: 1, priority: "high" });
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs WHERE status IN ('queued', 'running')")[0].n, 1);

    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "blocked");
    const job = sql.all("SELECT status, error FROM headless_jobs")[0];
    assert.equal(job.status, "failed");
    assert.equal(job.error, "ai_run_failed");
  });

  it("fails unclosed think-only output as empty_response and blocks the task", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi(() => ({
      choices: [{
        message: { content: "<think>reasoning without closing tag" },
        finish_reason: "stop",
      }],
    }));
    await mcp(env, KEY, "tasks", { action: "queue", request: "Unclosed think", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "blocked");
    const job = sql.all("SELECT status, error FROM headless_jobs")[0];
    assert.equal(job.status, "failed");
    assert.equal(job.error, "empty_response");
    assert.equal(sql.all("SELECT status FROM tasks WHERE status = 'done'").length, 0);
  });

  it("does not clobber a task archived or reassigned during AI.run", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;

    env.AI = mockAi(async () => {
      const archived = await mcp(env, KEY, "tasks", { action: "archive", task_no: 1 });
      assert.equal(archived.isError, false, archived.text);
      return {
        choices: [{ message: { content: "Should not be saved" }, finish_reason: "stop" }],
      };
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "Archive mid success", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "archived");
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 1)")[0].error, "task_changed_midflight");

    env.AI = mockAi(async () => {
      const archived = await mcp(env, KEY, "tasks", { action: "archive", task_no: 2 });
      assert.equal(archived.isError, false, archived.text);
      throw new Error("provider_down");
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "Archive mid failure", assigned_ai: "CloudDeepSeek", force: true });
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "archived");
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 2)")[0].error, "task_changed_midflight");

    env.AI = mockAi(async () => {
      const moved = await mcp(env, KEY, "tasks", { action: "update", task_no: 3, assigned_ai: "Muse" });
      assert.equal(moved.isError, false, moved.text);
      return {
        choices: [{ message: { content: "CloudDeepSeek should not complete this" }, finish_reason: "stop" }],
      };
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "Reassign midflight", assigned_ai: "CloudDeepSeek", force: true });
    await fireAlarm(silos, created.license_id);
    const reassigned = sql.all("SELECT status, assigned_ai, result_md FROM tasks WHERE task_no = 3")[0];
    assert.equal(reassigned.assigned_ai, "Muse");
    assert.notEqual(reassigned.status, "done");
    assert.notEqual(reassigned.status, "blocked");
    assert.equal(reassigned.result_md, null);
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 3)")[0].error, "task_changed_midflight");
  });

  it("does not let license B inherit license A's allowlist", async () => {
    const { env, silos } = await makeEnv();
    const a = await register(env, KEY);
    const b = await register(env, OTHER);
    const ai = mockAi(() => { throw new Error("AI.run must not be called"); });
    env.AI = ai;
    env.HEADLESS_AI_ALLOWED_LICENSES = a.license_id;
    const refused = await mcp(env, OTHER, "tasks", { action: "queue", request: "Not yours", assigned_ai: "CloudDeepSeek" });
    assert.equal(refused.isError, true, refused.text);
    assert.equal(refused.status, 503);
    assert.equal(sqlOf(silos, b.license_id).all("SELECT COUNT(*) AS n FROM tasks")[0].n, 0);
    assert.equal(sqlOf(silos, b.license_id).all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 0);
    await fireAlarm(silos, b.license_id);
    assert.equal(ai.calls.length, 0);
  });

  it("runs CloudGLM on the shared runner and ignores GLM reasoning fields", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const ai = mockAi(() => ({
      id: "chatcmpl_glm",
      object: "chat.completion",
      model: "@cf/zai-org/glm-5.3",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: "<think>internal glm reasoning</think>\nGLM final deliverable",
          reasoning_content: "glm reasoning must never be saved",
        },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 18, completion_tokens: 7, reasoning_tokens: 12 },
    }));
    env.AI = ai;
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    const fetches = captureFetch(env);
    await mcp(env, KEY, "fleet", {
      action: "set_notifications",
      fallback_method: "email",
      fallback_email: "alerts@example.com",
    });

    const queued = await mcp(env, KEY, "tasks", {
      action: "queue",
      request: "GLM-TITLE",
      prompt: "GLM-INSTRUCTIONS",
      assigned_ai: "CloudGLM",
    });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT assigned_ai FROM tasks WHERE task_no = 1")[0].assigned_ai, "CloudGLM");
    const jobs = sql.all("SELECT * FROM headless_jobs");
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].model, "@cf/zai-org/glm-5.3");

    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(ai.calls[0].model, "@cf/zai-org/glm-5.3");
    const system = ai.calls[0].input.messages.find(msg => msg.role === "system").content;
    assert.match(system, /CloudGLM/);
    assert.match(system, /ONLY the final deliverable/);

    const done = sql.all("SELECT status, result_md, completed_by FROM tasks WHERE task_no = 1")[0];
    assert.equal(done.status, "done");
    assert.equal(String(done.result_md).startsWith("enc:"), true);
    const job = sql.all("SELECT * FROM headless_jobs")[0];
    assert.equal(job.status, "done");
    assert.equal(job.input_tokens, 18);
    assert.equal(job.output_tokens, 7);

    const read = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(read.text, /GLM final deliverable/);
    assert.equal(read.text.includes("internal glm reasoning"), false);
    assert.equal(read.text.includes("glm reasoning must never be saved"), false);
    assert.ok(fetches.some(call => String(call.url).includes("resend")), JSON.stringify(fetches));
  });

  it("shares one monthly hosted cap across CloudDeepSeek and CloudGLM", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    const ai = mockAi();
    env.AI = ai;
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.HEADLESS_AI_MONTHLY_TASK_CAP = "1";

    await mcp(env, KEY, "tasks", { action: "queue", request: "DeepSeek first", assigned_ai: "CloudDeepSeek" });
    await fireAlarm(silos, created.license_id);
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    assert.equal(ai.calls.length, 1);
    assert.equal(ai.calls[0].model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");

    await mcp(env, KEY, "tasks", { action: "queue", request: "GLM over shared cap", assigned_ai: "CloudGLM" });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 1);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "blocked");
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE task_id = (SELECT id FROM tasks WHERE task_no = 2)")[0].error, "monthly_headless_cap_reached");

    env.HEADLESS_AI_MONTHLY_TASK_CAP = "2";
    await mcp(env, KEY, "tasks", { action: "queue", request: "GLM under raised cap", assigned_ai: "GLM", force: true });
    await fireAlarm(silos, created.license_id);
    assert.equal(ai.calls.length, 2);
    assert.equal(ai.calls[1].model, "@cf/zai-org/glm-5.3");
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 3")[0].status, "done");
  });

  it("maps GLM, CGLM, CDS, and CDeepSeek aliases when queueing, listing, and searching", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.AI = mockAi();
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;

    const glm = await mcp(env, KEY, "tasks", { action: "queue", request: "Alias GLM task", assigned_ai: "glm" });
    assert.equal(glm.isError, false, glm.text);
    const cglm = await mcp(env, KEY, "tasks", { action: "queue", request: "Alias CGLM task", assigned_to: "CGLM", force: true });
    assert.equal(cglm.isError, false, cglm.text);
    const cds = await mcp(env, KEY, "tasks", { action: "queue", request: "Alias CDS task", assigned_ai: "CDS", force: true });
    assert.equal(cds.isError, false, cds.text);
    const cdeep = await mcp(env, KEY, "tasks", { action: "queue", request: "Alias CDeepSeek task", ai: "cdeepseek", force: true });
    assert.equal(cdeep.isError, false, cdeep.text);

    const sql = sqlOf(silos, created.license_id);
    assert.deepEqual(
      sql.all("SELECT assigned_ai FROM tasks ORDER BY task_no").map(row => row.assigned_ai),
      ["CloudGLM", "CloudGLM", "CloudDeepSeek", "CloudDeepSeek"],
    );
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM headless_jobs")[0].n, 4);
    assert.deepEqual(
      sql.all("SELECT model FROM headless_jobs ORDER BY created_at, id").map(row => row.model),
      [
        "@cf/zai-org/glm-5.3",
        "@cf/zai-org/glm-5.3",
        "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
        "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
      ],
    );

    const listGlm = await mcp(env, KEY, "tasks", { action: "search", query: "Alias", ai: "CGLM" });
    assert.equal(listGlm.isError, false, listGlm.text);
    assert.match(listGlm.text, /Alias GLM task/);
    assert.match(listGlm.text, /Alias CGLM task/);
    assert.equal(listGlm.text.includes("Alias CDS task"), false);

    const searchCds = await mcp(env, KEY, "tasks", { action: "search", query: "Alias", ai: "CDeepSeek" });
    assert.equal(searchCds.isError, false, searchCds.text);
    assert.match(searchCds.text, /Alias CDS task/);
    assert.match(searchCds.text, /Alias CDeepSeek task/);
    assert.equal(searchCds.text.includes("Alias GLM task"), false);

    const updated = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "cds" });
    assert.equal(updated.isError, false, updated.text);
    assert.equal(sql.all("SELECT assigned_ai FROM tasks WHERE task_no = 1")[0].assigned_ai, "CloudDeepSeek");
  });

  it("onboards CloudGLM beside CloudDeepSeek and rejects alias duplicate roster rows", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.AI = mockAi();
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;

    const deepseek = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "CloudDeepSeek" });
    assert.equal(deepseek.isError, false, deepseek.text);
    assert.match(deepseek.text, /Onboarded CloudDeepSeek/);
    const glm = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "glm" });
    assert.equal(glm.isError, false, glm.text);
    assert.match(glm.text, /Onboarded CloudGLM/);

    const roster = await mcp(env, KEY, "fleet", { action: "roster" });
    assert.equal(roster.isError, false, roster.text);
    assert.match(roster.text, /CloudDeepSeek/);
    assert.match(roster.text, /CloudGLM/);
    const sql = sqlOf(silos, created.license_id);
    const vendors = sql.all("SELECT vendor FROM connections WHERE status = 'active' ORDER BY vendor").map(row => row.vendor);
    assert.deepEqual(vendors, ["CloudDeepSeek", "CloudGLM"]);

    const duplicate = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "CGLM" });
    assert.equal(duplicate.isError, true, duplicate.text);
    assert.match(duplicate.text, /already on the roster/);
    assert.equal(sql.all("SELECT COUNT(*) AS n FROM connections WHERE status = 'active'")[0].n, 2);

    const queued = await mcp(env, KEY, "tasks", { action: "queue", request: "Roster GLM job", assigned_ai: "CGLM" });
    assert.equal(queued.isError, false, queued.text);
    assert.equal(sql.all("SELECT assigned_ai FROM tasks WHERE task_no = 1")[0].assigned_ai, "CloudGLM");
    const listed = await mcp(env, KEY, "tasks", { action: "list", vendor: "CGLM" });
    assert.equal(listed.isError, false, listed.text);
    assert.match(listed.text, /Roster GLM job/);
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");

    const cdsQueue = await mcp(env, KEY, "tasks", { action: "queue", request: "Roster CDS job", assigned_ai: "CDS", force: true });
    assert.equal(cdsQueue.isError, false, cdsQueue.text);
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status, assigned_ai FROM tasks WHERE task_no = 2")[0].assigned_ai, "CloudDeepSeek");
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 2")[0].status, "done");
  });

  it("G1 discards CloudDeepSeek output after mid-flight reassignment to CloudGLM", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi(async (model, input, n) => {
      if (n === 1) {
        const moved = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "CloudGLM" });
        assert.equal(moved.isError, false, moved.text);
        return { choices: [{ message: { content: "DeepSeek output must be discarded" }, finish_reason: "stop" }] };
      }
      return { choices: [{ message: { content: "CloudGLM completed the reassigned task" }, finish_reason: "stop" }] };
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "G1 reassign on success", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
    await fireAlarm(silos, created.license_id);
    const afterFirst = sql.all("SELECT status, assigned_ai, result_md, completed_by FROM tasks WHERE task_no = 1")[0];
    assert.equal(afterFirst.assigned_ai, "CloudGLM");
    assert.notEqual(afterFirst.status, "done");
    assert.notEqual(afterFirst.status, "blocked");
    assert.equal(afterFirst.result_md, null);
    const jobsAfterFirst = sql.all("SELECT status, model, error FROM headless_jobs ORDER BY created_at, id");
    assert.equal(jobsAfterFirst[0].status, "failed");
    assert.equal(jobsAfterFirst[0].error, "task_changed_midflight");
    assert.equal(jobsAfterFirst[1].status, "queued");
    assert.equal(jobsAfterFirst[1].model, "@cf/zai-org/glm-5.3");

    await fireAlarm(silos, created.license_id);
    const done = sql.all("SELECT status, assigned_ai, completed_by FROM tasks WHERE task_no = 1")[0];
    assert.equal(done.status, "done");
    assert.equal(done.assigned_ai, "CloudGLM");
    assert.equal(done.completed_by, "CloudGLM");
    const read = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(read.text, /CloudGLM completed the reassigned task/);
    assert.equal(read.text.includes("DeepSeek output must be discarded"), false);
  });

  it("G2 discards CloudGLM output after mid-flight reassignment to CDS", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi(async (model, input, n) => {
      if (n === 1) {
        const moved = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "CDS" });
        assert.equal(moved.isError, false, moved.text);
        return { choices: [{ message: { content: "GLM output must be discarded" }, finish_reason: "stop" }] };
      }
      return { choices: [{ message: { content: "CloudDeepSeek completed the reassigned task" }, finish_reason: "stop" }] };
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "G2 reassign on success", assigned_ai: "CloudGLM" });
    const sql = sqlOf(silos, created.license_id);
    await fireAlarm(silos, created.license_id);
    const afterFirst = sql.all("SELECT status, assigned_ai, result_md FROM tasks WHERE task_no = 1")[0];
    assert.equal(afterFirst.assigned_ai, "CloudDeepSeek");
    assert.notEqual(afterFirst.status, "done");
    assert.notEqual(afterFirst.status, "blocked");
    assert.equal(afterFirst.result_md, null);
    await fireAlarm(silos, created.license_id);
    const done = sql.all("SELECT status, assigned_ai, completed_by FROM tasks WHERE task_no = 1")[0];
    assert.equal(done.status, "done");
    assert.equal(done.completed_by, "CloudDeepSeek");
    const read = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(read.text, /CloudDeepSeek completed the reassigned task/);
    assert.equal(read.text.includes("GLM output must be discarded"), false);
  });

  it("G3 does not block when CloudDeepSeek throws after reassignment to glm", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi(async (model, input, n) => {
      if (n === 1) {
        const moved = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "glm" });
        assert.equal(moved.isError, false, moved.text);
        throw new Error("provider_down");
      }
      return { choices: [{ message: { content: "CloudGLM recovered the task" }, finish_reason: "stop" }] };
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "G3 reassign on throw", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
    await fireAlarm(silos, created.license_id);
    const afterFirst = sql.all("SELECT status, assigned_ai FROM tasks WHERE task_no = 1")[0];
    assert.equal(afterFirst.assigned_ai, "CloudGLM");
    assert.notEqual(afterFirst.status, "blocked");
    assert.notEqual(afterFirst.status, "done");
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE status = 'failed'")[0].error, "task_changed_midflight");
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    const read = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(read.text, /CloudGLM recovered the task/);
  });

  it("G4 does not block when CloudDeepSeek returns empty after reassignment to CGLM", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi(async (model, input, n) => {
      if (n === 1) {
        const moved = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "CGLM" });
        assert.equal(moved.isError, false, moved.text);
        return { choices: [{ message: { content: "   " }, finish_reason: "stop" }] };
      }
      return { choices: [{ message: { content: "CloudGLM finished after empty DeepSeek" }, finish_reason: "stop" }] };
    });
    await mcp(env, KEY, "tasks", { action: "queue", request: "G4 reassign on empty", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
    await fireAlarm(silos, created.license_id);
    const afterFirst = sql.all("SELECT status, assigned_ai FROM tasks WHERE task_no = 1")[0];
    assert.equal(afterFirst.assigned_ai, "CloudGLM");
    assert.notEqual(afterFirst.status, "blocked");
    assert.equal(sql.all("SELECT error FROM headless_jobs WHERE status = 'failed'")[0].error, "task_changed_midflight");
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status FROM tasks WHERE task_no = 1")[0].status, "done");
    const read = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(read.text, /CloudGLM finished after empty DeepSeek/);
  });

  it("G7 cancels a queued CloudDeepSeek job when reassigned to CloudGLM before the alarm", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env, KEY);
    env.HEADLESS_AI_ALLOWED_LICENSES = created.license_id;
    env.AI = mockAi((model) => ({
      choices: [{ message: { content: "Ran on " + model }, finish_reason: "stop" }],
    }));
    await mcp(env, KEY, "tasks", { action: "queue", request: "G7 queued reassignment", assigned_ai: "CloudDeepSeek" });
    const sql = sqlOf(silos, created.license_id);
    assert.equal(sql.all("SELECT status, model FROM headless_jobs")[0].model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    const moved = await mcp(env, KEY, "tasks", { action: "update", task_no: 1, assigned_ai: "CloudGLM" });
    assert.equal(moved.isError, false, moved.text);
    const jobs = sql.all("SELECT status, model, error FROM headless_jobs ORDER BY created_at, id");
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0].status, "failed");
    assert.equal(jobs[0].error, "task_changed_midflight");
    assert.equal(jobs[0].model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    assert.equal(jobs[1].status, "queued");
    assert.equal(jobs[1].model, "@cf/zai-org/glm-5.3");
    await fireAlarm(silos, created.license_id);
    assert.equal(sql.all("SELECT status, assigned_ai, completed_by FROM tasks WHERE task_no = 1")[0].completed_by, "CloudGLM");
    const read = await mcp(env, KEY, "tasks", { action: "get", task_no: 1 });
    assert.match(read.text, /Ran on @cf\/zai-org\/glm-5.3/);
    assert.equal(env.AI.calls.length, 1);
    assert.equal(env.AI.calls[0].model, "@cf/zai-org/glm-5.3");
  });
});
