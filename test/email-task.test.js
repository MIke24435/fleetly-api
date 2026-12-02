import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";

const ADMIN = "a-much-longer-admin-secret";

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
  return worker.fetch(new Request("https://api.fleetlybots.com" + path, {
    method: "POST",
    headers: Object.assign({ "content-type": "application/json" }, headers || {}),
    body: JSON.stringify(body == null ? {} : body),
  }), env);
}

describe("email-task (EmailOnly delivery, Task #234)", { concurrency: false }, () => {
  it("rejects without the admin secret", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls);
    const res = await postJson(env, "/api/email-task", {
      taskNumber: 235, to: "fleetlybots+gemini@gmail.com", prompt: "Do the thing.",
    });
    assert.equal(res.status, 401);
    assert.equal(resendCalls.length, 0);
  });

  it("validates taskNumber, to, and prompt", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls);
    const admin = { "x-admin-secret": ADMIN };
    const noNumber = await postJson(env, "/api/email-task", { to: "a@b.com", prompt: "x" }, admin);
    assert.equal(noNumber.status, 400);
    const badTo = await postJson(env, "/api/email-task", { taskNumber: 235, to: "not-an-email", prompt: "x" }, admin);
    assert.equal(badTo.status, 400);
    const noPrompt = await postJson(env, "/api/email-task", { taskNumber: 235, to: "a@b.com", prompt: "  " }, admin);
    assert.equal(noPrompt.status, 400);
    assert.equal(resendCalls.length, 0);
  });

  it("sends Task #N with the prompt and the Done reply instruction", async () => {
    const resendCalls = [];
    const env = emailTestEnv(resendCalls);
    const res = await postJson(env, "/api/email-task", {
      taskNumber: 235,
      title: "Test task for Gemini",
      to: "fleetlybots+gemini@gmail.com",
      prompt: "Summarize this page in one line.",
    }, { "x-admin-secret": ADMIN });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.task, 235);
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
      taskNumber: 235, to: "a@b.com", prompt: "x",
    }, { "x-admin-secret": ADMIN });
    assert.equal(res.status, 503);
    assert.equal(resendCalls.length, 0);
  });
});
