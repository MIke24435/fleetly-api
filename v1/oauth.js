// OAuth 2.1 sign-in for MCP clients that cannot send a Fleetly header.
// Buyers paste a license key on /oauth/authorize. Access tokens are api_keys
// rows of kind "oauth", so /mcp keeps validating them the same way as a
// bearer minted at POST /api/v1/oauth/token. That key-swap route is unchanged.
//
// Discovery answers every well-known path a client probes, including the
// path-inserted and path-appended /mcp forms. Some clients stop at the first
// URL that responds, so each of those URLs returns 200 with metadata whose
// issuer matches that URL. Protected-resource metadata always names the MCP
// resource and the origin authorization server. Gemini, ChatGPT, and Claude
// redirect allowlists are the documented callback hosts only.

import { bytesToB64, randomBytes, sha256Hex } from "./crypto.js";
import { timedEqual } from "../licensing.js";
import { ulid } from "./ulid.js";

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 10 * 60 * 1000;
const OAUTH_ACTIVE_CAP = 10;
const DCR_GLOBAL_CAP = 20000;
const DCR_IP_DAILY_CAP = 500;
const DCR_IP_PER_HOUR = 300;
const TOKEN_IP_PER_HOUR = 2000;
const HOUR_MS = 60 * 60 * 1000;
const COOKIE = "__Host-fleetly_oauth";

const GOOGLE_REDIRECT_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);

const POLICY_URI = "https://fleetlybots.com/privacy/";
const TOS_URI = "https://fleetlybots.com/terms/";
const DOCS_URI = "https://fleetlybots.com/limits/";
const DENIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DENIAL_CAP = 200;
const CLIENT_PREFIX_LEN = 8;

export const OAUTH_MIGRATION_SQL = `-- OAuth 2.1 sign-in for MCP clients. Apply to FLEETLY_DB only.
-- This is not a migration for the update-send database (binding DB).
-- The worker also creates these tables when the first sign-in request runs.

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  grants TEXT NOT NULL,
  scope TEXT NOT NULL,
  ip_hash TEXT,
  created_at TEXT NOT NULL,
  last_code_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_clients_ip ON oauth_clients(ip_hash, created_at);

CREATE TABLE IF NOT EXISTS oauth_sessions (
  csrf_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  issuer TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  license_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_sessions_expiry ON oauth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  license_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  issuer TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  access_key_hash TEXT,
  refresh_family TEXT,
  created_at TEXT NOT NULL,
  key_epoch INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_oauth_codes_expiry ON oauth_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_refresh (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  license_id TEXT NOT NULL,
  access_key_hash TEXT NOT NULL,
  scope TEXT NOT NULL,
  family_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  rotated_at TEXT,
  created_at TEXT NOT NULL,
  key_epoch INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_budget (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  window_start TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh(family_id);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_access ON oauth_refresh(access_key_hash);
`;

// Applied on its own. Prod D1 already ran 0001, so editing that file does
// not create this table. recordDenial creates it when the table is missing.
export const OAUTH_DENIALS_SQL = `-- Authorize and token rejections only. Apply to FLEETLY_DB only.
-- A client id prefix, an error code, a parameter name, and a redirect host.
-- No keys, codes, verifiers, or URLs.
-- The worker deletes rows older than seven days and keeps at most 200.

CREATE TABLE IF NOT EXISTS oauth_denials (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  step TEXT NOT NULL,
  client_prefix TEXT NOT NULL,
  error TEXT NOT NULL,
  parameter TEXT NOT NULL,
  redirect_host TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_denials_created ON oauth_denials(created_at);
`;

const migrated = new WeakSet();
const denialReady = new WeakSet();

export function migrationStatements(sql = OAUTH_MIGRATION_SQL) {
  const out = [];
  for (const part of String(sql).split(";")) {
    const statement = part.trim();
    if (!statement) continue;
    const body = statement
      .split("\n")
      .filter(line => !line.trim().startsWith("--"))
      .join("\n")
      .trim();
    if (!body) continue;
    out.push(statement);
  }
  return out;
}

const OAUTH_ALTERS = [
  `ALTER TABLE oauth_clients ADD COLUMN last_code_at TEXT`,
  `ALTER TABLE oauth_refresh ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE oauth_codes ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE oauth_sessions ADD COLUMN license_id TEXT`,
];

export async function migrateOauth(db) {
  if (!db || migrated.has(db)) return;
  for (const statement of migrationStatements()) await db.run(statement);
  for (const statement of OAUTH_ALTERS) {
    try { await db.run(statement); } catch (e) { /* column already present */ }
  }
  migrated.add(db);
}

function missingTable(err) {
  return /no such table/i.test(String(err && (err.message || err)));
}

// Key rotation, revoke, and restore retire access tokens but used to leave
// refresh rows usable. Mark every family for the license rotated. Safe when
// sign-in tables are not created yet.
export async function revokeLicenseOauth(db, licenseId) {
  if (!db || !licenseId) return;
  try {
    await migrateOauth(db);
  } catch (err) {
    if (missingTable(err)) return;
    throw err;
  }
  const now = new Date().toISOString();
  await db.run(`DELETE FROM oauth_codes WHERE license_id = ?`, [licenseId]);
  await db.run(`DELETE FROM oauth_sessions WHERE license_id = ?`, [licenseId]);
  await db.run(
    `UPDATE oauth_refresh SET rotated_at = COALESCE(rotated_at, ?) WHERE license_id = ?`,
    [now, licenseId],
  );
  await db.run(
    `UPDATE api_keys SET status = 'retired'
      WHERE license_id = ? AND kind = 'oauth' AND status = 'active'`,
    [licenseId],
  );
}

export async function purgeOauthResidue(db, nowIso) {
  if (!db) return;
  await migrateOauth(db);
  const now = nowIso || new Date().toISOString();
  await purgeStaleOauthClients(db, now);
  await db.run(`DELETE FROM oauth_codes WHERE expires_at <= ?`, [now]);
  await db.run(
    `DELETE FROM oauth_refresh WHERE expires_at <= ? OR rotated_at IS NOT NULL`,
    [now],
  );
  await purgeDenials(db, now);
}

async function purgeStaleOauthClients(db, nowIso) {
  const cutoff = new Date(Date.parse(nowIso) - 24 * 60 * 60 * 1000).toISOString();
  await db.run(
    `DELETE FROM oauth_clients
      WHERE created_at <= ?
        AND (last_code_at IS NULL OR last_code_at <= ?)
        AND client_id NOT IN (
          SELECT client_id FROM oauth_refresh
          WHERE rotated_at IS NULL AND expires_at > ?
        )`,
    [cutoff, cutoff, nowIso],
  );
}

export function mcpWwwAuthenticate(origin, options) {
  const metadata = String(origin || "").replace(/\/$/, "") + "/.well-known/oauth-protected-resource/mcp";
  let header = `Bearer realm="fleetly", resource_metadata="${metadata}", scope="mcp"`;
  if (options && options.invalid) {
    header += ', error="invalid_token", error_description="Invalid or expired access token"';
  }
  return header;
}

