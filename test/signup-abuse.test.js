import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, PEPPER } from "../v1/harness.js";
import { hmacHex } from "../v1/crypto.js";
import { canonicalizeEmail } from "../licensing.js";
import { migrateShared, SHARED_VERSION } from "../v1/shared.js";
import { QA_AUDIT_CHAIN_KEY } from "../v1/crypto.js";

const PUBLIC = {
  ok: true,
  message: "Check your email for your Fleetly setup link and license key.",
};

async function signup(env, email, extra) {
  const headers = Object.assign({
    "content-type": "application/json",
    "cf-connecting-ip": extra && extra.ip || "203.0.113.40",
    "user-agent": extra && extra.ua || "FleetlyAbuseTest/1.0",
  }, extra && extra.headers || {});
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, name: extra && extra.name || "Trial User" }),
  }), env);
  const body = await res.json();
  return { status: res.status, body };
}

function licenseKeys(env) {
  const keys = [];
  for (const name of env.LICENSES.store.keys()) {
    if (String(name).startsWith("license:")) keys.push(String(name).slice("license:".length));
  }
  return keys;
}

async function d1Dump(shared) {
  const licenses = await shared.db.all(`SELECT * FROM licenses`);
  const keys = await shared.db.all(`SELECT * FROM api_keys`);
  return JSON.stringify({ licenses, keys });
}

