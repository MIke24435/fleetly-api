import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { OAUTH_DENIALS_SQL, OAUTH_MIGRATION_SQL, rateLimitAddress } from "../v1/oauth.js";
import { sha256Hex } from "../v1/crypto.js";
import { markLicenseActive, markLicenseInactive, rotateStoredLicense, runSweeps } from "../v1/server.js";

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

async function dcr(env, redirect, extra, path = "/oauth/register", headers) {
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method: "POST",
    headers: Object.assign({ "content-type": "application/json" }, headers || {}),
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
  if (spec.extra) for (const [key, value] of Object.entries(spec.extra)) params.set(key, value);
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

async function tool(env, key, name, args) {
  const res = await worker.fetch(new Request(ORIGIN + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + key,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args || {} },
    }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, body, text };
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
    assert.equal(disk.includes("oauth_denials"), false);
    const denials = readFileSync(new URL("../v1/migrations/0003_oauth_denials.sql", import.meta.url), "utf8");
    assert.equal(denials, OAUTH_DENIALS_SQL);
    const db = new DatabaseSync(":memory:");
    db.exec(disk);
    db.exec(denials);
    const names = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'oauth_%' ORDER BY name`,
    ).all().map(row => row.name);
    assert.deepEqual(names, [
      "oauth_budget", "oauth_clients", "oauth_codes", "oauth_denials", "oauth_refresh", "oauth_sessions",
    ]);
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
      assert.deepEqual(body.scopes_supported, ["mcp", "offline_access"]);
      assert.equal(body.resource_policy_uri, "https://fleetlybots.com/privacy/");
      assert.equal(body.resource_tos_uri, "https://fleetlybots.com/terms/");
      assert.equal(body.resource_documentation, "https://fleetlybots.com/limits/");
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
      assert.deepEqual(body.scopes_supported, ["mcp", "offline_access"]);
      assert.equal(body.authorization_response_iss_parameter_supported, true);
      assert.equal(body.op_policy_uri, "https://fleetlybots.com/privacy/");
      assert.equal(body.op_tos_uri, "https://fleetlybots.com/terms/");
      assert.equal(body.service_documentation, "https://fleetlybots.com/limits/");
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
      assert.equal(body.op_policy_uri, "https://fleetlybots.com/privacy/");
      assert.equal(body.op_tos_uri, "https://fleetlybots.com/terms/");
      assert.equal(body.service_documentation, "https://fleetlybots.com/limits/");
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
      "http://[::1]:3118/callback",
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
      "http://[::1]:3118/steal",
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
    assert.equal(secret.status, 201);
    assert.equal(secret.body.token_endpoint_auth_method, "none");
    assert.equal(secret.body.client_secret, undefined);
    const posted = await dcr(env, "https://claude.ai/api/mcp/auth_callback", { token_endpoint_auth_method: "client_secret_post" });
    assert.equal(posted.status, 201);
    assert.equal(posted.body.token_endpoint_auth_method, "none");
    assert.equal(posted.body.client_secret, undefined);
    const jwt = await dcr(env, "https://claude.com/api/mcp/auth_callback", { token_endpoint_auth_method: "private_key_jwt" });
    assert.equal(jwt.status, 400);
    assert.equal(jwt.body.error, "invalid_client_metadata");
    const implicit = await dcr(env, CHATGPT, { response_types: ["code", "token"] });
    assert.equal(implicit.status, 400);
    const password = await dcr(env, CHATGPT, { grant_types: ["password"] });
    assert.equal(password.status, 400);
  });

  it("registers the Gemini app's six redirect URIs as a public client", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const slug = "user_bound_custom-mcp-abc123-fleetly";
    const geminiUris = [
      "https://oauth-redirect-sandbox.googleusercontent.com/r/" + slug,
      "https://oauth-redirect-test.googleusercontent.com/r/" + slug,
      "https://oauth-redirect.googleusercontent.com/r/" + slug,
      "https://oauth-redirect-sandbox.googleusercontent.com/a/" + slug,
      "https://oauth-redirect-test.googleusercontent.com/a/" + slug,
      "https://oauth-redirect.googleusercontent.com/a/" + slug,
    ];
    const production = geminiUris[2];

    async function registerGemini(method, uris) {
      const res = await worker.fetch(new Request(ORIGIN + "/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Google",
          redirect_uris: uris,
          response_types: ["code"],
          grant_types: ["authorization_code", "refresh_token"],
          token_endpoint_auth_method: method,
        }),
      }), env);
      return { status: res.status, body: await res.json() };
    }

    const posted = await registerGemini("client_secret_post", geminiUris);
    assert.equal(posted.status, 201);
    assert.equal(posted.body.client_name, "Google");
    assert.equal(posted.body.policy_uri, "https://fleetlybots.com/privacy/");
    assert.equal(posted.body.tos_uri, "https://fleetlybots.com/terms/");
    assert.equal(posted.body.token_endpoint_auth_method, "none");
    assert.equal(posted.body.client_secret, undefined);
    assert.equal(JSON.stringify(posted.body).includes("client_secret"), false);
    assert.deepEqual(posted.body.redirect_uris, geminiUris);

    const signed = await signIn(env, {
      clientId: posted.body.client_id,
      redirect: production,
      key: KEY,
    });
    assert.equal(signed.posted.status, 200);
    const location = await postedTarget(signed.posted);
    assert.equal(location.origin + location.pathname, production);
    assert.ok(location.searchParams.get("code"));
    const withSecret = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: location.searchParams.get("code"),
        redirect_uri: production,
        client_id: posted.body.client_id,
        client_secret: "gemini-sent-a-secret",
        code_verifier: VERIFIER,
        resource: ORIGIN + "/mcp",
      }),
    }), env);
    const secretBody = await withSecret.json();
    assert.equal(withSecret.status, 200, JSON.stringify(secretBody));
    assert.equal(secretBody.token_type, "Bearer");
    assert.equal((await mcp(env, secretBody.access_token)).status, 200);

    const basicReg = await registerGemini("client_secret_basic", geminiUris);
    assert.equal(basicReg.status, 201);
    assert.equal(basicReg.body.token_endpoint_auth_method, "none");
    assert.equal(basicReg.body.client_secret, undefined);
    const basicSign = await signIn(env, {
      clientId: basicReg.body.client_id,
      redirect: production,
      key: KEY,
      state: "gemini-basic",
    });
    assert.equal(basicSign.posted.status, 200);
    const basicLocation = await postedTarget(basicSign.posted);
    assert.equal(basicLocation.origin + basicLocation.pathname, production);
    const code = basicLocation.searchParams.get("code");
    const mismatched = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: "Basic " + Buffer.from(basicReg.body.client_id + ":ignored").toString("base64"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: production,
        client_id: "flc_someone_else",
        code_verifier: VERIFIER,
      }),
    }), env);
    assert.equal(mismatched.status, 401);
    assert.equal((await mismatched.json()).error, "invalid_client");
    const wrongPkce = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: "Basic " + Buffer.from(basicReg.body.client_id + ":ignored").toString("base64"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: production,
        code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier-1",
      }),
    }), env);
    assert.equal((await wrongPkce.json()).error, "invalid_grant");
    const basicToken = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: "Basic " + Buffer.from(basicReg.body.client_id + ":ignored").toString("base64"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: production,
        code_verifier: VERIFIER,
      }),
    }), env);
    const basicBody = await basicToken.json();
    assert.equal(basicToken.status, 200, JSON.stringify(basicBody));
    assert.equal((await mcp(env, basicBody.access_token)).status, 200);

    const ten = geminiUris.concat([
      "https://chatgpt.com/connector/oauth/gemini_extra_1",
      "https://chatgpt.com/connector/oauth/gemini_extra_2",
      "https://chatgpt.com/connector/oauth/gemini_extra_3",
      "https://chatgpt.com/connector/oauth/gemini_extra_4",
    ]);
    assert.equal(ten.length, 10);
    assert.equal((await registerGemini("none", ten)).status, 201);
    const eleven = await registerGemini("client_secret_post", ten.concat([
      "https://chatgpt.com/connector/oauth/gemini_extra_5",
    ]));
    assert.equal(eleven.status, 400);
    assert.equal(eleven.body.error, "invalid_redirect_uri");
    assert.match(eleven.body.error_description, /10/);
    const badHost = geminiUris.slice();
    badHost[5] = "https://evil.example/callback";
    const rejected = await registerGemini("client_secret_basic", badHost);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, "invalid_redirect_uri");
  });

  it("caps and rate limits dynamic registration", async () => {
    const capped = (await makeEnv()).env;
    capped.__oauthCaps = { global: 1, ipDaily: 10 };
    assert.equal((await dcr(capped, CHATGPT)).status, 201);
    const second = await dcr(capped, "https://claude.ai/api/mcp/auth_callback");
    assert.equal(second.status, 429);
    assert.equal(second.body.error, "temporarily_unavailable");

    const limited = (await makeEnv()).env;
    limited.__oauthCaps = { dcrIpHour: 1, ipDaily: 50, global: 50 };
    assert.equal((await dcr(limited, CHATGPT)).status, 201);
    assert.equal((await dcr(limited, "https://claude.ai/api/mcp/auth_callback")).status, 429);
  });

  it("accepts offline_access and still honors an mcp-only token", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT, { scope: "offline_access mcp" });
    assert.equal(created.status, 201);
    assert.equal(created.body.scope, "mcp offline_access");
    const spec = { clientId: created.body.client_id, redirect: CHATGPT, key: KEY, scope: "offline_access" };
    const signed = await signIn(env, spec);
    assert.equal(signed.posted.status, 303, signed.html.slice(0, 200));
    const token = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(token.status, 200);
    assert.equal(token.body.scope, "mcp offline_access");
    assert.equal((await mcp(env, token.body.access_token)).status, 200);
    const plain = await signIn(env, { clientId: spec.clientId, redirect: CHATGPT, key: KEY, scope: "mcp" });
    const plainToken = await exchange(env, Object.assign({ posted: plain.posted }, spec, { redirect: CHATGPT }));
    assert.equal(plainToken.body.scope, "mcp");
    assert.equal((await mcp(env, plainToken.body.access_token)).status, 200);
    const openid = await worker.fetch(new Request(authorizeUrl({
      clientId: spec.clientId,
      redirect: CHATGPT,
      scope: "openid",
    })), env);
    assert.equal(openid.status, 200);
    assert.equal(openid.headers.get("location"), null);
    assert.match(await openid.text(), /license-key/);
    const challenge = await worker.fetch(new Request(ORIGIN + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }), env);
    assert.match(challenge.headers.get("www-authenticate") || "", /scope="mcp"/);
    assert.equal((challenge.headers.get("www-authenticate") || "").includes("offline_access"), false);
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

  it("rejects a sign-in code after the license key rotates or is restored", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const client = await dcr(env, CHATGPT);
    const spec = { clientId: client.body.client_id, redirect: CHATGPT };
    const signed = await signIn(env, spec);
    assert.equal(signed.posted.status, 303);
    const licenseId = (await shared.db.all(`SELECT license_id FROM oauth_codes`))[0].license_id;
    await shared.db.run(
      `INSERT INTO oauth_sessions (
        csrf_hash, client_id, redirect_uri, state, code_challenge, scope,
        resource, issuer, expires_at, created_at, license_id
      ) VALUES ('sess-before-rotate', ?, ?, 'st', ?, 'mcp', ?, ?, ?, ?, ?)`,
      [
        spec.clientId, CHATGPT, CHALLENGE, ORIGIN + "/mcp", ORIGIN,
        "2099-01-01T00:00:00.000Z", "2026-12-16T00:00:00.000Z", licenseId,
      ],
    );
    assert.equal(await rotateStoredLicense(env, KEY, "FL-OAUT8-RRRRR"), true);
    assert.equal((await shared.db.all(`SELECT code_hash FROM oauth_codes`)).length, 0);
    assert.equal((await shared.db.all(`SELECT csrf_hash FROM oauth_sessions WHERE license_id = ?`, [licenseId])).length, 0);
    const rotated = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(rotated.status, 400);
    assert.equal(rotated.body.error, "invalid_grant");

    const restoredKey = "FL-OAUT3-DDDDD";
    await registerLicense(env, restoredKey);
    const other = await dcr(env, "https://claude.ai/api/mcp/auth_callback", { client_name: "Claude" });
    const claude = {
      clientId: other.body.client_id,
      redirect: "https://claude.ai/api/mcp/auth_callback",
      key: restoredKey,
    };
    const pending = await signIn(env, claude);
    assert.equal(pending.posted.status, 303);
    assert.equal(await markLicenseInactive(env, restoredKey, "revoked"), true);
    assert.equal(await markLicenseActive(env, restoredKey), true);
    const restored = await exchange(env, Object.assign({ posted: pending.posted }, claude));
    assert.equal(restored.status, 400);
    assert.equal(restored.body.error, "invalid_grant");
    assert.equal((await mcp(env, restoredKey)).status, 200);

    const missedKey = "FL-OAUT5-FFFFF";
    const missedLicense = await registerLicense(env, missedKey);
    const missedClient = await dcr(env, "https://claude.com/api/mcp/auth_callback", { client_name: "Claude" });
    const missedSpec = {
      clientId: missedClient.body.client_id,
      redirect: "https://claude.com/api/mcp/auth_callback",
      key: missedKey,
    };
    const missed = await signIn(env, missedSpec);
    assert.equal(missed.posted.status, 303);
    await shared.db.run(`UPDATE licenses SET oauth_epoch = oauth_epoch + 1 WHERE id = ?`, [missedLicense.license_id]);
    assert.equal((await shared.db.all(`SELECT code_hash FROM oauth_codes WHERE license_id = ?`, [missedLicense.license_id])).length, 1);
    const stale = await exchange(env, Object.assign({ posted: missed.posted }, missedSpec));
    assert.equal(stale.status, 400);
    assert.equal(stale.body.error, "invalid_grant");
  });

  it("keeps other OAuth apps signed in when one AI connection is deactivated", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const client = await dcr(env, CHATGPT);
    const spec = { clientId: client.body.client_id, redirect: CHATGPT };
    const signed = await signIn(env, spec);
    const licenseToken = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(licenseToken.status, 200);
    const onboard = await tool(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    assert.match(onboard.text, /FC-[A-Z0-9]{5}-[A-Z0-9]{5}/);
    const epochBefore = Number((await shared.db.all(`SELECT oauth_epoch FROM licenses`))[0].oauth_epoch);
    const deactivated = await tool(env, KEY, "fleet", { action: "deactivate", vendor: "Claude" });
    assert.match(deactivated.text, /Deactivated Claude/);
    const epochAfter = Number((await shared.db.all(`SELECT oauth_epoch FROM licenses`))[0].oauth_epoch);
    assert.equal(epochAfter, epochBefore);
    assert.equal((await mcp(env, licenseToken.body.access_token)).status, 200);
    assert.equal((await refresh(env, licenseToken.body.refresh_token, spec.clientId)).status, 200);
  });

  it("drops refresh tokens when the key rotates or is revoked and restored", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const client = await dcr(env, CHATGPT);
    const spec = { clientId: client.body.client_id, redirect: CHATGPT };
    const signed = await signIn(env, spec);
    const token = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(await rotateStoredLicense(env, KEY, "FL-OAUT9-CCCCC"), true);
    const rotated = await refresh(env, token.body.refresh_token, spec.clientId);
    assert.equal(rotated.status, 400);
    assert.equal(rotated.body.error, "invalid_grant");
    assert.equal((await mcp(env, token.body.access_token)).status, 401);
    assert.equal((await mcp(env, "FL-OAUT9-CCCCC")).status, 200);

    await registerLicense(env, "FL-OAUT3-DDDDD");
    const other = await dcr(env, "https://claude.ai/api/mcp/auth_callback", { client_name: "Claude" });
    const claude = {
      clientId: other.body.client_id,
      redirect: "https://claude.ai/api/mcp/auth_callback",
      key: "FL-OAUT3-DDDDD",
    };
    const signedClaude = await signIn(env, claude);
    const issued = await exchange(env, Object.assign({ posted: signedClaude.posted }, claude));
    assert.equal(await markLicenseInactive(env, "FL-OAUT3-DDDDD", "revoked"), true);
    assert.equal(await markLicenseActive(env, "FL-OAUT3-DDDDD"), true);
    const restored = await refresh(env, issued.body.refresh_token, claude.clientId);
    assert.equal(restored.status, 400);
    assert.equal(restored.body.error, "invalid_grant");
    assert.equal((await mcp(env, issued.body.access_token)).status, 401);
    assert.equal((await mcp(env, "FL-OAUT3-DDDDD")).status, 200);
  });

  it("purges abandoned registrations, groups IPv6 by /64, and warns near the cap", async () => {
    assert.equal(rateLimitAddress("2001:db8:1:2::1"), rateLimitAddress("2001:db8:1:2::2"));
    assert.notEqual(rateLimitAddress("2001:db8:1:2::1"), rateLimitAddress("2001:db8:9:9::1"));
    assert.equal(rateLimitAddress("203.0.113.8"), "203.0.113.8");
    assert.equal(rateLimitAddress("::ffff:192.0.2.1"), "192.0.2.1");
    assert.equal(rateLimitAddress("::ffff:c000:201"), "192.0.2.1");
    assert.equal(rateLimitAddress("64:ff9b::192.0.2.1"), "192.0.2.1");
    assert.equal(rateLimitAddress("64:ff9b::c000:201"), "192.0.2.1");
    assert.equal(rateLimitAddress("::ffff:192.0.2.2"), "192.0.2.2");
    assert.notEqual(rateLimitAddress("::ffff:192.0.2.1"), rateLimitAddress("2001:db8:1:2::1"));

    const { env, shared } = await makeEnv();
    env.__oauthCaps = { global: 1, ipDaily: 50, dcrIpHour: 50 };
    const first = await dcr(env, CHATGPT);
    assert.equal(first.status, 201);
    const stale = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    await shared.db.run(`UPDATE oauth_clients SET created_at = ?, last_code_at = NULL WHERE client_id = ?`, [
      stale, first.body.client_id,
    ]);
    const second = await dcr(env, "https://claude.ai/api/mcp/auth_callback");
    assert.equal(second.status, 201);
    const left = await shared.db.all(`SELECT client_id FROM oauth_clients`);
    assert.deepEqual(left.map(row => row.client_id), [second.body.client_id]);

    const live = await makeEnv();
    live.env.__oauthCaps = { global: 1, ipDaily: 50, dcrIpHour: 50 };
    await registerLicense(live.env, "FL-OAUT4-EEEEE");
    const holder = await dcr(live.env, CHATGPT);
    const signed = await signIn(live.env, {
      clientId: holder.body.client_id,
      redirect: CHATGPT,
      key: "FL-OAUT4-EEEEE",
    });
    const token = await exchange(live.env, {
      posted: signed.posted,
      clientId: holder.body.client_id,
      redirect: CHATGPT,
    });
    assert.equal(token.status, 200);
    await live.shared.db.run(
      `UPDATE oauth_clients SET created_at = ?, last_code_at = ? WHERE client_id = ?`,
      [stale, stale, holder.body.client_id],
    );
    const blocked = await dcr(live.env, "https://claude.ai/api/mcp/auth_callback");
    assert.equal(blocked.status, 429);
    assert.equal((await refresh(live.env, token.body.refresh_token, holder.body.client_id)).status, 200);

    const v6 = await makeEnv();
    v6.env.__oauthCaps = { global: 10, ipDaily: 1, dcrIpHour: 50 };
    const headers = { "cf-connecting-ip": "2001:db8:1:2::1" };
    assert.equal((await dcr(v6.env, CHATGPT, {}, "/oauth/register", headers)).status, 201);
    const sameNet = await dcr(v6.env, "https://claude.ai/api/mcp/auth_callback", {}, "/oauth/register", {
      "cf-connecting-ip": "2001:db8:1:2::abcd",
    });
    assert.equal(sameNet.status, 429);
    const otherNet = await dcr(v6.env, "https://claude.com/api/mcp/auth_callback", {}, "/oauth/register", {
      "cf-connecting-ip": "2001:db8:9:9::1",
    });
    assert.equal(otherNet.status, 201);

    const warned = await makeEnv();
    warned.env.__oauthCaps = { global: 5, ipDaily: 50, dcrIpHour: 50 };
    const lines = [];
    const original = console.log;
    console.log = (...args) => {
      lines.push(args.map(String).join(" "));
      original.apply(console, args);
    };
    try {
      for (let i = 0; i < 5; i++) {
        const created = await dcr(warned.env, "https://chatgpt.com/connector/oauth/warn" + i);
        assert.equal(created.status, 201, String(i));
      }
    } finally {
      console.log = original;
    }
    assert.equal(lines.some(line => line.includes("oauth_dcr_cap_warning")), true);
  });

  it("shows an unverified app name, the full return path, and allows the redirect in CSP", async () => {
    const { env } = await makeEnv();
    const google = "https://oauth-redirect.googleusercontent.com/r/gemini-fleetly";
    const callback = "https://chatgpt.com/connector/oauth/cb_test_1";
    const googleClient = await dcr(env, google, { client_name: "Gemini" });
    const googlePage = await worker.fetch(new Request(authorizeUrl({
      clientId: googleClient.body.client_id,
      redirect: google,
    })), env);
    const googleHtml = await googlePage.text();
    assert.match(googleHtml, /has not verified that name/);
    assert.match(googleHtml, /oauth-redirect\.googleusercontent\.com\/r\/gemini-fleetly/);
    assert.match(googlePage.headers.get("content-security-policy") || "", /form-action 'self' https:\/\/oauth-redirect\.googleusercontent\.com/);
    const chat = await dcr(env, callback, { client_name: "ChatGPT" });
    const chatPage = await worker.fetch(new Request(authorizeUrl({
      clientId: chat.body.client_id,
      redirect: callback,
    })), env);
    const chatHtml = await chatPage.text();
    assert.match(chatHtml, /chatgpt\.com\/connector\/oauth\/cb_test_1/);
    assert.match(chatPage.headers.get("content-security-policy") || "", /form-action 'self' https:\/\/chatgpt\.com/);
    const stable = await dcr(env, CHATGPT);
    const stablePage = await worker.fetch(new Request(authorizeUrl({
      clientId: stable.body.client_id,
      redirect: CHATGPT,
    })), env);
    const stableHtml = await stablePage.text();
    const note = stableHtml.match(/id="return-host">([\s\S]*?)<\/p>/);
    assert.ok(note);
    assert.match(note[1], /chatgpt\.com/);
    assert.equal(note[1].includes("connector_platform_oauth_redirect"), false);
  });

  it("limits each refresh family on its own and keeps sign-in guesses strict", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const client = await dcr(env, CHATGPT);
    const spec = { clientId: client.body.client_id, redirect: CHATGPT };
    const first = await exchange(env, Object.assign({ posted: (await signIn(env, spec)).posted }, spec));
    const secondSign = await signIn(env, spec);
    const second = await exchange(env, Object.assign({ posted: secondSign.posted }, spec));
    env.RL_OAUTH = tight(1);
    const rotated = await refresh(env, first.body.refresh_token, spec.clientId);
    assert.equal(rotated.status, 200);
    assert.equal((await refresh(env, second.body.refresh_token, spec.clientId)).status, 200);
    const again = await refresh(env, rotated.body.refresh_token, spec.clientId);
    assert.equal(again.status, 429);

    const guesses = (await makeEnv()).env;
    guesses.RL_OAUTH = tight(1);
    const page = await worker.fetch(new Request(ORIGIN + "/oauth/authorize?client_id=missing"), guesses);
    assert.equal(page.status, 400);
    const againPage = await worker.fetch(new Request(ORIGIN + "/oauth/authorize?client_id=missing"), guesses);
    assert.equal(againPage.status, 429);
  });

  it("fails closed when the OAuth limiter is missing outside tests", async () => {
    const { env } = await makeEnv();
    delete env.RL_OAUTH;
    delete env.__testShared;
    const closed = await worker.fetch(new Request(ORIGIN + "/oauth/authorize?client_id=x"), env);
    assert.equal(closed.status, 429);
    env.__testShared = (await makeEnv()).env.__testShared;
    const open = await worker.fetch(new Request(ORIGIN + "/oauth/authorize?client_id=x"), env);
    assert.equal(open.status, 400);
  });

  it("purges expired codes and expired or revoked refresh rows during retention", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const client = await dcr(env, CHATGPT);
    const spec = { clientId: client.body.client_id, redirect: CHATGPT };
    const signed = await signIn(env, spec);
    const token = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(token.status, 200);
    const past = "2000-01-01T00:00:00.000Z";
    await shared.db.run(`UPDATE oauth_codes SET expires_at = ?`, [past]);
    await shared.db.run(
      `INSERT INTO oauth_refresh (
        token_hash, client_id, license_id, access_key_hash, scope, family_id,
        expires_at, created_at, key_epoch, rotated_at
      ) VALUES ('expired-hash', ?, 'lic', 'access', 'mcp', 'old-family', ?, ?, 0, NULL)`,
      [spec.clientId, past, past],
    );
    await shared.db.run(
      `INSERT INTO oauth_refresh (
        token_hash, client_id, license_id, access_key_hash, scope, family_id,
        expires_at, created_at, key_epoch, rotated_at
      ) VALUES ('revoked-hash', ?, 'lic', 'access', 'mcp', 'revoked-family', ?, ?, 0, ?)`,
      [spec.clientId, "2099-01-01T00:00:00.000Z", past, past],
    );
    await runSweeps(env, { stuck: false, retention: true });
    const codes = await shared.db.all(`SELECT code_hash FROM oauth_codes`);
    const refreshes = await shared.db.all(`SELECT token_hash FROM oauth_refresh`);
    assert.equal(codes.length, 0);
    assert.deepEqual(refreshes.map(row => row.token_hash), [await sha256Hex(token.body.refresh_token)]);
  });

  it("tells a full license to rotate the key instead of promising a revoke screen", async () => {
    const { env, shared } = await makeEnv();
    const created = await registerLicense(env);
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 3600 * 1000).toISOString();
    for (let i = 0; i < 10; i++) {
      await shared.insertKey({
        key_hash: await sha256Hex("cap-page-" + i),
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
    const text = await signed.posted.text();
    assert.match(text, /Rotating your license key disconnects every connected app/);
    assert.equal(/revoke a connected app/i.test(text), false);
  });

  it("upgrades a version 3 database that has no oauth_epoch", async () => {
    const { migrateShared, SHARED_VERSION } = await import("../v1/shared.js");
    const { QA_AUDIT_CHAIN_KEY } = await import("../v1/crypto.js");
    const { env, shared } = await makeEnv();
    assert.equal(SHARED_VERSION, 13);
    await shared.db.run(`ALTER TABLE licenses DROP COLUMN oauth_epoch`);
    await shared.db.run(`UPDATE shared_schema SET version = 3`);
    let missing = false;
    try {
      await shared.db.all(`SELECT oauth_epoch FROM licenses`);
    } catch (e) {
      missing = /no such column/i.test(String(e && (e.message || e)));
    }
    assert.equal(missing, true);
    assert.equal(await migrateShared(shared.db, QA_AUDIT_CHAIN_KEY), 13);
    const cols = await shared.db.all(`PRAGMA table_info(licenses)`);
    assert.equal(cols.some(col => col.name === "oauth_epoch"), true);
    await shared.db.run(`UPDATE shared_schema SET version = 3`);
    assert.equal(await migrateShared(shared.db, QA_AUDIT_CHAIN_KEY), 13);
    await registerLicense(env);
    assert.equal((await mcp(env, KEY)).status, 200);
    const client = await dcr(env, CHATGPT);
    const spec = { clientId: client.body.client_id, redirect: CHATGPT };
    const signed = await signIn(env, spec);
    const token = await exchange(env, Object.assign({ posted: signed.posted }, spec));
    assert.equal(token.status, 200);
    assert.equal((await mcp(env, token.body.access_token)).status, 200);
  });

  it("leaves the schema at version 3 when adding oauth_epoch fails, then retries", async () => {
    const { migrateShared } = await import("../v1/shared.js");
    const { QA_AUDIT_CHAIN_KEY } = await import("../v1/crypto.js");
    const { shared } = await makeEnv();
    await shared.db.run(`ALTER TABLE licenses DROP COLUMN oauth_epoch`);
    await shared.db.run(`UPDATE shared_schema SET version = 3`);
    const orig = shared.db.run.bind(shared.db);
    let locked = false;
    shared.db.run = async (sql, params) => {
      if (!locked && /ADD COLUMN oauth_epoch/i.test(String(sql))) {
        locked = true;
        throw new Error("database is locked");
      }
      return orig(sql, params);
    };
    await assert.rejects(() => migrateShared(shared.db, QA_AUDIT_CHAIN_KEY), /database is locked/);
    shared.db.run = orig;
    const stuck = Number((await shared.db.all(`SELECT version FROM shared_schema WHERE id = 1`))[0].version);
    assert.equal(stuck, 3);
    let stillMissing = false;
    try {
      await shared.db.all(`SELECT oauth_epoch FROM licenses`);
    } catch (e) {
      stillMissing = /no such column/i.test(String(e && (e.message || e)));
    }
    assert.equal(stillMissing, true);
    assert.equal(await migrateShared(shared.db, QA_AUDIT_CHAIN_KEY), 13);
    const upgraded = Number((await shared.db.all(`SELECT version FROM shared_schema WHERE id = 1`))[0].version);
    assert.equal(upgraded, 13);
    const cols = await shared.db.all(`PRAGMA table_info(licenses)`);
    assert.equal(cols.some(col => col.name === "oauth_epoch"), true);
  });

  it("grants mcp for unknown scopes and accepts the origin as the resource", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT, {
      client_name: "Google",
      scope: "openid email profile",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.client_name, "Google");
    assert.equal(created.body.scope, "mcp");
    assert.equal(created.body.policy_uri, "https://fleetlybots.com/privacy/");
    assert.equal(created.body.tos_uri, "https://fleetlybots.com/terms/");
    const googleScope = "openid email profile offline_access https://www.googleapis.com/auth/userinfo.email";
    const spec = {
      clientId: created.body.client_id,
      redirect: CHATGPT,
      scope: googleScope,
      resource: ORIGIN,
      extra: {
        prompt: "consent",
        access_type: "offline",
        include_granted_scopes: "true",
        login_hint: "person@gmail.com",
        nonce: "nonce-1",
      },
    };
    const signed = await signIn(env, spec);
    assert.equal(signed.page.status, 200);
    assert.equal(signed.posted.status, 303);
    const token = await exchange(env, Object.assign({ posted: signed.posted }, spec, { resource: ORIGIN }));
    assert.equal(token.status, 200);
    assert.equal(token.body.scope, "mcp offline_access");
    assert.equal(token.body.id_token, undefined);
    assert.deepEqual(Object.keys(token.body).sort(), [
      "access_token", "expires_in", "refresh_token", "scope", "token_type",
    ]);
    const stored = await shared.db.all(`SELECT scope FROM api_keys WHERE kind = 'oauth'`);
    assert.equal(stored[0].scope, "mcp offline_access");
    assert.equal((await mcp(env, token.body.access_token)).status, 200);

    const ignored = await signIn(env, {
      clientId: spec.clientId,
      redirect: CHATGPT,
      scope: "profile email",
      extra: { access_type: "offline" },
    });
    const narrow = await exchange(env, {
      posted: ignored.posted,
      clientId: spec.clientId,
      redirect: CHATGPT,
    });
    assert.equal(narrow.status, 200);
    assert.equal(narrow.body.scope, "mcp");
    assert.equal(narrow.body.id_token, undefined);

    for (const resource of ["", ORIGIN + "/", ORIGIN + "/mcp", ORIGIN + "/mcp/"]) {
      const page = await worker.fetch(new Request(authorizeUrl({
        clientId: spec.clientId,
        redirect: CHATGPT,
        resource,
        drop: resource === "" ? ["resource"] : [],
      })), env);
      assert.equal(page.status, 200, resource || "(omitted)");
      assert.match(await page.text(), /license-key/);
    }
    const foreign = await worker.fetch(new Request(authorizeUrl({
      clientId: spec.clientId,
      redirect: CHATGPT,
      resource: "https://evil.example/mcp",
    })), env);
    assert.equal(foreign.status, 303);
    assert.equal(new URL(foreign.headers.get("location")).searchParams.get("error"), "invalid_target");
    const plain = await worker.fetch(new Request(authorizeUrl({
      clientId: spec.clientId,
      redirect: CHATGPT,
      method: "plain",
    })), env);
    assert.equal(plain.status, 303);
    assert.equal(new URL(plain.headers.get("location")).searchParams.get("error"), "invalid_request");
    const mismatch = await signIn(env, {
      clientId: spec.clientId,
      redirect: "https://evil.example/callback",
    });
    assert.equal(mismatch.page.status, 400);
    assert.equal(mismatch.page.headers.get("location"), null);
  });

  it("returns a meta refresh for a Google relay and keeps other redirects on 303", async () => {
    const { env } = await makeEnv();
    await registerLicense(env);
    const relays = [
      "https://oauth-redirect.googleusercontent.com/r/gemini-fleetly",
      "https://oauth-redirect-sandbox.googleusercontent.com/a/gemini-fleetly",
      "https://oauth-redirect-test.googleusercontent.com/r/gemini-fleetly",
    ];
    for (const redirect of relays) {
      const created = await dcr(env, redirect, { client_name: "Google" });
      const form = await worker.fetch(new Request(authorizeUrl({
        clientId: created.body.client_id,
        redirect,
      })), env);
      const formHtml = await form.text();
      const csrf = csrfValue(formHtml);
      const cookie = cookieValue(form);
      const posted = await worker.fetch(new Request(authorizeUrl({
        clientId: created.body.client_id,
        redirect,
      }), {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: "__Host-fleetly_oauth=" + cookie,
        },
        body: new URLSearchParams({ csrf, license_key: KEY }),
      }), env);
      const html = await posted.text();
      assert.equal(posted.status, 200, redirect);
      assert.equal(posted.headers.get("location"), null);
      assert.match(posted.headers.get("set-cookie") || "", /Max-Age=0/);
      assert.equal(posted.headers.get("content-security-policy"), form.headers.get("content-security-policy"));
      assert.match(posted.headers.get("content-security-policy") || "", /form-action 'self'/);
      assert.equal((posted.headers.get("content-security-policy") || "").includes("script-src"), false);
      assert.equal(html.includes("<script"), false);
      assert.equal(html.includes(KEY), false);
      const meta = html.match(/http-equiv="refresh" content="0;url=([^"]+)"/);
      const link = html.match(/<a href="([^"]+)">Continue<\/a>/);
      assert.ok(meta, html.slice(0, 400));
      assert.ok(link);
      assert.equal(decodeHtml(meta[1]), decodeHtml(link[1]));
      const target = new URL(decodeHtml(meta[1]));
      assert.equal(target.origin + target.pathname, redirect);
      assert.ok(target.searchParams.get("code"));
      assert.equal(target.searchParams.get("state"), "state-1");
      const token = await exchange(env, {
        location: target,
        redirect,
        clientId: created.body.client_id,
      });
      assert.equal(token.status, 200, redirect);
      assert.equal(token.body.scope, "mcp");
    }
    const chat = await dcr(env, CHATGPT);
    const chatSign = await signIn(env, { clientId: chat.body.client_id, redirect: CHATGPT });
    assert.equal(chatSign.posted.status, 303);
    assert.equal(chatSign.posted.headers.get("location").startsWith(CHATGPT), true);
  });

  it("records authorize and token rejections without secrets for an operator", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const created = await dcr(env, CHATGPT, { client_name: "Google" });
    const clientId = created.body.client_id;
    const secretCode = "super-secret-auth-code-0123456789abcdef";
    const secretVerifier = "super-secret-verifier-0123456789abcdefghi";
    const leakedKey = "FL-LEAK9-ZZZZZ";
    const lines = [];
    const original = console.log;
    console.log = (...args) => {
      lines.push(args.map(String).join(" "));
      original.apply(console, args);
    };
    let denied;
    let tokenDenied;
    try {
      denied = await worker.fetch(new Request(authorizeUrl({
        clientId,
        redirect: CHATGPT,
        state: "state-" + secretCode,
        resource: "https://evil.example/steal?code=" + secretCode + "&code_verifier=" + secretVerifier + "&key=" + leakedKey,
        extra: { login_hint: leakedKey, code: secretCode, code_verifier: secretVerifier },
      })), env);
      tokenDenied = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: secretCode,
          redirect_uri: CHATGPT,
          client_id: clientId,
          code_verifier: secretVerifier,
          license_key: leakedKey,
          client_secret: secretVerifier,
        }),
      }), env);
      const packed = "https://user:secret-password@evil.example/callback?code=" + secretCode;
      await worker.fetch(new Request(authorizeUrl({
        clientId: leakedKey,
        redirect: packed,
        state: secretVerifier,
      })), env);
    } finally {
      console.log = original;
    }
    assert.equal(denied.status, 303);
    assert.equal(new URL(denied.headers.get("location")).searchParams.get("error"), "invalid_target");
    assert.equal(tokenDenied.status, 400);

    const operator = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    const body = await operator.json();
    assert.equal(operator.status, 200);
    assert.ok(body.denials.length >= 2);
    assert.ok(body.denials.length <= 50);
    const resourceRow = body.denials.find(row => row.parameter === "resource" && row.error === "invalid_target");
    assert.ok(resourceRow);
    assert.equal(resourceRow.step, "authorize");
    assert.equal(resourceRow.redirect_host, "chatgpt.com");
    assert.equal(resourceRow.client_prefix, clientId.slice(0, 8));
    assert.equal(resourceRow.client_prefix.length, 8);
    const verifierRow = body.denials.find(row => row.parameter === "code_verifier" && row.step === "token");
    assert.ok(verifierRow);
    assert.equal(verifierRow.redirect_host, "chatgpt.com");
    assert.equal(verifierRow.client_prefix, clientId.slice(0, 8));
    const packedRow = body.denials.find(row => row.parameter === "client_id" && row.client_prefix === "unknown" && row.redirect_host === "");
    assert.ok(packedRow);
    assert.equal(packedRow.redirect_host, "");
    assert.equal(packedRow.parameter, "client_id");

    const licenseBearer = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { authorization: "Bearer " + KEY },
    }), env);
    assert.equal(licenseBearer.status, 401);
    assert.equal((await licenseBearer.json()).error, "unauthorized");
    const licenseHeader = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { "x-fleetly-key": KEY },
    }), env);
    assert.equal(licenseHeader.status, 401);
    const licenseAsAdmin = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { "x-admin-key": KEY },
    }), env);
    assert.equal(licenseAsAdmin.status, 401);
    const anonymous = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics"), env);
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).error, "unauthorized");
    const bearerAdmin = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { authorization: "Bearer " + ADMIN_KEY },
    }), env);
    assert.equal(bearerAdmin.status, 401);
    const onboard = await tool(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const connection = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { authorization: "Bearer " + connectionKey, "x-admin-key": connectionKey },
    }), env);
    assert.equal(connection.status, 401);
    const access = (await exchange(env, Object.assign({
      posted: (await signIn(env, { clientId, redirect: CHATGPT })).posted,
    }, { clientId, redirect: CHATGPT }))).body.access_token;
    const oauthToken = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { authorization: "Bearer " + access, "x-admin-key": access },
    }), env);
    assert.equal(oauthToken.status, 401);
    assert.equal((await oauthToken.json()).denials, undefined);

    const stored = JSON.stringify(await shared.db.all(`SELECT * FROM oauth_denials`));
    const blob = lines.join("\n") + stored + JSON.stringify(body);
    for (const secret of [secretCode, secretVerifier, leakedKey, "FL-LEAK9", "secret-password", clientId, "ZZZZZ", "evil.example/steal"]) {
      assert.equal(blob.includes(secret), false, secret);
    }
    assert.equal(blob.includes("oauth_denied"), true);

    const recent = new Date().toISOString();
    for (let i = 0; i < 60; i++) {
      await shared.db.run(
        `INSERT INTO oauth_denials (
          id, created_at, step, client_prefix, error, parameter, redirect_host
        ) VALUES (?, ?, 'token', 'flc_more', 'invalid_grant', 'code', 'chatgpt.com')`,
        ["cap-" + i, recent],
      );
    }
    const capped = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    assert.equal((await capped.json()).denials.length, 50);

    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    await shared.db.run(
      `INSERT INTO oauth_denials (
        id, created_at, step, client_prefix, error, parameter, redirect_host
      ) VALUES ('old-denial', ?, 'authorize', 'flc_old', 'invalid_request', 'state', 'chatgpt.com')`,
      [stale],
    );
    const fresh = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    const kept = await fresh.json();
    assert.equal(kept.denials.some(row => row.client_prefix === "flc_old"), false);
  });

  it("keeps a rejection from becoming a 500 when oauth_denials is missing", async () => {
    const created = await makeEnv();
    await registerLicense(created.env);
    await created.shared.db.run(`DROP TABLE IF EXISTS oauth_denials`);
    const before = await created.shared.db.all(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_denials'`,
    );
    assert.equal(before.length, 0);
    const missing = await worker.fetch(new Request(ORIGIN + "/oauth/authorize?client_id=missing"), created.env);
    assert.equal(missing.status, 400);
    const after = await created.shared.db.all(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_denials'`,
    );
    assert.equal(after.length, 1);
    const rows = await created.shared.db.all(`SELECT parameter, error FROM oauth_denials`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].parameter, "client_id");
    assert.equal(rows[0].error, "invalid_request");

    const blocked = await makeEnv();
    const orig = blocked.shared.db.run.bind(blocked.shared.db);
    blocked.shared.db.run = async (sql, params) => {
      if (/oauth_denials/i.test(String(sql))) throw new Error("no such table: oauth_denials");
      return orig(sql, params);
    };
    const lines = [];
    const original = console.log;
    console.log = (...args) => {
      lines.push(args.map(String).join(" "));
      original.apply(console, args);
    };
    let refused;
    try {
      refused = await worker.fetch(new Request(ORIGIN + "/oauth/authorize?client_id=missing"), blocked.env);
    } finally {
      console.log = original;
    }
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /isn&#39;t valid/);
    assert.equal(lines.some(line => line.includes("oauth_denied")), true);
    assert.equal(lines.some(line => line.includes("oauth_denial_log_failed")), true);
    assert.equal(lines.join("\n").includes("no such table"), false);
  });

  it("accepts a long Google state, rejects a longer one, and masks other client ids", async () => {
    const { env, shared } = await makeEnv();
    await registerLicense(env);
    const redirect = "https://oauth-redirect.googleusercontent.com/r/gemini-long-state";
    const created = await dcr(env, redirect, { client_name: "Google" });
    const clientId = created.body.client_id;
    const state = "G".repeat(2000);
    const pageUrl = authorizeUrl({ clientId, redirect, state });
    const page = await worker.fetch(new Request(pageUrl), env);
    const html = await page.text();
    assert.equal(page.status, 200);
    const action = html.match(/<form method="post" action="([^"]+)"/);
    assert.ok(action);
    assert.equal(new URL(decodeHtml(action[1]), ORIGIN).searchParams.get("state"), state);
    const stored = await shared.db.all(`SELECT state FROM oauth_sessions`);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].state, state);
    const posted = await worker.fetch(new Request(pageUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: "__Host-fleetly_oauth=" + cookieValue(page),
      },
      body: new URLSearchParams({ csrf: csrfValue(html), license_key: KEY }),
    }), env);
    assert.equal(posted.status, 200);
    const target = await postedTarget(posted);
    assert.equal(target.searchParams.get("state"), state);
    assert.equal(target.searchParams.get("state").length, 2000);
    assert.equal(target.origin + target.pathname, redirect);

    const tooLong = "STATEMARKER" + "x".repeat(5000 - "STATEMARKER".length);
    const lines = [];
    const original = console.log;
    console.log = (...args) => {
      lines.push(args.map(String).join(" "));
      original.apply(console, args);
    };
    let rejected;
    let controlled;
    let masked;
    try {
      rejected = await worker.fetch(new Request(authorizeUrl({
        clientId, redirect, state: tooLong,
      })), env);
      controlled = await worker.fetch(new Request(authorizeUrl({
        clientId, redirect, state: "ab\u0001c",
      })), env);
      masked = await worker.fetch(new Request(authorizeUrl({
        clientId: "FL-SECRET-KEY99", redirect, state: "short",
      })), env);
    } finally {
      console.log = original;
    }
    assert.equal(rejected.status, 303);
    assert.equal(new URL(rejected.headers.get("location")).searchParams.get("error"), "invalid_request");
    assert.equal(controlled.status, 303);
    assert.equal(masked.status, 400);
    const diag = await worker.fetch(new Request(ORIGIN + "/oauth/diagnostics", {
      headers: { "x-admin-key": ADMIN_KEY },
    }), env);
    const denials = (await diag.json()).denials;
    const longRow = denials.find(row => row.error === "invalid_request(len=5000)");
    assert.ok(longRow);
    assert.equal(longRow.parameter, "state");
    assert.equal(longRow.client_prefix, clientId.slice(0, 8));
    const controlRow = denials.find(row => row.error === "invalid_request(len=4)");
    assert.ok(controlRow);
    assert.equal(controlRow.parameter, "state");
    const maskedRow = denials.find(row => row.client_prefix === "unknown" && row.parameter === "client_id");
    assert.ok(maskedRow);
    const blob = lines.join("\n") + JSON.stringify(denials);
    assert.equal(blob.includes(tooLong), false);
    assert.equal(blob.includes("STATEMARKER"), false);
    assert.equal(blob.includes("FL-SECRET"), false);
    assert.equal(blob.includes("\u0001"), false);
  });
});

function decodeHtml(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function postedTarget(posted) {
  const location = posted.headers.get("location");
  if (location) return new URL(location);
  const html = await posted.text();
  const meta = html.match(/http-equiv="refresh" content="0;url=([^"]+)"/);
  assert.ok(meta, html.slice(0, 500));
  return new URL(decodeHtml(meta[1]));
}

async function refresh(env, refreshToken, clientId) {
  const res = await worker.fetch(new Request(ORIGIN + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  }), env);
  let body = {};
  try { body = await res.json(); } catch (e) { body = {}; }
  return { status: res.status, body };
}