export function challengeMcpResponse(request, path, response) {
  if (!response || response.status !== 401) return response;
  if (path !== "/mcp" && path !== "/api/v1/mcp") return response;
  const headers = new Headers(response.headers);
  if (headers.has("WWW-Authenticate")) return response;
  const authorization = request.headers.get("authorization") || "";
  const alternate = (request.headers.get("x-fleetly-key") || "").trim();
  const presented = /^Bearer\s+\S+/i.test(authorization) || !!alternate;
  let origin = "";
  try { origin = new URL(request.url).origin; } catch (e) { origin = ""; }
  headers.set("WWW-Authenticate", mcpWwwAuthenticate(origin, { invalid: presented }));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleOauthRequest(request, env, deps) {
  let url;
  try { url = new URL(request.url); } catch (e) { return null; }
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const kind = classify(path);
  if (!kind) return null;
  if (request.method === "OPTIONS") return empty(204);
  if (kind.type === "resource") return metadataResponse(request, resourceMetadata(url.origin));
  if (kind.type === "as") return metadataResponse(request, asMetadata(url.origin, kind.mount));
  if (kind.type === "missing") return oauthError("not_found", "Unknown OAuth endpoint.", 404);
  return routeOauth(request, env, deps || {}, url, kind);
}

function classify(path) {
  if (path === "/.well-known/oauth-protected-resource"
    || path === "/.well-known/oauth-protected-resource/mcp"
    || path === "/mcp/.well-known/oauth-protected-resource") {
    return { type: "resource" };
  }
  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
    return { type: "as", mount: "" };
  }
  if (path === "/.well-known/oauth-authorization-server/mcp"
    || path === "/.well-known/openid-configuration/mcp"
    || path === "/mcp/.well-known/oauth-authorization-server"
    || path === "/mcp/.well-known/openid-configuration") {
    return { type: "as", mount: "/mcp" };
  }
  let mount = "";
  let rest = path;
  if (rest.startsWith("/mcp/oauth/")) {
    mount = "/mcp";
    rest = rest.slice("/mcp".length);
  }
  if (rest === "/oauth/authorize" || rest === "/oauth/token" || rest === "/oauth/register"
    || rest === "/oauth/revoke" || rest === "/oauth/diagnostics") {
    return { type: "oauth", name: rest.slice("/oauth/".length), mount };
  }
  if (rest.startsWith("/oauth/") || (mount && path.startsWith("/mcp/oauth/"))) {
    return { type: "missing" };
  }
  return null;
}

function resourceMetadata(origin) {
  return {
    resource: origin + "/mcp",
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp", "offline_access"],
    resource_name: "Fleetly",
    resource_policy_uri: POLICY_URI,
    resource_tos_uri: TOS_URI,
    resource_documentation: DOCS_URI,
  };
}

function asMetadata(origin, mount) {
  const issuer = issuerFor(origin, mount);
  const root = origin + (mount || "");
  return {
    issuer,
    authorization_endpoint: root + "/oauth/authorize",
    token_endpoint: root + "/oauth/token",
    registration_endpoint: root + "/oauth/register",
    revocation_endpoint: root + "/oauth/revoke",
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp", "offline_access"],
    authorization_response_iss_parameter_supported: true,
    op_policy_uri: POLICY_URI,
    op_tos_uri: TOS_URI,
    service_documentation: DOCS_URI,
  };
}

function issuerFor(origin, mount) {
  return mount === "/mcp" ? origin + "/mcp" : origin;
}

function metadataResponse(request, doc) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return oauthError("method", "Method not allowed.", 405, { Allow: "GET, HEAD, OPTIONS" });
  }
  if (request.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: Object.assign({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      }, corsHeaders()),
    });
  }
  return json(doc, 200, { "Cache-Control": "public, max-age=300" });
}

async function routeOauth(request, env, deps, url, kind) {
  const method = request.method;
  if (kind.name === "authorize" && method === "GET") return authorizeGet(request, env, deps, url, kind.mount);
  if (kind.name === "authorize" && method === "POST") return authorizePost(request, env, deps, url, kind.mount);
  if (kind.name === "token" && method === "POST") return token(request, env, deps, url);
  if (kind.name === "register" && method === "POST") return registerClient(request, env, deps);
  if (kind.name === "revoke" && method === "POST") return revokeToken(request, env, deps);
  if (kind.name === "diagnostics" && method === "GET") return oauthDiagnostics(request, env, deps);
  const allow = kind.name === "authorize" ? "GET, POST, OPTIONS"
    : kind.name === "diagnostics" ? "GET, OPTIONS" : "POST, OPTIONS";
  return oauthError("method", "Method not allowed.", 405, { Allow: allow });
}

export function redirectAllowed(value) {
  if (typeof value !== "string" || value.length < 8 || value.length > 1024) return false;
  let url;
  try { url = new URL(value); } catch (e) { return false; }
  if (url.username || url.password || url.hash) return false;
  const path = url.pathname;
  if (path.includes("\\") || path.includes("//") || path.split("/").includes("..")) return false;
  if (url.protocol === "https:" && GOOGLE_REDIRECT_HOSTS.has(url.hostname)) {
    return /^\/(?:r|a)\/[^/]/.test(path) && path.length <= 400;
  }
  if (url.protocol === "https:" && url.hostname === "chatgpt.com") {
    // Stable connector redirect and the per-connection callback id.
    if (path === "/connector_platform_oauth_redirect") return true;
    return /^\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(path);
  }
  if (url.protocol === "https:" && (url.hostname === "claude.ai" || url.hostname === "claude.com")) {
    return path === "/api/mcp/auth_callback";
  }
  if (url.protocol === "http:" && loopbackHost(url.hostname)) {
    return path === "/callback";
  }
  return false;
}

function loopbackHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

async function registerClient(request, env, deps) {
  const shared = await needShared(env, deps);
  if (!shared) return unavailable();
  const now = new Date().toISOString();
  const address = rateLimitAddress(clientIp(request));
  const caps = capsOf(env);
  if (!(await allowRaised(env, shared.db, "dcr-ip:" + address, caps.dcrIpHour, now))) return rateLimited();
  const parsed = await readParams(request);
  if (parsed.error) return oauthError("invalid_client_metadata", "The registration body could not be read.");
  const params = parsed.params;
  // Gemini asks for client_secret_post or client_secret_basic. Registration
  // is unauthenticated, so a secret minted here would not identify the app.
  // Every client stays public. PKCE S256 stays mandatory. The response says
  // the token method is none and includes no client_secret.
  const method = String(params.token_endpoint_auth_method || "none").trim();
  if (method !== "none" && method !== "client_secret_post" && method !== "client_secret_basic") {
    return oauthError("invalid_client_metadata", "Fleetly registers public clients only.");
  }
  const grants = grantsOf(params.grant_types);
  if (!grants) return oauthError("invalid_client_metadata", "Supported grants are authorization_code and refresh_token.");
  if (params.response_types != null) {
    const types = params.response_types;
    if (!Array.isArray(types) || types.length !== 1 || types[0] !== "code") {
      return oauthError("invalid_client_metadata", "The only response type is code.");
    }
  }
  const registeredScope = grantedScope(params.scope);
  if (!registeredScope) return oauthError("invalid_client_metadata", "Scopes are mcp and offline_access.");
  const listed = redirectList(params.redirect_uris);
  if (!listed.uris) {
    const description = listed.error === "too_many"
      ? "A client can register at most 10 redirect URLs."
      : "One or more redirect URLs are not allowed.";
    return oauthError("invalid_redirect_uri", description);
  }
  const uris = listed.uris;
  const hash = await ipHash(request);
  await purgeStaleOauthClients(shared.db, now);
  const globalCount = countOf(await shared.db.all(`SELECT COUNT(*) AS n FROM oauth_clients`));
  const warnAt = Math.ceil(caps.global * 0.8);
  if (warnAt > 0 && globalCount >= warnAt) {
    console.log(JSON.stringify({
      event: "oauth_dcr_cap_warning",
      level: "warn",
      clients: globalCount,
      cap: caps.global,
    }));
  }
  if (globalCount >= caps.global) return rateLimited();
  const since = new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString();
  const daily = countOf(await shared.db.all(
    `SELECT COUNT(*) AS n FROM oauth_clients WHERE ip_hash = ? AND created_at > ?`,
    [hash, since],
  ));
  if (daily >= caps.ipDaily) return rateLimited();
  const clientId = "flc_" + b64url(randomBytes(16));
  const name = cleanName(params.client_name);
  await shared.db.run(
    `INSERT INTO oauth_clients (
      client_id, client_name, redirect_uris, grants, scope, ip_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [clientId, name, JSON.stringify(uris), JSON.stringify(grants), registeredScope, hash, now],
  );
  return json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: grants,
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: registeredScope,
    policy_uri: POLICY_URI,
    tos_uri: TOS_URI,
  }, 201);
}

async function authorizeGet(request, env, deps, url, mount) {
  const query = readAuthorizeQuery(url);
  if (!(await allow(env, "oauth-session:" + clientIp(request)))) {
    await recordDenial(await denialShared(env, deps), denialFromQuery("temporarily_unavailable", "rate", query));
    return htmlRate();
  }
  const shared = await needShared(env, deps);
  if (!shared) {
    await recordDenial(null, denialFromQuery("temporarily_unavailable", "database", query));
    return htmlUnavailable();
  }
  const origin = url.origin;
  const issuer = issuerFor(origin, mount);
  const client = query.client_id ? await getClient(shared.db, query.client_id) : null;
  const problem = authorizeDecision(query, client, origin);
  if (problem) {
    await recordDenial(shared, Object.assign(denialFromQuery(problem.error, problem.parameter, query), {
      registered: !!client,
    }));
    if (problem.safe) return redirectError(query.redirect_uri, issuer, query.state, problem.error, problem.description);
    return htmlInvalid(problem.publicText || problem.description, query.redirect_uri);
  }
  const now = new Date().toISOString();
  await shared.db.run(`DELETE FROM oauth_sessions WHERE expires_at <= ?`, [now]);
  const csrf = newSecret();
  const resource = canonicalResource(origin, query.resource);
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await shared.db.run(
    `INSERT INTO oauth_sessions (
      csrf_hash, client_id, redirect_uri, state, code_challenge, scope,
      resource, issuer, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      await sha256Hex(csrf), client.client_id, query.redirect_uri, query.state,
      query.code_challenge, grantedScope(query.scope), resource, issuer, expires, now,
    ],
  );
  return signInPage({
    status: 200,
    clientName: client.client_name,
    redirectUri: query.redirect_uri,
    action: url.pathname + url.search,
    csrf,
    error: "",
  });
}

