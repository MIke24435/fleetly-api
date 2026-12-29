import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, { runTrialMaintenance, sendHeldTrialKeys } from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { metricPlan } from "../v1/silo.js";
import { runSweeps } from "../v1/server.js";
import { classifyRefund } from "../licensing.js";
import {
  effectiveTier,
  legacyTier,
  trialWindow,
  TRIAL_MS,
} from "../v1/plans.js";

const DAY = 24 * 60 * 60 * 1000;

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

async function signup(env, email, extra) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
    method: "POST",
    headers: Object.assign({
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113." + (email.length % 200),
    }, extra && extra.headers || {}),
    body: JSON.stringify(Object.assign({ email, name: "Trial User" }, extra && extra.body || {})),
  }), env);
  const body = await res.json();
  const key = await env.LICENSES.get("license-email:" + String(email || "").trim().toLowerCase());
  return { status: res.status, body, key };
}

async function startTrial(env, email, extra) {
  const created = await signup(env, email, extra);
  const prevFetch = env.fetch;
  const prevResend = env.RESEND_API_KEY;
  env.RESEND_API_KEY = "re_test";
  env.fetch = async () => new Response("{}", { status: 200 });
  await env.LICENSES.put("trial-release:hands-free-polling", "on");
  await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:00:00.000Z"), dryRun: false });
  if (prevFetch) env.fetch = prevFetch;
  else delete env.fetch;
  if (prevResend) env.RESEND_API_KEY = prevResend;
  else delete env.RESEND_API_KEY;
  await env.LICENSES.put("trial-release:hands-free-polling", "off");
  return created;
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

async function register(env, key, record) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord(record)));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key }),
  }), env);
  return { status: res.status, body: await res.json() };
}

function fillTasks(sql, count) {
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    sql.run(
      `INSERT INTO tasks (id, task_no, status, created_at) VALUES (?, ?, 'done', ?)`,
      ["filled-" + i, 5000 + i, now],
    );
  }
}

async function signStripe(raw, secret) {
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + raw));
  const hex = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
  return "t=" + t + ",v1=" + hex;
}

async function postWebhook(env, event) {
  const raw = JSON.stringify(event);
  const sig = await signStripe(raw, "whsec_live");
  return worker.fetch(new Request("https://api.fleetlybots.com/api/stripe-webhook", {
    method: "POST",
    headers: { "stripe-signature": sig, "content-type": "application/json" },
    body: raw,
  }), env);
}

function stripeEnv(env) {
  env.STRIPE_WEBHOOK_SECRET = "whsec_live";
  env.STRIPE_SECRET_KEY = "sk_live_fake";
  env.STRIPE_PRICE_PREMIUM_MONTHLY = "price_premium_monthly";
  env.STRIPE_PRICE_PREMIUM_ANNUAL = "price_premium_annual";
  env.STRIPE_PRICE_ULTRA_MONTHLY = "price_ultra_monthly";
  env.STRIPE_PRICE_ULTRA_ANNUAL = "price_ultra_annual";
  env.fetch = async () => {
    throw new Error("stripe_or_resend_should_not_be_called");
  };
  return env;
}

