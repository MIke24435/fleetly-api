import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { normalizeSignupSrc, SIGNUP_SRC_ALLOWLIST } from "../v1/signup-abuse.js";
import { TRIALS_OPEN_KV } from "../v1/trial-hold.js";

const PUBLIC = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We'll email your license key when trials open. The 30 days start when the key is sent.",
};
const SENT = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We emailed your license key. The 30 days start when the key is sent.",
};
const AFTER_OPEN = "2027-01-02T17:00:00.000Z";

async function signup(env, email, extra) {
  const payload = Object.assign({ email, name: extra && extra.name || "Src User" }, extra && extra.body || {});
  if (extra && Object.prototype.hasOwnProperty.call(extra, "src")) payload.src = extra.src;
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": extra && extra.ip || "203.0.113.60",
    },
    body: JSON.stringify(payload),
  }), env);
  return { status: res.status, body: await res.json() };
}

async function storedSignup(env, email) {
  const key = await env.LICENSES.get("license-email:" + String(email || "").trim().toLowerCase());
  const record = key ? await env.LICENSES.get("license:" + key, "json") : null;
  const pending = await env.LICENSES.get("trial-signup:" + String(email || "").trim().toLowerCase(), "json");
  return { key, record, pending };
}

function mockMail(env) {
  const sent = [];
  env.RESEND_API_KEY = "re_test";
  env.fetch = async (url, init) => {
    sent.push({ url: String(url), body: init && init.body ? String(init.body) : "" });
    return new Response("{}", { status: 200 });
  };
  return sent;
}

async function adminSendTrialKeys(env) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/send-trial-keys", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ dry_run: false }),
  }), env);
  return { status: res.status, body: await res.json() };
}

