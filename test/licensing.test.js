import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import worker, { newPurchaseLicenseEmail } from "../worker.js";
import { SETUP_MAP_URL } from "../setup-map-bytes.js";
import {
  cancellationHtml,
  BLOCKED_BUYER_COUNTRIES,
  buyerRegionBlock,
  classifyRefund,
  isBlockedBuyerCountry,
  isTemplateCheckout,
  nextPurchaseDate,
  ownsTemplateAfterCheckout,
  paymentRefFromInvoice,
  planForSubscriptionStatus,
  subscriptionIdFromInvoice,
  publicLicenseView,
  stripeLookupView,
  regionRadarBlockRule,
  regionRefusalEmail,
  secretsMatch,
} from "../licensing.js";
import { ADMIN_KEY, attachNamedAdmin } from "../v1/harness.js";

const LIVE_SECRET = "whsec_live";
const TEST_SECRET = "whsec_test";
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
    async delete(key) {
      store.delete(key);
    },
    async list(options) {
      const prefix = options && options.prefix || "";
      const keys = [];
      for (const name of store.keys()) {
        if (!prefix || String(name).indexOf(prefix) === 0) keys.push({ name: name });
      }
      return { keys: keys, list_complete: true };
    },
  };
}

function testEnv(kv, extra) {
  return Object.assign({
    LICENSES: kv,
    ADMIN_SECRET: ADMIN,
    RESEND_API_KEY: "re_test",
    NOTION_TOKEN: "ntn_test",
    STRIPE_WEBHOOK_SECRET: LIVE_SECRET,
    STRIPE_WEBHOOK_SECRET_TEST: TEST_SECRET,
    STRIPE_SECRET_KEY: "sk_live_fake",
    STRIPE_SECRET_KEY_TEST: "sk_test_fake",
    FLEETLY_ENV: "production",
    AUDIT_CHAIN_KEY: "harness-audit-chain-key",
    AUDIT_DIGEST_TO: "audit-digest@example.test",
    fetch: async () => new Response("{}", { status: 200 }),
  }, extra || {});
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

async function adminGet(env, path, headers) {
  await attachNamedAdmin(env, ADMIN_KEY);
  const hdrs = Object.assign({}, headers || {});
  const explicit = headers || {};
  if (!Object.prototype.hasOwnProperty.call(explicit, "x-admin-key")
      && !Object.prototype.hasOwnProperty.call(explicit, "x-admin-secret")) {
    hdrs["x-admin-key"] = ADMIN_KEY;
  }
  return worker.fetch(new Request("https://api.fleetlybots.com" + path, {
    method: "GET",
    headers: hdrs,
  }), env);
}

async function postJson(env, path, body, headers) {
  const hdrs = Object.assign({ "content-type": "application/json" }, headers || {});
  if (String(path).startsWith("/api/admin")) {
    await attachNamedAdmin(env, ADMIN_KEY);
    if (hdrs["x-admin-secret"] === ADMIN) hdrs["x-admin-key"] = ADMIN_KEY;
    else if (hdrs["x-admin-secret"] && !hdrs["x-admin-key"]) hdrs["x-admin-key"] = "not-a-named-admin-key";
    delete hdrs["x-admin-secret"];
  }
  return worker.fetch(new Request("https://api.fleetlybots.com" + path, {
    method: "POST",
    headers: hdrs,
    body: JSON.stringify(body == null ? {} : body),
  }), env);
}

async function postWebhook(env, event, secret) {
  const raw = JSON.stringify(event);
  const sig = await signStripe(raw, secret);
  return worker.fetch(new Request("https://api.fleetlybots.com/api/stripe-webhook", {
    method: "POST",
    headers: { "stripe-signature": sig, "content-type": "application/json" },
    body: raw,
  }), env);
}

function checkoutEvent(overrides) {
  return Object.assign({
    id: "evt_checkout",
    livemode: true,
    type: "checkout.session.completed",
    data: { object: Object.assign({
      id: "cs_live_1",
      mode: "payment",
      payment_intent: "pi_template_1",
      customer: "cus_live",
      customer_details: { email: "buyer@example.com", name: "Buyer" },
      amount_total: 4900,
    }, overrides || {}) },
  }, overrides && overrides.event || {});
}

function testCheckoutEvent(overrides) {
  const evt = checkoutEvent(Object.assign({
    event: { id: "evt_test_sched", livemode: false },
    id: "cs_test_sched",
    payment_intent: "pi_test_sched",
    customer: "cus_test",
  }, overrides || {}));
  evt.livemode = false;
  return evt;
}

// Mock Stripe API for the Option 1 schedule tests: the payment intent
// carries a card, attach saves it on the customer, and the schedule
// create returns a schedule id. Stripe calls are recorded in order.
function stripeTestEnv(kv, stripeCalls) {
  return testEnv(kv, {
    STRIPE_SECRET_KEY_TEST: "sk_test_fake",
    STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes("api.stripe.com")) {
        stripeCalls.push({ method: (init && init.method) || "GET", url: u, body: init && init.body ? String(init.body) : "" });
        if (u.includes("/v1/payment_intents/")) {
          return new Response(JSON.stringify({ id: "pi_test_sched", payment_method: "pm_test_card" }), { status: 200 });
        }
        if (u.includes("/attach")) {
          return new Response(JSON.stringify({ id: "pm_test_card", customer: "cus_test" }), { status: 200 });
        }
        if (u.includes("/v1/billing_portal/sessions")) {
          return new Response(JSON.stringify({ id: "bps_test_1", url: "https://billing.stripe.com/p/session/test_123" }), { status: 200 });
        }
        if (u.includes("/v1/subscription_schedules")) {
          return new Response(JSON.stringify({ id: "sub_sched_test_1" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    },
  });
}

function activeRecord(overrides) {
  return Object.assign({
    email: "buyer@example.com",
    name: "Buyer",
    status: "active",
    plan: "template",
    purchased: "2026-10-01",
    created: "2026-10-01",
    owns_template: true,
  }, overrides || {});
}

describe("licensing hardening", { concurrency: false }, () => {
  it("compares admin secrets by digest, including different lengths", async () => {
    assert.equal(await secretsMatch(ADMIN, ADMIN), true);
    assert.equal(await secretsMatch("short", ADMIN), false);
    assert.equal(await secretsMatch("", ADMIN), false);
    assert.equal(await secretsMatch(ADMIN + " ", ADMIN), false);
  });

  it("keeps an existing purchase date and resets it only after the key was inactive", () => {
    const active = { status: "active", purchased: "2026-01-15", plan: "template" };
    assert.equal(nextPurchaseDate(active, "payment", "2026-10-15", false), "2026-01-15");
    assert.equal(nextPurchaseDate(active, "subscription", "2026-10-15", false), "2026-01-15");
    assert.equal(nextPurchaseDate({ status: "revoked", purchased: "2026-01-15" }, "payment", "2026-10-15", false), "2026-10-15");
    assert.equal(nextPurchaseDate(null, "payment", "2026-10-15", true), "2026-10-15");
  });

  it("classifies template and membership refunds without an email", () => {
    assert.deepEqual(classifyRefund(
      { amount: 4900, amount_refunded: 4900, refunded: true },
      { product: "template" }), { action: "revoke", product: "template" });
    assert.equal(classifyRefund(
      { amount: 4900, amount_refunded: 500, refunded: false },
      { product: "template" }).action, "ignore");
    assert.equal(classifyRefund(
      { amount: 800, amount_refunded: 800, refunded: true, invoice: "in_1" },
      { product: "membership" }).action, "drop_membership");
    assert.equal(classifyRefund(
      { amount: 800, amount_refunded: 800, refunded: true, invoice: "in_1" },
      null).action, "drop_membership");
    assert.equal(classifyRefund(
      { amount: 800, amount_refunded: 800, refunded: true },
      null).action, "drop_membership");
    assert.equal(classifyRefund(
      { amount: 4900, amount_refunded: 4900, refunded: true, invoice: "in_1" },
      null).action, "revoke");
    assert.equal(classifyRefund(
      { amount: 4900, amount_refunded: 4900, refunded: true, invoice: "in_1" },
      { product: "template" }).action, "revoke");
    assert.equal(classifyRefund(
      { amount: 600, amount_refunded: 600, refunded: true },
      null).action, "ignore");
    // A mapping with no product does not read charge.invoice. Membership
    // comes from the invoice id the basil invoice_payments list resolved.
    const productless = { key: "FL-NOPROD-0001" };
    assert.equal(classifyRefund(
      { amount: 848, amount_refunded: 848, refunded: true, invoice: "in_legacy" },
      productless).action, "ignore");
    assert.equal(classifyRefund(
      { amount: 848, amount_refunded: 848, refunded: true },
      productless,
      "in_basil").action, "drop_membership");
    assert.equal(planForSubscriptionStatus("past_due"), "template");
    assert.equal(planForSubscriptionStatus("unpaid"), "template");
    assert.equal(planForSubscriptionStatus("active"), "membership");
  });

  it("keys the template check off the pre-tax subtotal, and the refund fallback off a taxed $49 charge", () => {
    // Untaxed $49 checkout: subtotal and total are both 4900.
    assert.equal(isTemplateCheckout({ amount_subtotal: 4900, amount_total: 4900 }), true);
    // Taxed $49 checkout (Maryland sales tax): subtotal stays 4900,
    // total is 5047. The $8 schedule and the renewal block must fire.
    assert.equal(isTemplateCheckout({ amount_subtotal: 4900, amount_total: 5047 }), true);
    // An $8 charge is not the template, taxed or not.
    assert.equal(isTemplateCheckout({ amount_subtotal: 800, amount_total: 800 }), false);
    assert.equal(isTemplateCheckout({ amount_subtotal: 800, amount_total: 848 }), false);
    // Sessions that carry no subtotal fall back to the total: an untaxed
    // $49 total still matches, a taxed total alone cannot be identified.
    assert.equal(isTemplateCheckout({ amount_total: 4900 }), true);
    assert.equal(isTemplateCheckout({ amount_total: 5047 }), false);
    assert.equal(isTemplateCheckout(null), false);
    // Refund fallback with no stored mapping: a full refund of a taxed
    // $49 charge (5047) revokes the key, just like an untaxed 4900 one.
    assert.deepEqual(classifyRefund(
      { amount: 5047, amount_refunded: 5047, refunded: true }, null),
      { action: "revoke", product: "template" });
    assert.equal(classifyRefund(
      { amount: 5047, amount_refunded: 500, refunded: false }, null).action, "ignore");
    assert.equal(classifyRefund(
      { amount: 5047, amount_refunded: 5047, refunded: true, invoice: "in_1" }, null).action, "revoke");
  });

  it("grants the template when a subscription checkout charges $49", () => {
    assert.equal(ownsTemplateAfterCheckout(null, "subscription", true), true);
    assert.equal(ownsTemplateAfterCheckout(null, "subscription", false), false);
    assert.equal(ownsTemplateAfterCheckout({ owns_template: true }, "subscription", false), true);
    assert.equal(ownsTemplateAfterCheckout({ plan: "template" }, "subscription", false), true);
    assert.equal(ownsTemplateAfterCheckout(null, "payment", false), true);
  });

  it("redacts the full key from lookups and cancellation mail", () => {
    const key = "FL-HELLO-WXYZ";
    const view = publicLicenseView({
      email: "buyer@example.com",
      status: "revoked",
      plan: "template",
      note: "copied " + key + " into the note",
      revoke_reason: "lost",
    }, key, false);
    assert.equal(view.license_ending, "WXYZ");
    assert.equal(JSON.stringify(view).includes(key), false);
    assert.equal(view.note.includes("WXYZ"), true);
    const stripeView = stripeLookupView({
      status: "disputed",
      plan: "membership",
      dispute_reason: "copied " + key,
      disputed_at: "2026-12-02T00:00:00.000Z",
      revoke_reason: "",
    }, key, false);
    assert.equal(stripeView.license_ending, "WXYZ");
    assert.equal(stripeView.dispute_reason, "copied WXYZ");
    assert.equal(stripeView.membership.state, "active");
    assert.equal(JSON.stringify(stripeView).includes(key), false);
    const html = cancellationHtml(key, ["Your Fleetly membership is cancelled — you won't be charged again."]);
    assert.equal(html.includes(key), false);
    assert.match(html, /Key ending <strong>WXYZ<\/strong>/);
  });

  it("rejects every non-active status on skills, tickets, and KB search", async () => {
    const kv = memoryKv();
    const key = "FL-LIVEK-EY11";
    await kv.put("license:" + key, JSON.stringify(activeRecord()));
    await kv.put("skill-added:my-tasks", "2026-10-01");
    const env = testEnv(kv);
    assert.equal((await skills(env, key)).status, 200);
    assert.equal((await kb(env, key)).status, 200);
    assert.equal((await ticket(env, key)).status, 200);

    for (const status of ["revoked", "refunded", "disputed", "deactivated"]) {
      await kv.put("license:" + key, JSON.stringify(activeRecord({ status: status })));
      assert.equal((await skills(env, key)).status, 403, status);
      assert.equal((await kb(env, key)).status, 403, status);
      const ticketRes = await ticket(env, key);
      assert.equal(ticketRes.status, 403, status);
      assert.equal((await ticketRes.json()).error, "license");
    }
  });

  it("creates keys with crypto randomness, collisions avoided, and email lookup", async () => {
    const kv = memoryKv();
    const env = testEnv(kv);
    const originalRandom = Math.random;
    const originalBytes = crypto.getRandomValues;
    let n = 0;
    Math.random = () => { throw new Error("Math.random used"); };
    crypto.getRandomValues = (arr) => {
      arr.fill(n);
      n += 1;
      return arr;
    };
    try {
      await kv.put("license:FL-AAAAA-AAAAA", "{}");
      const res = await postJson(env, "/api/admin/create-key", {
        email: "Ada@Example.com",
        name: "Ada",
        note: "comped for the beta",
        plan: "membership",
      }, { "x-admin-secret": ADMIN });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.key, "FL-BBBBB-BBBBB");
      assert.equal(await kv.get("license-email:ada@example.com"), "FL-BBBBB-BBBBB");
      const stored = await kv.get("license:FL-BBBBB-BBBBB", "json");
      assert.equal(stored.name, "Ada");
      assert.equal(stored.note, "comped for the beta");
      assert.equal(stored.plan, "membership");
      assert.equal(stored.owns_template, false);
      assert.equal(stored.status, "active");
    } finally {
      Math.random = originalRandom;
      crypto.getRandomValues = originalBytes;
    }
  });

  it("lookups show only the last 4 and revoke records a date and reason", async () => {
    const kv = memoryKv();
    const key = "FL-ADMIN-KEY9";
    await kv.put("license:" + key, JSON.stringify(activeRecord({ note: "keep " + key })));
    const env = testEnv(kv);
    const denied = await postJson(env, "/api/admin/lookup", { key: key }, { "x-admin-secret": "nope" });
    assert.equal(denied.status, 401);
    const short = await postJson(env, "/api/admin/revoke", { key: key, reason: "chargeback" }, { "x-admin-secret": "x" });
    assert.equal(short.status, 401);

    const look = await postJson(env, "/api/admin/lookup", { key: key }, { "x-admin-secret": ADMIN });
    const view = await look.json();
    assert.equal(view.license_ending, "KEY9");
    assert.equal(view.status, "active");
    assert.equal(JSON.stringify(view).includes(key), false);

    const missing = await postJson(env, "/api/admin/revoke", { key: key }, { "x-admin-secret": ADMIN });
    assert.equal(missing.status, 400);
    const revoked = await postJson(env, "/api/admin/revoke", { key: key, reason: "lost laptop" }, { "x-admin-secret": ADMIN });
    const body = await revoked.json();
    assert.equal(body.status, "revoked");
    assert.match(body.revoked_at, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(body.revoke_reason, "lost laptop");
    assert.equal(JSON.stringify(body).includes(key), false);
    const again = await postJson(env, "/api/admin/revoke", { key: key }, { "x-admin-secret": ADMIN });
    assert.equal(again.status, 200);
    assert.equal((await kv.get("license:" + key, "json")).status, "revoked");
    assert.equal((await skills(env, key)).status, 403);
  });

  it("looks up a license by stripe customer or checkout session without the full key", async () => {
    const kv = memoryKv();
    const revokedKey = "FL-LOOKU-PREV";
    const disputedKey = "FL-LOOKU-PDIS";
    const testKey = "FL-LOOKU-TEST";
    const otherKey = "FL-LOOKU-OTHR";
    await kv.put("license:" + revokedKey, JSON.stringify(activeRecord({
      status: "revoked",
      plan: "template",
      stripe_customer: "cus_lookup_rev",
      revoke_reason: "refund copied " + revokedKey,
      revoked_at: "2026-12-01",
      updates_schedule_cancelled: true,
      updates_first_bill: "2027-04-01",
      purchased: "2026-10-01",
      created: "2026-10-01",
    })));
    await kv.put("license-customer:cus_lookup_rev", revokedKey);
    await kv.put("stripe-checkout:cs_lookup_rev", JSON.stringify({ key: revokedKey, product: "template" }));
    await kv.put("test:license:" + otherKey, JSON.stringify(activeRecord({
      status: "active",
      plan: "membership",
      test: true,
    })));
    await kv.put("test:license-customer:cus_lookup_rev", otherKey);

    await kv.put("license:" + disputedKey, JSON.stringify(activeRecord({
      status: "disputed",
      plan: "membership",
      stripe_customer: "cus_lookup_dis",
      dispute_reason: "fraudulent " + disputedKey,
      disputed_at: "2026-12-02T03:04:05.000Z",
      updates_schedule_released: true,
      updates_first_bill: "2027-05-01",
    })));
    await kv.put("license-customer:cus_lookup_dis", disputedKey);

    await kv.put("test:license:" + testKey, JSON.stringify(activeRecord({
      status: "active",
      plan: "membership",
      stripe_customer: "cus_lookup_test",
      test: true,
      updates_first_bill: "2027-06-01",
    })));
    await kv.put("test:license-customer:cus_lookup_test", testKey);
    await kv.put("test:stripe-checkout:cs_lookup_test", JSON.stringify({ key: testKey, product: "membership" }));
    await kv.put("stripe-checkout:cs_region_only", JSON.stringify({
      key: "", product: "region_refusal", ignore: true,
    }));

    const env = testEnv(kv);
    const denied = await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_rev", { "x-admin-key": "nope" });
    assert.equal(denied.status, 401);
    const secretOnly = await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_rev", { "x-admin-secret": ADMIN });
    assert.equal(secretOnly.status, 401);
    const blank = await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_rev", { "x-admin-key": "" });
    assert.equal(blank.status, 401);

    const byCustomer = await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_rev");
    const customerBody = await byCustomer.json();
    assert.equal(byCustomer.status, 200);
    assert.equal(customerBody.license_ending, "PREV");
    assert.equal(customerBody.status, "revoked");
    assert.equal(customerBody.revoke_reason, "refund copied PREV");
    assert.equal(customerBody.dispute_reason, "");
    assert.equal(customerBody.membership.state, "ended");
    assert.equal(customerBody.membership.plan, "template");
    assert.equal(customerBody.membership.schedule_cancelled, true);
    assert.equal(customerBody.timestamps.revoked_at, "2026-12-01");
    assert.equal(customerBody.timestamps.purchased, "2026-10-01");
    assert.equal(customerBody.timestamps.updates_first_bill, "2027-04-01");
    assert.equal(customerBody.test, false);
    assert.equal(JSON.stringify(customerBody).includes(revokedKey), false);
    assert.equal(JSON.stringify(customerBody).includes(otherKey), false);

    const bySession = await (await adminGet(env, "/api/admin/stripe-lookup?session=cs_lookup_rev")).json();
    assert.equal(bySession.license_ending, "PREV");
    assert.equal(bySession.status, "revoked");
    assert.equal(JSON.stringify(bySession).includes(revokedKey), false);
    const byAlias = await (await adminGet(env, "/api/admin/stripe-lookup?checkout_session=cs_lookup_rev")).json();
    assert.equal(byAlias.license_ending, "PREV");

    const dispute = await (await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_dis")).json();
    assert.equal(dispute.status, "disputed");
    assert.equal(dispute.dispute_reason, "fraudulent PDIS");
    assert.equal(dispute.membership.state, "active");
    assert.equal(dispute.membership.schedule_released, true);
    assert.equal(dispute.timestamps.disputed_at, "2026-12-02T03:04:05.000Z");
    assert.equal(JSON.stringify(dispute).includes(disputedKey), false);

    const testHit = await (await adminGet(env, "/api/admin/stripe-lookup?session=cs_lookup_test")).json();
    assert.equal(testHit.test, true);
    assert.equal(testHit.status, "active");
    assert.equal(testHit.membership.state, "active");
    assert.equal(testHit.membership.plan, "membership");
    assert.equal(testHit.license_ending, "TEST");
    assert.equal(testHit.timestamps.updates_first_bill, "2027-06-01");
    assert.equal(JSON.stringify(testHit).includes(testKey), false);
    assert.equal((await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_test&test=0")).status, 404);
    const pinned = await (await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_test&test=1")).json();
    assert.equal(pinned.test, true);
    assert.equal(pinned.license_ending, "TEST");

    const absent = await adminGet(env, "/api/admin/stripe-lookup?customer=cus_missing");
    assert.equal(absent.status, 404);
    assert.equal((await absent.json()).error, "not_found");
    const refused = await adminGet(env, "/api/admin/stripe-lookup?checkout_session=cs_region_only");
    const refusedBody = await refused.json();
    assert.equal(refused.status, 404);
    assert.equal(refusedBody.region_refusal, true);
    assert.equal(JSON.stringify(refusedBody).includes("FL-"), false);

    assert.equal((await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_rev&session=cs_lookup_rev")).status, 400);
    assert.equal((await adminGet(env, "/api/admin/stripe-lookup?session=cs_a&checkout_session=cs_b")).status, 400);
    assert.equal((await adminGet(env, "/api/admin/stripe-lookup")).status, 400);
    assert.equal((await adminGet(env, "/api/admin/stripe-lookup?customer=cus_lookup_rev&test=2")).status, 400);
    const posted = await postJson(env, "/api/admin/stripe-lookup", { customer: "cus_lookup_rev" }, { "x-admin-key": ADMIN_KEY });
    assert.equal(posted.status, 405);

    const audits = await env.__testShared.db.all(
      "SELECT action, result, target_ref FROM admin_audit WHERE action = 'legacy.stripe-lookup'",
    );
    assert.equal(audits.some(row => row.result === "ok"), true);
    assert.equal(audits.some(row => row.result === "failed"), true);
    const auditText = JSON.stringify(audits);
    assert.equal(auditText.includes(revokedKey), false);
    assert.equal(auditText.includes(disputedKey), false);
    assert.equal(auditText.includes(testKey), false);
    const auth = await env.__testShared.db.all(
      "SELECT action, result FROM admin_audit WHERE action = 'legacy.auth'",
    );
    assert.equal(auth.some(row => row.result === "unauthorized"), true);
  });

  it("rotates a key, carries the purchase forward, and emails only the new key", async () => {
    const kv = memoryKv();
    const oldKey = "FL-OLDKY-ABCD";
    await kv.put("license:" + oldKey, JSON.stringify(activeRecord({
      plan: "membership",
      purchased: "2026-02-02",
      stripe_customer: "cus_rotate",
      owns_template: true,
    })));
    await kv.put("license-customer:cus_rotate", oldKey);
    const emails = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postJson(env, "/api/admin/rotate-key", { key: oldKey }, { "x-admin-secret": ADMIN });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.previous_ending, "ABCD");
    assert.equal(body.email_sent, true);
    assert.notEqual(body.key, oldKey);
    const fresh = await kv.get("license:" + body.key, "json");
    assert.equal(fresh.plan, "membership");
    assert.equal(fresh.purchased, "2026-02-02");
    assert.equal(fresh.stripe_customer, "cus_rotate");
    assert.equal(fresh.status, "active");
    assert.equal((await kv.get("license:" + oldKey, "json")).status, "deactivated");
    assert.equal(await kv.get("license-customer:cus_rotate"), body.key);
    assert.equal(emails.length, 1);
    assert.match(emails[0].html, new RegExp(body.key));
    assert.match(emails[0].text, new RegExp(body.key));
    assert.equal(emails[0].html.includes(oldKey), false);
    assert.equal(emails[0].text.includes(oldKey), false);
    const looked = await (await postJson(env, "/api/admin/lookup", { key: oldKey }, { "x-admin-secret": ADMIN })).json();
    assert.equal(JSON.stringify(looked).includes(body.key), false);
    assert.equal(looked.rotated_to_ending, body.license_ending);
    assert.equal((await skills(env, oldKey)).status, 403);
    assert.equal((await skills(env, body.key)).status, 200);
  });

  it("does not extend the honeymoon when the template is bought again", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, { fetch: async () => new Response("{}", { status: 200 }) });
    const first = await postWebhook(env, checkoutEvent(), LIVE_SECRET);
    assert.equal(first.status, 200);
    const key = await kv.get("license-email:buyer@example.com");
    const created = await kv.get("license:" + key, "json");
    created.purchased = "2026-01-15";
    created.status = "active";
    await kv.put("license:" + key, JSON.stringify(created));
    const second = await postWebhook(env, checkoutEvent({
      event: { id: "evt_checkout_2" },
      id: "cs_live_2",
      payment_intent: "pi_template_2",
    }), LIVE_SECRET);
    assert.equal((await second.json()).ok, true);
    const after = await kv.get("license:" + key, "json");
    assert.equal(after.purchased, "2026-01-15");
    assert.equal(after.plan, "template");
    assert.equal(await kv.get("stripe-payment:pi_template_1", "json").then(m => m.key), key);
  });

  it("revokes only a full template refund and drops membership on a $8 refund", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, { fetch: async () => new Response("{}", { status: 200 }) });
    await postWebhook(env, checkoutEvent(), LIVE_SECRET);
    const key = await kv.get("license-email:buyer@example.com");
    await kv.put("license:FL-OTHER-ZZZZ", JSON.stringify(activeRecord({ email: "other@example.com" })));
    await kv.put("license-email:other@example.com", "FL-OTHER-ZZZZ");

    const partial = await postWebhook(env, {
      id: "evt_partial",
      livemode: true,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_template_1",
        amount: 4900,
        amount_refunded: 500,
        refunded: false,
        receipt_email: "other@example.com",
      } },
    }, LIVE_SECRET);
    assert.equal((await partial.json()).ignored, "partial_template_refund");
    assert.equal((await kv.get("license:" + key, "json")).status, "active");
    assert.equal((await kv.get("license:FL-OTHER-ZZZZ", "json")).status, "active");

    const full = await postWebhook(env, {
      id: "evt_full",
      livemode: true,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_template_1",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
        customer: "cus_someone_else",
      } },
    }, LIVE_SECRET);
    assert.equal((await full.json()).revoked, true);
    const revoked = await kv.get("license:" + key, "json");
    assert.equal(revoked.status, "revoked");
    assert.match(revoked.revoked_at, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal((await kv.get("license:FL-OTHER-ZZZZ", "json")).status, "active");

    await kv.put("license:" + key, JSON.stringify(activeRecord({
      plan: "membership",
      purchased: "2026-03-03",
      stripe_customer: "cus_live",
      owns_template: true,
    })));
    const membership = await postWebhook(env, {
      id: "evt_mem",
      livemode: true,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_membership_9",
        customer: "cus_live",
        invoice: "in_9",
        amount: 800,
        amount_refunded: 800,
        refunded: true,
        receipt_email: "other@example.com",
      } },
    }, LIVE_SECRET);
    assert.equal((await membership.json()).membership_dropped, true);
    const dropped = await kv.get("license:" + key, "json");
    assert.equal(dropped.plan, "template");
    assert.equal(dropped.status, "active");
    assert.equal(dropped.purchased, "2026-03-03");
  });

  it("keeps a deactivated license deactivated when a membership refund drops the plan", async () => {
    const kv = memoryKv();
    const key = "FL-DEACT-MEM1";
    await kv.put("license:" + key, JSON.stringify(activeRecord({
      status: "deactivated",
      plan: "membership",
      purchased: "2026-03-03",
      stripe_customer: "cus_deact_mem",
      deactivate_reason: "rotated",
      deactivated_at: "2026-12-03",
      owns_template: true,
    })));
    await kv.put("license-customer:cus_deact_mem", key);
    await kv.put("stripe-payment:pi_deact_mem", JSON.stringify({ key: key, product: "membership" }));
    const env = testEnv(kv, { fetch: async () => new Response("{}", { status: 200 }) });
    const refund = await postWebhook(env, {
      id: "evt_deact_mem",
      livemode: true,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_deact_mem",
        customer: "cus_deact_mem",
        amount: 800,
        amount_refunded: 800,
        refunded: true,
      } },
    }, LIVE_SECRET);
    assert.equal((await refund.json()).membership_dropped, true);
    const rec = await kv.get("license:" + key, "json");
    assert.equal(rec.status, "deactivated");
    assert.equal(rec.plan, "template");
    assert.equal(rec.deactivate_reason, "rotated");
    assert.equal(rec.deactivated_at, "2026-12-03");
    assert.equal(rec.purchased, "2026-03-03");
  });

  it("grants the template on a subscription-mode $49 checkout and revokes on a full refund", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, { fetch: async () => new Response("{}", { status: 200 }) });
    // Subscription-mode checkout: $49 one-time price + $8/mo updates
    // subscription, so amount_total is 4900.
    const sub = await postWebhook(env, checkoutEvent({
      event: { id: "evt_sub49" },
      id: "cs_sub_49",
      mode: "subscription",
      subscription: "sub_49",
      payment_intent: "pi_sub_49",
      amount_total: 4900,
    }), LIVE_SECRET);
    assert.equal((await sub.json()).issued, true);
    const key = await kv.get("license-email:buyer@example.com");
    const rec = await kv.get("license:" + key, "json");
    assert.equal(rec.owns_template, true);
    assert.equal(rec.plan, "membership");
    assert.equal(rec.status, "active");
    const mapping = await kv.get("stripe-payment:pi_sub_49", "json");
    assert.equal(mapping.product, "template");

    // A full refund of that $49 subscription charge revokes the key,
    // even though the charge carries an invoice.
    const refund = await postWebhook(env, {
      id: "evt_sub49_refund",
      livemode: true,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_sub_49",
        customer: "cus_live",
        invoice: "in_sub_49",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
      } },
    }, LIVE_SECRET);
    assert.equal((await refund.json()).revoked, true);
    assert.equal((await kv.get("license:" + key, "json")).status, "revoked");
  });

  it("schedules the $8/mo subscription 180 days out after a test $49 checkout, with no trial", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const before = Math.floor(Date.now() / 1000);
    const res = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    const body = await res.json();
    const after = Math.floor(Date.now() / 1000);
    assert.equal(res.status, 200);
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, true);
    assert.equal(body.updates_schedule.id, "sub_sched_test_1");
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.plan, "membership");
    assert.equal(rec.stripe_subscription_schedule, "sub_sched_test_1");
    // The schedule call: no trial anywhere, start 180 days out, $8 price.
    const schedCall = stripeCalls.find(c => c.url.includes("/v1/subscription_schedules"));
    assert.ok(schedCall);
    assert.equal(schedCall.body.includes("trial"), false);
    assert.equal(schedCall.body.includes("price_test_8"), true);
    assert.equal(schedCall.body.includes("pm_test_card"), true);
    assert.equal(schedCall.body.includes("end_behavior=release"), true);
    const startMatch = schedCall.body.match(/start_date=(\d+)/);
    assert.ok(startMatch);
    const start = Number(startMatch[1]);
    assert.ok(start >= before + 180 * 86400 && start <= after + 180 * 86400);
    assert.equal(rec.updates_first_bill, new Date(start * 1000).toISOString().split("T")[0]);
    // The card was attached to the customer first.
    const attachCall = stripeCalls.find(c => c.url.includes("/attach"));
    assert.ok(attachCall);
    assert.equal(attachCall.body.includes("customer=cus_test"), true);
    // The schedule id is indexed for ops.
    assert.equal((await kv.get("test:stripe-schedule:sub_sched_test_1", "json")).product, "membership");
  });

  it("schedules the $8/mo plan with automatic tax and the renewal block for a taxed $49 checkout", async () => {
    // Maryland sales tax: subtotal 4900, total 5047. Before the fix the
    // total check missed taxed buyers entirely: no schedule, no renewal
    // block in the key email, and the monthly $8 charges went out untaxed.
    const kv = memoryKv();
    const stripeCalls = [];
    const emailBodies = [];
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("api.stripe.com")) {
          stripeCalls.push({ method: (init && init.method) || "GET", url: u, body: init && init.body ? String(init.body) : "" });
          if (u.includes("/v1/payment_intents/")) {
            return new Response(JSON.stringify({ id: "pi_test_sched", payment_method: "pm_test_card" }), { status: 200 });
          }
          if (u.includes("/attach")) {
            return new Response(JSON.stringify({ id: "pm_test_card", customer: "cus_test" }), { status: 200 });
          }
          if (u.includes("/v1/subscription_schedules")) {
            return new Response(JSON.stringify({ id: "sub_sched_test_1" }), { status: 200 });
          }
          return new Response("{}", { status: 200 });
        }
        if (u.includes("api.resend.com")) {
          emailBodies.push(init && init.body ? String(init.body) : "");
        }
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_taxed", livemode: false },
      amount_subtotal: 4900,
      amount_total: 5047,
    }), TEST_SECRET);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, true);
    assert.equal(body.updates_schedule.id, "sub_sched_test_1");
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.plan, "membership");
    assert.equal(rec.stripe_subscription_schedule, "sub_sched_test_1");
    // The schedule is created with automatic tax on, so the monthly $8
    // charges include tax too.
    const schedCall = stripeCalls.find(c => c.url.includes("/v1/subscription_schedules"));
    assert.ok(schedCall);
    assert.ok(schedCall.body.includes("default_settings%5Bautomatic_tax%5D%5Benabled%5D=true"));
    // The key email carries the renewal block: first $8 charge date and
    // the cancel link, exactly as for an untaxed $49 checkout.
    const keyMail = emailBodies.find(b => b.includes("Your first $8 charge is on"));
    assert.ok(keyMail);
    assert.ok(keyMail.includes("Cancel the scheduled $8/mo plan"));
  });

  it("still issues the $49 key when the schedule is not configured", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        if (String(url).includes("api.stripe.com")) stripeCalls.push(String(url));
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, testCheckoutEvent({ event: { id: "evt_test_nocfg", livemode: false } }), TEST_SECRET);
    const body = await res.json();
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, false);
    assert.equal(body.updates_schedule.error, "not_configured");
    assert.equal(stripeCalls.some(url => String(url).includes("/v1/subscription_schedules")), false);
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.plan, "template");
    assert.equal(rec.stripe_subscription_schedule, undefined);
  });

  it("issues the $49 key and records the failure when the schedule create fails", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("/v1/payment_intents/")) {
          return new Response(JSON.stringify({ id: "pi_test_sched", payment_method: "pm_test_card" }), { status: 200 });
        }
        if (u.includes("/attach")) {
          return new Response(JSON.stringify({ id: "pm_test_card", customer: "cus_test" }), { status: 200 });
        }
        if (u.includes("/v1/subscription_schedules")) {
          return new Response(JSON.stringify({ error: { message: "No such price: 'price_test_8'" } }), { status: 400 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, testCheckoutEvent({ event: { id: "evt_test_sched_fail", livemode: false } }), TEST_SECRET);
    const body = await res.json();
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, false);
    assert.equal(body.updates_schedule.error, "No such price: 'price_test_8'");
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.plan, "template");
    assert.equal(rec.updates_schedule_error, "No such price: 'price_test_8'");
  });

  it("does not schedule for a non-$49 checkout or a subscription-mode checkout", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const other = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_other", livemode: false },
      amount_total: 800,
    }), TEST_SECRET);
    assert.equal((await other.json()).issued, true);
    const sub = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_submode", livemode: false },
      mode: "subscription",
      subscription: "sub_test_1",
    }), TEST_SECRET);
    assert.equal((await sub.json()).issued, true);
    // Card-country reads run before fulfillment. They are not a schedule.
    assert.equal(stripeCalls.some(c => c.url.includes("/v1/subscription_schedules")), false);
  });

  it("does not create a second schedule when the buyer checks out again", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const nCalls = stripeCalls.length;
    const second = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_second", livemode: false },
      id: "cs_test_sched_2",
      payment_intent: "pi_test_sched_2",
    }), TEST_SECRET);
    assert.equal((await second.json()).issued, true);
    assert.equal(stripeCalls.slice(nCalls).some(c => c.method === "POST" && c.url.includes("/v1/subscription_schedules")), false);
  });

  it("does not schedule when the checkout session has no customer", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const res = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_nocust", livemode: false },
      customer: "",
    }), TEST_SECRET);
    const body = await res.json();
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, false);
    assert.equal(body.updates_schedule.error, "missing_customer_or_payment");
    assert.equal(stripeCalls.some(c => c.url.includes("/v1/subscription_schedules")), false);
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.plan, "template");
    assert.equal(rec.stripe_subscription_schedule, undefined);
    assert.equal(rec.updates_schedule_error, "missing_customer_or_payment");
  });

  it("still issues the $49 key when the card attach fails", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("api.stripe.com")) {
          stripeCalls.push({ url: u, body: init && init.body ? String(init.body) : "" });
          if (u.includes("/v1/payment_intents/")) {
            return new Response(JSON.stringify({ id: "pi_test_sched", payment_method: "pm_test_card" }), { status: 200 });
          }
          if (u.includes("/attach")) {
            return new Response(JSON.stringify({ error: { message: "No such payment_method: 'pm_test_card'" } }), { status: 400 });
          }
          if (u.includes("/v1/payment_methods/")) {
            return new Response(JSON.stringify({ id: "pm_test_card", customer: "cus_other" }), { status: 200 });
          }
          return new Response("{}", { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, testCheckoutEvent({ event: { id: "evt_test_attach_fail", livemode: false } }), TEST_SECRET);
    const body = await res.json();
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, false);
    assert.equal(body.updates_schedule.error, "No such payment_method: 'pm_test_card'");
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.plan, "template");
    assert.equal(rec.updates_schedule_error, "No such payment_method: 'pm_test_card'");
    assert.equal(stripeCalls.some(c => c.url.includes("/v1/subscription_schedules")), false);
  });

  it("cancels the $8/mo schedule on a full $49 refund", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    assert.equal((await kv.get("test:license:" + key, "json")).stripe_subscription_schedule, "sub_sched_test_1");
    const nCalls = stripeCalls.length;
    const refund = await postWebhook(env, {
      id: "evt_test_refund_sched",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_test_sched",
        customer: "cus_test",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
      } },
    }, TEST_SECRET);
    const body = await refund.json();
    assert.equal(body.revoked, true);
    assert.equal(body.schedule_cancelled, true);
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.status, "revoked");
    assert.equal(rec.updates_schedule_cancelled, true);
    const cancelCall = stripeCalls.slice(nCalls).find(c => c.url.includes("/v1/subscription_schedules/sub_sched_test_1/cancel"));
    assert.ok(cancelCall);
    assert.equal(cancelCall.method, "POST");
  });

  it("revokes the key and cancels the $8/mo schedule on a full refund of a taxed $49 charge with no stored mapping", async () => {
    // Taxed $49 checkout (subtotal 4900, total 5047), then the stored
    // checkout mapping is gone, so the refund must be classified from
    // the charge alone: a 5047 charge with no invoice is the template.
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_taxed_refund", livemode: false },
      amount_subtotal: 4900,
      amount_total: 5047,
    }), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    assert.equal((await kv.get("test:license:" + key, "json")).stripe_subscription_schedule, "sub_sched_test_1");
    kv.store.delete("test:stripe-payment:pi_test_sched");
    const nCalls = stripeCalls.length;
    const refund = await postWebhook(env, {
      id: "evt_test_taxed_refund_charge",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_test_sched",
        customer: "cus_test",
        amount: 5047,
        amount_refunded: 5047,
        refunded: true,
      } },
    }, TEST_SECRET);
    const body = await refund.json();
    assert.equal(body.revoked, true);
    assert.equal(body.schedule_cancelled, true);
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.status, "revoked");
    assert.equal(rec.updates_schedule_cancelled, true);
    const cancelCall = stripeCalls.slice(nCalls).find(c => c.url.includes("/v1/subscription_schedules/sub_sched_test_1/cancel"));
    assert.ok(cancelCall);
    assert.equal(cancelCall.method, "POST");
  });

  it("cancels the $8/mo schedule on a dispute", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    const nCalls = stripeCalls.length;
    const dispute = await postWebhook(env, {
      id: "evt_test_dispute_sched",
      livemode: false,
      type: "charge.dispute.created",
      data: { object: {
        payment_intent: "pi_test_sched",
        customer: "cus_test",
        billing_details: { email: "buyer@example.com" },
      } },
    }, TEST_SECRET);
    const body = await dispute.json();
    assert.equal(body.revoked, true);
    assert.equal(body.schedule_cancelled, true);
    assert.equal((await kv.get("test:license:" + key, "json")).status, "disputed");
    const cancelCall = stripeCalls.slice(nCalls).find(c => c.url.includes("/v1/subscription_schedules/sub_sched_test_1/cancel"));
    assert.ok(cancelCall);
  });

  it("reuses the paying key when the same customer checks out under a different email", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    assert.equal(await kv.get("test:stripe-customer-schedule:cus_test"), "sub_sched_test_1");
    const nCalls = stripeCalls.length;
    const second = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_second_email", livemode: false },
      id: "cs_test_sched_2",
      payment_intent: "pi_test_sched_2",
      customer: "cus_test",
      customer_details: { email: "other@example.com", name: "Other" },
    }), TEST_SECRET);
    assert.equal((await second.json()).issued, true);
    // Bug a: the new email resolves to the paying key — no second key.
    const key2 = await kv.get("test:license-email:other@example.com");
    assert.equal(key2, key);
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.email, "other@example.com");
    assert.equal(rec.stripe_subscription_schedule, "sub_sched_test_1");
    // Bug b: the repeat checkout keeps the membership plan.
    assert.equal(rec.plan, "membership");
    // The refund mapping for the second checkout also points at the
    // paying key, so a refund of it revokes the right record.
    assert.equal((await kv.get("test:stripe-payment:pi_test_sched_2", "json")).key, key);
    assert.equal(stripeCalls.slice(nCalls).some(c => c.method === "POST" && c.url.includes("/v1/subscription_schedules")), false);
  });

  it("drops membership on past_due and unpaid, and cancellation mail hides the key", async () => {
    const kv = memoryKv();
    const key = "FL-SUBSC-RIBE";
    await kv.put("license:" + key, JSON.stringify(activeRecord({
      plan: "membership",
      purchased: "2026-04-04",
      stripe_customer: "cus_sub",
      owns_template: false,
    })));
    await kv.put("license-customer:cus_sub", key);
    await kv.put("stripe-subscription:sub_member", JSON.stringify({ key: key, product: "membership" }));
    const emails = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const past = await postWebhook(env, {
      id: "evt_past",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_member", customer: "cus_sub", status: "past_due" } },
    }, LIVE_SECRET);
    assert.equal((await past.json()).membership_dropped, true);
    let rec = await kv.get("license:" + key, "json");
    assert.equal(rec.plan, "template");
    assert.equal(rec.status, "active");
    assert.equal(rec.purchased, "2026-04-04");
    assert.equal(emails[0].html.includes(key), false);
    assert.match(emails[0].html, /RIBE/);

    const back = await postWebhook(env, {
      id: "evt_back",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_member", customer: "cus_sub", status: "active" } },
    }, LIVE_SECRET);
    assert.equal((await back.json()).membership_restored, true);
    assert.equal((await kv.get("license:" + key, "json")).plan, "membership");

    const unpaid = await postWebhook(env, {
      id: "evt_unpaid",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_member", customer: "cus_sub", status: "unpaid" } },
    }, LIVE_SECRET);
    assert.equal((await unpaid.json()).membership_dropped, true);

    await kv.put("license:" + key, JSON.stringify(activeRecord({
      plan: "membership",
      purchased: "2026-04-04",
      stripe_customer: "cus_sub",
    })));
    emails.length = 0;
    const ended = await postWebhook(env, {
      id: "evt_deleted",
      livemode: true,
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_member", customer: "cus_sub", status: "canceled" } },
    }, LIVE_SECRET);
    assert.equal(ended.status, 200);
    rec = await kv.get("license:" + key, "json");
    assert.equal(rec.plan, "template");
    assert.equal(rec.status, "active");
    assert.equal(emails[0].html.includes(key), false);
    assert.match(emails[0].html, /Key ending <strong>RIBE<\/strong>/);

    await kv.put("license:" + key, JSON.stringify(activeRecord({
      plan: "membership",
      stripe_customer: "cus_sub",
    })));
    emails.length = 0;
    await postWebhook(env, {
      id: "evt_sched",
      livemode: true,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_member", customer: "cus_sub", status: "active", cancel_at_period_end: true, cancel_at: 1790000000 } },
    }, LIVE_SECRET);
    assert.equal((await kv.get("license:" + key, "json")).plan, "membership");
    assert.equal(emails[0].subject, "Your Fleetly Updates & Support is cancelled");
    assert.equal(emails[0].html.includes(key), false);
    assert.match(emails[0].html, /RIBE/);
  });

  it("does not change a revoked, disputed, or inactive license when its subscription is deleted", async () => {
    const kv = memoryKv();
    const emails = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        if (String(url).includes("api.resend.com")) emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    async function seed(key, status, extra) {
      await kv.put("license:" + key, JSON.stringify(activeRecord(Object.assign({
        email: status + "@example.com",
        plan: "membership",
        stripe_customer: "cus_" + status,
        stripe_subscription: "sub_" + status,
        stripe_subscription_schedule: "sched_" + status,
        status: status,
      }, extra || {}))));
      await kv.put("stripe-subscription:sub_" + status, JSON.stringify({ key: key, product: "membership" }));
    }
    await seed("FL-REVOK-ED01", "revoked", {
      revoke_reason: "full refund of template purchase",
      revoked_at: "2026-12-01",
    });
    await seed("FL-DISPU-TED1", "disputed", {
      dispute_reason: "fraudulent",
      disputed_at: "2026-12-02T00:00:00.000Z",
    });
    await seed("FL-INACT-IVE1", "deactivated", {
      deactivate_reason: "rotated",
    });
    await seed("FL-ACTIV-EKEY", "active", {});

    async function deleted(status) {
      return postWebhook(env, {
        id: "evt_del_" + status,
        livemode: true,
        type: "customer.subscription.deleted",
        data: { object: { id: "sub_" + status, customer: "cus_" + status, status: "canceled" } },
      }, LIVE_SECRET);
    }

    const beforeRevoked = await kv.get("license:FL-REVOK-ED01");
    const beforeDisputed = await kv.get("license:FL-DISPU-TED1");
    const beforeInactive = await kv.get("license:FL-INACT-IVE1");

    assert.equal((await deleted("revoked")).status, 200);
    assert.equal(await kv.get("license:FL-REVOK-ED01"), beforeRevoked);
    let rec = await kv.get("license:FL-REVOK-ED01", "json");
    assert.equal(rec.status, "revoked");
    assert.equal(rec.revoke_reason, "full refund of template purchase");
    assert.equal(rec.plan, "membership");
    assert.equal(emails.length, 0);

    assert.equal((await deleted("disputed")).status, 200);
    assert.equal(await kv.get("license:FL-DISPU-TED1"), beforeDisputed);
    rec = await kv.get("license:FL-DISPU-TED1", "json");
    assert.equal(rec.status, "disputed");
    assert.equal(rec.dispute_reason, "fraudulent");
    assert.equal(rec.disputed_at, "2026-12-02T00:00:00.000Z");
    assert.equal(emails.length, 0);

    assert.equal((await deleted("deactivated")).status, 200);
    assert.equal(await kv.get("license:FL-INACT-IVE1"), beforeInactive);
    rec = await kv.get("license:FL-INACT-IVE1", "json");
    assert.equal(rec.status, "deactivated");
    assert.equal(rec.plan, "membership");
    assert.equal(emails.length, 0);

    assert.equal((await deleted("active")).status, 200);
    rec = await kv.get("license:FL-ACTIV-EKEY", "json");
    assert.equal(rec.status, "active");
    assert.equal(rec.plan, "template");
    assert.equal(rec.stripe_subscription, "");
    assert.equal(rec.stripe_subscription_schedule, "");
    assert.equal(emails.length, 1);
    assert.equal(emails[0].html.includes("FL-ACTIV-EKEY"), false);
    assert.match(emails[0].html, /Key ending <strong>EKEY<\/strong>/);
    assert.match(emails[0].subject, /Updates & Support is cancelled/);
  });

  it("does not reactivate a revoked, disputed, or deactivated license when subscription events are replayed", async () => {
    const kv = memoryKv();
    const emails = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        if (String(url).includes("api.resend.com")) emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const licenses = [
      { status: "revoked", key: "FL-REPLAY-REV1", revoke_reason: "full refund of template purchase", revoked_at: "2026-12-01" },
      { status: "disputed", key: "FL-REPLAY-DIS1", dispute_reason: "fraudulent", disputed_at: "2026-12-02T00:00:00.000Z" },
      { status: "deactivated", key: "FL-REPLAY-DEA1", deactivate_reason: "rotated", deactivated_at: "2026-12-03" },
    ];
    const replays = [
      {
        name: "created",
        type: "customer.subscription.created",
        plan: "template",
        object: (id) => ({ id: id, customer: "cus_" + id, schedule: "sched_" + id, status: "active" }),
      },
      {
        name: "past_due",
        type: "customer.subscription.updated",
        plan: "membership",
        object: (id) => ({ id: id, customer: "cus_" + id, status: "past_due" }),
      },
      {
        name: "active",
        type: "customer.subscription.updated",
        plan: "template",
        object: (id) => ({ id: id, customer: "cus_" + id, status: "active" }),
      },
    ];
    for (const lic of licenses) {
      for (const replay of replays) {
        const id = "sub_" + replay.name + "_" + lic.status;
        await kv.put("license:" + lic.key + replay.name, JSON.stringify(activeRecord(Object.assign({
          email: lic.status + "@example.com",
          plan: replay.plan,
          stripe_customer: "cus_" + id,
          stripe_subscription: id,
          stripe_subscription_schedule: "sched_" + id,
          status: lic.status,
        }, lic))));
        await kv.put("stripe-subscription:" + id, JSON.stringify({ key: lic.key + replay.name, product: "membership" }));
        await kv.put("stripe-schedule:sched_" + id, JSON.stringify({ key: lic.key + replay.name, product: "membership" }));
      }
    }
    for (const lic of licenses) {
      for (const replay of replays) {
        const id = "sub_" + replay.name + "_" + lic.status;
        const storage = "license:" + lic.key + replay.name;
        const before = await kv.get(storage);
        const mapBefore = await kv.get("stripe-subscription:" + id);
        const res = await postWebhook(env, {
          id: "evt_" + replay.name + "_" + lic.status,
          livemode: true,
          type: replay.type,
          data: { object: replay.object(id) },
        }, LIVE_SECRET);
        assert.equal(res.status, 200, replay.name + " " + lic.status);
        assert.equal(await kv.get(storage), before, replay.name + " " + lic.status);
        assert.equal(await kv.get("stripe-subscription:" + id), mapBefore, replay.name + " " + lic.status);
        const rec = await kv.get(storage, "json");
        assert.equal(rec.status, lic.status, replay.name + " " + lic.status);
        assert.equal(rec.plan, replay.plan, replay.name + " " + lic.status);
      }
    }
    assert.equal(emails.length, 0);
  });

  it("keeps test licenses in their own namespace and requires the test signing secret", async () => {
    const kv = memoryKv();
    await kv.put("license:FL-LIVE0-LIVE", JSON.stringify(activeRecord({ email: "buyer@example.com" })));
    await kv.put("license-email:buyer@example.com", "FL-LIVE0-LIVE");
    await kv.put("skill-added:my-tasks", "2026-10-01");
    const env = testEnv(kv, { fetch: async () => new Response("{}", { status: 200 }) });
    const testEvent = checkoutEvent({
      event: { id: "evt_test_1", livemode: false },
      id: "cs_test_1",
      payment_intent: "pi_test_1",
      customer: "cus_test",
    });
    testEvent.livemode = false;
    testEvent.id = "evt_test_1";
    const wrong = await postWebhook(env, testEvent, LIVE_SECRET);
    assert.equal(wrong.status, 400);
    assert.equal(await kv.get("test:license-email:buyer@example.com"), null);

    const missing = await postWebhook(testEnv(kv, {
      STRIPE_WEBHOOK_SECRET_TEST: "",
      fetch: async () => new Response("{}", { status: 200 }),
    }), testEvent, TEST_SECRET);
    assert.equal((await missing.json()).error, "test_mode_not_configured");

    const ok = await postWebhook(env, testEvent, TEST_SECRET);
    assert.equal((await ok.json()).test, true);
    const testKey = await kv.get("test:license-email:buyer@example.com");
    assert.ok(testKey);
    assert.equal(await kv.get("license-email:buyer@example.com"), "FL-LIVE0-LIVE");
    assert.equal(await kv.get("license:" + testKey), null);
    const stored = await kv.get("test:license:" + testKey, "json");
    assert.equal(stored.test, true);
    const skill = await skills(env, testKey);
    const skillBody = await skill.json();
    assert.equal(skill.status, 200);
    assert.equal(skillBody.test, true);
    const look = await (await postJson(env, "/api/admin/lookup", { key: testKey }, { "x-admin-secret": ADMIN })).json();
    assert.equal(look.test, true);
    assert.equal(JSON.stringify(look).includes(testKey), false);
  });

  it("marks an event processing before the email so a retry cannot send a second one", async () => {
    const kv = memoryKv();
    let during = null;
    let calls = 0;
    const env = testEnv(kv, {
      fetch: async () => {
        calls += 1;
        during = await kv.get("stripe-event:evt_once");
        return new Response("{}", { status: 200 });
      },
    });
    const event = checkoutEvent({ event: { id: "evt_once" } });
    event.id = "evt_once";
    const first = await postWebhook(env, event, LIVE_SECRET);
    const firstBody = await first.json();
    assert.equal(firstBody.issued, true);
    assert.equal(JSON.stringify(firstBody).includes("FL-"), false);
    assert.equal(during, "processing");
    assert.equal(await kv.get("stripe-event:evt_once"), "done");
    const second = await postWebhook(env, event, LIVE_SECRET);
    assert.equal((await second.json()).deduped, true);
    // Card-country read, then the one welcome email. The retry adds neither.
    assert.equal(calls, 2);
  });

  it("sends the welcome license email on a new purchase and leaves renewal mail unchanged", async () => {
    const kv = memoryKv();
    const emails = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        if (String(url).includes("api.resend.com")) emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const welcomeEvent = checkoutEvent({ event: { id: "evt_welcome" } });
    welcomeEvent.id = "evt_welcome";
    assert.equal((await postWebhook(env, welcomeEvent, LIVE_SECRET)).status, 200);
    const key = await kv.get("license-email:buyer@example.com");
    assert.equal(emails.length, 1);
    assert.equal(emails[0].from, "Fleetly <hello@fleetlybots.com>");
    assert.equal(emails[0].subject, "Welcome to Fleetly — the key you received at purchase");
    assert.equal(emails[0].reply_to, "Fleetly Support <support@fleetlybots.com>");
    assert.equal(emails[0].html.includes("{{LICENSE_KEY}}"), false);
    assert.equal(emails[0].html.includes("https://fleetlybots.com/setup"), false);
    assert.equal(emails[0].html.includes(">" + key + "</p>"), true);
    assert.equal(emails[0].html.includes('href="https://onboarding.fleetlybots.com"'), true);
    assert.equal(emails[0].html.includes('href="https://template.fleetlybots.com"'), true);
    assert.equal(emails[0].html.includes(">https://template.fleetlybots.com</a>"), true);
    assert.equal(emails[0].html.includes("Start with the onboarding form. It tells you when to duplicate the template."), true);
    assert.ok(emails[0].html.indexOf(">" + key + "</p>") < emails[0].html.indexOf("Your Fleetly Notion Template:"));
    assert.ok(emails[0].html.indexOf("Your Fleetly Notion Template:") < emails[0].html.indexOf(">Start Fleetly</a>"));
    assert.equal(emails[0].html.includes('href="' + SETUP_MAP_URL + '"'), true);
    assert.equal(emails[0].html.includes(">See the setup map</a>"), true);
    assert.ok(emails[0].html.indexOf("Or paste this link into your browser:") < emails[0].html.indexOf("See the setup map"));
    const firstBill = new Date((Math.floor(Date.now() / 1000) + 180 * 86400) * 1000).toISOString().split("T")[0];
    const cancelUrl = "https://api.fleetlybots.com/api/cancel-updates?key=" + encodeURIComponent(key);
    const billingUrl = "https://api.fleetlybots.com/api/billing?key=" + encodeURIComponent(key);
    assert.equal(emails[0].html.includes('href="' + billingUrl + '"'), true);
    assert.equal(emails[0].html.includes(">Customer Portal</a>"), true);
    assert.equal(emails[0].text, [
      "Welcome to Fleetly.",
      "",
      "Fleetly is a Notion workspace that lets you run a team of AIs — Claude, ChatGPT, Muse, and Grok Bot — from one place, with shared memory and clear handoffs.",
      "",
      "The key you received at purchase is below. Next, open the onboarding form. It includes the Fleetly Notion template and Fleetly bot links, and it will walk you through setup.",
      "",
      "The key you received at purchase:",
      key,
      "",
      "$49 today includes 6 months of Updates & Support. After 6 months, you will be charged $8/month automatically until you cancel. Cancel anytime.",
      "Your first $8 charge is on " + firstBill + ". To cancel the scheduled plan before then, use this link: " + cancelUrl + " — the key you received at purchase keeps working.",
      "Manage your billing in the Customer Portal — update your card, see payment history, or cancel after the $8 plan starts: " + billingUrl,
      "",
      "Your Fleetly Notion Template: https://template.fleetlybots.com",
      "Start with the onboarding form. It tells you when to duplicate the template.",
      "",
      "Start Fleetly:",
      "https://onboarding.fleetlybots.com",
      "",
      "See the setup map: " + SETUP_MAP_URL,
      "",
      "Questions? Reply to this email.",
      "",
      "— The Fleetly team",
      "",
    ].join("\n"));

    const renewalEvent = checkoutEvent({
      event: { id: "evt_renew" },
      id: "cs_live_renew",
      mode: "subscription",
      subscription: "sub_renew",
      amount_total: 800,
    });
    renewalEvent.id = "evt_renew";
    assert.equal((await postWebhook(env, renewalEvent, LIVE_SECRET)).status, 200);
    assert.equal(emails.length, 2);
    assert.equal(emails[1].from, "Fleetly <hello@fleetlybots.com>");
    assert.equal(emails[1].subject, "Your Fleetly Updates & Support is active");
    assert.equal(emails[1].text, undefined);
    assert.equal(emails[1].reply_to, undefined);
    assert.equal(emails[1].html.includes("onboarding.fleetlybots.com"), false);
    assert.equal(emails[1].html.includes("setup-map.png"), false);
    assert.equal(emails[1].html.includes("template.fleetlybots.com"), false);
    assert.equal(emails[1].html.includes("Start with the onboarding form."), false);
    assert.equal(emails[1].html.includes("<strong>" + key + "</strong>"), true);
    assert.match(emails[1].html, /Your Fleetly Updates & Support is active — your right to use now stays current/);
  });

  it("serves the setup map PNG", async () => {
    const png = readFileSync(new URL("../public/setup-map.png", import.meta.url));
    const res = await worker.fetch(new Request(SETUP_MAP_URL));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("cache-control"), "public, max-age=86400");
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.equals(png), true);
    assert.equal(body.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  });

  it("escapes the license key in the welcome HTML", () => {
    const key = `FL-A&B<"'>`;
    const mail = newPurchaseLicenseEmail(key);
    assert.equal(mail.html.includes(key), false);
    assert.equal(mail.html.includes("FL-A&amp;B&lt;&quot;&#39;&gt;"), true);
    assert.equal(mail.text.includes(key), true);
  });

  it("still creates the schedule when the card is already saved on the customer", async () => {
    // Item 1: with setup_future_usage=off_session on the $49 link, Stripe
    // saves the card at checkout, so the attach is a no-op. The worker
    // must not fail the schedule when the attach errors but the payment
    // method is already on the customer.
    const kv = memoryKv();
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("/v1/payment_intents/")) {
          return new Response(JSON.stringify({ id: "pi_test_sched", payment_method: "pm_test_card" }), { status: 200 });
        }
        if (u.includes("/attach")) {
          return new Response(JSON.stringify({ error: { message: "Payment method already attached" } }), { status: 400 });
        }
        if (u.includes("/v1/payment_methods/")) {
          return new Response(JSON.stringify({ id: "pm_test_card", customer: "cus_test" }), { status: 200 });
        }
        if (u.includes("/v1/subscription_schedules")) {
          return new Response(JSON.stringify({ id: "sub_sched_test_1" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, testCheckoutEvent({ event: { id: "evt_test_attach_saved", livemode: false } }), TEST_SECRET);
    const body = await res.json();
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, true);
    assert.equal(body.updates_schedule.id, "sub_sched_test_1");
  });

  it("releases the schedule when the first $8 subscription is created", async () => {
    // Item 2 + bug c: customer.subscription.created releases the schedule
    // so the subscription is standalone and Portal-cancelable from the
    // first $8 month.
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    const nCalls = stripeCalls.length;
    const created = await postWebhook(env, {
      id: "evt_test_sub_created",
      livemode: false,
      type: "customer.subscription.created",
      data: { object: {
        id: "sub_8_test",
        customer: "cus_test",
        schedule: "sub_sched_test_1",
        status: "active",
      } },
    }, TEST_SECRET);
    const body = await created.json();
    assert.equal(body.subscription_created, true);
    assert.equal(body.schedule_released, true);
    const releaseCall = stripeCalls.slice(nCalls).find(c => c.url.includes("/v1/subscription_schedules/sub_sched_test_1/release"));
    assert.ok(releaseCall);
    assert.equal(releaseCall.method, "POST");
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.stripe_subscription, "sub_8_test");
    assert.equal(rec.plan, "membership");
    assert.equal(rec.updates_schedule_released, true);
  });

  it("redirects the billing link to the Customer Portal session", async () => {
    // Item 1: GET /api/billing?key=... creates a portal session for the
    // key's customer and redirects to billing.stripe.com.
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");

    const bad = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/billing?key=FL-BADKEY-12345&test=1"), env);
    assert.equal(bad.status, 200);
    assert.match(await bad.text(), /doesn't look right/);

    const nCalls = stripeCalls.length;
    const res = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/billing?key=" + encodeURIComponent(key) + "&test=1"), env);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://billing.stripe.com/p/session/test_123");
    const portalCall = stripeCalls.slice(nCalls).find(c => c.url.includes("/v1/billing_portal/sessions"));
    assert.ok(portalCall);
    assert.equal(portalCall.method, "POST");
    assert.ok(portalCall.body.includes("customer=cus_test"));
    assert.ok(portalCall.body.includes("cancel-updates"));

    // A key with no Stripe customer gets a plain page, not a redirect.
    const bareKey = "FL-TEST2-KEY99";
    await kv.put("test:license:" + bareKey, JSON.stringify({ status: "active", test: true }));
    const bare = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/billing?key=" + bareKey + "&test=1"), env);
    assert.equal(bare.status, 200);
    assert.match(await bare.text(), /no billing record/);

    // Once the $8 plan has started, the cancel page points at the portal.
    const created = await postWebhook(env, {
      id: "evt_test_sub_created_billing",
      livemode: false,
      type: "customer.subscription.created",
      data: { object: { id: "sub_8_test", customer: "cus_test", schedule: "sub_sched_test_1", status: "active" } },
    }, TEST_SECRET);
    assert.equal((await created.json()).schedule_released, true);
    const started = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/cancel-updates?key=" + encodeURIComponent(key) + "&test=1"), env);
    const startedHtml = await started.text();
    assert.ok(startedHtml.includes("/api/billing?key=" + encodeURIComponent(key)));
    assert.ok(startedHtml.includes("Customer Portal"));
  });

  it("records a schedule release failure, alerts, and acks so Stripe does not retry forever", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const errors = [];
    const orig = console.error;
    console.error = (line) => errors.push(String(line));
    let releaseFails = true;
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("api.stripe.com")) {
          stripeCalls.push({ method: (init && init.method) || "GET", url: u, body: init && init.body ? String(init.body) : "" });
          if (u.includes("/v1/payment_intents/")) {
            return new Response(JSON.stringify({ id: "pi_test_sched", payment_method: "pm_test_card" }), { status: 200 });
          }
          if (u.includes("/attach")) {
            return new Response(JSON.stringify({ id: "pm_test_card", customer: "cus_test" }), { status: 200 });
          }
          if (u.includes("/release")) {
            if (releaseFails) {
              return new Response(JSON.stringify({
                error: {
                  type: "invalid_request_error",
                  code: "subscription_schedule_not_releasable",
                  message: "The schedule is not active yet.",
                },
              }), { status: 400 });
            }
            return new Response(JSON.stringify({ id: "sub_sched_test_1", status: "released" }), { status: 200 });
          }
          if (u.includes("/v1/subscription_schedules/sub_sched_test_1")) {
            return new Response(JSON.stringify({ id: "sub_sched_test_1", status: "active" }), { status: 200 });
          }
          if (u.includes("/v1/subscription_schedules")) {
            return new Response(JSON.stringify({ id: "sub_sched_test_1" }), { status: 200 });
          }
          return new Response("{}", { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    try {
      const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
      assert.equal((await first.json()).updates_schedule.created, true);
      const key = await kv.get("test:license-email:buyer@example.com");
      const subEvent = {
        id: "evt_test_sub_created_retry",
        livemode: false,
        type: "customer.subscription.created",
        data: { object: {
          id: "sub_8_test",
          customer: "cus_test",
          schedule: "sub_sched_test_1",
          status: "active",
        } },
      };
      const failed = await postWebhook(env, subEvent, TEST_SECRET);
      assert.equal(failed.status, 200);
      const failedBody = await failed.json();
      assert.equal(failedBody.subscription_created, true);
      assert.equal(failedBody.schedule_released, false);
      const rec = await kv.get("test:license:" + key, "json");
      assert.equal(rec.status, "active");
      assert.equal(rec.plan, "membership");
      assert.equal(rec.stripe_subscription, "sub_8_test");
      assert.equal(rec.updates_schedule_released, false);
      assert.equal(rec.updates_schedule_release_error, "The schedule is not active yet.");
      assert.equal(await kv.get("test:stripe-event:evt_test_sub_created_retry"), "done");
      assert.equal(errors.length, 1);
      const alert = JSON.parse(errors[0]);
      assert.equal(alert.event, "updates_schedule_release_error");
      assert.equal(alert.id, "evt_test_sub_created_retry");
      assert.equal(alert.schedule, "sub_sched_test_1");
      assert.equal(alert.type, "invalid_request_error");
      assert.equal(alert.code, "subscription_schedule_not_releasable");
      assert.equal(alert.message, "The schedule is not active yet.");
      assert.equal(errors[0].includes(key), false);
      // The failure is saved, so a later created event can release it.
      // The same event id is not run again.
      releaseFails = false;
      const replay = await postWebhook(env, subEvent, TEST_SECRET);
      assert.equal((await replay.json()).deduped, true);
      assert.equal((await kv.get("test:license:" + key, "json")).updates_schedule_released, false);
      const again = await postWebhook(env, Object.assign({}, subEvent, { id: "evt_test_sub_created_again" }), TEST_SECRET);
      assert.equal(again.status, 200);
      assert.equal((await again.json()).schedule_released, true);
      const after = await kv.get("test:license:" + key, "json");
      assert.equal(after.updates_schedule_released, true);
      assert.equal(after.updates_schedule_release_error, undefined);
    } finally {
      console.error = orig;
    }
  });

  it("treats a schedule Stripe already released as released", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const key = "FL-RELSD-DONE";
    await kv.put("test:license:" + key, JSON.stringify(activeRecord({
      status: "active",
      plan: "membership",
      stripe_customer: "cus_rel",
      stripe_subscription_schedule: "sub_sched_done",
      test: true,
    })));
    await kv.put("test:stripe-schedule:sub_sched_done", JSON.stringify({ key: key, product: "membership" }));
    const env = testEnv(kv, {
      fetch: async (url) => {
        const u = String(url);
        stripeCalls.push(u);
        if (u.includes("/release")) {
          return new Response(JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "subscription_schedule_invalid",
              message: "You cannot release a subscription schedule that is currently in the `released` state. It must be in `not_started, active` state.",
            },
          }), { status: 400 });
        }
        if (u.includes("/v1/subscription_schedules/sub_sched_done")) {
          return new Response(JSON.stringify({ id: "sub_sched_done", status: "active" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, {
      id: "evt_already_released",
      livemode: false,
      type: "customer.subscription.created",
      data: { object: { id: "sub_rel", customer: "cus_rel", schedule: "sub_sched_done", status: "active" } },
    }, TEST_SECRET);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).schedule_released, true);
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.updates_schedule_released, true);
    assert.equal(rec.updates_schedule_release_error, undefined);
    assert.equal(rec.status, "active");
    assert.equal(stripeCalls.some(u => u.includes("/release")), true);
  });

  it("acks a missing schedule without retrying the webhook", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const errors = [];
    const orig = console.error;
    console.error = (line) => errors.push(String(line));
    const key = "FL-NOSCH-EDUL";
    await kv.put("test:license:" + key, JSON.stringify(activeRecord({
      status: "active",
      plan: "template",
      stripe_customer: "cus_nosched",
      stripe_subscription_schedule: "sub_sched_gone",
      test: true,
    })));
    await kv.put("test:stripe-schedule:sub_sched_gone", JSON.stringify({ key: key, product: "membership" }));
    const env = testEnv(kv, {
      fetch: async (url) => {
        const u = String(url);
        stripeCalls.push({ method: "GET", url: u });
        return new Response(JSON.stringify({
          error: { type: "invalid_request_error", code: "resource_missing", message: "No such subscription_schedule: 'sub_sched_gone'" },
        }), { status: 404 });
      },
    });
    try {
      const res = await postWebhook(env, {
        id: "evt_missing_schedule",
        livemode: false,
        type: "customer.subscription.created",
        data: { object: { id: "sub_nosched", customer: "cus_nosched", schedule: "sub_sched_gone", status: "active" } },
      }, TEST_SECRET);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.subscription_created, true);
      assert.equal(body.schedule_released, false);
      const rec = await kv.get("test:license:" + key, "json");
      assert.equal(rec.stripe_subscription, "sub_nosched");
      assert.equal(rec.plan, "membership");
      assert.equal(rec.status, "active");
      assert.equal(rec.updates_schedule_released, undefined);
      assert.equal(rec.updates_schedule_release_error, "No such subscription_schedule: 'sub_sched_gone'");
      assert.equal(stripeCalls.some(c => c.url.includes("/release")), false);
      assert.equal(await kv.get("test:stripe-event:evt_missing_schedule"), "done");
      assert.equal(errors.length, 1);
      const alert = JSON.parse(errors[0]);
      assert.equal(alert.code, "resource_missing");
      assert.equal(alert.schedule, "sub_sched_gone");
      assert.equal(errors[0].includes(key), false);
    } finally {
      console.error = orig;
    }
  });

  it("does not release twice when customer.subscription.created is replayed", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    const event = {
      id: "evt_test_sub_created_replay",
      livemode: false,
      type: "customer.subscription.created",
      data: { object: {
        id: "sub_8_test",
        customer: "cus_test",
        schedule: "sub_sched_test_1",
        status: "active",
      } },
    };
    const created = await postWebhook(env, event, TEST_SECRET);
    assert.equal((await created.json()).schedule_released, true);
    const releases = () => stripeCalls.filter(c => c.method === "POST" && c.url.includes("/release"));
    assert.equal(releases().length, 1);
    const replay = await postWebhook(env, event, TEST_SECRET);
    assert.equal((await replay.json()).deduped, true);
    assert.equal(releases().length, 1);
    const rec = await kv.get("test:license:" + key, "json");
    assert.equal(rec.updates_schedule_released, true);
    assert.equal(rec.status, "active");
  });

  it("records a dispute that arrives before the checkout mapping, and a later event revokes it", async () => {
    // A successful invoice_payments lookup with no rows is unresolved.
    // It is recorded and acked. Once checkout writes the payment mapping,
    // a new dispute event for that payment intent revokes the key.
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const disputeEvent = {
      id: "evt_test_dispute_early",
      livemode: false,
      type: "charge.dispute.created",
      data: { object: {
        id: "dp_early",
        object: "dispute",
        payment_intent: "pi_test_sched",
        charge: "ch_early",
        customer: "cus_test",
      } },
    };
    const early = await postWebhook(env, disputeEvent, TEST_SECRET);
    assert.equal(early.status, 200);
    assert.equal((await early.json()).ignored, "unmatched_money_event");
    assert.ok(await kv.get("test:unmatched-money:evt_test_dispute_early"));
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    const later = await postWebhook(env, {
      id: "evt_test_dispute_later",
      livemode: false,
      type: "charge.dispute.created",
      data: { object: {
        id: "dp_later",
        object: "dispute",
        payment_intent: "pi_test_sched",
        charge: "ch_later",
        customer: "cus_test",
      } },
    }, TEST_SECRET);
    assert.equal(later.status, 200);
    assert.equal((await later.json()).revoked, true);
    assert.equal((await kv.get("test:license:" + key, "json")).status, "disputed");
  });

  it("ignores a subscription.created event with no matching license", async () => {
    const kv = memoryKv();
    const env = stripeTestEnv(kv, []);
    const created = await postWebhook(env, {
      id: "evt_test_sub_created_nolic",
      livemode: false,
      type: "customer.subscription.created",
      data: { object: {
        id: "sub_8_other",
        customer: "cus_unknown",
        schedule: "sub_sched_unknown",
        status: "active",
      } },
    }, TEST_SECRET);
    assert.equal((await created.json()).ignored, "subscription.created_no_license");
  });

  it("keeps the plan on a repeat checkout while the $8 schedule is live", async () => {
    // Bug b, focused: the plan must not drop to template just because
    // the checkout is a repeat.
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    rec.plan = "template";
    await kv.put("test:license:" + key, JSON.stringify(rec));
    const second = await postWebhook(env, testCheckoutEvent({
      event: { id: "evt_test_repeat_plan", livemode: false },
      id: "cs_test_sched_3",
      payment_intent: "pi_test_sched_3",
    }), TEST_SECRET);
    assert.equal((await second.json()).issued, true);
    assert.equal((await kv.get("test:license:" + key, "json")).plan, "membership");
  });

  it("lets the buyer cancel the scheduled $8 plan before it starts", async () => {
    // Item 8: GET shows the confirm page, POST cancels the schedule, and
    // the key keeps working (template plan, active status).
    const kv = memoryKv();
    const stripeCalls = [];
    const env = stripeTestEnv(kv, stripeCalls);
    const first = await postWebhook(env, testCheckoutEvent(), TEST_SECRET);
    assert.equal((await first.json()).updates_schedule.created, true);
    const key = await kv.get("test:license-email:buyer@example.com");
    const rec = await kv.get("test:license:" + key, "json");
    const firstBill = rec.updates_first_bill;
    assert.ok(firstBill);

    const bad = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/cancel-updates?key=FL-BADKEY-12345&test=1"), env);
    assert.equal(bad.status, 200);
    assert.match(await bad.text(), /doesn't look right/);

    const confirm = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/cancel-updates?key=" + encodeURIComponent(key) + "&test=1"), env);
    assert.equal(confirm.status, 200);
    const confirmHtml = await confirm.text();
    assert.match(confirmHtml, /Cancel your scheduled \$8\/mo/);
    assert.ok(confirmHtml.includes(firstBill));
    assert.ok(confirmHtml.includes("/api/billing?key=" + encodeURIComponent(key)));
    assert.ok(confirmHtml.includes("Customer Portal"));

    const nCalls = stripeCalls.length;
    const done = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/cancel-updates?key=" + encodeURIComponent(key) + "&test=1",
      { method: "POST" }), env);
    assert.equal(done.status, 200);
    assert.match(await done.text(), /won't be charged/);
    const cancelCall = stripeCalls.slice(nCalls).find(c => c.url.includes("/v1/subscription_schedules/sub_sched_test_1/cancel"));
    assert.ok(cancelCall);
    const after = await kv.get("test:license:" + key, "json");
    assert.equal(after.updates_schedule_cancelled, true);
    assert.equal(after.status, "active");
    assert.equal(after.plan, "template");
    assert.equal(after.owns_template, true);

    const again = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/cancel-updates?key=" + encodeURIComponent(key) + "&test=1"), env);
    assert.match(await again.text(), /no scheduled \$8\/mo plan/);
  });

  it("puts the auto-renewal line, first-charge date and cancel link in the key email", async () => {
    // Item 10: wording rules — no trial/free/license/license key.
    const key = "FL-TEST0-KEY12";
    const renewal = {
      firstBill: "2027-05-27",
      cancelUrl: "https://api.fleetlybots.com/api/cancel-updates?key=" + encodeURIComponent(key) + "&test=1",
      billingUrl: "https://api.fleetlybots.com/api/billing?key=" + encodeURIComponent(key) + "&test=1",
    };
    const mail = newPurchaseLicenseEmail(key, renewal);
    assert.ok(mail.html.includes("$49 today includes 6 months of Updates &amp; Support. After 6 months, you will be charged $8/month automatically until you cancel. Cancel anytime."));
    assert.ok(mail.html.includes("Your first $8 charge is on <strong>2027-05-27</strong>"));
    assert.ok(mail.html.includes('href="' + renewal.cancelUrl.replace(/&/g, "&amp;") + '"'));
    assert.ok(mail.html.includes('href="' + renewal.billingUrl.replace(/&/g, "&amp;") + '"'));
    assert.ok(mail.html.includes(">Customer Portal</a>"));
    assert.ok(mail.text.includes("$49 today includes 6 months of Updates & Support. After 6 months, you will be charged $8/month automatically until you cancel. Cancel anytime."));
    assert.ok(mail.text.includes("Your first $8 charge is on 2027-05-27. To cancel the scheduled plan before then, use this link: " + renewal.cancelUrl));
    assert.ok(mail.text.includes("Manage your billing in the Customer Portal — update your card, see payment history, or cancel after the $8 plan starts: " + renewal.billingUrl));
    assert.equal(mail.html.toLowerCase().includes("license key"), false);
    assert.equal(mail.html.toLowerCase().includes("trial"), false);
    assert.equal(mail.html.toLowerCase().includes("free"), false);
    assert.equal(mail.text.toLowerCase().includes("license key"), false);

    // A billing-only renewal (subscription-mode checkout) shows the
    // portal line without the renewal block.
    const billingOnly = newPurchaseLicenseEmail(key, { billingUrl: renewal.billingUrl });
    assert.ok(billingOnly.html.includes(">Customer Portal</a>"));
    assert.equal(billingOnly.html.includes("You will be charged $8/month"), false);
    assert.ok(billingOnly.text.includes("Manage your billing in the Customer Portal"));

    const plain = newPurchaseLicenseEmail(key);
    assert.equal(plain.html.includes("You will be charged $8/month"), false);
    assert.equal(plain.text.includes("You will be charged $8/month"), false);
    assert.equal(plain.html.includes("Customer Portal"), false);
    assert.equal(plain.text.includes("Customer Portal"), false);
  });

  it("blocks the EU, the rest of the EEA, and the UK from one list", () => {
    assert.equal(BLOCKED_BUYER_COUNTRIES.length, 41);
    assert.equal(new Set(BLOCKED_BUYER_COUNTRIES).size, 41);
    const eu = ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"];
    const territories = ["GG", "JE", "IM", "GI", "AX", "GP", "MQ", "GF", "RE", "YT"];
    for (const code of eu.concat(["IS", "LI", "NO", "GB"], territories)) {
      assert.equal(isBlockedBuyerCountry(code), true, code);
    }
    for (const code of ["US", "CA", "AU", "CH", "JP", "MX", "NZ", "BR", ""]) {
      assert.equal(isBlockedBuyerCountry(code), false, code);
    }
    assert.equal(isBlockedBuyerCountry("uk"), true);
    assert.equal(isBlockedBuyerCountry(" EL "), true);
    assert.equal(buyerRegionBlock({ billing: "US", card: "GB" }).blocked, true);
    assert.equal(buyerRegionBlock({ billing: "DE", card: "US" }).blocked, true);
    assert.equal(buyerRegionBlock({ billing: "US", card: "US", shipping: "NO" }).countries.join(","), "NO");
    assert.equal(buyerRegionBlock({}).blocked, false);
    assert.equal(buyerRegionBlock({ billing: "CH", card: "CH" }).blocked, false);
    const mail = regionRefusalEmail(true);
    assert.equal(mail.subject, "Fleetly isn't available in your region yet");
    assert.equal((mail.subject + mail.text + mail.html).toLowerCase().includes("never"), false);
    assert.equal(regionRefusalEmail(false).text.includes("refunded"), false);
    const rule = regionRadarBlockRule();
    assert.match(rule, /^Block if :card_country: IN \(.+\) OR :billing_address_country: IN \(.+\)$/);
    for (const code of BLOCKED_BUYER_COUNTRIES) {
      const quoted = "'" + code.toLowerCase() + "'";
      assert.equal(rule.split(quoted).length, 3, code);
    }
    assert.equal(rule.includes("'us'"), false);
    assert.equal(rule.includes("'ch'"), false);
  });

  it("refunds a blocked billing country and does not issue or email a key", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const emails = [];
    const env = regionEnv(kv, stripeCalls, emails, { card: "US" });
    const res = await postWebhook(env, regionCheckout({
      event: { id: "evt_region_de", livemode: false },
      customer_details: { email: "berlin@example.com", name: "Ada", address: { country: "DE" } },
    }), TEST_SECRET);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.issued, false);
    assert.equal(body.refused, "region");
    assert.equal(body.refunded, true);
    assert.equal(body.email_sent, true);
    assert.equal(storedLicenseRecords(kv).length, 0);
    assert.equal(emails.length, 1);
    assert.match(emails[0].subject, /isn't available in your region yet/);
    assert.equal(JSON.stringify(emails[0]).toLowerCase().includes("never"), false);
    assert.equal(JSON.stringify(emails[0]).includes("FL-"), false);
    const refund = stripeCalls.find(c => c.url.includes("/v1/refunds"));
    assert.ok(refund);
    assert.equal(refund.method, "POST");
    assert.match(refund.body, /payment_intent=pi_region/);
    assert.equal(refund.idempotency, "fleetly-region-refund-pi_region");
    assert.equal(stripeCalls.some(c => c.url.includes("/v1/subscription_schedules")), false);
    assert.equal((await kv.get("test:stripe-payment:pi_region", "json")).product, "region_refusal");
  });

  it("refunds a UK card with a US billing address and leaves a US card alone", async () => {
    const kv = memoryKv();
    const blockedCalls = [];
    const blockedMail = [];
    const blocked = regionEnv(kv, blockedCalls, blockedMail, { card: "GB", pmBilling: "US" });
    const refused = await postWebhook(blocked, regionCheckout({
      event: { id: "evt_region_gb_card", livemode: false },
      id: "cs_region_gb",
      payment_intent: "pi_region_gb",
      customer_details: { email: "mixed@example.com", name: "Pat", address: { country: "US" } },
    }), TEST_SECRET);
    assert.equal((await refused.json()).refused, "region");
    assert.equal(storedLicenseRecords(kv).length, 0);
    assert.equal(blockedMail.length, 1);
    assert.equal(blockedCalls.some(c => c.method === "POST" && c.url.includes("/v1/subscription_schedules")), false);

    const allowedCalls = [];
    const allowedMail = [];
    const allowed = regionEnv(kv, allowedCalls, allowedMail, { card: "US", pmBilling: "US" });
    const ok = await postWebhook(allowed, regionCheckout({
      event: { id: "evt_region_us", livemode: false },
      id: "cs_region_us",
      payment_intent: "pi_region_us",
      customer: "cus_us",
      customer_details: { email: "austin@example.com", name: "Sam", address: { country: "US" } },
    }), TEST_SECRET);
    const okBody = await ok.json();
    assert.equal(okBody.issued, true);
    assert.equal(okBody.updates_schedule.created, true);
    const key = await kv.get("test:license-email:austin@example.com");
    assert.match(key, /^FL-/);
    assert.equal((await kv.get("test:license:" + key, "json")).status, "active");
    assert.match(allowedMail.map(m => m.subject).join("\n"), /the key you received at purchase/);
  });

  it("issues a key when the country is missing, and refuses when the card country is still blocked", async () => {
    const kv = memoryKv();
    const openCalls = [];
    const open = regionEnv(kv, openCalls, [], { card: "" });
    const missing = await postWebhook(open, regionCheckout({
      event: { id: "evt_region_missing", livemode: false },
      id: "cs_region_missing",
      payment_intent: "pi_region_missing",
      customer_details: { email: "nocountry@example.com", name: "No Country" },
    }), TEST_SECRET);
    assert.equal((await missing.json()).issued, true);
    assert.match(await kv.get("test:license-email:nocountry@example.com"), /^FL-/);

    const cardCalls = [];
    const cardMail = [];
    const cardEnv = regionEnv(kv, cardCalls, cardMail, { card: "NO" });
    const refused = await postWebhook(cardEnv, regionCheckout({
      event: { id: "evt_region_no_card", livemode: false },
      id: "cs_region_no",
      payment_intent: "pi_region_no",
      customer_details: { email: "oslo@example.com", name: "No Address" },
    }), TEST_SECRET);
    assert.equal((await refused.json()).refused, "region");
    assert.equal(await kv.get("test:license-email:oslo@example.com"), null);
    assert.equal(cardMail.length, 1);
  });

  it("does not issue a key when the card country cannot be read", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
      fetch: async (url) => {
        if (String(url).includes("/v1/payment_intents/")) {
          return new Response(JSON.stringify({ error: { message: "stripe down" } }), { status: 500 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, regionCheckout({
      event: { id: "evt_region_down", livemode: false },
      customer_details: { email: "retry@example.com", name: "Retry", address: { country: "US" } },
    }), TEST_SECRET);
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error, "region_check_failed");
    assert.equal(storedLicenseRecords(kv).length, 0);
  });

  it("keeps an existing key when a later blocked checkout is refunded or disputed", async () => {
    const kv = memoryKv();
    const emails = [];
    const env = regionEnv(kv, [], emails, { card: "IE" });
    await kv.put("test:license:FL-KEEP1-AAAA", JSON.stringify(activeRecord({
      email: "keep@example.com",
      stripe_customer: "cus_test",
      plan: "membership",
      purchased: "2026-06-01",
    })));
    await kv.put("test:license-customer:cus_test", "FL-KEEP1-AAAA");
    await kv.put("test:license-email:keep@example.com", "FL-KEEP1-AAAA");
    const checkout = await postWebhook(env, regionCheckout({
      event: { id: "evt_region_again", livemode: false },
      customer: "cus_test",
      customer_details: { email: "keep@example.com", name: "Keep", address: { country: "US" } },
    }), TEST_SECRET);
    assert.equal((await checkout.json()).refused, "region");
    assert.equal((await kv.get("test:license:FL-KEEP1-AAAA", "json")).status, "active");
    assert.equal((await kv.get("test:license:FL-KEEP1-AAAA", "json")).purchased, "2026-06-01");

    const refund = await postWebhook(env, {
      id: "evt_region_refund",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        payment_intent: "pi_region",
        customer: "cus_test",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
      } },
    }, TEST_SECRET);
    assert.equal((await refund.json()).ignored, "region_refusal");
    assert.equal((await kv.get("test:license:FL-KEEP1-AAAA", "json")).status, "active");

    const dispute = await postWebhook(env, {
      id: "evt_region_dispute",
      livemode: false,
      type: "charge.dispute.created",
      data: { object: {
        payment_intent: "pi_region",
        customer: "cus_test",
        billing_details: { email: "keep@example.com" },
      } },
    }, TEST_SECRET);
    assert.equal((await dispute.json()).ignored, "region_refusal");
    assert.equal((await kv.get("test:license:FL-KEEP1-AAAA", "json")).plan, "membership");
  });

  it("cancels a blocked subscription checkout and retries a failed refund without issuing a key", async () => {
    const kv = memoryKv();
    const stripeCalls = [];
    const emails = [];
    let refundFails = true;
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("api.stripe.com")) {
          stripeCalls.push({ method: (init && init.method) || "GET", url: u });
          if (u.includes("/v1/refunds")) {
            if (refundFails) {
              return new Response(JSON.stringify({ error: { message: "temporary" } }), { status: 500 });
            }
            return new Response(JSON.stringify({ id: "re_region_sub" }), { status: 200 });
          }
          if (u.includes("/v1/subscriptions/")) {
            return new Response(JSON.stringify({ id: "sub_region", status: "canceled" }), { status: 200 });
          }
          return new Response("{}", { status: 200 });
        }
        if (u.includes("api.resend.com")) emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const event = regionCheckout({
      event: { id: "evt_region_sub", livemode: false },
      mode: "subscription",
      subscription: "sub_region",
      customer_details: { email: "paris@example.com", name: "Paris", address: { country: "FR" } },
    });
    const first = await postWebhook(env, event, TEST_SECRET);
    assert.equal(first.status, 500);
    assert.equal(storedLicenseRecords(kv).length, 0);
    assert.equal(emails.length, 0);
    refundFails = false;
    const second = await postWebhook(env, event, TEST_SECRET);
    const body = await second.json();
    assert.equal(second.status, 200);
    assert.equal(body.issued, false);
    assert.equal(body.refunded, true);
    assert.equal(emails.length, 1);
    assert.equal(storedLicenseRecords(kv).length, 0);
    assert.ok(stripeCalls.some(c => c.method === "DELETE" && c.url.includes("/v1/subscriptions/sub_region")));
    const deleted = await postWebhook(env, {
      id: "evt_region_sub_deleted",
      livemode: false,
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_region", customer: "cus_test", status: "canceled" } },
    }, TEST_SECRET);
    assert.equal((await deleted.json()).ignored, "region_refusal");
  });

  it("treats an already-refunded payment as settled and still withholds the key", async () => {
    const kv = memoryKv();
    const emails = [];
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("/v1/refunds")) {
          return new Response(JSON.stringify({ error: { message: "Charge ch_1 has already been refunded." } }), { status: 400 });
        }
        if (u.includes("api.resend.com")) emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, regionCheckout({
      event: { id: "evt_region_done", livemode: false },
      customer_details: { email: "reykjavik@example.com", name: "Rey", address: { country: "IS" } },
    }), TEST_SECRET);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.refused, "region");
    assert.equal(body.refunded, true);
    assert.equal(emails.length, 1);
    assert.equal(storedLicenseRecords(kv).length, 0);
  });

  it("sells to a Switzerland buyer the same way it sells to a US buyer", async () => {
    const kv = memoryKv();
    const emails = [];
    const env = regionEnv(kv, [], emails, { card: "CH", pmBilling: "CH" });
    const res = await postWebhook(env, regionCheckout({
      event: { id: "evt_region_ch", livemode: false },
      id: "cs_region_ch",
      payment_intent: "pi_region_ch",
      customer: "cus_ch",
      customer_details: { email: "zurich@example.com", name: "Zurich", address: { country: "CH" } },
    }), TEST_SECRET);
    const body = await res.json();
    assert.equal(body.issued, true);
    assert.equal(body.updates_schedule.created, true);
    assert.match(await kv.get("test:license-email:zurich@example.com"), /^FL-/);
    assert.match(emails.map(m => m.subject).join("\n"), /the key you received at purchase/);
  });

  it("refunds a basil invoice through invoice.payments", async () => {
    const invoice = {
      id: "in_basil",
      object: "invoice",
      payments: {
        object: "list",
        data: [{
          id: "inpay_basil",
          object: "invoice_payment",
          status: "paid",
          payment: { type: "payment_intent", payment_intent: "pi_basil" },
        }],
      },
    };
    assert.equal(Object.prototype.hasOwnProperty.call(invoice, "payment_intent"), false);
    assert.equal(paymentRefFromInvoice(invoice).paymentIntent, "pi_basil");
    assert.equal(paymentRefFromInvoice({
      payments: { data: [{ status: "paid", payment: { type: "charge", charge: "ch_basil" } }] },
    }).charge, "ch_basil");
    const kv = memoryKv();
    const stripeCalls = [];
    const emails = [];
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("api.stripe.com")) {
          const headers = init && init.headers ? init.headers : {};
          stripeCalls.push({
            method: (init && init.method) || "GET",
            url: u,
            body: init && init.body ? String(init.body) : "",
            idempotency: headers["Idempotency-Key"] || "",
          });
          if (u.includes("/v1/invoices/in_basil")) {
            return new Response(JSON.stringify(invoice), { status: 200 });
          }
          if (u.includes("/v1/refunds")) {
            return new Response(JSON.stringify({ id: "re_basil", status: "succeeded" }), { status: 200 });
          }
          if (u.includes("/v1/subscriptions/sub_basil")) {
            return new Response(JSON.stringify({ id: "sub_basil", status: "canceled" }), { status: 200 });
          }
          return new Response("{}", { status: 200 });
        }
        if (u.includes("api.resend.com")) emails.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, regionCheckout({
      event: { id: "evt_basil", livemode: false },
      id: "cs_basil_session",
      payment_intent: "",
      invoice: "in_basil",
      mode: "subscription",
      subscription: "sub_basil",
      customer_details: { email: "basil@example.com", name: "Basil", address: { country: "DE" } },
    }), TEST_SECRET);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.issued, false);
    assert.equal(body.refunded, true);
    assert.equal(storedLicenseRecords(kv).length, 0);
    const refund = stripeCalls.find(c => c.url.includes("/v1/refunds"));
    assert.ok(refund);
    assert.match(refund.body, /payment_intent=pi_basil/);
    assert.equal(refund.idempotency, "fleetly-region-refund-pi_basil");
    assert.equal(emails.length, 1);
  });

  it("treats a canceled subscription status as already cancelled", async () => {
    const kv = memoryKv();
    let reads = 0;
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      fetch: async (url, init) => {
        const u = String(url);
        const method = (init && init.method) || "GET";
        if (u.includes("/v1/refunds")) {
          return new Response(JSON.stringify({ id: "re_status", status: "succeeded" }), { status: 200 });
        }
        if (u.includes("/v1/subscriptions/sub_status") && method === "DELETE") {
          return new Response(JSON.stringify({ error: { code: "resource_missing", message: "nope" } }), { status: 404 });
        }
        if (u.includes("/v1/subscriptions/sub_status") && method === "GET") {
          reads += 1;
          return new Response(JSON.stringify({ id: "sub_status", status: "canceled" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const res = await postWebhook(env, regionCheckout({
      event: { id: "evt_sub_status", livemode: false },
      id: "cs_sub_status",
      subscription: "sub_status",
      customer_details: { email: "status@example.com", name: "Status", address: { country: "DE" } },
    }), TEST_SECRET);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).refunded, true);
    assert.equal(reads, 1);
    assert.equal(storedLicenseRecords(kv).length, 0);
  });

  it("does not issue a license when the Stripe secret or the card lookup fails", async () => {
    const logs = [];
    const orig = console.warn;
    console.warn = (line) => logs.push(String(line));
    try {
      const kv = memoryKv();
      const env = testEnv(kv, { STRIPE_SECRET_KEY: "", STRIPE_SECRET_KEY_TEST: "" });
      const res = await postWebhook(env, regionCheckout({
        event: { id: "evt_nosecret", livemode: false },
        id: "cs_test_nosecretXYZ",
        customer_details: { email: "nosecret@example.com", name: "No", address: { country: "US" } },
      }), TEST_SECRET);
      assert.equal(res.status, 500);
      assert.equal((await res.json()).error, "region_check_failed");
      assert.equal(storedLicenseRecords(kv).length, 0);
      const alert = logs.map(parseLog).find(row => row && row.event === "region_check_failed");
      assert.equal(alert.code, "not_configured");
      assert.equal(alert.session, "retXYZ");
      assert.equal(JSON.stringify(alert).includes("cs_"), false);

      logs.length = 0;
      const kv2 = memoryKv();
      const env2 = testEnv(kv2, {
        STRIPE_SECRET_KEY_TEST: "sk_test_fake",
        fetch: async (url) => {
          if (String(url).includes("api.stripe.com")) {
            return new Response(JSON.stringify({
              error: { code: "rate_limit", message: "secret sk_test_fake too many" },
            }), { status: 429 });
          }
          return new Response("{}", { status: 200 });
        },
      });
      const res2 = await postWebhook(env2, regionCheckout({
        event: { id: "evt_lookup", livemode: false },
        id: "cs_lookup_session",
        customer_details: { email: "lookup@example.com", name: "Look", address: { country: "US" } },
      }), TEST_SECRET);
      assert.equal(res2.status, 500);
      assert.equal(storedLicenseRecords(kv2).length, 0);
      const raw = logs.join("\n");
      assert.equal(raw.includes("sk_test_fake"), false);
      assert.equal(raw.includes("too many"), false);
      const alert2 = logs.map(parseLog).find(row => row && row.event === "region_check_failed");
      assert.equal(alert2.code, "rate_limit");
      assert.equal(alert2.session, "ession");
    } finally {
      console.warn = orig;
    }
  });

  it("completes a sale when every country signal is missing and logs region_unknown", async () => {
    const logs = [];
    const orig = console.warn;
    console.warn = (line) => logs.push(String(line));
    try {
      const kv = memoryKv();
      const env = regionEnv(kv, [], [], { card: "" });
      const res = await postWebhook(env, regionCheckout({
        event: { id: "evt_unknown_region", livemode: false },
        id: "cs_unknown_region1",
        payment_intent: "pi_unknown_region",
        customer_details: { email: "unknown-region@example.com", name: "Unknown" },
      }), TEST_SECRET);
      assert.equal((await res.json()).issued, true);
      assert.match(await kv.get("test:license-email:unknown-region@example.com"), /^FL-/);
      const alert = logs.map(parseLog).find(row => row && row.event === "region_unknown");
      assert.ok(alert);
      assert.equal(alert.session, "egion1");
      assert.equal(JSON.stringify(alert).includes("cs_unknown_region1"), false);
    } finally {
      console.warn = orig;
    }
  });

  it("does not revoke an earlier license when a region-refused charge has no payment intent", async () => {
    const kv = memoryKv();
    const env = regionEnv(kv, [], [], { card: "DE" });
    await kv.put("test:license:FL-KEEP2-BBBB", JSON.stringify(activeRecord({
      email: "keep2@example.com",
      stripe_customer: "cus_keep",
      stripe_payment_intent: "pi_owned",
      status: "active",
      plan: "template",
    })));
    await kv.put("test:license-customer:cus_keep", "FL-KEEP2-BBBB");
    await kv.put("test:stripe-payment:pi_owned", JSON.stringify({ key: "FL-KEEP2-BBBB", product: "template" }));
    const checkout = await postWebhook(env, regionCheckout({
      event: { id: "evt_keep_region", livemode: false },
      id: "cs_keep_region",
      payment_intent: "pi_fresh",
      customer: "cus_keep",
      customer_details: { email: "keep2@example.com", name: "Keep", address: { country: "US" } },
    }), TEST_SECRET);
    assert.equal((await checkout.json()).refused, "region");
    assert.equal((await kv.get("test:stripe-payment:pi_owned", "json")).key, "FL-KEEP2-BBBB");
    assert.equal((await kv.get("test:stripe-payment:pi_fresh", "json")).product, "region_refusal");
    assert.equal(await kv.get("test:stripe-customer-region:cus_keep"), null);
    const refund = await postWebhook(env, {
      id: "evt_keep_refund",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        customer: "cus_keep",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
      } },
    }, TEST_SECRET);
    assert.equal((await refund.json()).reason, "no_mapping");
    assert.equal((await kv.get("test:license:FL-KEEP2-BBBB", "json")).status, "active");
  });

  it("revokes a later legitimate purchase after a refused checkout, even without a payment intent", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("/v1/invoice_payments")) {
          return new Response(JSON.stringify(basilInvoicePayments("inpay_legit", "in_legit", "pi_legit_later", false)), { status: 200 });
        }
        if (u.includes("/v1/invoices/in_legit")) {
          return new Response(JSON.stringify(basilSubscriptionInvoice("in_legit", "sub_legit")), { status: 200 });
        }
        if (u.includes("/v1/refunds")) {
          return new Response(JSON.stringify({ id: "re_refused", status: "succeeded" }), { status: 200 });
        }
        if (u.includes("/v1/payment_intents/")) {
          return new Response(JSON.stringify({ id: "pi_legit", payment_method: "pm_legit" }), { status: 200 });
        }
        if (u.includes("/v1/payment_methods/")) {
          return new Response(JSON.stringify({ id: "pm_legit", card: { country: "US" } }), { status: 200 });
        }
        if (u.includes("api.resend.com")) return new Response("{}", { status: 200 });
        return new Response("{}", { status: 200 });
      },
    });
    const refused = await postWebhook(env, regionCheckout({
      event: { id: "evt_same_refused", livemode: false },
      id: "cs_same_refused",
      payment_intent: "pi_refused",
      customer: "cus_same",
      customer_details: { email: "same@example.com", name: "Same", address: { country: "DE" } },
    }), TEST_SECRET);
    assert.equal((await refused.json()).refused, "region");
    assert.equal(await kv.get("test:stripe-customer-region:cus_same"), null);

    const legit = await postWebhook(env, regionCheckout({
      event: { id: "evt_same_legit", livemode: false },
      id: "cs_same_legit",
      payment_intent: "pi_legit",
      invoice: "in_legit",
      subscription: "sub_legit",
      mode: "subscription",
      customer: "cus_same",
      customer_details: { email: "same@example.com", name: "Same", address: { country: "US" } },
    }), TEST_SECRET);
    assert.equal((await legit.json()).issued, true);
    const key = await kv.get("test:license-email:same@example.com");
    assert.match(key, /^FL-/);
    assert.equal(await kv.get("test:stripe-customer-region:cus_same"), null);
    // The invoice row is removed so the refund has to follow invoice → subscription.
    kv.store.delete("test:stripe-invoice:in_legit");

    const refusedRefund = await postWebhook(env, {
      id: "evt_same_refused_refund",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        id: "ch_refused",
        payment_intent: "pi_refused",
        customer: "cus_same",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
      } },
    }, TEST_SECRET);
    assert.equal((await refusedRefund.json()).ignored, "region_refusal");
    assert.equal((await kv.get("test:license:" + key, "json")).status, "active");

    const legitRefund = await postWebhook(env, {
      id: "evt_same_legit_refund",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        id: "ch_legit",
        object: "charge",
        payment_intent: "pi_legit_later",
        customer: "cus_same",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
      } },
    }, TEST_SECRET);
    assert.equal((await legitRefund.json()).revoked, true);
    assert.equal((await kv.get("test:license:" + key, "json")).status, "revoked");
  });

  it("revokes a full refund that names the checkout invoice and has no payment intent", async () => {
    const kv = memoryKv();
    const env = regionEnv(kv, [], [], { card: "US" });
    const checkout = await postWebhook(env, regionCheckout({
      event: { id: "evt_inv_checkout", livemode: false },
      id: "cs_inv_refund",
      payment_intent: "pi_inv_checkout",
      invoice: "in_sub_named",
      customer: "cus_inv",
      mode: "payment",
      amount_subtotal: 4900,
      amount_total: 4900,
      customer_details: { email: "invoice-refund@example.com", name: "Invoice", address: { country: "US" } },
    }), TEST_SECRET);
    assert.equal((await checkout.json()).issued, true);
    const key = await kv.get("test:license-email:invoice-refund@example.com");
    assert.equal((await kv.get("test:stripe-invoice:in_sub_named", "json")).product, "template");

    const refund = await postWebhook(env, {
      id: "evt_inv_refund",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        id: "ch_inv_refund",
        object: "charge",
        customer: "cus_inv",
        amount: 4900,
        amount_refunded: 4900,
        refunded: true,
        refunds: {
          object: "list",
          data: [{ id: "re_inv", object: "refund", invoice: "in_sub_named" }],
        },
      } },
    }, TEST_SECRET);
    const body = await refund.json();
    assert.equal(body.revoked, true);
    assert.equal((await kv.get("test:license:" + key, "json")).status, "revoked");
    assert.equal(await kv.get("test:unmatched-money:evt_inv_refund"), null);
  });

  it("drops membership from a product-less mapping using the basil invoice payment", async () => {
    const kv = memoryKv();
    const key = "FL-PLAIN-848X";
    await kv.put("test:license:" + key, JSON.stringify(activeRecord({
      plan: "membership",
      owns_template: true,
      stripe_customer: "cus_plain",
      stripe_subscription: "sub_plain",
      stripe_payment_intent: "pi_checkout_only",
      status: "active",
    })));
    await kv.put("test:license-customer:cus_plain", key);
    await kv.put("test:stripe-subscription:sub_plain", JSON.stringify({ key: key }));
    const env = testEnv(kv, {
      fetch: async (url) => {
        const u = String(url);
        if (u.includes("/v1/invoice_payments")) {
          return new Response(JSON.stringify(basilInvoicePayments("inpay_plain", "in_plain", "pi_plain_renew", false)), { status: 200 });
        }
        if (u.includes("/v1/invoices/in_plain")) {
          return new Response(JSON.stringify(basilSubscriptionInvoice("in_plain", "sub_plain")), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const refund = await postWebhook(env, {
      id: "evt_plain_refund",
      livemode: false,
      type: "charge.refunded",
      data: { object: {
        id: "ch_plain",
        object: "charge",
        payment_intent: "pi_plain_renew",
        customer: "cus_plain",
        amount: 848,
        amount_refunded: 848,
        refunded: true,
      } },
    }, TEST_SECRET);
    assert.equal((await refund.json()).membership_dropped, true);
    const record = await kv.get("test:license:" + key, "json");
    assert.equal(record.status, "active");
    assert.equal(record.plan, "template");
    assert.equal(await kv.get("test:unmatched-money:evt_plain_refund"), null);
  });

  it("does not dispute a license from the customer or email alone", async () => {
    const logs = [];
    const orig = console.warn;
    console.warn = (line) => logs.push(String(line));
    try {
      const kv = memoryKv();
      const key = "FL-DISP0-KEEP";
      await kv.put("license:" + key, JSON.stringify(activeRecord({
        email: "disp@example.com",
        stripe_customer: "cus_disp",
        stripe_payment_intent: "pi_disp_real",
        status: "active",
      })));
      await kv.put("license-customer:cus_disp", key);
      await kv.put("license-email:disp@example.com", key);
      const env = testEnv(kv);
      const res = await postWebhook(env, {
        id: "evt_disp_unmatched",
        livemode: true,
        type: "charge.dispute.created",
        data: { object: {
          id: "dp_abcdef",
          customer: "cus_disp",
          billing_details: { email: "disp@example.com" },
        } },
      }, LIVE_SECRET);
      assert.equal((await res.json()).ignored, "unmatched_event");
      assert.equal((await kv.get("license:" + key, "json")).status, "active");
      const alert = logs.map(parseLog).find(row => row && row.event === "unmatched_event");
      assert.equal(alert.type, "charge.dispute.created");
      assert.equal(alert.id, "abcdef");
      assert.equal(JSON.stringify(alert).includes("dp_abcdef"), false);
    } finally {
      console.warn = orig;
    }
  });

  it("does not apply an unmatched subscription.created to an existing license", async () => {
    const logs = [];
    const orig = console.warn;
    console.warn = (line) => logs.push(String(line));
    try {
      const kv = memoryKv();
      const key = "FL-SUBC0-KEEP";
      await kv.put("test:license:" + key, JSON.stringify(activeRecord({
        plan: "template",
        stripe_customer: "cus_subc",
        status: "active",
      })));
      await kv.put("test:license-customer:cus_subc", key);
      const env = testEnv(kv);
      const res = await postWebhook(env, {
        id: "evt_sub_created_unmatched",
        livemode: false,
        type: "customer.subscription.created",
        data: { object: {
          id: "sub_nomatch1",
          customer: "cus_subc",
          schedule: "sub_sched_other",
          status: "active",
        } },
      }, TEST_SECRET);
      assert.equal((await res.json()).ignored, "unmatched_event");
      assert.equal((await kv.get("test:license:" + key, "json")).plan, "template");
      const alert = logs.map(parseLog).find(row => row && row.event === "unmatched_event");
      assert.equal(alert.type, "customer.subscription.created");
      assert.equal(alert.id, "match1");
    } finally {
      console.warn = orig;
    }
  });

  it("does not apply an unmatched subscription.updated to an existing license", async () => {
    const logs = [];
    const orig = console.warn;
    console.warn = (line) => logs.push(String(line));
    try {
      const kv = memoryKv();
      const key = "FL-SUBU0-KEEP";
      await kv.put("license:" + key, JSON.stringify(activeRecord({
        plan: "membership",
        stripe_customer: "cus_subu",
        status: "active",
      })));
      await kv.put("license-customer:cus_subu", key);
      const env = testEnv(kv);
      const res = await postWebhook(env, {
        id: "evt_sub_updated_unmatched",
        livemode: true,
        type: "customer.subscription.updated",
        data: { object: { id: "sub_nomatch2", customer: "cus_subu", status: "past_due" } },
      }, LIVE_SECRET);
      assert.equal((await res.json()).ignored, "unmatched_event");
      assert.equal((await kv.get("license:" + key, "json")).plan, "membership");
      const alert = logs.map(parseLog).find(row => row && row.event === "unmatched_event");
      assert.equal(alert.type, "customer.subscription.updated");
      assert.equal(alert.id, "match2");
    } finally {
      console.warn = orig;
    }
  });

  it("does not apply an unmatched subscription.deleted to an existing license", async () => {
    const logs = [];
    const orig = console.warn;
    console.warn = (line) => logs.push(String(line));
    try {
      const kv = memoryKv();
      const key = "FL-SUBD0-KEEP";
      await kv.put("license:" + key, JSON.stringify(activeRecord({
        plan: "membership",
        stripe_customer: "cus_subd",
        status: "active",
      })));
      await kv.put("license-customer:cus_subd", key);
      const env = testEnv(kv);
      const res = await postWebhook(env, {
        id: "evt_sub_deleted_unmatched",
        livemode: true,
        type: "customer.subscription.deleted",
        data: { object: { id: "sub_nomatch3", customer: "cus_subd", status: "canceled" } },
      }, LIVE_SECRET);
      assert.equal((await res.json()).ignored, "unmatched_event");
      const rec = await kv.get("license:" + key, "json");
      assert.equal(rec.plan, "membership");
      assert.equal(rec.status, "active");
      const alert = logs.map(parseLog).find(row => row && row.event === "unmatched_event");
      assert.equal(alert.type, "customer.subscription.deleted");
      assert.equal(alert.id, "match3");
    } finally {
      console.warn = orig;
    }
  });

  it("reads the subscription from a basil invoice, then a legacy invoice", () => {
    assert.equal(subscriptionIdFromInvoice({
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_basil" } },
      subscription: "sub_old",
    }), "sub_basil");
    assert.equal(subscriptionIdFromInvoice({
      parent: { subscription_details: { subscription: { id: "sub_obj" } } },
    }), "sub_obj");
    assert.equal(subscriptionIdFromInvoice({ subscription: "sub_old" }), "sub_old");
    assert.equal(subscriptionIdFromInvoice(null), "");
  });

  it("revokes the license on a basil renewal refund and dispute resolved through invoice payments", async () => {
    const kv = memoryKv();
    const right = "FL-RENEW-RIGHT";
    const other = "FL-RENEW-OTHER";
    await kv.put("test:license:" + right, JSON.stringify(activeRecord({
      email: "renew@example.com",
      stripe_customer: "cus_renew",
      stripe_payment_intent: "pi_checkout",
      stripe_subscription: "sub_renew",
      owns_template: true,
      plan: "membership",
      status: "active",
    })));
    await kv.put("test:license:" + other, JSON.stringify(activeRecord({
      email: "other-renew@example.com",
      stripe_customer: "cus_other",
      stripe_payment_intent: "pi_other",
      stripe_subscription: "sub_other",
      status: "active",
    })));
    await kv.put("test:license-customer:cus_renew", right);
    await kv.put("test:stripe-subscription:sub_renew", JSON.stringify({ key: right, product: "template" }));
    await kv.put("test:stripe-subscription:sub_other", JSON.stringify({ key: other, product: "template" }));
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY_TEST: "sk_test_fake",
      fetch: async (url) => {
        const u = String(url);
        if (u.includes("/v1/invoice_payments") && u.includes("pi_renew_new")) {
          return new Response(JSON.stringify(basilInvoicePayments("inpay_renew", "in_renew", "pi_renew_new", false)), { status: 200 });
        }
        if (u.includes("/v1/invoice_payments") && u.includes("pi_renew_dispute")) {
          return new Response(JSON.stringify(basilInvoicePayments("inpay_dispute", "in_renew", "pi_renew_dispute", false)), { status: 200 });
        }
        if (u.includes("/v1/invoices/in_renew")) {
          return new Response(JSON.stringify(basilSubscriptionInvoice("in_renew", "sub_renew")), { status: 200 });
        }
        return new Response(JSON.stringify(basilInvoicePaymentList([])), { status: 200 });
      },
    });
    const refund = await postWebhook(env, {
      id: "evt_renew_refund",
      livemode: false,
      type: "charge.refunded",
      data: { object: basilCharge("ch_renew", "pi_renew_new", "cus_renew", 4900) },
    }, TEST_SECRET);
    assert.equal((await refund.json()).revoked, true);
    assert.equal((await kv.get("test:license:" + right, "json")).status, "revoked");
    assert.equal((await kv.get("test:license:" + other, "json")).status, "active");

    await kv.put("test:license:" + right, JSON.stringify(activeRecord({
      email: "renew@example.com",
      stripe_customer: "cus_renew",
      stripe_payment_intent: "pi_checkout",
      stripe_subscription: "sub_renew",
      owns_template: true,
      plan: "membership",
      status: "active",
    })));
    const dispute = await postWebhook(env, {
      id: "evt_renew_dispute",
      livemode: false,
      type: "charge.dispute.created",
      data: { object: basilDispute("dp_renew", "ch_renew_d", "pi_renew_dispute") },
    }, TEST_SECRET);
    assert.equal((await dispute.json()).revoked, true);
    assert.equal((await kv.get("test:license:" + right, "json")).status, "disputed");
    assert.equal((await kv.get("test:license:" + other, "json")).status, "active");
  });

  it("records one unmatched entry when invoice payments do not name a license, and retries a lookup error", async () => {
    const logs = [];
    const orig = console.warn;
    console.warn = (line) => logs.push(String(line));
    try {
      const kv = memoryKv();
      const key = "FL-MONEY-KEEP";
      await kv.put("license:" + key, JSON.stringify(activeRecord({
        stripe_customer: "cus_money",
        stripe_payment_intent: "pi_real",
        stripe_subscription: "sub_real",
        status: "active",
      })));
      await kv.put("license-customer:cus_money", key);
      let paymentsFail = true;
      const env = testEnv(kv, {
        fetch: async (url) => {
          const u = String(url);
          if (u.includes("/v1/invoice_payments")) {
            if (paymentsFail) {
              return new Response(JSON.stringify({ error: { code: "rate_limit", message: "slow down sk_live_fake" } }), { status: 429 });
            }
            return new Response(JSON.stringify(basilInvoicePayments("inpay_none", "in_nowhere", "pi_nowhereXY", true)), { status: 200 });
          }
          if (u.includes("/v1/invoices/in_nowhere")) {
            return new Response(JSON.stringify({ id: "in_nowhere", object: "invoice", parent: null }), { status: 200 });
          }
          return new Response(JSON.stringify(basilInvoicePaymentList([])), { status: 200 });
        },
      });
      const failed = await postWebhook(env, {
        id: "evt_money_fail",
        livemode: true,
        created: Math.floor(Date.now() / 1000),
        type: "charge.refunded",
        data: { object: basilCharge("ch_nowhere", "pi_nowhereXY", "cus_money", 4900) },
      }, LIVE_SECRET);
      assert.equal(failed.status, 500);
      assert.equal(await kv.get("unmatched-money:evt_money_fail"), null);
      assert.equal((await kv.get("license:" + key, "json")).status, "active");

      paymentsFail = false;
      const recorded = await postWebhook(env, {
        id: "evt_money_review",
        livemode: true,
        created: Math.floor(Date.now() / 1000),
        type: "charge.refunded",
        data: { object: basilCharge("ch_nowhere", "pi_nowhereXY", "cus_money", 4900) },
      }, LIVE_SECRET);
      assert.equal(recorded.status, 200);
      assert.equal((await recorded.json()).ignored, "unmatched_money_event");
      assert.equal((await kv.get("license:" + key, "json")).status, "active");
      const row = await kv.get("unmatched-money:evt_money_review", "json");
      assert.equal(row.type, "charge.refunded");
      assert.equal(row.id, "hereXY");
      assert.equal(JSON.stringify(row).includes("pi_nowhereXY"), false);
      const alert = logs.map(parseLog).find(entry => entry && entry.event === "unmatched_money_event");
      assert.equal(alert.id, "hereXY");
      assert.equal(logs.join("\n").includes("sk_live_fake"), false);
    } finally {
      console.warn = orig;
    }
  });

  it("writes an unmatched entry and returns 200 when the event is older than 24 hours", async () => {
    const kv = memoryKv();
    const key = "FL-STALE-KEEP";
    await kv.put("license:" + key, JSON.stringify(activeRecord({
      stripe_customer: "cus_stale",
      stripe_payment_intent: "pi_real",
      status: "active",
    })));
    const env = testEnv(kv, {
      fetch: async () => new Response(JSON.stringify({ error: { code: "api_error" } }), { status: 500 }),
    });
    const res = await postWebhook(env, {
      id: "evt_stale_money",
      livemode: true,
      created: Math.floor(Date.now() / 1000) - 25 * 60 * 60,
      type: "charge.refunded",
      data: { object: basilCharge("ch_stale", "pi_staleXY", "cus_stale", 4900) },
    }, LIVE_SECRET);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ignored, "unmatched_money_event");
    assert.ok(await kv.get("unmatched-money:evt_stale_money"));
    assert.equal((await kv.get("license:" + key, "json")).status, "active");
  });

  it("keeps both unmatched entries when two money events are recorded together", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, {
      fetch: async () => new Response(JSON.stringify(basilInvoicePaymentList([])), { status: 200 }),
    });
    const one = {
      id: "evt_con_a",
      livemode: false,
      type: "charge.refunded",
      data: { object: basilCharge("ch_con_a", "pi_con_aaa", "cus_con", 4900) },
    };
    const two = {
      id: "evt_con_b",
      livemode: false,
      type: "charge.dispute.created",
      data: { object: basilDispute("dp_con_b", "ch_con_b", "pi_con_bbb") },
    };
    const [a, b] = await Promise.all([
      postWebhook(env, one, TEST_SECRET),
      postWebhook(env, two, TEST_SECRET),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.ok(await kv.get("test:unmatched-money:evt_con_a"));
    assert.ok(await kv.get("test:unmatched-money:evt_con_b"));
    await attachNamedAdmin(env, ADMIN_KEY);
    const listed = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/unmatched-money?test=1", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    const body = await listed.json();
    assert.equal(listed.status, 200);
    assert.equal(body.entries.length, 2);
  });

  it("maps a $49 buyer's $8 schedule as template and skips an ambiguous pair", async () => {
    const kv = memoryKv();
    const key = "FL-BACK-FILL";
    const ambiguous = "FL-AMBIG-KEY1";
    await kv.put("license:" + key, JSON.stringify(activeRecord({
      stripe_customer: "cus_backfill",
      status: "active",
      plan: "membership",
      owns_template: true,
      stripe_subscription_schedule: "sub_sched_bf",
    })));
    await kv.put("license:" + ambiguous, JSON.stringify(activeRecord({
      stripe_customer: "cus_ambig",
      status: "active",
      plan: "membership",
      owns_template: true,
    })));
    const env = testEnv(kv, {
      STRIPE_SECRET_KEY: "sk_live_fake",
      STRIPE_UPDATES_PRICE_ID: "price_updates_8",
      fetch: async (url) => {
        const u = String(url);
        if (u.includes("customer=cus_backfill")) {
          return new Response(JSON.stringify({
            object: "list",
            data: [
              basilSubscription("sub_updates", "price_updates_8", "sub_sched_bf"),
              basilSubscription("sub_other", "price_unrelated", ""),
            ],
          }), { status: 200 });
        }
        if (u.includes("customer=cus_ambig")) {
          return new Response(JSON.stringify({
            object: "list",
            data: [
              basilSubscription("sub_ambig_a", "price_updates_8", ""),
              basilSubscription("sub_ambig_b", "price_updates_8", ""),
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
      },
    });
    const preview = await postJson(env, "/api/admin/backfill-subscription-mappings", {
      dry_run: true,
      keys: [key, ambiguous],
    }, { "x-admin-key": ADMIN_KEY });
    const previewBody = await preview.json();
    assert.equal(preview.status, 200);
    const write = previewBody.changes.find(row => row.license_ending === "FILL");
    assert.equal(write.action, "would_write");
    assert.equal(write.subscription, "sub_updates");
    assert.equal(write.product, "template");
    const amb = previewBody.changes.find(row => row.license_ending === "KEY1");
    assert.equal(amb.action, "skip");
    assert.equal(amb.reason, "ambiguous");
    assert.equal(await kv.get("stripe-subscription:sub_updates"), null);
    assert.equal(await kv.get("stripe-subscription:sub_other"), null);

    const applied = await postJson(env, "/api/admin/backfill-subscription-mappings", {
      dry_run: false,
      keys: [key],
    }, { "x-admin-key": ADMIN_KEY });
    assert.equal((await applied.json()).changes[0].action, "write");
    assert.equal((await kv.get("stripe-subscription:sub_updates", "json")).product, "template");
    assert.equal((await kv.get("stripe-subscription:sub_updates", "json")).key, key);
  });
});

// Shapes from stripe-node 18.4.0, OpenAPI spec for API version 2025-07-30.basil.
function basilInvoicePaymentList(rows) {
  return { object: "list", url: "/v1/invoice_payments", has_more: false, data: rows };
}

function basilInvoicePayments(id, invoice, paymentIntent, livemode) {
  return basilInvoicePaymentList([{
    id: id,
    object: "invoice_payment",
    amount_paid: 4900,
    amount_requested: 4900,
    created: 1391288554,
    currency: "usd",
    invoice: invoice,
    is_default: true,
    livemode: !!livemode,
    payment: { type: "payment_intent", payment_intent: paymentIntent },
    status: "paid",
    status_transitions: { canceled_at: null, paid_at: 1391288554 },
  }]);
}

function basilSubscriptionInvoice(id, subscription) {
  return {
    id: id,
    object: "invoice",
    parent: {
      type: "subscription_details",
      quote_details: null,
      subscription_details: { metadata: null, subscription: subscription },
    },
  };
}

function basilCharge(id, paymentIntent, customer, amount) {
  return {
    id: id,
    object: "charge",
    amount: amount,
    amount_refunded: amount,
    currency: "usd",
    customer: customer,
    payment_intent: paymentIntent,
    refunded: true,
  };
}

function basilDispute(id, charge, paymentIntent) {
  return {
    id: id,
    object: "dispute",
    amount: 4900,
    charge: charge,
    currency: "usd",
    payment_intent: paymentIntent,
  };
}

function basilSubscription(id, priceId, schedule) {
  return {
    id: id,
    object: "subscription",
    schedule: schedule || null,
    items: {
      object: "list",
      data: [{
        id: "si_" + id,
        object: "subscription_item",
        price: { id: priceId, object: "price" },
      }],
    },
  };
}

function parseLog(line) {
  try { return JSON.parse(line); } catch (e) { return null; }
}

function storedLicenseRecords(kv) {
  return [...kv.store.keys()].filter(k => /(^|:)license:[^:-]/.test(k));
}

function regionCheckout(overrides) {
  return testCheckoutEvent(Object.assign({
    event: { id: "evt_region", livemode: false },
    id: "cs_region",
    payment_intent: "pi_region",
    customer: "cus_test",
    amount_subtotal: 4900,
    amount_total: 5047,
  }, overrides || {}));
}

function regionEnv(kv, stripeCalls, emails, card) {
  const country = card && Object.prototype.hasOwnProperty.call(card, "card") ? card.card : "US";
  const pmBilling = card && card.pmBilling ? card.pmBilling : "";
  return testEnv(kv, {
    STRIPE_SECRET_KEY_TEST: "sk_test_fake",
    STRIPE_UPDATES_PRICE_ID_TEST: "price_test_8",
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes("api.stripe.com")) {
        const headers = init && init.headers ? init.headers : {};
        stripeCalls.push({
          method: (init && init.method) || "GET",
          url: u,
          body: init && init.body ? String(init.body) : "",
          idempotency: headers["Idempotency-Key"] || headers["idempotency-key"] || "",
        });
        if (u.includes("/v1/payment_intents/")) {
          return new Response(JSON.stringify({ id: "pi_region", payment_method: "pm_region" }), { status: 200 });
        }
        if (u.includes("/attach")) {
          return new Response(JSON.stringify({ id: "pm_region", customer: "cus_test" }), { status: 200 });
        }
        if (u.includes("/v1/payment_methods/")) {
          return new Response(JSON.stringify({
            id: "pm_region",
            card: country ? { country: country } : {},
            billing_details: { address: pmBilling ? { country: pmBilling } : {} },
            customer: "cus_test",
          }), { status: 200 });
        }
        if (u.includes("/v1/refunds")) {
          return new Response(JSON.stringify({ id: "re_region", status: "succeeded" }), { status: 200 });
        }
        if (u.includes("/v1/subscription_schedules")) {
          return new Response(JSON.stringify({ id: "sub_sched_region" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }
      if (u.includes("api.resend.com")) emails.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    },
  });
}

function skills(env, key) {
  return worker.fetch(new Request(
    "https://api.fleetlybots.com/api/skills/my-tasks?key=" + encodeURIComponent(key)), env);
}

function kb(env, key) {
  return worker.fetch(new Request(
    "https://api.fleetlybots.com/api/kb/search?key=" + encodeURIComponent(key) + "&q=fleetly+template"), env);
}

function ticket(env, key) {
  return postJson(env, "/api/tickets", { key: key, problem: "The license field will not save." });
}