describe("signup abuse prevention", () => {
  it("canonicalizes Gmail dots, +tags, and googlemail.com", () => {
    assert.equal(canonicalizeEmail("  M.I.K.E+trial2@gmail.com "), "mike@gmail.com");
    assert.equal(canonicalizeEmail("mike+trial2@googlemail.com"), "mike@gmail.com");
    assert.equal(canonicalizeEmail("Ada.Trial+x@Example.com"), "ada.trial@example.com");
    assert.equal(canonicalizeEmail("first.last+tag@company.co.uk"), "first.last@company.co.uk");
    assert.equal(canonicalizeEmail("keep-hyphen+tag@example.com"), "keep-hyphen@example.com");
  });

  it("does not mint a second Gmail trial and resends to the original inbox", async () => {
    const { env, shared } = await makeEnv();
    const sent = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      sent.push(JSON.parse(String(init && init.body || "{}")));
      return new Response("{}", { status: 200 });
    };
    const created = await signup(env, "Mike.User@gmail.com");
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, PUBLIC);
    assert.equal(licenseKeys(env).length, 1);
    const originalKey = licenseKeys(env)[0];

    const alias = await signup(env, "m.i.k.e.user+trial2@googlemail.com");
    assert.equal(alias.status, 200);
    assert.deepEqual(alias.body, PUBLIC);
    assert.equal(JSON.stringify(alias.body).includes(originalKey), false);
    assert.equal(licenseKeys(env).length, 1);
    assert.equal((await shared.db.all(`SELECT id FROM licenses`)).length, 1);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].to, ["mike.user@gmail.com"]);
    assert.equal(JSON.stringify(sent[1]).includes("googlemail.com"), false);
    assert.equal(JSON.stringify(sent[1]).includes("trial2"), false);

    const row = (await shared.db.all(
      `SELECT email, canonical_email FROM licenses`,
    ))[0];
    assert.equal(row.email, "mike.user@gmail.com");
    assert.equal(row.canonical_email, "mikeuser@gmail.com");
  });

  it("stays silent for SIGNUP_SILENT_STATUS aliases and still returns the constant 200", async () => {
    const { env } = await makeEnv();
    const sent = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      sent.push(String(init && init.body || ""));
      return new Response("{}", { status: 200 });
    };
    const created = await signup(env, "silent.user@gmail.com");
    assert.equal(created.status, 200);
    const key = licenseKeys(env)[0];
    const record = await env.LICENSES.get("license:" + key, "json");
    for (const status of ["revoked", "refunded", "disputed", "deactivated"]) {
      record.status = status;
      await env.LICENSES.put("license:" + key, JSON.stringify(record));
      const before = sent.length;
      const again = await signup(env, "silentuser+again@gmail.com");
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, created.body);
      assert.equal(JSON.stringify(again.body).includes(key), false);
      assert.equal(sent.length, before);
      assert.equal(licenseKeys(env).length, 1);
    }
  });

  it("canonicalizes non-Gmail +tags and keeps dots", async () => {
    const { env, shared } = await makeEnv();
    const created = await signup(env, "First.Last@Example.com");
    assert.equal(created.status, 200);
    const alias = await signup(env, "first.last+promo@example.com");
    assert.equal(alias.status, 200);
    assert.deepEqual(alias.body, PUBLIC);
    assert.equal(licenseKeys(env).length, 1);
    const dotted = await signup(env, "firstlast@example.com");
    assert.equal(dotted.status, 200);
    assert.equal(licenseKeys(env).length, 2);
    const rows = await shared.db.all(`SELECT email, canonical_email FROM licenses ORDER BY email`);
    assert.equal(rows.some(row => row.canonical_email === "first.last@example.com"), true);
    assert.equal(rows.some(row => row.canonical_email === "firstlast@example.com"), true);
  });

  it("rejects disposable domains and subdomains with HTTP 400", async () => {
    const { env, shared } = await makeEnv();
    const blocked = [
      "burner@mailinator.com",
      "x@foo.guerrillamail.com",
      "x@sharklasers.com",
      "x@10minutemail.com",
      "x@temp-mail.org",
      "x@mail.yopmail.com",
      "x@trashmail.com",
      "x@maildrop.cc",
    ];
    for (const email of blocked) {
      const res = await signup(env, email);
      assert.equal(res.status, 400, email);
      assert.equal(res.body.message, "Please use a permanent email address to start your Fleetly trial.");
    }
    assert.equal(licenseKeys(env).length, 0);
    assert.equal((await shared.db.all(`SELECT id FROM licenses`)).length, 0);
    const ok = await signup(env, "real.person@example.com");
    assert.equal(ok.status, 200);
    assert.equal(licenseKeys(env).length, 1);
  });

  it("stores salted IP and User-Agent hashes and never writes the raw values", async () => {
    const { env, shared } = await makeEnv();
    const ip = "198.51.100.77";
    const ua = "Mozilla/5.0 FleetlyRawAgent";
    const created = await signup(env, "hash@example.com", { ip, ua });
    assert.equal(created.status, 200);
    const row = (await shared.db.all(
      `SELECT signup_ip_hash, signup_ua_hash, email FROM licenses`,
    ))[0];
    const expectIp = await hmacHex(PEPPER, "signup-ip:" + ip);
    const expectUa = await hmacHex(PEPPER, "signup-ua:" + ua);
    assert.equal(row.signup_ip_hash, expectIp);
    assert.equal(row.signup_ua_hash, expectUa);
    const dump = await d1Dump(shared);
    assert.equal(dump.includes(ip), false);
    assert.equal(dump.includes(ua), false);
    const kvDump = JSON.stringify([...env.LICENSES.store.entries()]);
    assert.equal(kvDump.includes(ip), false);
    assert.equal(kvDump.includes(ua), false);

    const bare = await makeEnv();
    delete bare.env.METRICS_PEPPER;
    delete bare.env.FLEETLY_METRICS_PEPPER;
    const local = await signup(bare.env, "local-hash@example.com", { ip, ua });
    assert.equal(local.status, 200);
    const localRow = (await bare.shared.db.all(
      `SELECT signup_ip_hash, signup_ua_hash FROM licenses`,
    ))[0];
    assert.equal(typeof localRow.signup_ip_hash, "string");
    assert.equal(localRow.signup_ip_hash.length, 64);
    assert.notEqual(localRow.signup_ip_hash, ip);
    const localDump = await d1Dump(bare.shared);
    assert.equal(localDump.includes(ip), false);
    assert.equal(localDump.includes(ua), false);
  });

  it("flags three signups from the same IP hash without blocking", async () => {
    const { env, shared } = await makeEnv();
    const ip = "203.0.113.90";
    for (const email of ["one@example.com", "two@example.com", "three@example.com"]) {
      const res = await signup(env, email, { ip });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, PUBLIC);
    }
    assert.equal(licenseKeys(env).length, 3);
    const rows = await shared.db.all(
      `SELECT email, abuse_flag, signup_ip_hash FROM licenses ORDER BY email`,
    );
    assert.equal(rows.length, 3);
    assert.equal(rows.every(row => row.abuse_flag === "multi_signup_ip"), true);
    assert.equal(new Set(rows.map(row => row.signup_ip_hash)).size, 1);
  });

  it("flags trial rotation from the same IP hash without blocking signup", async () => {
    const { env, shared } = await makeEnv();
    const ip = "203.0.113.91";
    const first = await signup(env, "ended@example.com", { ip });
    assert.equal(first.status, 200);
    const key = licenseKeys(env)[0];
    const record = await env.LICENSES.get("license:" + key, "json");
    const ended = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    record.trial_ends_at = ended;
    record.downgraded_at = ended;
    record.plan_status = "free";
    record.plan = "free";
    await env.LICENSES.put("license:" + key, JSON.stringify(record));
    await shared.db.run(
      `UPDATE licenses SET trial_ends_at = ?, downgraded_at = ?, plan_status = 'free' WHERE email = ?`,
      [ended, ended, "ended@example.com"],
    );

    const second = await signup(env, "rotated@example.com", { ip });
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, PUBLIC);
    assert.equal(licenseKeys(env).length, 2);
    const rotated = (await shared.db.all(
      `SELECT abuse_flag, plan_status FROM licenses WHERE email = ?`,
      ["rotated@example.com"],
    ))[0];
    assert.equal(rotated.abuse_flag, "trial_rotation_ip");
    assert.equal(rotated.plan_status, "trialing");
  });

  it("protects GET /api/admin/abuse-flags and returns masked cluster data", async () => {
    const { env, shared } = await makeEnv();
    const ip = "203.0.113.92";
    for (const email of ["alpha.user@example.com", "beta.user@example.com", "gamma.user@example.com"]) {
      assert.equal((await signup(env, email, { ip })).status, 200);
    }
    const keys = licenseKeys(env);

    const missing = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/abuse-flags"), env);
    assert.equal(missing.status, 401);

    const secretOnly = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/abuse-flags", {
      headers: { "x-admin-secret": "test-admin-secret" },
    }), env);
    assert.equal(secretOnly.status, 401);

    const allowed = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/abuse-flags", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    assert.equal(allowed.status, 200);
    const body = await allowed.json();
    assert.equal(body.ok, true);
    assert.equal(Array.isArray(body.flags), true);
    assert.equal(body.flags.length >= 3, true);
    const blob = JSON.stringify(body);
    for (const key of keys) assert.equal(blob.includes(key), false);
    assert.equal(blob.includes(ip), false);
    assert.equal(blob.includes("alpha.user@example.com"), false);
    assert.equal(body.flags.every(row => row.email.includes("***@example.com")), true);
    assert.equal(body.flags.every(row => row.abuse_flag === "multi_signup_ip"), true);
    assert.equal(body.flags.every(row => row.plan_status === "trialing"), true);
    assert.equal(body.flags.every(row => typeof row.created_at === "string" && row.created_at.length > 0), true);
    assert.equal(body.flags.every(row => row.cluster_count === 3), true);
    assert.equal(Array.isArray(body.clusters), true);
    assert.equal(body.clusters[0].cluster_count, 3);
    const hashes = await shared.db.all(`SELECT signup_ip_hash FROM licenses`);
    assert.equal(blob.includes(hashes[0].signup_ip_hash), false);
  });

  it("migrates shared schema v6 to v7 with the new license columns", async () => {
    const { shared } = await makeEnv();
    assert.equal(SHARED_VERSION, 9);
    await shared.db.run(`UPDATE shared_schema SET version = 6`);
    assert.equal(await migrateShared(shared.db, QA_AUDIT_CHAIN_KEY), 9);
    const cols = await shared.db.all(`PRAGMA table_info(licenses)`);
    for (const name of ["email", "canonical_email", "signup_ip_hash", "signup_ua_hash", "abuse_flag"]) {
      assert.equal(cols.some(col => col.name === name), true, name);
    }
    const indexes = await shared.db.all(`PRAGMA index_list(licenses)`);
    assert.equal(indexes.some(row => row.name === "idx_licenses_canonical_email"), true);
  });

  it("creates exactly one license when identical or Gmail-alias signups race", async () => {
    for (let run = 0; run < 8; run++) {
      const identical = await makeEnv();
      const same = await Promise.all([
        signup(identical.env, "race.same@example.com", { ip: "203.0.113.11" }),
        signup(identical.env, "race.same@example.com", { ip: "203.0.113.11" }),
        signup(identical.env, "race.same@example.com", { ip: "203.0.113.11" }),
        signup(identical.env, "race.same@example.com", { ip: "203.0.113.11" }),
      ]);
      assert.equal(same.every(row => row.status === 200), true);
      assert.equal(same.every(row => row.body.ok === true && row.body.message === PUBLIC.message), true);
      assert.equal(licenseKeys(identical.env).length, 1);
      assert.equal((await identical.shared.db.all(`SELECT id FROM licenses`)).length, 1);

      const aliases = await makeEnv();
      const pair = await Promise.all([
        signup(aliases.env, "Race.User@gmail.com", { ip: "203.0.113.12" }),
        signup(aliases.env, "r.a.c.e.user+trial@googlemail.com", { ip: "203.0.113.12" }),
      ]);
      assert.equal(pair.every(row => row.status === 200), true);
      assert.equal(pair.every(row => row.body.ok === true && row.body.message === PUBLIC.message), true);
      assert.equal(licenseKeys(aliases.env).length, 1);
      assert.equal((await aliases.shared.db.all(`SELECT id FROM licenses`)).length, 1);
    }
  });

  it("paginates the canonical backfill and bounds abuse-flag listing by IP cluster", async () => {
    const { env, shared } = await makeEnv();
    const first = await signup(env, "page.one@example.com", { ip: "203.0.113.21" });
    assert.equal(first.status, 200);
    await env.LICENSES.put("license-email:page.two@example.com", "FL-FAKE1-AAAAA");
    await env.LICENSES.put("license-email:page.three@example.com", "FL-FAKE2-BBBBB");
    await env.LICENSES.delete("signup-canonical-backfill:v7");
    await env.LICENSES.delete("license-canonical:page.one@example.com");

    const pages = [];
    const origList = env.LICENSES.list.bind(env.LICENSES);
    env.LICENSES.list = async (options) => {
      const prefix = options && options.prefix || "";
      const all = [];
      for (const name of env.LICENSES.store.keys()) {
        if (!prefix || String(name).indexOf(prefix) === 0) all.push({ name });
      }
      const start = options && options.cursor ? Number(options.cursor) : 0;
      const slice = all.slice(start, start + 1);
      const next = start + slice.length;
      const complete = next >= all.length;
      pages.push({ cursor: options && options.cursor || "", complete });
      return {
        keys: slice,
        list_complete: complete,
        cursor: complete ? undefined : String(next),
      };
    };
    const again = await signup(env, "page.one@example.com", { ip: "203.0.113.21" });
    env.LICENSES.list = origList;
    assert.equal(again.status, 200);
    assert.equal(pages.length >= 2, true);
    assert.equal(pages.some(page => page.complete === false), true);
    assert.equal(await env.LICENSES.get("license-canonical:page.one@example.com") != null, true);

    const ipA = "203.0.113.31";
    const ipB = "203.0.113.32";
    for (const email of ["a1@example.com", "a2@example.com", "a3@example.com"]) {
      assert.equal((await signup(env, email, { ip: ipA })).status, 200);
    }
    for (const email of ["b1@example.com", "b2@example.com", "b3@example.com"]) {
      assert.equal((await signup(env, email, { ip: ipB })).status, 200);
    }
    const limited = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/abuse-flags?limit=2", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    assert.equal(limited.status, 200);
    const limitedBody = await limited.json();
    assert.equal(limitedBody.flags.length, 2);

    const listed = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/admin/abuse-flags?limit=500", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    const body = await listed.json();
    assert.equal(body.clusters.length, 2);
    assert.equal(body.clusters.every(cluster => cluster.cluster_count === 3), true);
    assert.equal(body.clusters.every(cluster => cluster.licenses.length === 3), true);
    const hashes = await shared.db.all(`SELECT DISTINCT signup_ip_hash FROM licenses WHERE abuse_flag IS NOT NULL`);
    const blob = JSON.stringify(body);
    for (const row of hashes) assert.equal(blob.includes(row.signup_ip_hash), false);
  });

  it("migrates shared schema v7 to v8 with a unique canonical email claim", async () => {
    const { shared } = await makeEnv();
    assert.equal(SHARED_VERSION, 9);
    await shared.db.run(`UPDATE shared_schema SET version = 7`);
    assert.equal(await migrateShared(shared.db, QA_AUDIT_CHAIN_KEY), 9);
    const indexes = await shared.db.all(`PRAGMA index_list(licenses)`);
    const canonical = indexes.find(row => row.name === "idx_licenses_canonical_email");
    assert.equal(!!canonical, true);
    assert.equal(Number(canonical.unique), 1);
    const tables = await shared.db.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'signup_email_claims'`);
    assert.equal(tables.length, 1);
  });
});