async function authorizePost(request, env, deps, url, mount) {
  const ip = clientIp(request);
  const query = readAuthorizeQuery(url);
  if (!(await allow(env, "oauth-login:" + ip))) {
    await recordDenial(await denialShared(env, deps), denialFromQuery("temporarily_unavailable", "rate", query));
    return htmlRate();
  }
  const shared = await needShared(env, deps);
  if (!shared) {
    await recordDenial(null, denialFromQuery("temporarily_unavailable", "database", query));
    return htmlUnavailable();
  }
  const parsed = await readParams(request);
  if (parsed.error) {
    await recordDenial(shared, denialFromQuery("invalid_request", "body", query));
    if (parsed.error === "too_large") return htmlInvalid("That sign-in request was too large.");
    return htmlExpired();
  }
  const form = parsed.params;
  const cookie = readCookie(request, COOKIE);
  const csrf = String(form.csrf || "");
  if (!cookie || !csrf || !timedEqual(cookie, csrf)) {
    await recordDenial(shared, denialFromQuery("access_denied", "csrf", query));
    return htmlExpired();
  }
  const now = new Date().toISOString();
  const session = await sessionByCsrf(shared.db, cookie);
  if (!session || session.expires_at <= now) {
    await recordDenial(shared, denialFromQuery("access_denied", "session", query));
    return htmlExpired();
  }
  const mismatch = sessionMismatch(query, session, url.origin);
  if (issuerFor(url.origin, mount) !== session.issuer || mismatch) {
    await recordDenial(shared, {
      step: "authorize",
      error: "access_denied",
      parameter: issuerFor(url.origin, mount) !== session.issuer ? "session" : mismatch,
      clientId: session.client_id,
      redirectUri: session.redirect_uri,
      registered: true,
      stateLength: String(query.state || "").length,
    });
    return htmlExpired();
  }
  const client = await getClient(shared.db, session.client_id);
  if (!client || !registeredRedirect(client, session.redirect_uri)) {
    await recordDenial(shared, {
      step: "authorize",
      error: "invalid_request",
      parameter: client ? "redirect_uri" : "client_id",
      clientId: session.client_id,
      redirectUri: session.redirect_uri,
    });
    return htmlExpired();
  }
  const licenseKey = String(form.license_key || "").trim();
  const sessionDenial = (error, parameter) => recordDenial(shared, {
    step: "authorize",
    error,
    parameter,
    clientId: session.client_id,
    redirectUri: session.redirect_uri,
  });
  if (!licenseKey || licenseKey.length > 200) {
    await sessionDenial("invalid_request", "license_key");
    return signInPage({
      status: 400,
      clientName: client.client_name,
      redirectUri: session.redirect_uri,
      action: url.pathname + url.search,
      csrf,
      error: "Enter the license key from your Fleetly purchase email.",
    });
  }
  if (!(await allow(env, "oauth-login-key:" + await sha256Hex(licenseKey)))) {
    await sessionDenial("temporarily_unavailable", "rate");
    return htmlRate();
  }
  let auth;
  try {
    auth = await deps.resolveCredential(shared, licenseKey, deps.loadLicense, env);
  } catch (err) {
    if (err && err.code === "unavailable") {
      await sessionDenial("temporarily_unavailable", "database");
      return htmlUnavailable();
    }
    throw err;
  }
  if (!auth || auth.kind !== "license_key") {
    await sessionDenial("access_denied", "license_key");
    return signInPage({
      status: 400,
      clientName: client.client_name,
      redirectUri: session.redirect_uri,
      action: url.pathname + url.search,
      csrf,
      error: "That license key isn't active. Check the key from your purchase email and try again.",
    });
  }
  if (await shared.countOauth(auth.license_id, now) >= OAUTH_ACTIVE_CAP) {
    await sessionDenial("access_denied", "license");
    return html(429, "Too many connections", `
      <h1>This license already has 10 connections</h1>
      <p>Rotating your license key disconnects every connected app. Rotate the key, or wait for a connection to expire, then start again from the app.</p>`);
  }
  const csrfHash = await sha256Hex(cookie);
  const license = await licenseRow(shared.db, auth.license_id);
  const epoch = license ? Number(license.oauth_epoch || 0) : 0;
  await shared.db.run(
    `UPDATE oauth_sessions SET license_id = ? WHERE csrf_hash = ?`,
    [auth.license_id, csrfHash],
  );
  const consumed = await shared.db.run(
    `DELETE FROM oauth_sessions WHERE csrf_hash = ? AND expires_at > ?`,
    [csrfHash, now],
  );
  if (Number(consumed.changes || 0) !== 1) {
    await sessionDenial("access_denied", "session");
    return htmlExpired();
  }
  const code = newSecret();
  const expires = new Date(Date.now() + CODE_TTL_MS).toISOString();
  await shared.db.run(
    `INSERT INTO oauth_codes (
      code_hash, client_id, redirect_uri, license_id, scope, code_challenge,
      resource, issuer, expires_at, created_at, key_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      await sha256Hex(code), session.client_id, session.redirect_uri, auth.license_id,
      session.scope, session.code_challenge, session.resource, session.issuer, expires, now,
      epoch,
    ],
  );
  await shared.db.run(
    `UPDATE oauth_clients SET last_code_at = ? WHERE client_id = ?`,
    [now, session.client_id],
  );
  const target = new URL(session.redirect_uri);
  target.searchParams.set("code", code);
  target.searchParams.set("state", session.state);
  target.searchParams.set("iss", session.issuer);
  // Chrome can cancel the 303 that follows this form post under form-action.
  // A 200 page finishes the submission on this origin, then a meta refresh
  // and a Continue link send the browser to the Google relay. The policy
  // string is the same one the sign-in page already sent for that host.
  if (googleRelayHost(session.redirect_uri)) return googleForward(target);
  return redirect(target, true);
}

async function token(request, env, deps, url) {
  const shared = await needShared(env, deps);
  if (!shared) {
    await recordDenial(null, { step: "token", error: "temporarily_unavailable", parameter: "database" });
    return unavailable();
  }
  const now = new Date().toISOString();
  const address = rateLimitAddress(clientIp(request));
  if (!(await allowRaised(env, shared.db, "token-ip:" + address, capsOf(env).tokenIpHour, now))) {
    await recordDenial(shared, { step: "token", error: "temporarily_unavailable", parameter: "rate", now });
    return rateLimited();
  }
  const parsed = await readParams(request);
  if (parsed.error) {
    await recordDenial(shared, { step: "token", error: "invalid_request", parameter: "body", now });
    return oauthError("invalid_request", "The token request could not be read.");
  }
  // A public client may still send client_secret_post or client_secret_basic.
  // The secret is not a credential. PKCE, the client id, and the redirect are.
  const authed = publicClientAuth(request, parsed.params);
  if (authed.error) {
    return tokenDenial(shared, {
      error: "invalid_client",
      parameter: "authorization",
      clientId: String((parsed.params && parsed.params.client_id) || ""),
      now,
    }, "Unknown client.");
  }
  const params = authed.params;
  const grant = String(params.grant_type || "").trim();
  if (grant === "authorization_code") return codeGrant(shared, env, params, url.origin, now);
  if (grant === "refresh_token") return refreshGrant(shared, env, params, url.origin, now);
  return tokenDenial(shared, {
    error: "unsupported_grant_type",
    parameter: "grant_type",
    clientId: String(params.client_id || ""),
    now,
  }, "Supported grants are authorization_code and refresh_token.");
}

async function codeGrant(shared, env, params, origin, now) {
  const clientId = String(params.client_id || "").trim();
  const code = String(params.code || "").trim();
  const redirectUri = String(params.redirect_uri || "");
  const verifier = String(params.code_verifier || "");
  const base = { clientId, redirectUri, now };
  if (!clientId || !code || !redirectUri || !verifier) {
    const parameter = !clientId ? "client_id" : !redirectUri ? "redirect_uri" : !code ? "code" : "code_verifier";
    return tokenDenial(shared, Object.assign({ error: "invalid_request", parameter }, base),
      "code, redirect_uri, client_id, and code_verifier are required.");
  }
  if (!(await allow(env, "oauth-token:" + clientId.slice(0, 80) + ":code"))) {
    return tokenDenial(shared, Object.assign({ error: "temporarily_unavailable", parameter: "rate" }, base),
      "Too many attempts. Wait a minute and try again.", 429);
  }
  const client = await getClient(shared.db, clientId);
  if (!client || !client.grants.includes("authorization_code")) {
    return tokenDenial(shared, Object.assign({ error: "invalid_client", parameter: "client_id" }, base), "Unknown client.");
  }
  if (!validVerifier(verifier)) {
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "code_verifier" }, base),
      "PKCE verification failed.");
  }
  const hash = await sha256Hex(code);
  const row = await codeRow(shared.db, hash);
  if (!row || row.client_id !== clientId || row.redirect_uri !== redirectUri) {
    const parameter = row && row.client_id !== clientId ? "client_id"
      : row && row.redirect_uri !== redirectUri ? "redirect_uri" : "code";
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter }, base),
      "The authorization code is not valid.");
  }
  if (!redirectAllowed(row.redirect_uri)) {
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "redirect_uri" }, base),
      "The authorization code is not valid.");
  }
  if (params.resource != null && String(params.resource).trim() !== "") {
    const resource = canonicalResource(origin, params.resource);
    if (!resource || resource !== row.resource) {
      return tokenDenial(shared, Object.assign({ error: "invalid_target", parameter: "resource" }, base),
        "The resource is not this Fleetly server.");
    }
  }
  const challenge = await s256(verifier);
  if (!timedEqual(challenge, row.code_challenge)) {
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "code_verifier" }, base),
      "PKCE verification failed.");
  }
  if (row.used_at || row.expires_at <= now) {
    if (row.used_at) await revokeIssued(shared, row);
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "code" }, base),
      "The authorization code is not valid.");
  }
  if (!(await epochCurrent(shared, row.license_id, row.key_epoch))) {
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "code" }, base),
      "The authorization code is not valid.");
  }
  if (await shared.countOauth(row.license_id, now) >= OAUTH_ACTIVE_CAP) {
    return tokenDenial(shared, Object.assign({ error: "access_denied", parameter: "license" }, base),
      "This license already has the maximum number of connected apps.", 403);
  }
  const familyId = ulid();
  const pending = await prepareTokens(row.license_id, client, familyId, now, row.scope);
  const claimed = await shared.db.run(
    `UPDATE oauth_codes
        SET used_at = ?, access_key_hash = ?, refresh_family = ?
      WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
    [now, pending.accessHash, pending.issueRefresh ? familyId : null, hash, now],
  );
  if (Number(claimed.changes || 0) !== 1) {
    const again = await codeRow(shared.db, hash);
    if (again && again.used_at) await revokeIssued(shared, again);
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "code" }, base),
      "The authorization code is not valid.");
  }
  await storeTokens(shared, pending);
  return tokenResponse(pending);
}

