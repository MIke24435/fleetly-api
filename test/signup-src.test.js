import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { makeEnv } from "../v1/harness.js";
import { SIGNUP_SRC_ALLOWLIST } from "../v1/signup-abuse.js";

const PUBLIC = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We'll email your license key when trials open. The 30 days start when the key is sent.",
};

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

  it("lowercases and trims src before storing", async () => {
    const { env } = await makeEnv();
    const created = await signup(env, "upper-src@example.com", { src: "  X-Post  " });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    const stored = await storedSignup(env, "upper-src@example.com");
    assert.equal(stored.record.signup_src, "x-post");
    assert.equal(stored.pending.signup_src, "x-post");
  });

  it("does not store invalid, empty, non-string, or over-long src and still signs up", async () => {
    const cases = [
      { email: "invalid-src@example.com", src: "twitter" },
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
});