describe("free premium ultra trial", () => {
  it("computes the effective tier from the trial clock and paid status", () => {
    const start = new Date("2026-01-01T00:00:00.000Z");
    const window = trialWindow(start);
    assert.equal(Date.parse(window.trial_ends_at) - Date.parse(window.trial_started_at), TRIAL_MS);
    const trialing = {
      plan_status: "trialing",
      trial_started_at: window.trial_started_at,
      trial_ends_at: window.trial_ends_at,
      plan: "premium",
    };
    assert.equal(effectiveTier(trialing, new Date(start.getTime() + 29 * DAY)), "premium");
    assert.equal(effectiveTier(trialing, new Date(start.getTime() + TRIAL_MS - 1)), "premium");
    assert.equal(effectiveTier(trialing, new Date(start.getTime() + TRIAL_MS)), "free");
    assert.equal(effectiveTier({
      plan_status: "active",
      paid_tier: "ultra",
      plan: "ultra",
    }), "ultra");
    assert.equal(effectiveTier({
      plan_status: "past_due",
      paid_tier: "premium",
    }), "premium");
    assert.equal(effectiveTier({ plan_status: "canceled", paid_tier: "ultra" }), "free");
    assert.equal(effectiveTier({ plan_status: "free", paid_tier: "premium" }), "free");
    const legacy = {
      legacy_plan: "membership",
      plan: "premium",
      plan_status: "trialing",
      trial_ends_at: window.trial_started_at,
    };
    assert.equal(legacyTier(legacy), "membership");
    assert.equal(effectiveTier(legacy, new Date(start.getTime() + TRIAL_MS)), "membership");
    assert.equal(metricPlan("premium"), "premium");
    assert.equal(metricPlan("ultra"), "ultra");
    assert.equal(metricPlan("membership"), "membership");
    assert.deepEqual(classifyRefund(
      { amount: 1100, amount_refunded: 1100, refunded: true },
      { product: "premium" },
    ), { action: "drop_paid_tier", product: "premium" });
    assert.deepEqual(classifyRefund(
      { amount: 1800, amount_refunded: 1800, refunded: true },
      { product: "ultra" },
    ), { action: "drop_paid_tier", product: "ultra" });
    assert.equal(classifyRefund(
      { amount: 1100, amount_refunded: 0, refunded: false },
      { product: "premium" },
    ).action, "ignore");
  });

  it("stores a held no-card signup in KV and D1, and repeats the same email", async () => {
    const { env, shared } = await makeEnv();
    const logs = [];
    const orig = console.log;
    console.log = (line) => logs.push(String(line));
    try {
      const bad = await signup(env, "not-an-email");
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error, "email_invalid");

      const created = await signup(env, "Ada.Trial@Example.com");
      assert.equal(created.status, 200);
      assert.deepEqual(created.body, {
        ok: true,
        message: "You're signed up for the FleetlyBots Premium trial. We'll email your license key when trials open. The 30 days start when the key is sent.",
      });
      assert.equal(JSON.stringify(created.body).includes("FL-"), false);
      assert.match(created.key, /^FL-/);
      const stored = await env.LICENSES.get("license:" + created.key, "json");
      assert.equal(stored.trial_started_at, null);
      assert.equal(stored.trial_ends_at, null);
      assert.equal(stored.key_sent_at, null);
      assert.equal(logs.some(line => line.includes("trial_signup_held")), true);
      assert.equal(logs.some(line => line.includes("\"event\":\"trial_started\"")), false);
      assert.equal(logs.some(line => line.includes(created.key)), false);

      assert.equal(stored.status, "active");
      assert.equal(stored.plan_status, "held");
      assert.equal(stored.plan, "premium");
      assert.equal(stored.legacy_plan, null);
      assert.equal(stored.name, "Trial User");
      assert.equal(await env.LICENSES.get("license-email:ada.trial@example.com"), created.key);
      const pending = await env.LICENSES.get("trial-signup:ada.trial@example.com", "json");
      assert.equal(pending.email, "ada.trial@example.com");
      assert.equal(pending.key_held, true);

      const row = (await shared.db.all(
        `SELECT plan_tier, plan_status, trial_started_at, trial_ends_at, paid_tier, legacy_plan, status
         FROM licenses`,
      ))[0];
      assert.equal(row.plan_status, "held");
      assert.equal(row.trial_ends_at, null);
      assert.equal(row.trial_started_at, null);
      assert.equal(row.paid_tier, null);
      assert.equal(row.legacy_plan, null);
      assert.equal(row.status, "active");

      const again = await signup(env, "ada.trial@example.com");
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, created.body);
      assert.equal(again.key, created.key);
      const keys = [];
      for (const name of env.LICENSES.store.keys()) {
        if (String(name).startsWith("license:")) keys.push(name);
      }
      assert.equal(keys.length, 1);
      assert.equal((await shared.db.all(`SELECT id FROM licenses`)).length, 1);
    } finally {
      console.log = orig;
    }
  });

  it("rate limits repeated signup attempts", async () => {
    const { env } = await makeEnv();
    let last;
    for (let i = 0; i < 5; i++) {
      last = await signup(env, "limit@example.com", { headers: { "cf-connecting-ip": "198.51.100.9" } });
      assert.equal(last.status, 200);
    }
    const blocked = await signup(env, "limit@example.com", { headers: { "cf-connecting-ip": "198.51.100.9" } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "rate_limited");
    assert.match(blocked.body.message, /hour/);
  });

  it("does not email a key at signup even when Resend is configured", async () => {
    const { env } = await makeEnv();
    const sent = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      sent.push({ url: String(url), body: init && init.body ? String(init.body) : "" });
      return new Response("{}", { status: 200 });
    };
    const created = await signup(env, "mail@example.com");
    assert.deepEqual(created.body, {
      ok: true,
      message: "You're signed up for the FleetlyBots Premium trial. We'll email your license key when trials open. The 30 days start when the key is sent.",
    });
    assert.equal(JSON.stringify(created.body).includes(created.key), false);
    assert.equal(sent.length, 0);
  });

  it("drops an expired trial to Free on read without deleting tasks or the key", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await startTrial(env, "expire@example.com");
    const key = created.key;
    const queued = await mcp(env, key, "tasks", { action: "queue", request: "keep this task" });
    assert.equal(queued.isError, false);
    const record = await env.LICENSES.get("license:" + key, "json");
    record.trial_ends_at = new Date(Date.now() - 1000).toISOString();
    await env.LICENSES.put("license:" + key, JSON.stringify(record));

    const listed = await mcp(env, key, "tasks", { action: "list" });
    assert.equal(listed.status, 200);
    assert.equal(listed.isError, false);
    assert.match(listed.text, /keep this task/);
    const row = (await shared.db.all(
      `SELECT plan_tier, plan_status, status FROM licenses`,
    ))[0];
    assert.equal(row.plan_tier, "free");
    assert.equal(row.plan_status, "trialing");
    assert.equal(row.status, "active");
    const licenseId = (await shared.db.all(`SELECT id FROM licenses`))[0].id;
    const tasks = sqlOf(silos, licenseId).all(`SELECT id FROM tasks`);
    assert.equal(tasks.length >= 1, true);

    const maintenance = await runTrialMaintenance(env, new Date());
    assert.equal(maintenance.downgraded, 1);
    const after = await env.LICENSES.get("license:" + key, "json");
    assert.equal(after.plan_status, "free");
    assert.equal(after.plan, "free");
    assert.equal(after.plan_tier, "free");
    assert.equal(after.status, "active");
    assert.ok(after.downgraded_at);
    const stamped = (await shared.db.all(
      `SELECT plan_tier, plan_status, downgraded_at, status FROM licenses`,
    ))[0];
    assert.equal(stamped.plan_tier, "free");
    assert.equal(stamped.plan_status, "free");
    assert.equal(stamped.status, "active");
    assert.ok(stamped.downgraded_at);
    const still = await mcp(env, key, "tasks", { action: "list" });
    assert.match(still.text, /keep this task/);
  });

  it("enforces named AI slots and the monthly task cap, and still serves reads", async () => {
    const { env, silos, shared } = await makeEnv();
    const created = await startTrial(env, "caps@example.com");
    const key = created.key;
    const record = await env.LICENSES.get("license:" + key, "json");
    record.trial_ends_at = new Date(Date.now() - 1000).toISOString();
    await env.LICENSES.put("license:" + key, JSON.stringify(record));

    for (const name of ["Claude", "ChatGPT"]) {
      const added = await mcp(env, key, "fleet", { action: "onboard", vendor: name });
      assert.equal(added.isError, false, added.text);
      assert.match(added.text, /Onboarded/);
    }
    const third = await mcp(env, key, "fleet", { action: "onboard", vendor: "Muse" });
    assert.equal(third.isError, true);
    assert.match(third.text, /Free includes 2 named AI slots/);
    assert.match(third.text, /nothing already connected was/);
    const dropped = await mcp(env, key, "fleet", { action: "deactivate", vendor: "ChatGPT" });
    assert.equal(dropped.isError, false, dropped.text);
    const replacement = await mcp(env, key, "fleet", { action: "onboard", vendor: "Muse" });
    assert.equal(replacement.isError, false, replacement.text);
    const roster = await mcp(env, key, "fleet", { action: "roster", include_inactive: true });
    assert.match(roster.text, /ChatGPT/);
    assert.match(roster.text, /Muse/);

    for (let i = 1; i <= 30; i++) {
      const queued = await mcp(env, key, "tasks", { action: "queue", request: "free task " + i });
      assert.equal(queued.isError, false, queued.text);
    }
    const repeat = await mcp(env, key, "tasks", { action: "queue", request: "free task 1" });
    assert.equal(repeat.isError, false, repeat.text);
    assert.match(repeat.text, /already open/);
    const over = await mcp(env, key, "tasks", { action: "queue", request: "free task 31" });
    assert.equal(over.isError, true);
    assert.match(over.text, /Free includes 30 tasks per month/);
    assert.match(over.text, /Existing tasks are unchanged/);
    const listed = await mcp(env, key, "tasks", { action: "list" });
    assert.equal(listed.isError, false);
    assert.match(listed.text, /free task 1/);
    const licenseId = (await shared.db.all(`SELECT id FROM licenses`))[0].id;
    const count = sqlOf(silos, licenseId).all(`SELECT COUNT(*) AS n FROM tasks`)[0].n;
    assert.equal(Number(count) >= 30, true);
  });

  it("caps Premium at 4 slots and 300 tasks, and Ultra at 1500 tasks with every slot", async () => {
    const { env, silos, shared } = await makeEnv();
    async function asPaid(email, tier) {
      const created = await startTrial(env, email);
      const record = await env.LICENSES.get("license:" + created.key, "json");
      record.plan_status = "active";
      record.paid_tier = tier;
      record.plan = tier;
      record.plan_tier = tier;
      await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
      return created.key;
    }
    const premium = await asPaid("premium-caps@example.com", "premium");
    for (const name of ["Claude", "ChatGPT", "Muse", "Grok"]) {
      const added = await mcp(env, premium, "fleet", { action: "onboard", vendor: name });
      assert.equal(added.isError, false, added.text);
    }
    const fifth = await mcp(env, premium, "fleet", { action: "onboard", vendor: "Grok Bot" });
    assert.equal(fifth.isError, true);
    assert.match(fifth.text, /Premium includes 4 named AI slots/);
    const premiumId = (await shared.db.all(
      `SELECT id FROM licenses WHERE plan_tier = 'premium'`,
    ))[0].id;
    fillTasks(sqlOf(silos, premiumId), 300);
    const blocked = await mcp(env, premium, "tasks", { action: "queue", request: "one more premium task" });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /Premium includes 300 tasks per month/);
    const premiumTasks = Number(sqlOf(silos, premiumId).all(`SELECT COUNT(*) AS n FROM tasks`)[0].n);
    assert.equal(premiumTasks, 300);

    const ultra = await asPaid("ultra-caps@example.com", "ultra");
    for (let i = 0; i < 6; i++) {
      const added = await mcp(env, ultra, "fleet", { action: "onboard", vendor: "AI " + i });
      assert.equal(added.isError, false, added.text);
    }
    const ultraId = (await shared.db.all(
      `SELECT id FROM licenses WHERE plan_tier = 'ultra'`,
    ))[0].id;
    fillTasks(sqlOf(silos, ultraId), 1500);
    const fairUse = await mcp(env, ultra, "tasks", { action: "queue", request: "past the fair use cap" });
    assert.equal(fairUse.isError, true);
    assert.match(fairUse.text, /Ultra includes 1500 tasks per month/);
    const readable = await mcp(env, ultra, "tasks", { action: "list" });
    assert.equal(readable.isError, false);
  });

  it("keeps legacy keys on full access and ignores an expired trial stamp", async () => {
    const { env, shared } = await makeEnv();
    const key = "FL-LEGACY-PLAN";
    const created = await register(env, key, {
      plan: "membership",
      legacy_plan: "membership",
      plan_status: "trialing",
      trial_started_at: "2020-01-01T00:00:00.000Z",
      trial_ends_at: "2020-01-31T00:00:00.000Z",
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.plan_tier, "membership");
    for (const name of ["Claude", "ChatGPT", "Muse"]) {
      const added = await mcp(env, key, "fleet", { action: "onboard", vendor: name });
      assert.equal(added.isError, false, added.text);
    }
    const queued = await mcp(env, key, "tasks", { action: "queue", request: "legacy task" });
    assert.equal(queued.isError, false, queued.text);
    const row = (await shared.db.all(
      `SELECT plan_tier, plan_status, legacy_plan, status FROM licenses`,
    ))[0];
    assert.equal(row.plan_tier, "membership");
    assert.equal(row.status, "active");
    assert.equal(row.plan_status, null);
    assert.equal(row.legacy_plan, "membership");
    const kv = await env.LICENSES.get("license:" + key, "json");
    assert.equal(kv.status, "active");
    assert.equal(kv.plan, "membership");
    const maintenance = await runTrialMaintenance(env, new Date());
    assert.equal(maintenance.downgraded, 0);
    assert.equal((await env.LICENSES.get("license:" + key, "json")).plan, "membership");
  });

  it("sends trial notices once and stamps the nightly downgrade", async () => {
    const { env } = await makeEnv();
    const created = await startTrial(env, "notices@example.com");
    const key = created.key;
    const record = await env.LICENSES.get("license:" + key, "json");
    const started = new Date("2026-01-01T00:00:00.000Z");
    record.trial_started_at = started.toISOString();
    record.trial_ends_at = new Date(started.getTime() + TRIAL_MS).toISOString();
    await env.LICENSES.put("license:" + key, JSON.stringify(record));

    const logs = [];
    const orig = console.log;
    console.log = (line) => logs.push(String(line));
    let sent = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      sent.push(String(init && init.body || ""));
      return new Response("{}", { status: 200 });
    };
    try {
      const day27 = await runTrialMaintenance(env, new Date("2026-01-27T12:00:00.000Z"));
      assert.equal(day27.notices, 3);
      assert.equal(day27.downgraded, 0);
      const mid = await env.LICENSES.get("license:" + key, "json");
      assert.equal(mid.plan_status, "trialing");
      const sentDays = JSON.parse(mid.trial_notice_sent);
      assert.ok(sentDays["1"]);
      assert.ok(sentDays["7"]);
      assert.ok(sentDays["27"]);
      assert.equal(sentDays["30"], undefined);
      assert.equal(sent.length, 3);
      assert.match(sent.join("\n"), /Day 7 of your Premium trial/);

      const again = await runTrialMaintenance(env, new Date("2026-01-27T18:00:00.000Z"));
      assert.equal(again.notices, 0);
      assert.equal(sent.length, 3);

      const ended = await runTrialMaintenance(env, new Date(started.getTime() + TRIAL_MS));
      assert.equal(ended.downgraded, 1);
      assert.equal(ended.notices, 1);
      const after = await env.LICENSES.get("license:" + key, "json");
      assert.equal(after.plan_status, "free");
      assert.equal(after.status, "active");
      assert.ok(JSON.parse(after.trial_notice_sent)["30"]);
      assert.equal(logs.filter(line => line.includes('"day":30')).length, 1);

      const repeat = await runTrialMaintenance(env, new Date(started.getTime() + TRIAL_MS + DAY));
      assert.equal(repeat.notices, 0);
      assert.equal(repeat.downgraded, 0);
    } finally {
      console.log = orig;
    }
  });

  it("maps Premium and Ultra Stripe prices and downgrades a cancellation to Free", async () => {
    const { env, shared } = await makeEnv();
    stripeEnv(env);
    const checkout = await postWebhook(env, {
      id: "evt_prem_checkout",
      livemode: true,
      type: "checkout.session.completed",
      data: { object: {
        id: "cs_prem_1",
        mode: "subscription",
        customer: "cus_prem",
        customer_details: {
          email: "premium@example.com",
          name: "Ada",
          address: { country: "US" },
        },
        payment_intent: {
          id: "pi_prem_1",
          payment_method: {
            card: { country: "US" },
            billing_details: { address: { country: "US" } },
          },
        },
        subscription: "sub_prem_1",
        metadata: { price_id: "price_premium_monthly" },
        line_items: { data: [{ price: { id: "price_premium_monthly" } }] },
        amount_total: 1100,
      } },
    });
    assert.equal(checkout.status, 200);
    assert.equal((await checkout.json()).issued, true);
    const key = await env.LICENSES.get("license-email:premium@example.com");
    let rec = await env.LICENSES.get("license:" + key, "json");
    assert.equal(rec.plan, "premium");
    assert.equal(rec.plan_tier, "premium");
    assert.equal(rec.plan_status, "active");
    assert.equal(rec.paid_tier, "premium");
    assert.equal(rec.stripe_price_id, "price_premium_monthly");
    assert.equal(rec.status, "active");
    assert.equal(rec.legacy_plan, null);
    assert.equal((await env.LICENSES.get("stripe-subscription:sub_prem_1", "json")).product, "premium");

    const createdSub = await postWebhook(env, {
      id: "evt_prem_created",
      livemode: true,
      type: "customer.subscription.created",
      data: { object: {
        id: "sub_prem_1",
        customer: "cus_prem",
        status: "active",
        items: { data: [{ price: { id: "price_premium_monthly" } }] },
      } },
    });
    assert.equal((await createdSub.json()).plan_tier, "premium");
    assert.equal((await env.LICENSES.get("license:" + key, "json")).plan, "premium");

    const past = await postWebhook(env, {
      id: "evt_prem_past_due",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: {
        id: "sub_prem_1",
        customer: "cus_prem",
        status: "past_due",
        items: { data: [{ price: { id: "price_premium_monthly" } }] },
      } },
    });
    assert.equal((await past.json()).plan_status, "past_due");
    rec = await env.LICENSES.get("license:" + key, "json");
    assert.equal(rec.plan_status, "past_due");
    assert.equal(rec.plan, "premium");
    assert.equal(rec.paid_tier, "premium");
    assert.equal(rec.status, "active");

    const upgraded = await postWebhook(env, {
      id: "evt_ultra",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: {
        id: "sub_prem_1",
        customer: "cus_prem",
        status: "active",
        items: { data: [{ price: { id: "price_ultra_annual" } }] },
      } },
    });
    assert.equal((await upgraded.json()).plan_tier, "ultra");
    rec = await env.LICENSES.get("license:" + key, "json");
    assert.equal(rec.plan, "ultra");
    assert.equal(rec.paid_tier, "ultra");
    assert.equal(rec.plan_status, "active");
    assert.equal(rec.stripe_price_id, "price_ultra_annual");
    assert.equal(rec.status, "active");

    const opened = await mcp(env, key, "tasks", { action: "list" });
    assert.equal(opened.isError, false);
    const synced = (await shared.db.all(`SELECT plan_tier, plan_status, paid_tier, status FROM licenses`))[0];
    assert.equal(synced.plan_tier, "ultra");
    assert.equal(synced.plan_status, "active");
    assert.equal(synced.paid_tier, "ultra");
    assert.equal(synced.status, "active");

    const deleted = await postWebhook(env, {
      id: "evt_ultra_deleted",
      livemode: true,
      type: "customer.subscription.deleted",
      data: { object: {
        id: "sub_prem_1",
        customer: "cus_prem",
        status: "canceled",
        items: { data: [{ price: { id: "price_ultra_annual" } }] },
      } },
    });
    const deletedBody = await deleted.json();
    assert.equal(deletedBody.downgraded, true);
    assert.equal(deletedBody.plan_status, "free");
    assert.equal(deletedBody.plan_tier, "free");
    rec = await env.LICENSES.get("license:" + key, "json");
    assert.equal(rec.plan, "free");
    assert.equal(rec.plan_tier, "free");
    assert.equal(rec.plan_status, "free");
    assert.equal(rec.status, "active");
    assert.ok(rec.downgraded_at);
    assert.equal(rec.stripe_subscription, "");
    const still = await mcp(env, key, "tasks", { action: "list" });
    assert.equal(still.status, 200);
    assert.equal(still.isError, false);
    const freeRow = (await shared.db.all(`SELECT plan_tier, plan_status, status FROM licenses`))[0];
    assert.equal(freeRow.plan_tier, "free");
    assert.equal(freeRow.plan_status, "free");
    assert.equal(freeRow.status, "active");
  });

  it("still drops a legacy membership subscription to template", async () => {
    const { env } = await makeEnv();
    stripeEnv(env);
    const key = "FL-OLDMB-PLAN";
    await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord({
      plan: "membership",
      status: "active",
      stripe_customer: "cus_old",
      stripe_subscription: "sub_old",
      email: "old@example.com",
    })));
    await env.LICENSES.put("stripe-subscription:sub_old", JSON.stringify({ key, product: "membership" }));
    const deleted = await postWebhook(env, {
      id: "evt_old_deleted",
      livemode: true,
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_old", customer: "cus_old", status: "canceled" } },
    });
    assert.equal(deleted.status, 200);
    const rec = await env.LICENSES.get("license:" + key, "json");
    assert.equal(rec.plan, "template");
    assert.equal(rec.status, "active");
    assert.equal(rec.plan_status, undefined);
  });

  it("runs trial maintenance from the nightly cron", async () => {
    const { env } = await makeEnv();
    const created = await startTrial(env, "cron@example.com");
    const record = await env.LICENSES.get("license:" + created.key, "json");
    record.trial_started_at = new Date(Date.now() - 31 * DAY).toISOString();
    record.trial_ends_at = new Date(Date.now() - DAY).toISOString();
    await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
    const pending = [];
    await worker.scheduled({ cron: "0 3 * * *" }, env, {
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.all(pending);
    const after = await env.LICENSES.get("license:" + created.key, "json");
    assert.equal(after.plan_status, "free");
    assert.equal(after.status, "active");
    assert.ok(after.downgraded_at);
  });

  it("does not resend a key for a revoked, refunded, or disputed license", async () => {
    const { env } = await makeEnv();
    const sent = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      sent.push(String(init && init.body || ""));
      return new Response("{}", { status: 200 });
    };
    const created = await signup(env, "revoked@example.com");
    assert.equal(sent.length, 0);
    const record = await env.LICENSES.get("license:" + created.key, "json");
    record.status = "revoked";
    await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
    const again = await signup(env, "revoked@example.com");
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, created.body);
    assert.equal(sent.length, 0);
    assert.equal(JSON.stringify(again.body).includes(created.key), false);
    record.status = "deactivated";
    await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
    const deactivated = await signup(env, "revoked@example.com");
    assert.equal(deactivated.status, 200);
    assert.deepEqual(deactivated.body, created.body);
    assert.equal(sent.length, 0);
  });

  it("does not email a key on repeat signup for a paid or legacy plan", async () => {
    const { env } = await makeEnv();
    const sent = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      sent.push(String(init && init.body || ""));
      return new Response("{}", { status: 200 });
    };
    const created = await signup(env, "plan-mail@example.com");
    assert.equal(sent.length, 0);
    const record = await env.LICENSES.get("license:" + created.key, "json");
    record.plan_status = "active";
    record.paid_tier = "ultra";
    record.plan = "ultra";
    record.plan_tier = "ultra";
    record.trial_ends_at = "";
    await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
    const paid = await signup(env, "plan-mail@example.com");
    assert.deepEqual(paid.body, created.body);
    assert.equal(sent.length, 0);

    record.legacy_plan = "membership";
    record.plan = "membership";
    record.plan_tier = "membership";
    record.plan_status = null;
    record.paid_tier = null;
    await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
    const legacy = await signup(env, "plan-mail@example.com");
    assert.deepEqual(legacy.body, created.body);
    assert.equal(sent.length, 0);
  });

  it("hides Free history older than 30 days without deleting it", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await startTrial(env, "history@example.com");
    const record = await env.LICENSES.get("license:" + created.key, "json");
    record.trial_ends_at = new Date(Date.now() - 1000).toISOString();
    await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
    const recent = await mcp(env, created.key, "tasks", { action: "queue", request: "recent free task" });
    const older = await mcp(env, created.key, "tasks", { action: "queue", request: "aged free task" });
    assert.equal(recent.isError, false, recent.text);
    assert.equal(older.isError, false, older.text);
    const oldNo = Number(older.text.match(/Queued task (\d+)/)[1]);
    const licenseId = (await shared.db.all(`SELECT id FROM licenses`))[0].id;
    const sql = sqlOf(silos, licenseId);
    const stale = new Date(Date.now() - 40 * DAY).toISOString();
    sql.run(`UPDATE tasks SET created_at = ?, retain_until = ? WHERE task_no = ?`, [stale, stale, oldNo]);
    const listed = await mcp(env, created.key, "tasks", { action: "list" });
    assert.match(listed.text, /recent free task/);
    assert.equal(listed.text.includes("aged free task"), false);
    assert.match(listed.text, /still saved/);
    const locked = await mcp(env, created.key, "tasks", { action: "get", task_no: oldNo });
    assert.equal(locked.text.includes("aged free task"), false);
    assert.match(locked.text, /still saved/);
    const row = sql.all(`SELECT status, request FROM tasks WHERE task_no = ?`, [oldNo])[0];
    assert.equal(row.status, "inbox");
    assert.ok(row.request);
    await runSweeps(env, { stuck: false, retention: true });
    const kept = sql.all(`SELECT status FROM tasks WHERE task_no = ?`, [oldNo])[0];
    assert.equal(kept.status, "inbox");
    const paid = await env.LICENSES.get("license:" + created.key, "json");
    paid.plan_status = "active";
    paid.paid_tier = "premium";
    paid.plan = "premium";
    paid.plan_tier = "premium";
    await env.LICENSES.put("license:" + created.key, JSON.stringify(paid));
    const unlocked = await mcp(env, created.key, "tasks", { action: "list" });
    assert.match(unlocked.text, /aged free task/);
    assert.match(unlocked.text, /recent free task/);
  });

  it("syncs trial expiry and Stripe upgrades for OAuth and connection keys", async () => {
    const { env, shared } = await makeEnv();
    stripeEnv(env);
    const created = await startTrial(env, "oauth-tier@example.com");
    const tokenRes = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + created.key },
    }), env);
    const tokenBody = await tokenRes.json();
    assert.equal(tokenRes.status, 200);
    const onboard = await mcp(env, tokenBody.access_token, "fleet", { action: "onboard", vendor: "Claude" });
    assert.equal(onboard.isError, false, onboard.text);
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const record = await env.LICENSES.get("license:" + created.key, "json");
    record.trial_ends_at = new Date(Date.now() - 1000).toISOString();
    record.stripe_customer = "cus_oauth";
    record.stripe_subscription = "sub_oauth";
    await env.LICENSES.put("license:" + created.key, JSON.stringify(record));
    await env.LICENSES.put("stripe-subscription:sub_oauth", JSON.stringify({ key: created.key, product: "premium" }));
    await env.LICENSES.put("license-customer:cus_oauth", created.key);
    const viaOauth = await mcp(env, tokenBody.access_token, "tasks", { action: "list" });
    assert.equal(viaOauth.isError, false);
    let row = (await shared.db.all(`SELECT plan_tier, plan_status, status FROM licenses`))[0];
    assert.equal(row.plan_tier, "free");
    assert.equal(row.status, "active");
    const viaConnection = await mcp(env, connectionKey, "tasks", { action: "list" });
    assert.equal(viaConnection.isError, false);
    const upgraded = await postWebhook(env, {
      id: "evt_oauth_ultra",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: {
        id: "sub_oauth",
        customer: "cus_oauth",
        status: "active",
        items: { data: [{ price: { id: "price_ultra_monthly" } }] },
      } },
    });
    assert.equal((await upgraded.json()).plan_tier, "ultra");
    await mcp(env, tokenBody.access_token, "tasks", { action: "list" });
    row = (await shared.db.all(`SELECT plan_tier, plan_status, paid_tier, status FROM licenses`))[0];
    assert.equal(row.plan_tier, "ultra");
    assert.equal(row.plan_status, "active");
    assert.equal(row.paid_tier, "ultra");
    assert.equal(row.status, "active");
    await mcp(env, connectionKey, "tasks", { action: "list" });
    row = (await shared.db.all(`SELECT plan_tier FROM licenses`))[0];
    assert.equal(row.plan_tier, "ultra");
  });

  it("recovers a paid tier when checkout follows subscription.created and when invoice.paid arrives", async () => {
    const { env } = await makeEnv();
    stripeEnv(env);
    const created = await startTrial(env, "late-pay@example.com");
    const early = await postWebhook(env, {
      id: "evt_sub_before_checkout",
      livemode: true,
      type: "customer.subscription.created",
      data: { object: {
        id: "sub_late",
        customer: "cus_late",
        status: "active",
        items: { data: [{ price: { id: "price_premium_monthly" } }] },
      } },
    });
    assert.equal((await early.json()).ignored, "subscription.created_no_license");
    let rec = await env.LICENSES.get("license:" + created.key, "json");
    assert.equal(rec.plan_status, "trialing");
    env.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/v1/subscriptions/sub_late")) {
        return new Response(JSON.stringify({
          id: "sub_late",
          status: "active",
          items: { data: [{ price: { id: "price_premium_monthly" } }] },
        }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };
    const checkout = await postWebhook(env, {
      id: "evt_late_checkout",
      livemode: true,
      type: "checkout.session.completed",
      data: { object: {
        id: "cs_late",
        mode: "subscription",
        customer: "cus_late",
        customer_details: {
          email: "late-pay@example.com",
          name: "Late",
          address: { country: "US" },
        },
        payment_intent: {
          id: "pi_late",
          payment_method: {
            card: { country: "US" },
            billing_details: { address: { country: "US" } },
          },
        },
        subscription: "sub_late",
        amount_total: 1100,
      } },
    });
    assert.equal(checkout.status, 200);
    assert.equal((await checkout.json()).issued, true);
    rec = await env.LICENSES.get("license:" + created.key, "json");
    assert.equal(rec.plan_status, "active");
    assert.equal(rec.paid_tier, "premium");
    assert.equal(rec.plan, "premium");
    assert.equal(rec.status, "active");
    rec.plan_status = "trialing";
    rec.paid_tier = null;
    rec.plan = "premium";
    rec.plan_tier = "premium";
    await env.LICENSES.put("license:" + created.key, JSON.stringify(rec));
    const paid = await postWebhook(env, {
      id: "evt_invoice_paid_late",
      livemode: true,
      type: "invoice.paid",
      data: { object: {
        id: "in_late",
        customer: "cus_late",
        subscription: "sub_late",
        lines: { data: [{ price: { id: "price_ultra_annual" } }] },
      } },
    });
    assert.equal((await paid.json()).plan_tier, "ultra");
    rec = await env.LICENSES.get("license:" + created.key, "json");
    assert.equal(rec.plan_status, "active");
    assert.equal(rec.paid_tier, "ultra");
    assert.equal(rec.plan, "ultra");
    assert.equal(rec.status, "active");
  });

  it("drops Premium and Ultra to Free on a charge refund", async () => {
    const { env, shared } = await makeEnv();
    stripeEnv(env);
    const key = "FL-REFUND-TIER";
    await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord({
      plan: "ultra",
      plan_tier: "ultra",
      plan_status: "active",
      paid_tier: "ultra",
      status: "active",
      stripe_customer: "cus_refund_tier",
      stripe_subscription: "sub_refund_tier",
      email: "refund-tier@example.com",
    })));
    await env.LICENSES.put("stripe-subscription:sub_refund_tier", JSON.stringify({ key, product: "ultra" }));
    await register(env, key, {
      plan: "ultra",
      plan_tier: "ultra",
      plan_status: "active",
      paid_tier: "ultra",
      status: "active",
    });
    const refund = await postWebhook(env, {
      id: "evt_ultra_refund",
      livemode: true,
      type: "charge.refunded",
      data: { object: {
        id: "ch_ultra",
        payment_intent: "pi_ultra_refund",
        customer: "cus_refund_tier",
        subscription: "sub_refund_tier",
        amount: 1800,
        amount_refunded: 1800,
        refunded: true,
      } },
    });
    const body = await refund.json();
    assert.equal(body.tier_dropped, true);
    assert.equal(body.plan_status, "free");
    const rec = await env.LICENSES.get("license:" + key, "json");
    assert.equal(rec.plan_status, "free");
    assert.equal(rec.plan_tier, "free");
    assert.equal(rec.plan, "free");
    assert.equal(rec.paid_tier, null);
    assert.equal(rec.status, "active");
    await mcp(env, key, "tasks", { action: "list" });
    const row = (await shared.db.all(`SELECT plan_tier, plan_status, paid_tier, status FROM licenses`))[0];
    assert.equal(row.plan_tier, "free");
    assert.equal(row.plan_status, "free");
    assert.equal(row.paid_tier, null);
    assert.equal(row.status, "active");
  });
});