async function refreshGrant(shared, env, params, origin, now) {
  const clientId = String(params.client_id || "").trim();
  const refresh = String(params.refresh_token || "").trim();
  const base = { clientId, now };
  if (!clientId || !refresh) {
    return tokenDenial(shared, Object.assign({
      error: "invalid_request",
      parameter: clientId ? "refresh_token" : "client_id",
    }, base), "client_id and refresh_token are required.");
  }
  const client = await getClient(shared.db, clientId);
  if (!client || !client.grants.includes("refresh_token")) {
    return tokenDenial(shared, Object.assign({ error: "invalid_client", parameter: "client_id" }, base), "Unknown client.");
  }
  if (params.resource != null && String(params.resource).trim() !== "") {
    if (!canonicalResource(origin, params.resource)) {
      return tokenDenial(shared, Object.assign({ error: "invalid_target", parameter: "resource" }, base),
        "The resource is not this Fleetly server.");
    }
  }
  const hash = await sha256Hex(refresh);
  const row = await refreshRow(shared.db, hash);
  const family = row && row.client_id === clientId ? row.family_id : "unknown";
  if (!(await allow(env, "oauth-token:" + clientId.slice(0, 80) + ":" + family))) {
    return tokenDenial(shared, Object.assign({ error: "temporarily_unavailable", parameter: "rate" }, base),
      "Too many attempts. Wait a minute and try again.", 429);
  }
  if (!row || row.client_id !== clientId) {
    return tokenDenial(shared, Object.assign({
      error: "invalid_grant",
      parameter: row ? "client_id" : "refresh_token",
    }, base), "The refresh token is not valid.");
  }
  if (row.rotated_at) {
    await revokeFamily(shared, row.family_id);
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "refresh_token" }, base),
      "The refresh token is no longer valid.");
  }
  if (row.expires_at <= now) {
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "refresh_token" }, base),
      "The refresh token has expired.");
  }
  if (!(await epochCurrent(shared, row.license_id, row.key_epoch))) {
    await revokeFamily(shared, row.family_id);
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "refresh_token" }, base),
      "The refresh token is not valid.");
  }
  const existing = await shared.getAuth(row.access_key_hash);
  const replacing = !!(existing && existing.kind === "oauth" && existing.key_status === "active"
    && (!existing.expires_at || existing.expires_at > now));
  if (await shared.countOauth(row.license_id, now) >= OAUTH_ACTIVE_CAP && !replacing) {
    return tokenDenial(shared, Object.assign({ error: "access_denied", parameter: "license" }, base),
      "This license already has the maximum number of connected apps.", 403);
  }
  const pending = await prepareTokens(row.license_id, client, row.family_id, now, row.scope);
  const claimed = await shared.db.run(
    `UPDATE oauth_refresh SET rotated_at = ? WHERE token_hash = ? AND rotated_at IS NULL AND expires_at > ?`,
    [now, hash, now],
  );
  if (Number(claimed.changes || 0) !== 1) {
    const again = await refreshRow(shared.db, hash);
    if (again && again.rotated_at) await revokeFamily(shared, again.family_id);
    return tokenDenial(shared, Object.assign({ error: "invalid_grant", parameter: "refresh_token" }, base),
      "The refresh token is not valid.");
  }
  if (replacing) await retireOauthKey(shared, row.access_key_hash);
  await storeTokens(shared, pending);
  return tokenResponse(pending);
}