describe("trial signup src", () => {
  it("stores a valid src on the license record and trial-signup JSON", async () => {
    const { env } = await makeEnv();
    const created = await signup(env, "valid-src@example.com", { src: "x-reply" });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    const stored = await storedSignup(env, "valid-src@example.com");
    assert.match(stored.key, /^FL-/);
    assert.equal(stored.record.signup_src, "x-reply");
    assert.equal(stored.pending.signup_src, "x-reply");
    assert.equal(stored.pending.key_held, true);
  });

  it("accepts every allowlisted src value", async () => {
    assert.equal(SIGNUP_SRC_ALLOWLIST.includes("li-post"), true);
    for (const src of SIGNUP_SRC_ALLOWLIST) {
      const { env } = await makeEnv();
      const email = src + "@example.com";
      const created = await signup(env, email, { src, ip: "203.0.113." + (src.length + 10) });
      assert.equal(created.status, 200);
      assert.deepEqual(created.body, PUBLIC);
      const stored = await storedSignup(env, email);
      assert.equal(stored.record.signup_src, src);
      assert.equal(stored.pending.signup_src, src);
    }
  });

  it("stores li-post on the license record and trial-signup JSON", async () => {
    const { env } = await makeEnv();
    const created = await signup(env, "li-post-src@example.com", { src: "li-post" });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    const stored = await storedSignup(env, "li-post-src@example.com");
    assert.match(stored.key, /^FL-/);
    assert.equal(stored.record.signup_src, "li-post");
    assert.equal(stored.pending.signup_src, "li-post");
    assert.equal(stored.pending.key_held, true);
  });

  it("lowercases and trims src before storing", async () => {
    const { env } = await makeEnv();
    const created = await signup(env, "upper-src@example.com", { src: "  X-Post  " });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    const stored = await storedSignup(env, "upper-src@example.com");
    assert.equal(stored.record.signup_src, "x-post");
    assert.equal(stored.pending.signup_src, "x-post");
  });

  it("lowercases and trims li-post before storing", async () => {
    const { env } = await makeEnv();
    const created = await signup(env, "upper-li-post@example.com", { src: "  LI-POST  " });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    const stored = await storedSignup(env, "upper-li-post@example.com");
    assert.equal(stored.record.signup_src, "li-post");
    assert.equal(stored.pending.signup_src, "li-post");
    assert.equal(normalizeSignupSrc("  LI-POST  "), "li-post");
  });

  it("does not store invalid, empty, non-string, or over-long src and still signs up", async () => {
    const cases = [
      { email: "invalid-src@example.com", src: "twitter" },
      { email: "li-posts-src@example.com", src: "li-posts" },
      { email: "li-posts-upper-src@example.com", src: "LI-POSTS" },
      { email: "empty-src@example.com", src: "" },
      { email: "blank-src@example.com", src: "   " },
      { email: "number-src@example.com", src: 12 },
      { email: "bool-src@example.com", src: true },
      { email: "object-src@example.com", src: { value: "x-reply" } },
      { email: "array-src@example.com", src: ["x-reply"] },
      { email: "null-src@example.com", src: null },
      { email: "long-src@example.com", src: "x-reply-" + "a".repeat(200) },
    ];
    for (const item of cases) {
      const { env } = await makeEnv();
      const created = await signup(env, item.email, { src: item.src, ip: "203.0.113." + (item.email.length + 20) });
      assert.equal(created.status, 200, item.email);
      assert.deepEqual(created.body, PUBLIC, item.email);
      const stored = await storedSignup(env, item.email);
      assert.match(stored.key, /^FL-/, item.email);
      assert.equal(Object.prototype.hasOwnProperty.call(stored.record, "signup_src"), false, item.email);
      assert.equal(Object.prototype.hasOwnProperty.call(stored.pending, "signup_src"), false, item.email);
      assert.equal(stored.record.plan_status, "held", item.email);
      assert.equal(stored.pending.key_held, true, item.email);
    }
  });

  it("leaves missing src unchanged", async () => {
    const { env } = await makeEnv();
    const created = await signup(env, "missing-src@example.com");
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    const stored = await storedSignup(env, "missing-src@example.com");
    assert.equal(stored.record.email, "missing-src@example.com");
    assert.equal(stored.record.plan_status, "held");
    assert.equal(Object.prototype.hasOwnProperty.call(stored.record, "signup_src"), false);
    assert.equal(stored.pending.email, "missing-src@example.com");
    assert.equal(stored.pending.key_held, true);
    assert.equal(Object.prototype.hasOwnProperty.call(stored.pending, "signup_src"), false);
  });

  it("keeps signup_src after the admin send-trial-keys route", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    const created = await signup(env, "admin-src@example.com", { src: "x-reply" });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await adminSendTrialKeys(env);
    assert.equal(result.status, 200);
    assert.equal(result.body.sent, 1);
    assert.equal(sent.length, 1);
    const stored = await storedSignup(env, "admin-src@example.com");
    assert.equal(stored.record.plan_status, "trialing");
    assert.equal(stored.record.signup_src, "x-reply");
    assert.equal(stored.pending.key_held, false);
    assert.equal(stored.pending.signup_src, "x-reply");
  });

  it("keeps signup_src after post-open autosend", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    env.TRIAL_POST_OPEN_AUTOSEND = "on";
    const first = await signup(env, "open-batch@example.com", { ip: "203.0.113.61" });
    assert.deepEqual(first.body, PUBLIC);
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const batch = await adminSendTrialKeys(env);
    assert.equal(batch.status, 200);
    assert.equal(batch.body.sent, 1);
    assert.equal(await env.LICENSES.get(TRIALS_OPEN_KV), "on");

    const created = await signup(env, "autosend-src@example.com", { src: "x-reply", ip: "203.0.113.62" });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, SENT);
    assert.equal(sent.length, 2);
    const stored = await storedSignup(env, "autosend-src@example.com");
    assert.equal(stored.record.plan_status, "trialing");
    assert.equal(stored.record.signup_src, "x-reply");
    assert.equal(stored.pending.key_held, false);
    assert.equal(stored.pending.signup_src, "x-reply");
  });

  it("keeps signup_src after the repair path rewrites trial-signup", async () => {
    const { env } = await makeEnv();
    const sent = mockMail(env);
    env.__trialNow = AFTER_OPEN;
    const created = await signup(env, "repair-src@example.com", { src: "x-reply" });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const before = await storedSignup(env, "repair-src@example.com");
    assert.equal(before.pending.signup_src, "x-reply");
    const origPut = env.LICENSES.put.bind(env.LICENSES);
    env.LICENSES.put = async (key, value) => {
      if (String(key) === "license:" + before.key && String(value).includes("\"plan_status\":\"trialing\"")) {
        throw new Error("kv_record_failed");
      }
      return origPut(key, value);
    };
    const first = await adminSendTrialKeys(env);
    env.LICENSES.put = origPut;
    assert.equal(first.status, 200);
    assert.equal(first.body.sent, 1);
    assert.equal(sent.length, 1);
    const held = await storedSignup(env, "repair-src@example.com");
    assert.equal(held.record.plan_status, "held");
    assert.equal(held.record.signup_src, "x-reply");
    assert.equal(held.pending.signup_src, "x-reply");
    assert.equal(held.pending.key_held, true);

    env.__trialNow = "2027-01-02T17:20:00.000Z";
    const retry = await adminSendTrialKeys(env);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.sent, 0);
    assert.equal(sent.length, 1);
    const repaired = await storedSignup(env, "repair-src@example.com");
    assert.equal(repaired.record.plan_status, "trialing");
    assert.equal(repaired.record.signup_src, "x-reply");
    assert.equal(repaired.pending.key_held, false);
    assert.equal(repaired.pending.signup_src, "x-reply");
  });
});
