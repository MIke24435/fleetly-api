import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { OAUTH_MIGRATION_SQL } from "../v1/oauth.js";
import { sha256Hex } from "../v1/crypto.js";

const ORIGIN = "https://mcp.fleetlybots.com";
const KEY = "FL-OAUT1-AAAAA";
const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

function licenseRecord(overrides) {
  return Object.assign({
    email: "buyer@example.com",
    name: "Buyer",
    status: "active",
    plan: "template",
    purchased: "2026-10-08",
    created: "2026-10-08T00:00:00.000Z",
  }, overrides || {});
}

async function registerLicense(env, key = KEY, record) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord(record)));
  const res = await worker.fetch(new Request(ORIGIN + "/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key }),
  }), env);
  assert.equal(res.status, 200);
  return res.json();
}

async function dcr(env, redirect, extra, path = "/oauth/register") {
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(Object.assign({
      client_name: "ChatGPT",
      redirect_uris: Array.isArray(redirect) ? redirect : [redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }, extra || {})),
  }), env);
  const body = await res.json();
  return { status: res.status, body };
}

function authorizeUrl(spec) {
  const params = new URLSearchParams({
    response_type: spec.responseType || "code",
    client_id: spec.clientId,
    redirect_uri: spec.redirect,
    state: spec.state || "state-1",
    code_challenge: spec.challenge || CHALLENGE,
    code_challenge_method: spec.method || "S256",
    scope: spec.scope == null ? "mcp" : spec.scope,
    resource: spec.resource == null ? ORIGIN + "/mcp" : spec.resource,
  });
  if (spec.drop) for (const key of spec.drop) params.delete(key);
  return (spec.origin || ORIGIN) + (spec.mount || "") + "/oauth/authorize?" + params.toString();
}

function cookieValue(response) {
  const raw = response.headers.get("set-cookie") || "";
  const match = raw.match(/__Host-fleetly_oauth=([^;]*)/);
  return match ? match[1] : "";
}

function csrfValue(html) {
  const match = html.match(/name="csrf" value="([^"]+)"/);
  return match ? match[1] : "";
}

async function signIn(env, spec) {
  const pageUrl = authorizeUrl(spec);
  const page = await worker.fetch(new Request(pageUrl), env);
  const html = await page.text();
  const csrf = csrfValue(html);
  const cookie = cookieValue(page);
  const posted = await worker.fetch(new Request(pageUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "__Host-fleetly_oauth=" + cookie,
    },
    body: new URLSearchParams({ csrf, license_key: spec.key == null ? KEY : spec.key }),
  }), env);
  return { page, html, posted, csrf, cookie, pageUrl };
}

async function exchange(env, spec) {
  const location = spec.location || new URL(spec.posted.headers.get("location"));
  const res = await worker.fetch(new Request((spec.origin || ORIGIN) + (spec.mount || "") + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: spec.code || location.searchParams.get("code"),
      redirect_uri: spec.redirect,
      client_id: spec.clientId,
      code_verifier: spec.verifier == null ? VERIFIER : spec.verifier,
      resource: spec.resource == null ? ORIGIN + "/mcp" : spec.resource,
    }),
  }), env);
  let body = {};
  try { body = await res.json(); } catch (e) { body = {}; }
  return { status: res.status, body, location };
}