async function revokeToken(request, env, deps) {
  if (!(await allow(env, "oauth-revoke:" + clientIp(request)))) return rateLimited();
  const shared = await needShared(env, deps);
  if (!shared) return unavailable();
  const parsed = await readParams(request);
  if (parsed.error) return oauthError("invalid_request", "The revocation request could not be read.");
  const tokenValue = String(parsed.params.token || "").trim();
  if (!tokenValue || tokenValue.length > 500) {
    return oauthError("invalid_request", "A token is required.");
  }
  const clientId = String(parsed.params.client_id || "").trim();
  const hash = await sha256Hex(tokenValue);
  const refresh = await refreshRow(shared.db, hash);
  if (refresh) {
    if (!clientId || clientId === refresh.client_id) await revokeFamily(shared, refresh.family_id);
    return empty(200);
  }
  const linked = (await shared.db.all(
    `SELECT client_id, family_id FROM oauth_refresh WHERE access_key_hash = ?`,
    [hash],
  ))[0];
  if (linked) {
    if (!clientId || clientId === linked.client_id) await revokeFamily(shared, linked.family_id);
    return empty(200);
  }
  const auth = await shared.getAuth(hash);
  if (auth && auth.kind === "oauth" && auth.key_status === "active") await shared.retireKey(hash);
  return empty(200);
}

async function prepareTokens(licenseId, client, familyId, now, scope) {
  const access = newSecret();
  const refresh = client.grants.includes("refresh_token") ? newSecret() : "";
  return {
    licenseId,
    clientId: client.client_id,
    scope: grantedScope(scope) || "mcp",
    familyId,
    now,
    access,
    accessHash: await sha256Hex(access),
    accessExpires: new Date(Date.parse(now) + ACCESS_TTL_MS).toISOString(),
    refresh,
    refreshHash: refresh ? await sha256Hex(refresh) : "",
    refreshExpires: new Date(Date.parse(now) + REFRESH_TTL_MS).toISOString(),
    issueRefresh: !!refresh,
  };
}

