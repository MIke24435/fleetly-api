import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, attachNamedAdmin } from "../v1/harness.js";

const ADMIN = "a-much-longer-admin-secret";
const ALLOWED = "fleetlybots+gemini@gmail.com";

function memoryKv() {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      if (!store.has(key)) return null;
      const value = store.get(key);
      if (type === "json") return JSON.parse(value);
      return value;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
  };
}

function emailTestEnv(resendCalls, extra) {
  return Object.assign({
    LICENSES: memoryKv(),
    ADMIN_SECRET: ADMIN,
    RESEND_API_KEY: "re_test_key",
    NOTION_TOKEN: "secret_test",
    FLEETLY_ENV: "production",
    AUDIT_CHAIN_KEY: "harness-audit-chain-key",
    AUDIT_DIGEST_TO: "audit-digest@example.test",
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes("api.resend.com")) {
        resendCalls.push({ url: u, body: init && init.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ id: "email_test_1" }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    },
  }, extra || {});
}

async function postJson(env, path, body, headers) {
  if (String(path) === "/api/email-task") await attachNamedAdmin(env, ADMIN_KEY);
  return worker.fetch(new Request("https://api.fleetlybots.com" + path, {
    method: "POST",
    headers: Object.assign({ "content-type": "application/json" }, headers || {}),
    body: JSON.stringify(body == null ? {} : body),
  }), env);
}

describe("email-task (EmailOnly delivery, Task #234)", { concurrency: false }, () => {
  it("rejects without a named admin key", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls);
    const secret = await postJson(env, "/api/email-task", {
      taskNumber: 235, to: ALLOWED, prompt: "Do the thing.",
    }, { "x-admin-secret": ADMIN });
    assert.equal(secret.status, 401);
    const missing = await postJson(env, "/api/email-task", {
      taskNumber: 235, to: ALLOWED, prompt: "Do the thing.",
    });
    assert.equal(missing.status, 401);
    assert.equal(resendCalls.length, 0);
  });

  it("validates taskNumber, to, and prompt", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls);
    const admin = { "x-admin-key": ADMIN_KEY };
    const noNumber = await postJson(env, "/api/email-task", { to: ALLOWED, prompt: "x" }, admin);
    assert.equal(noNumber.status, 400);
    const badTo = await postJson(env, "/api/email-task", { taskNumber: 235, to: "not-an-email", prompt: "x" }, admin);
    assert.equal(badTo.status, 400);
    const noPrompt = await postJson(env, "/api/email-task", { taskNumber: 235, to: ALLOWED, prompt: "  " }, admin);
    assert.equal(noPrompt.status, 400);
    assert.equal(resendCalls.length, 0);
  });

  it("rejects an address that is not on the allowlist", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls);
    const rejected = await postJson(env, "/api/email-task", {
      taskNumber: 235, to: "stranger@example.com", prompt: "Do the thing.",
    }, { "x-admin-key": ADMIN_KEY });
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json()).error, "recipient_rejected");
    await env.LICENSES.put("license:FL-MAIL-0001", JSON.stringify({
      email: "buyer@example.com", status: "active", plan: "template",
    }));
    const buyer = await postJson(env, "/api/email-task", {
      taskNumber: 235, key: "FL-MAIL-0001", to: "buyer@example.com", prompt: "Do the thing.",
    }, { "x-admin-key": ADMIN_KEY });
    assert.equal(buyer.status, 200);
    assert.equal(resendCalls.length, 1);
    assert.deepEqual(resendCalls[0].body.to, ["buyer@example.com"]);
    const audits = await env.__testShared.db.all("SELECT action, result FROM admin_audit WHERE action = 'legacy.email-task'");
    assert.equal(audits.some(row => row.result === "failed"), true);
    assert.equal(audits.some(row => row.result === "ok"), true);
    assert.equal(JSON.stringify(audits).includes("buyer@example.com"), false);
  });

  it("sends Task #N with the prompt and the Done reply instruction", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls);
    const res = await postJson(env, "/api/email-task", {
      taskNumber: 235,
      title: "Test task for Gemini",
      to: ALLOWED,
      prompt: "Summarize this page in one line.",
    }, { "x-admin-key": ADMIN_KEY });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.task, 235);
    assert.equal(body.to, undefined);
    assert.equal(resendCalls.length, 1);
    const sent = resendCalls[0].body;
    assert.equal(sent.subject, "Task #235");
    assert.deepEqual(sent.to, ["fleetlybots+gemini@gmail.com"]);
    assert.ok(sent.text.includes("Summarize this page in one line."));
    assert.ok(sent.text.includes("Done: Task #235"));
    assert.ok(sent.text.includes("fleetly+done@mail.grokbot.com"));
    assert.ok(sent.html.includes("Done: Task #235"));
  });

  it("returns 503 when Resend is not configured", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls, { RESEND_API_KEY: "" });
    const res = await postJson(env, "/api/email-task", {
      taskNumber: 235, to: ALLOWED, prompt: "x",
    }, { "x-admin-key": ADMIN_KEY });
    assert.equal(res.status, 503);
    assert.equal(resendCalls.length, 0);
  });
});