async function mcp(env, key, headers) {
  return worker.fetch(new Request(ORIGIN + "/mcp", {
    method: "POST",
    headers: Object.assign({
      "content-type": "application/json",
      authorization: "Bearer " + key,
    }, headers || {}),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env);
}

function tight(max) {
  const hits = new Map();
  return {
    async limit({ key }) {
      const n = (hits.get(key) || 0) + 1;
      hits.set(key, n);
      return { success: n <= max };
    },
  };
}

describe("oauth sign-in", { concurrency: false }, () => {
  it("keeps the FLEETLY_DB migration identical to the runtime schema", () => {
    const disk = readFileSync(new URL("../v1/migrations/0001_oauth_sign_in.sql", import.meta.url), "utf8");
    assert.equal(disk, OAUTH_MIGRATION_SQL);
    const db = new DatabaseSync(":memory:");
    db.exec(disk);
    const names = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'oauth_%' ORDER BY name`,
    ).all().map(row => row.name);
    assert.deepEqual(names, ["oauth_clients", "oauth_codes", "oauth_refresh", "oauth_sessions"]);
  });

  it("answers every well-known path a client probes, with the issuer that URL implies", async () => {
    const { env } = await makeEnv();
    const resourcePaths = [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/mcp/.well-known/oauth-protected-resource",
    ];
    for (const path of resourcePaths) {
      const res = await worker.fetch(new Request(ORIGIN + path), env);
      assert.equal(res.status, 200, path);
      const body = await res.json();
      assert.equal(body.resource, ORIGIN + "/mcp");
      assert.deepEqual(body.authorization_servers, [ORIGIN]);
      assert.deepEqual(body.bearer_methods_supported, ["header"]);
      assert.deepEqual(body.scopes_supported, ["mcp"]);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
    }
    const originPaths = [
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
    ];
    for (const path of originPaths) {
      const res = await worker.fetch(new Request(ORIGIN + path), env);
      assert.equal(res.status, 200, path);
      const body = await res.json();
      assert.equal(body.issuer, ORIGIN);
      assert.equal(body.authorization_endpoint, ORIGIN + "/oauth/authorize");
      assert.equal(body.token_endpoint, ORIGIN + "/oauth/token");
      assert.equal(body.registration_endpoint, ORIGIN + "/oauth/register");
      assert.deepEqual(body.response_types_supported, ["code"]);
      assert.ok(body.grant_types_supported.includes("authorization_code"));
      assert.ok(body.grant_types_supported.includes("refresh_token"));
      assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
      assert.deepEqual(body.token_endpoint_auth_methods_supported, ["none"]);
      assert.equal(body.authorization_response_iss_parameter_supported, true);
    }
    const pathPaths = [
      "/.well-known/oauth-authorization-server/mcp",
      "/.well-known/openid-configuration/mcp",
      "/mcp/.well-known/oauth-authorization-server",
      "/mcp/.well-known/openid-configuration",
    ];
    for (const path of pathPaths) {
      const res = await worker.fetch(new Request(ORIGIN + path), env);
      assert.equal(res.status, 200, path);
      const body = await res.json();
      assert.equal(body.issuer, ORIGIN + "/mcp");
      assert.equal(body.authorization_endpoint, ORIGIN + "/mcp/oauth/authorize");
      assert.equal(body.token_endpoint, ORIGIN + "/mcp/oauth/token");
      assert.equal(body.registration_endpoint, ORIGIN + "/mcp/oauth/register");
      assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
    }
    const head = await worker.fetch(new Request(ORIGIN + "/.well-known/oauth-authorization-server", { method: "HEAD" }), env);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    const staging = await worker.fetch(new Request("https://staging.mcp.fleetlybots.com/.well-known/oauth-protected-resource"), env);
    assert.equal((await staging.json()).resource, "https://staging.mcp.fleetlybots.com/mcp");
    const missing = await worker.fetch(new Request(ORIGIN + "/.well-known/oauth-protected-resource/nope"), env);
    assert.equal(missing.status, 404);
  });

  it("puts resource_metadata on MCP 401s and leaves other 401s alone", async () => {
    const { env } = await makeEnv();
    const open = await worker.fetch(new Request(ORIGIN + "/mcp"), env);
    assert.equal(open.status, 200);
    assert.equal(open.headers.get("www-authenticate"), null);

    const missing = await worker.fetch(new Request(ORIGIN + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }), env);
    assert.equal(missing.status, 401);
    const challenge = missing.headers.get("www-authenticate") || "";
    assert.match(challenge, /realm="fleetly"/);
    assert.match(challenge, /resource_metadata="https:\/\/mcp\.fleetlybots\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match(challenge, /scope="mcp"/);
    assert.equal(challenge.includes("invalid_token"), false);

    const bad = await mcp(env, "not-a-real-key");
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get("www-authenticate") || "", /error="invalid_token"/);

    const alias = await worker.fetch(new Request(ORIGIN + "/api/v1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }), env);
    assert.equal(alias.status, 401);
    assert.match(alias.headers.get("www-authenticate") || "", /resource_metadata=/);

    const admin = await worker.fetch(new Request(ORIGIN + "/api/v1/admin/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }), env);
    assert.equal(admin.status, 401);
    assert.equal(admin.headers.get("www-authenticate"), null);
  });

  it("registers the documented redirect hosts and refuses the rest", async () => {
    const { env } = await makeEnv();
    const allowed = [
      CHATGPT,
      "https://chatgpt.com/connector/oauth/cb_test_1",
      "https://oauth-redirect.googleusercontent.com/r/gemini-fleetly",
      "https://oauth-redirect.googleusercontent.com/a/gemini-fleetly",
      "https://oauth-redirect-sandbox.googleusercontent.com/r/gemini-fleetly",
      "https://oauth-redirect-sandbox.googleusercontent.com/a/gemini-fleetly",
      "https://oauth-redirect-test.googleusercontent.com/r/gemini-fleetly",
      "https://oauth-redirect-test.googleusercontent.com/a/gemini-fleetly",
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
      "http://127.0.0.1:3118/callback",
      "http://localhost:8787/callback",
    ];
    for (const redirect of allowed) {
      const created = await dcr(env, redirect);
      assert.equal(created.status, 201, redirect);
      assert.equal(created.body.token_endpoint_auth_method, "none");
      assert.equal(created.body.client_secret, undefined);
      assert.deepEqual(created.body.redirect_uris, [redirect]);
    }
    const refused = [
      "https://evil.example/callback",
      "https://oauth-redirect.googleusercontent.com/evil",
      "https://oauth-redirect.googleusercontent.com/r",
      "https://chatgpt.com/connector_platform_oauth_redirect.evil",
      "https://chatgpt.com.evil.com/connector_platform_oauth_redirect",
      "http://chatgpt.com/connector_platform_oauth_redirect",
      "https://claude.ai/api/mcp/auth_callback/extra",
      "http://127.0.0.1:3118/steal",
      "https://127.0.0.1/callback",
      "javascript:alert(1)",
      "https://chatgpt.com/connector_platform_oauth_redirect#fragment",
    ];
    for (const redirect of refused) {
      const created = await dcr(env, redirect);
      assert.equal(created.status, 400, redirect);
      assert.equal(created.body.error, "invalid_redirect_uri");
    }
    const secret = await dcr(env, CHATGPT, { token_endpoint_auth_method: "client_secret_basic" });
    assert.equal(secret.status, 400);
    assert.equal(secret.body.error, "invalid_client_metadata");
    const implicit = await dcr(env, CHATGPT, { response_types: ["code", "token"] });
    assert.equal(implicit.status, 400);
    const password = await dcr(env, CHATGPT, { grant_types: ["password"] });
    assert.equal(password.status, 400);
  });

  it("caps and rate limits dynamic registration", async () => {
    const capped = (await makeEnv()).env;
    capped.__oauthCaps = { global: 1, ipDaily: 10 };
    assert.equal((await dcr(capped, CHATGPT)).status, 201);
    const second = await dcr(capped, "https://claude.ai/api/mcp/auth_callback");
    assert.equal(second.status, 429);
    assert.equal(second.body.error, "temporarily_unavailable");

    const limited = (await makeEnv()).env;
    limited.RL_OAUTH = tight(1);
    assert.equal((await dcr(limited, CHATGPT)).status, 201);
    assert.equal((await dcr(limited, "https://claude.ai/api/mcp/auth_callback")).status, 429);
  });

  it("signs in with a license key and rejects a bad, revoked, or oauth key", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT, { client_name: "<script>alert(1)</script>" });
    const spec = { clientId: created.body.client_id, redirect: CHATGPT, key: KEY };
    const signed = await signIn(env, spec);
    assert.equal(signed.page.status, 200);
    assert.match(signed.html, /<html lang="en">/);
    assert.match(signed.html, /for="license-key"/);
    assert.match(signed.html, />Connect</);
    assert.match(signed.html, /chatgpt\.com/);
    assert.match(signed.html, /&lt;script&gt;/);
    assert.equal(signed.html.includes("<script>alert"), false);
    assert.equal(signed.posted.status, 303);
    const location = new URL(signed.posted.headers.get("location"));
    assert.equal(location.origin + location.pathname, CHATGPT);
    assert.equal(location.searchParams.get("state"), "state-1");
    assert.equal(location.searchParams.get("iss"), ORIGIN);
    assert.ok(location.searchParams.get("code"));
    assert.equal(location.toString().includes(KEY), false);
    assert.equal(signed.posted.headers.get("referrer-policy"), "no-referrer");

    const token = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(token.status, 200);
    assert.equal(token.body.token_type, "Bearer");
    assert.equal(token.body.expires_in, 3600);
    assert.equal(token.body.scope, "mcp");
    assert.ok(token.body.refresh_token);
    assert.equal((await mcp(env, token.body.access_token)).status, 200);

    const dumped = JSON.stringify(await shared.db.all(`SELECT * FROM api_keys`))
      + JSON.stringify(await shared.db.all(`SELECT * FROM oauth_codes`))
      + JSON.stringify(await shared.db.all(`SELECT * FROM oauth_refresh`))
      + JSON.stringify(await shared.db.all(`SELECT * FROM oauth_clients`));
    assert.equal(dumped.includes(KEY), false);
    assert.equal(dumped.includes(token.body.access_token), false);
    assert.equal(dumped.includes(token.body.refresh_token), false);
    assert.equal(dumped.includes(location.searchParams.get("code")), false);
    assert.equal(dumped.includes("buyer@example.com"), false);
    const stored = await shared.db.all(
      `SELECT kind, scope, status FROM api_keys WHERE kind = 'oauth'`,
    );
    assert.equal(stored.length, 1);
    assert.equal(stored[0].scope, "mcp");
    assert.equal(stored[0].status, "active");

    const again = await signIn(env, { clientId: spec.clientId, redirect: CHATGPT, key: token.body.access_token });
    assert.equal(again.posted.status, 400);
    assert.equal(again.posted.headers.get("location"), null);
    assert.equal((await mcp(env, token.body.access_token)).status, 200);

    const missing = await signIn(env, { clientId: spec.clientId, redirect: CHATGPT, key: "FL-NOPE1-NOPE2" });
    assert.equal(missing.posted.status, 400);
    assert.equal(missing.posted.headers.get("location"), null);
    const missingText = await missing.posted.text();
    assert.match(missingText, /isn&#39;t active/);
    assert.equal(missingText.includes("FL-NOPE1-NOPE2"), false);

    const rec = await env.LICENSES.get("license:" + KEY, "json");
    rec.status = "revoked";
    await env.LICENSES.put("license:" + KEY, JSON.stringify(rec));
    const revoked = await signIn(env, spec);
    assert.equal(revoked.posted.status, 400);
    assert.equal(revoked.posted.headers.get("location"), null);
    assert.match(await revoked.posted.text(), /isn&#39;t active/);
    assert.equal((await mcp(env, KEY)).status, 401);
  });

  it("blocks a redirect that is not the one registered, including a stored open redirect", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT);
    const mismatch = await signIn(env, {
      clientId: created.body.client_id,
      redirect: "https://evil.example/callback",
    });
    assert.equal(mismatch.page.status, 400);
    assert.equal(mismatch.page.headers.get("location"), null);
    const html = mismatch.html;
    assert.equal(html.includes('href="https://evil.example'), false);
    assert.match(html, /isn&#39;t one Fleetly allows/);

    const other = await signIn(env, {
      clientId: created.body.client_id,
      redirect: CHATGPT + "?next=https://evil.example",
    });
    assert.equal(other.page.status, 400);
    assert.equal(other.page.headers.get("location"), null);

    await shared.db.run(`UPDATE oauth_clients SET redirect_uris = ? WHERE client_id = ?`, [
      JSON.stringify(["https://evil.example/callback"]),
      created.body.client_id,
    ]);
    const tampered = await signIn(env, {
      clientId: created.body.client_id,
      redirect: "https://evil.example/callback",
    });
    assert.equal(tampered.page.status, 400);
    assert.equal(tampered.page.headers.get("location"), null);
  });

  it("requires the sign-in cookie and rejects a PKCE failure without burning the code", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT);
    const spec = { clientId: created.body.client_id, redirect: CHATGPT };
    const pageUrl = authorizeUrl(spec);
    const page = await worker.fetch(new Request(pageUrl), env);
    const html = await page.text();
    const posted = await worker.fetch(new Request(pageUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: csrfValue(html), license_key: KEY }),
    }), env);
    assert.equal(posted.status, 400);
    assert.equal(posted.headers.get("location"), null);
    assert.match(await posted.text(), /expired/);

    const signed = await signIn(env, spec);
    assert.equal(signed.posted.status, 303);
    const bad = await exchange(env, {
      posted: signed.posted,
      redirect: CHATGPT,
      clientId: spec.clientId,
      verifier: VERIFIER.slice(0, -1) + "l",
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "invalid_grant");
    assert.match(bad.body.error_description, /PKCE/);
    const good = await exchange(env, {
      posted: signed.posted,
      redirect: CHATGPT,
      clientId: spec.clientId,
    });
    assert.equal(good.status, 200);
    assert.equal((await mcp(env, good.body.access_token)).status, 200);
  });

  it("rejects a reused code, an expired code, and rotates refresh tokens", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT);
    const spec = { clientId: created.body.client_id, redirect: CHATGPT };

    const expiredSign = await signIn(env, spec);
    assert.equal(expiredSign.posted.status, 303);
    await shared.db.run(`UPDATE oauth_codes SET expires_at = ?`, ["2000-01-01T00:00:00.000Z"]);
    const expired = await exchange(env, Object.assign({ posted: expiredSign.posted }, spec));
    assert.equal(expired.status, 400);
    assert.equal(expired.body.error, "invalid_grant");

    const signed = await signIn(env, spec);
    const first = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(first.status, 200);
    assert.equal((await mcp(env, first.body.access_token)).status, 200);
    const reuse = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(reuse.status, 400);
    assert.equal(reuse.body.error, "invalid_grant");
    assert.equal((await mcp(env, first.body.access_token)).status, 401);
    assert.equal((await mcp(env, KEY)).status, 200);

    const fresh = await registerLicense(env, "FL-OAUT2-BBBBB");
    assert.equal(fresh.created, true);
    const again = await dcr(env, "https://claude.ai/api/mcp/auth_callback", { client_name: "Claude" });
    const claude = {
      clientId: again.body.client_id,
      redirect: "https://claude.ai/api/mcp/auth_callback",
      key: "FL-OAUT2-BBBBB",
    };
    const signedClaude = await signIn(env, claude);
    assert.match(signedClaude.html, /claude\.ai/);
    const issued = await exchange(env, Object.assign({ posted: signedClaude.posted }, claude));
    assert.equal(issued.status, 200);
    const refreshed = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: issued.body.refresh_token,
        client_id: claude.clientId,
        resource: ORIGIN + "/mcp",
      }),
    }), env);
    const next = await refreshed.json();
    assert.equal(refreshed.status, 200);
    assert.notEqual(next.refresh_token, issued.body.refresh_token);
    assert.notEqual(next.access_token, issued.body.access_token);
    assert.equal((await mcp(env, next.access_token)).status, 200);
    assert.equal((await mcp(env, issued.body.access_token)).status, 401);

    const replay = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: issued.body.refresh_token,
        client_id: claude.clientId,
      }),
    }), env);
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, "invalid_grant");
    const rotated = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: next.refresh_token,
        client_id: claude.clientId,
      }),
    }), env);
    assert.equal(rotated.status, 400);
    assert.equal((await mcp(env, next.access_token)).status, 401);
    assert.equal((await mcp(env, "FL-OAUT2-BBBBB")).status, 200);
  });

  it("uses the path-mounted issuer when the client discovered /mcp metadata", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT, {}, "/mcp/oauth/register");
    assert.equal(created.status, 201);
    const spec = { clientId: created.body.client_id, redirect: CHATGPT, mount: "/mcp" };
    const signed = await signIn(env, spec);
    assert.equal(signed.posted.status, 303);
    const location = new URL(signed.posted.headers.get("location"));
    assert.equal(location.searchParams.get("iss"), ORIGIN + "/mcp");
    const token = await exchange(env, Object.assign({ posted: signed.posted, mount: "/mcp" }, spec));
    assert.equal(token.status, 200);
    assert.equal((await mcp(env, token.body.access_token)).status, 200);
  });

  it("stops a new connection at ten active oauth tokens", async () => {
    const { env, shared } = await makeEnv();
    const created = await registerLicense(env);
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 3600 * 1000).toISOString();
    for (let i = 0; i < 10; i++) {
      await shared.insertKey({
        key_hash: await sha256Hex("filled-" + i),
        license_id: created.license_id,
        connection_id: null,
        kind: "oauth",
        channel: null,
        status: "active",
        created_at: now,
        expires_at: later,
        scope: "mcp",
      });
    }
    const client = await dcr(env, CHATGPT);
    const signed = await signIn(env, { clientId: client.body.client_id, redirect: CHATGPT });
    assert.equal(signed.posted.status, 429);
    assert.equal(signed.posted.headers.get("location"), null);
    assert.match(await signed.posted.text(), /10 connections/);
  });

  it("revokes an oauth token without retiring the license key", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const client = await dcr(env, CHATGPT);
    const spec = { clientId: client.body.client_id, redirect: CHATGPT };
    const signed = await signIn(env, spec);
    const token = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    const revoked = await worker.fetch(new Request(ORIGIN + "/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: token.body.access_token, client_id: spec.clientId }),
    }), env);
    assert.equal(revoked.status, 200);
    assert.equal((await mcp(env, token.body.access_token)).status, 401);
    const keyRevoke = await worker.fetch(new Request(ORIGIN + "/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: KEY }),
    }), env);
    assert.equal(keyRevoke.status, 200);
    assert.equal((await mcp(env, KEY)).status, 200);
  });

  it("keeps bearer, X-Fleetly-Key, and the 14-day key swap working", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const bearer = await mcp(env, KEY);
    assert.equal(bearer.status, 200);
    assert.equal(bearer.headers.get("www-authenticate"), null);
    const header = await worker.fetch(new Request(ORIGIN + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-fleetly-key": KEY },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }), env);
    assert.equal(header.status, 200);
    const swapped = await worker.fetch(new Request(ORIGIN + "/api/v1/oauth/token", {
      method: "POST",
      headers: { authorization: "Bearer " + KEY },
    }), env);
    const body = await swapped.json();
    assert.equal(swapped.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.token_type, "Bearer");
    assert.ok(body.expires_at);
    assert.equal(body.refresh_token, undefined);
    assert.equal((await mcp(env, body.access_token)).status, 200);
  });

  it("warns when the redirect is a loopback callback", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, "http://127.0.0.1:3118/callback", { client_name: "Claude Code" });
    const page = await worker.fetch(new Request(authorizeUrl({
      clientId: created.body.client_id,
      redirect: "http://127.0.0.1:3118/callback",
    })), env);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /program on your computer/);
    assert.match(html, /127\.0\.0\.1/);
  });
});