async function storeTokens(shared, pending) {
  await shared.insertKey({
    key_hash: pending.accessHash,
    license_id: pending.licenseId,
    connection_id: null,
    kind: "oauth",
    channel: null,
    status: "active",
    created_at: pending.now,
    expires_at: pending.accessExpires,
    scope: pending.scope,
  });
  if (!pending.issueRefresh) return;
  const license = await licenseRow(shared.db, pending.licenseId);
  await shared.db.run(
    `INSERT INTO oauth_refresh (
      token_hash, client_id, license_id, access_key_hash, scope, family_id,
      expires_at, created_at, key_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      pending.refreshHash, pending.clientId, pending.licenseId, pending.accessHash,
      pending.scope, pending.familyId, pending.refreshExpires, pending.now,
      license ? Number(license.oauth_epoch || 0) : 0,
    ],
  );
}

function tokenResponse(pending) {
  const body = {
    access_token: pending.access,
    token_type: "Bearer",
    expires_in: Math.round(ACCESS_TTL_MS / 1000),
    scope: pending.scope,
  };
  if (pending.issueRefresh) body.refresh_token = pending.refresh;
  return json(body, 200);
}

async function revokeIssued(shared, row) {
  if (row.refresh_family) await revokeFamily(shared, row.refresh_family);
  if (row.access_key_hash) await retireOauthKey(shared, row.access_key_hash);
}

async function revokeFamily(shared, familyId) {
  if (!familyId) return;
  const rows = await shared.db.all(
    `SELECT access_key_hash FROM oauth_refresh WHERE family_id = ?`,
    [familyId],
  );
  const now = new Date().toISOString();
  await shared.db.run(
    `UPDATE oauth_refresh SET rotated_at = COALESCE(rotated_at, ?) WHERE family_id = ?`,
    [now, familyId],
  );
  const seen = new Set();
  for (const row of rows) {
    if (!row.access_key_hash || seen.has(row.access_key_hash)) continue;
    seen.add(row.access_key_hash);
    await retireOauthKey(shared, row.access_key_hash);
  }
}

async function retireOauthKey(shared, keyHash) {
  if (!keyHash) return;
  const row = await shared.getAuth(keyHash);
  if (!row || row.kind !== "oauth" || row.key_status !== "active") return;
  // Refresh rotation retires only this access token. It does not move
  // oauth_epoch, which changes only when the license key rotates, is
  // revoked, or is restored.
  await shared.db.run(
    `UPDATE api_keys SET status = 'retired'
      WHERE key_hash = ? AND kind = 'oauth' AND status = 'active'`,
    [keyHash],
  );
}

async function epochCurrent(shared, licenseId, storedEpoch) {
  const row = await licenseRow(shared.db, licenseId);
  return !!(row && row.status === "active" && Number(row.oauth_epoch || 0) === Number(storedEpoch || 0));
}

async function licenseRow(db, licenseId) {
  const rows = await db.all(
    `SELECT status, oauth_epoch, current_key_hash FROM licenses WHERE id = ?`,
    [licenseId],
  );
  return rows[0] || null;
}

async function needShared(env, deps) {
  if (!deps || typeof deps.ensureShared !== "function") return null;
  const shared = await deps.ensureShared(env);
  if (!shared || !shared.db) return null;
  await migrateOauth(shared.db);
  return shared;
}

async function getClient(db, clientId) {
  if (!clientId || String(clientId).length > 80) return null;
  const rows = await db.all(`SELECT * FROM oauth_clients WHERE client_id = ?`, [String(clientId)]);
  const row = rows[0];
  if (!row) return null;
  try {
    row.redirect_uris = JSON.parse(row.redirect_uris);
    row.grants = JSON.parse(row.grants);
  } catch (e) {
    return null;
  }
  if (!Array.isArray(row.redirect_uris) || !Array.isArray(row.grants)) return null;
  return row;
}

function publicClientAuth(request, params) {
  const source = params || {};
  const bodyId = String(source.client_id || "").trim();
  const header = request.headers.get("authorization") || "";
  if (!/^Basic\s+/i.test(header)) return { params: source };
  const clientId = basicClientId(header);
  if (!clientId) return { error: true };
  if (bodyId && bodyId !== clientId) return { error: true };
  return { params: Object.assign({}, source, { client_id: clientId }) };
}

function basicClientId(header) {
  const match = header.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (!match || match[1].length > 512) return "";
  const token = match[1];
  const padded = token + (token.length % 4 === 0 ? "" : "=".repeat(4 - (token.length % 4)));
  let decoded = "";
  try { decoded = atob(padded); } catch (e) { return ""; }
  const sep = decoded.indexOf(":");
  if (sep < 1) return "";
  const clientId = decoded.slice(0, sep);
  if (!clientId || clientId.length > 80 || /[\u0000-\u001f\u007f]/.test(clientId)) return "";
  return clientId;
}

function registeredRedirect(client, redirectUri) {
  return !!(client && client.redirect_uris.includes(redirectUri) && redirectAllowed(redirectUri));
}

function authorizeDecision(query, client, origin) {
  const safe = !!(client && registeredRedirect(client, query.redirect_uri));
  if (!query.client_id || !client) {
    return { error: "invalid_request", parameter: "client_id", description: "Unknown client.", publicText: "This connection link isn't valid. Start again from the app.", safe: false };
  }
  if (!safe) {
    return {
      error: "invalid_request",
      parameter: "redirect_uri",
      description: "The redirect URL doesn't match this app.",
      publicText: "This app's return address isn't one Fleetly allows, so nothing was sent back.",
      safe: false,
    };
  }
  if (query.response_mode && query.response_mode !== "query") {
    return { error: "invalid_request", parameter: "response_mode", description: "Only query response mode is supported.", safe: true };
  }
  if (query.response_type !== "code") {
    return { error: "unsupported_response_type", parameter: "response_type", description: "Only the authorization code response is supported.", safe: true };
  }
  if (!validChallenge(query.code_challenge, query.code_challenge_method)) {
    return { error: "invalid_request", parameter: "code_challenge", description: "PKCE S256 is required.", safe: true };
  }
  if (!cleanState(query.state)) {
    return { error: "invalid_request", parameter: "state", description: "A state value is required.", safe: true };
  }
  if (!scopeOk(query.scope)) {
    return { error: "invalid_scope", parameter: "scope", description: "Scopes are mcp and offline_access.", safe: true };
  }
  if (!canonicalResource(origin, query.resource)) {
    return { error: "invalid_target", parameter: "resource", description: "The resource is not this Fleetly server.", safe: true };
  }
  return null;
}

function sessionMismatch(query, session, origin) {
  if (query.client_id !== session.client_id) return "client_id";
  if (query.redirect_uri !== session.redirect_uri) return "redirect_uri";
  if (query.state !== session.state) return "state";
  if (query.code_challenge !== session.code_challenge || query.code_challenge_method !== "S256") return "code_challenge";
  if (query.response_type !== "code") return "response_type";
  if (query.response_mode && query.response_mode !== "query") return "response_mode";
  if (grantedScope(query.scope) !== session.scope) return "scope";
  const resource = canonicalResource(origin, query.resource || session.resource);
  if (!resource || resource !== session.resource) return "resource";
  return "";
}

async function sessionByCsrf(db, csrf) {
  const rows = await db.all(`SELECT * FROM oauth_sessions WHERE csrf_hash = ?`, [await sha256Hex(csrf)]);
  return rows[0] || null;
}

async function codeRow(db, hash) {
  const rows = await db.all(`SELECT * FROM oauth_codes WHERE code_hash = ?`, [hash]);
  return rows[0] || null;
}

async function refreshRow(db, hash) {
  const rows = await db.all(`SELECT * FROM oauth_refresh WHERE token_hash = ?`, [hash]);
  return rows[0] || null;
}

function readAuthorizeQuery(url) {
  // prompt, access_type, include_granted_scopes, login_hint, and nonce are
  // ignored. They must not change which scope is granted or which resource
  // the code is bound to. PKCE S256 and the exact redirect URI still apply.
  const q = url.searchParams;
  return {
    client_id: q.get("client_id") || "",
    redirect_uri: q.get("redirect_uri") || "",
    state: q.get("state") || "",
    code_challenge: q.get("code_challenge") || "",
    code_challenge_method: q.get("code_challenge_method") || "",
    scope: q.get("scope") || "",
    resource: q.get("resource") || "",
    response_type: q.get("response_type") || "",
    response_mode: q.get("response_mode") || "",
  };
}

function canonicalResource(origin, resource) {
  const canonical = origin + "/mcp";
  if (resource == null || String(resource).trim() === "") return canonical;
  const value = String(resource).trim();
  if (value === canonical || value === canonical + "/") return canonical;
  if (value === origin || value === origin + "/") return canonical;
  return "";
}

function grantsOf(value) {
  if (value == null) return ["authorization_code", "refresh_token"];
  if (!Array.isArray(value) || !value.length) return null;
  const grants = [];
  for (const item of value) {
    const grant = String(item);
    if (grant !== "authorization_code" && grant !== "refresh_token") return null;
    if (!grants.includes(grant)) grants.push(grant);
  }
  if (!grants.includes("authorization_code")) return null;
  return grants;
}

function redirectList(value) {
  if (!Array.isArray(value) || value.length < 1) return { uris: null, error: "invalid" };
  if (value.length > 10) return { uris: null, error: "too_many" };
  const uris = [];
  for (const item of value) {
    if (typeof item !== "string" || !redirectAllowed(item)) return { uris: null, error: "invalid" };
    if (!uris.includes(item)) uris.push(item);
  }
  return uris.length ? { uris, error: "" } : { uris: null, error: "invalid" };
}

function grantedScope(scope) {
  // Unknown scopes (openid, email, profile, a Google scope) are ignored.
  // They never add a grant. The token is always mcp, plus offline_access
  // when the client asked for that exact scope.
  const requested = String(scope == null ? "" : scope).trim().split(/\s+/);
  let offline = false;
  for (const part of requested) {
    if (part === "offline_access") offline = true;
  }
  return offline ? "mcp offline_access" : "mcp";
}

function scopeOk(scope) {
  return grantedScope(scope) !== "";
}

const STATE_MAX = 4096;

function cleanState(state) {
  if (typeof state !== "string" || state.length < 1 || state.length > STATE_MAX) return "";
  if (/[\u0000-\u001f\u007f]/.test(state)) return "";
  return state;
}

function validChallenge(challenge, method) {
  return method === "S256" && /^[A-Za-z0-9\-._~]{43,128}$/.test(challenge || "");
}

function validVerifier(verifier) {
  return /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier || "");
}

function cleanName(value) {
  const name = String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  return name || "MCP client";
}

function capsOf(env) {
  const over = env && env.__oauthCaps && typeof env.__oauthCaps === "object" ? env.__oauthCaps : {};
  return {
    global: positive(over.global, DCR_GLOBAL_CAP),
    ipDaily: positive(over.ipDaily, DCR_IP_DAILY_CAP),
    dcrIpHour: positive(over.dcrIpHour, DCR_IP_PER_HOUR),
    tokenIpHour: positive(over.tokenIpHour, TOKEN_IP_PER_HOUR),
  };
}

function positive(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

function countOf(rows) {
  return Number(rows && rows[0] && rows[0].n || 0);
}

function newSecret() {
  return b64url(randomBytes(32));
}

function b64url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function s256(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip")
    || (request.headers.get("x-forwarded-for") || "").split(",")[0].trim()
    || "unknown";
}

async function ipHash(request) {
  return sha256Hex("oauth-ip:" + rateLimitAddress(clientIp(request)));
}

// Shared connector egress is one address for many buyers. IPv6 is limited
// per /64 so a single network cannot look like many clients.
export function rateLimitAddress(ip) {
  const value = String(ip || "").trim().toLowerCase();
  if (!value || value === "unknown") return "unknown";
  const bare = value.replace(/^\[|\]$/g, "");
  if (!bare.includes(":")) return bare;
  const normalized = embedDottedIPv4(bare);
  const parts = expandIPv6(normalized);
  if (!parts) return bare;
  const embedded = embeddedIPv4(parts);
  if (embedded) return embedded;
  return parts.slice(0, 4).join(":") + "::/64";
}

// ::ffff:0:0/96 and 64:ff9b::/96 carry an IPv4 address in the last 32 bits.
// Group those as that IPv4 address, including the hex form with no dots.
function embedDottedIPv4(address) {
  const match = address.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (!match) return address;
  const hextets = ipv4Hextets(match[2]);
  if (!hextets) return address;
  return match[1] + hextets;
}

function ipv4Hextets(v4) {
  const oct = v4.split(".").map(part => Number(part));
  if (oct.length !== 4 || oct.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const hi = ((oct[0] << 8) | oct[1]).toString(16);
  const lo = ((oct[2] << 8) | oct[3]).toString(16);
  return hi + ":" + lo;
}

function embeddedIPv4(parts) {
  const group = parts.map(part => parseInt(part, 10));
  const asV4 = (hi, lo) => ((hi >> 8) & 255) + "." + (hi & 255) + "." + ((lo >> 8) & 255) + "." + (lo & 255);
  const mapped = group[0] === 0 && group[1] === 0 && group[2] === 0 && group[3] === 0
    && group[4] === 0 && group[5] === 0xffff;
  const nat64 = group[0] === 0x64 && group[1] === 0xff9b && group[2] === 0 && group[3] === 0
    && group[4] === 0 && group[5] === 0;
  if (!mapped && !nat64) return "";
  return asV4(group[6], group[7]);
}

function expandIPv6(address) {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (head.concat(tail).some(part => !/^[0-9a-f]{0,4}$/.test(part))) return null;
  const missing = 8 - (head.length + tail.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const parts = head.concat(new Array(Math.max(missing, 0)).fill("0"), tail);
  if (parts.length !== 8) return null;
  return parts.map(part => String(parseInt(part || "0", 16)));
}

function limiterOf(env) {
  const test = env && env.__testLimits;
  return (env && env.RL_OAUTH) || (test && test.RL_OAUTH) || null;
}

function missingLimiterAllows(env) {
  return !!(env && env.__testShared);
}

async function allow(env, key) {
  try {
    const limiter = limiterOf(env);
    if (!limiter || typeof limiter.limit !== "function") return missingLimiterAllows(env);
    const result = await limiter.limit({ key: String(key).slice(0, 200) });
    return !!(result && result.success);
  } catch (e) {
    return false;
  }
}

// Token and registration IP budgets are higher than the sign-in limiter so
// Gemini, ChatGPT, and Claude egress can refresh. The strict limiter still
// has to be configured outside tests; a missing one fails closed.
async function allowRaised(env, db, bucket, limit, nowIso) {
  if (!limiterOf(env) && !missingLimiterAllows(env)) return false;
  return takeBudget(db, bucket, limit, HOUR_MS, nowIso);
}

async function takeBudget(db, bucket, limit, windowMs, nowIso) {
  const nowMs = Date.parse(nowIso);
  const rows = await db.all(`SELECT hits, window_start FROM oauth_budget WHERE bucket = ?`, [bucket]);
  const row = rows[0];
  const startMs = row ? Date.parse(row.window_start) : 0;
  if (!row || !Number.isFinite(startMs) || startMs + windowMs <= nowMs) {
    await db.run(
      `INSERT INTO oauth_budget (bucket, hits, window_start) VALUES (?, 1, ?)
       ON CONFLICT(bucket) DO UPDATE SET hits = 1, window_start = excluded.window_start`,
      [bucket, nowIso],
    );
    return true;
  }
  if (Number(row.hits) >= limit) return false;
  await db.run(
    `UPDATE oauth_budget SET hits = hits + 1 WHERE bucket = ? AND window_start = ?`,
    [bucket, row.window_start],
  );
  return true;
}

async function readParams(request) {
  const claimed = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(claimed) && claimed > 16384) return { error: "too_large" };
  let text = "";
  try { text = await request.text(); } catch (e) { return { error: "invalid" }; }
  if (text.length > 16384) return { error: "too_large" };
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/json")) {
    try {
      const parsed = JSON.parse(text || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "invalid" };
      return { params: parsed };
    } catch (e) {
      return { error: "invalid" };
    }
  }
  const params = {};
  for (const [key, value] of new URLSearchParams(text)) params[key] = value;
  return { params };
}

function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

const DENIAL_STEPS = new Set(["authorize", "token"]);
const DENIAL_ERRORS = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "unsupported_response_type",
  "invalid_scope",
  "access_denied",
  "invalid_target",
  "temporarily_unavailable",
  "server_error",
]);
const DENIAL_PARAMETERS = new Set([
  "client_id",
  "redirect_uri",
  "response_type",
  "response_mode",
  "code_challenge",
  "state",
  "scope",
  "resource",
  "body",
  "csrf",
  "session",
  "license_key",
  "rate",
  "database",
  "grant_type",
  "code",
  "code_verifier",
  "refresh_token",
  "authorization",
  "license",
]);

function denialFromQuery(error, parameter, query) {
  const fields = {
    step: "authorize",
    error,
    parameter,
    clientId: query && query.client_id,
    redirectUri: query && query.redirect_uri,
  };
  if (parameter === "state") fields.stateLength = String(query && query.state || "").length;
  return fields;
}

function denialLabel(value, allowed) {
  const text = String(value || "");
  return allowed.has(text) ? text : "request";
}

function denialError(spec) {
  const base = denialLabel(spec.error, DENIAL_ERRORS);
  if (denialLabel(spec.parameter, DENIAL_PARAMETERS) !== "state") return base;
  const n = spec.stateLength;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 1000000) return base;
  return base + "(len=" + n + ")";
}

function clientPrefix(clientId, registered) {
  const raw = String(clientId || "");
  // A license key pasted into client_id must not leave its first characters here.
  if (!raw.startsWith("flc_") && !registered) return "unknown";
  const value = raw.replace(/[^A-Za-z0-9_-]/g, "");
  if (!value) return "unknown";
  return value.slice(0, CLIENT_PREFIX_LEN);
}

function redirectHostOnly(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.username || url.password) return "";
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    const host = url.hostname;
    if (!host || host.length > 253) return "";
    return host;
  } catch (e) {
    return "";
  }
}

async function denialShared(env, deps) {
  try { return await needShared(env, deps); } catch (err) { return null; }
}

function denialLogFailed() {
  console.log(JSON.stringify({ event: "oauth_denial_log_failed" }));
}

async function ensureDenials(db) {
  if (!db || denialReady.has(db)) return true;
  try {
    for (const statement of migrationStatements(OAUTH_DENIALS_SQL)) await db.run(statement);
    denialReady.add(db);
    return true;
  } catch (err) {
    return false;
  }
}

async function recordDenial(shared, fields) {
  const spec = fields || {};
  const row = {
    step: denialLabel(spec.step, DENIAL_STEPS),
    error: denialError(spec),
    parameter: denialLabel(spec.parameter, DENIAL_PARAMETERS),
    client_prefix: clientPrefix(spec.clientId, spec.registered),
    redirect_host: redirectHostOnly(spec.redirectUri),
  };
  const createdAt = spec.now || new Date().toISOString();
  console.log(JSON.stringify({
    event: "oauth_denied",
    step: row.step,
    error: row.error,
    parameter: row.parameter,
    client_prefix: row.client_prefix,
    redirect_host: row.redirect_host,
  }));
  const db = shared && shared.db;
  if (!db) return;
  try {
    if (!(await ensureDenials(db))) {
      denialLogFailed();
      return;
    }
    await db.run(
      `INSERT INTO oauth_denials (
        id, created_at, step, client_prefix, error, parameter, redirect_host
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [ulid(), createdAt, row.step, row.client_prefix, row.error, row.parameter, row.redirect_host],
    );
    await purgeDenials(db, createdAt);
  } catch (err) {
    denialLogFailed();
  }
}

async function purgeDenials(db, nowIso) {
  if (!db) return;
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return;
  try {
    if (!(await ensureDenials(db))) {
      denialLogFailed();
      return;
    }
    const cutoff = new Date(nowMs - DENIAL_TTL_MS).toISOString();
    await db.run(`DELETE FROM oauth_denials WHERE created_at <= ?`, [cutoff]);
    await db.run(
      `DELETE FROM oauth_denials WHERE id NOT IN (
        SELECT id FROM oauth_denials ORDER BY created_at DESC, id DESC LIMIT ?
      )`,
      [DENIAL_CAP],
    );
  } catch (err) {
    denialLogFailed();
  }
}

async function tokenDenial(shared, fields, description, status) {
  await recordDenial(shared, Object.assign({ step: "token" }, fields || {}));
  if (fields && fields.error === "invalid_client") return invalidClient();
  return oauthError(fields && fields.error, description, status);
}

function unauthorizedOperator() {
  return json({ ok: false, error: "unauthorized" }, 401);
}

async function oauthDiagnostics(request, env, deps) {
  if (!(await allow(env, "oauth-diagnostics:" + clientIp(request)))) return rateLimited();
  const shared = await needShared(env, deps);
  if (!shared || typeof shared.getOperator !== "function") return unavailable();
  // Same gate as /api/v1/admin: the x-admin-key header, checked as an active
  // operator. A license key, connection key, or OAuth token is not an operator.
  const presented = request.headers.get("x-admin-key") || "";
  if (!presented) return unauthorizedOperator();
  const operator = await shared.getOperator(await sha256Hex(presented));
  if (!operator || operator.status !== "active") return unauthorizedOperator();
  const now = new Date().toISOString();
  try {
    if (!(await ensureDenials(shared.db))) return json({ denials: [] }, 200);
    await purgeDenials(shared.db, now);
    const rows = await shared.db.all(
      `SELECT created_at, step, client_prefix, error, parameter, redirect_host
         FROM oauth_denials
        ORDER BY created_at DESC, id DESC
        LIMIT 50`,
    );
    return json({ denials: rows }, 200);
  } catch (err) {
    denialLogFailed();
    return json({ denials: [] }, 200);
  }
}

function json(data, status, extra) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    }, corsHeaders(), extra || {}),
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "600",
  };
}

function oauthError(error, description, status, extra) {
  return json({ error, error_description: description }, status || 400, extra);
}

function invalidClient() {
  return json({ error: "invalid_client", error_description: "Unknown client." }, 401, {
    "WWW-Authenticate": 'Bearer realm="fleetly"',
  });
}

function rateLimited() {
  return oauthError("temporarily_unavailable", "Too many attempts. Wait a minute and try again.", 429);
}

function unavailable() {
  return oauthError("temporarily_unavailable", "Fleetly sign-in is not available right now.", 503);
}

function empty(status) {
  return new Response(null, {
    status,
    headers: Object.assign({ "Cache-Control": "no-store" }, corsHeaders()),
  });
}

function redirect(target, clearCookie) {
  const headers = {
    Location: target.toString(),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
  if (clearCookie) headers["Set-Cookie"] = cookieHeader("", 0);
  return new Response(null, { status: 303, headers });
}

function googleRelayHost(redirectUri) {
  try { return GOOGLE_REDIRECT_HOSTS.has(new URL(redirectUri).hostname); } catch (e) { return false; }
}

function googleForward(target) {
  const href = target.toString();
  let origin = "";
  try { origin = target.origin; } catch (e) { origin = ""; }
  const main = `
    <h1>Returning to Google</h1>
    <p>Fleetly is sending you back to finish connecting.</p>
    <p><a href="${escapeHtml(href)}">Continue</a></p>`;
  return html(200, "Returning to Google", main, cookieHeader("", 0), origin, href);
}

function redirectError(redirectUri, issuer, state, error, description) {
  const target = new URL(redirectUri);
  target.searchParams.set("error", error);
  target.searchParams.set("error_description", description);
  target.searchParams.set("iss", issuer);
  if (state) target.searchParams.set("state", state);
  return redirect(target, false);
}

function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${maxAge}`;
}

function hostOf(value) {
  const back = returnTarget(value);
  return back.detail;
}

function returnTarget(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return { detail: "", local: false, origin: "" };
    const host = url.hostname;
    const local = loopbackHost(host);
    const googlePath = GOOGLE_REDIRECT_HOSTS.has(host) && /^\/(?:r|a)\//.test(url.pathname);
    const chatgptCallback = host === "chatgpt.com" && url.pathname.startsWith("/connector/oauth/");
    const detail = (googlePath || chatgptCallback) ? host + url.pathname : (local ? host : host);
    return { detail, local, origin: url.origin };
  } catch (e) {
    return { detail: "", local: false, origin: "" };
  }
}

function signInPage(spec) {
  const back = returnTarget(spec.redirectUri);
  const error = spec.error
    ? `<p id="key-error" class="error" role="alert">${escapeHtml(spec.error)}</p>`
    : "";
  const described = spec.error ? ' aria-describedby="key-hint key-error" aria-invalid="true"' : ' aria-describedby="key-hint"';
  const warning = back.local
    ? `<p class="note" id="return-host"><strong>This goes to a program on your computer</strong> (${escapeHtml(back.detail)}). Continue only if you just started the connection in a local app.</p>`
    : `<p class="note" id="return-host">After you connect, this browser returns to <strong>${escapeHtml(back.detail)}</strong>. Continue only if you just asked that app to connect Fleetly.</p>`;
  const main = `
    <h1>Connect an app to Fleetly</h1>
    <p>The app calls itself <strong>${escapeHtml(spec.clientName)}</strong>. Fleetly has not verified that name.</p>
    ${warning}
    ${error}
    <form method="post" action="${escapeHtml(spec.action)}" autocomplete="off">
      <input type="hidden" name="csrf" value="${escapeHtml(spec.csrf)}">
      <label for="license-key">Fleetly license key</label>
      <input id="license-key" name="license_key" type="text" required maxlength="200" autocomplete="off" spellcheck="false" autocapitalize="characters"${described}>
      <p id="key-hint" class="fine">From your Fleetly purchase email. It looks like FL-XXXXX-XXXXX. The app does not receive the key.</p>
      <button type="submit">Connect</button>
    </form>
    <p class="fine">No key yet? Get Fleetly at <a href="https://fleetlybots.com">fleetlybots.com</a>.</p>`;
  return html(spec.status, "Connect to Fleetly", main, cookieHeader(spec.csrf, 600), back.origin);
}

function htmlExpired() {
  return html(400, "Sign-in expired", `
    <h1>This sign-in page expired</h1>
    <p>Go back to the app and start the connection again.</p>`);
}

function htmlInvalid(text, redirectUri) {
  const host = hostOf(redirectUri || "");
  const where = host ? `<p>Return host: <strong>${escapeHtml(host)}</strong>.</p>` : "";
  return html(400, "Can't connect", `<h1>Can't connect</h1><p>${escapeHtml(text)}</p>${where}`);
}

function htmlRate() {
  return html(429, "Too many attempts", `
    <h1>Too many attempts</h1>
    <p>Wait a minute and start the connection again from the app.</p>`);
}

function htmlUnavailable() {
  return html(503, "Fleetly is unavailable", `
    <h1>Fleetly can't check that key right now</h1>
    <p>Try again in a minute.</p>`);
}

function html(status, title, main, cookie, formOrigin, refreshUrl) {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
    "Content-Security-Policy": contentSecurityPolicy(formOrigin),
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  const refresh = refreshUrl
    ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(refreshUrl)}">`
    : "";
  const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
${refresh}
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;background:#f4f1ea;color:#11130f;font-family:Georgia,"Iowan Old Style",Palatino,serif}
main{max-width:32rem;margin:0 auto;padding:2.5rem 1.25rem 3rem}
.brand{font-family:Arial,Helvetica,sans-serif;font-weight:700;letter-spacing:.04em;margin:0 0 1.5rem}
h1{font-size:1.75rem;line-height:1.2;margin:0 0 .75rem}
p,label{line-height:1.45}
label{display:block;font-family:Arial,Helvetica,sans-serif;font-weight:700;margin:1.25rem 0 .4rem}
input{width:100%;box-sizing:border-box;font-size:1rem;line-height:1.4;padding:.75rem;border:2px solid #11130f;border-radius:8px;background:#fff;color:#11130f}
input:focus,button:focus{outline:3px solid #11130f;outline-offset:2px}
button{margin-top:1rem;width:100%;min-height:3rem;font-size:1rem;font-family:Arial,Helvetica,sans-serif;background:#11130f;color:#fff;border:0;border-radius:8px}
.note{background:#fff;border-left:4px solid #ef654c;padding:.75rem 1rem}
.error{background:#fff4f0;border:1px solid #9f2d1a;padding:.75rem 1rem}
a{color:#11130f}
.fine{font-size:.95rem}
</style>
</head>
<body>
<main>
<p class="brand">Fleetly</p>
${main}
</main>
</body>
</html>`;
  return new Response(page, { status: status || 200, headers });
}

function contentSecurityPolicy(formOrigin) {
  let extra = "";
  try {
    if (formOrigin) {
      const url = new URL(formOrigin);
      if (!url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:")) {
        extra = " " + url.origin;
      }
    }
  } catch (e) { extra = ""; }
  return "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" + extra + "; base-uri 'none'; frame-ancestors 'none'";
}

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}
