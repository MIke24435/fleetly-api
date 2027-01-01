// FleetlyBots V1.0 web dashboard. License owners paste an FL- key, receive a
// signed HttpOnly session cookie, and read live LicenseSilo data. Keys never
// go into URLs, HTML, logs, or localStorage.

import { timedEqual } from "../licensing.js";
import { decodeMasterKey, deriveDashboardSessionKey, randomBytes, bytesToHex } from "./crypto.js";
import { effectiveTier } from "./plans.js";
import { DASHBOARD_CSS, DASHBOARD_JS, DASHBOARD_THEME_JS } from "./dashboard-assets.js";
import { FLEETLYBOTS_LOCKUP_SVG } from "./dashboard-lockup.js";
import { FLEETLYBOTS_LOCKUP_DARK_SVG } from "./dashboard-lockup-dark.js";

const SESSION_COOKIE = "__Host-fleetly_dash";
const CSRF_COOKIE = "__Host-fleetly_dash_csrf";
const SESSION_TTL_SEC = 12 * 60 * 60;
const CSRF_TTL_SEC = 60 * 60;
const APP_HOST = "app.fleetlybots.com";
const QUOTA_ROW_CAP = 50;
const BILLING_FAQ = "https://fleetlybots.com/#pricing";
const SUPPORT_FAQ = "https://fleetlybots.com";

const enc = new TextEncoder();

export function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

export function requestHost(request) {
  const url = new URL(request.url);
  const header = String(request.headers.get("host") || "").split(":")[0].trim().toLowerCase();
  return header || url.hostname.toLowerCase();
}

export function isAppHost(request) {
  return requestHost(request) === APP_HOST;
}

export function dashboardPath(pathname) {
  return String(pathname || "").replace(/\/+$/, "") || "/";
}

export function wantsHtml(request) {
  if (credentialPresent(request)) return false;
  const accept = String(request.headers.get("accept") || "").toLowerCase();
  return accept.includes("text/html");
}

function credentialPresent(request) {
  const header = request.headers.get("authorization") || "";
  if (/^Bearer\s+\S+/i.test(header)) return true;
  return !!(request.headers.get("x-fleetly-key") || "").trim();
}

export function isDashboardRequest(request) {
  const url = new URL(request.url);
  const path = dashboardPath(url.pathname);
  if (path === "/app" || path.startsWith("/app/")) {
    if (path === "/app/tasks" || path.startsWith("/app/t/")) {
      if (path.startsWith("/app/t/")) return false;
      return wantsHtml(request) || request.method !== "GET";
    }
    return true;
  }
  if (isAppHost(request) && (path === "/" || path === "/tasks")) return true;
  return false;
}

function securityHeaders(extra) {
  return Object.assign({
    "Cache-Control": "no-store",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  }, extra || {});
}

function htmlResponse(status, body, extraHeaders) {
  return new Response(body, {
    status: status || 200,
    headers: securityHeaders(Object.assign({
      "Content-Type": "text/html; charset=utf-8",
    }, extraHeaders || {})),
  });
}

function jsonResponse(status, data, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: securityHeaders(Object.assign({
      "Content-Type": "application/json; charset=utf-8",
    }, extraHeaders || {})),
  });
}

function cookieHeader(name, value, maxAge) {
  const parts = [
    name + "=" + value,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Max-Age=" + String(maxAge),
  ];
  return parts.join("; ");
}

function clearCookie(name) {
  return cookieHeader(name, "", 0);
}

function readCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  const parts = raw.split(";");
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith(name + "=")) return trimmed.slice(name.length + 1);
  }
  return "";
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64urlJson(value) {
  return b64url(enc.encode(JSON.stringify(value)));
}

function parseB64urlJson(text) {
  try {
    const padded = String(text || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
    const bin = atob(padded + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    return null;
  }
}

async function dashboardSessionKey(env) {
  if (!env || !env.DATA_KEY_MASTER) return null;
  try {
    const raw = decodeMasterKey(env.DATA_KEY_MASTER);
    if (!raw) return null;
    return deriveDashboardSessionKey(raw);
  } catch (e) {
    return null;
  }
}

async function hmacWithSessionKey(env, message) {
  const key = await dashboardSessionKey(env);
  if (!key) return "";
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(message)));
  return bytesToHex(new Uint8Array(sig));
}

async function signPayload(env, payload) {
  const body = b64urlJson(payload);
  const sig = await hmacWithSessionKey(env, body);
  if (!sig) return "";
  return body + "." + sig;
}

async function readSigned(env, token) {
  if (!token) return null;
  const parts = String(token).split(".");
  if (parts.length !== 2) return null;
  const expected = await hmacWithSessionKey(env, parts[0]);
  if (!expected || !timedEqual(expected, parts[1])) return null;
  const payload = parseB64urlJson(parts[0]);
  if (!payload || typeof payload !== "object") return null;
  if (!payload.exp || Number(payload.exp) * 1000 <= Date.now()) return null;
  return payload;
}

function newCsrf() {
  return bytesToHex(randomBytes(16));
}

function originAllowed(request) {
  const origin = request.headers.get("origin");
  const url = new URL(request.url);
  if (origin && origin !== "null") {
    try {
      const got = new URL(origin);
      return got.origin === url.origin;
    } catch (e) {
      return false;
    }
  }
  // Browsers send Origin: null on form POSTs when Referrer-Policy was
  // no-referrer. Accept that only for a same-origin navigation, and only
  // together with the CSRF check in csrfOk().
  const site = String(request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  return site === "same-origin";
}

async function csrfOk(request, env, session) {
  if (!originAllowed(request)) return false;
  const header = (request.headers.get("x-fleetly-csrf") || "").trim();
  let formToken = "";
  const type = request.headers.get("content-type") || "";
  if (!header && type.includes("application/x-www-form-urlencoded")) {
    const text = await request.clone().text();
    formToken = new URLSearchParams(text).get("csrf") || "";
  }
  const presented = header || formToken;
  if (!presented) return false;
  if (session && session.csrf) return timedEqual(presented, session.csrf);
  const cookie = readCookie(request, CSRF_COOKIE);
  return !!(cookie && timedEqual(presented, cookie));
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip")
    || (request.headers.get("x-forwarded-for") || "").split(",")[0].trim()
    || "unknown";
}

async function hitLimit(env, name, key) {
  const test = env && env.__testLimits;
  const limiter = (env && env[name]) || (test && test[name]);
  if (!limiter || typeof limiter.limit !== "function") return true;
  const result = await limiter.limit({ key });
  return !!(result && result.success);
}

async function allowDashboard(request, env, keyMaterial) {
  const ip = "ip:" + clientIp(request);
  if (!(await hitLimit(env, "RL_BEARER", ip))) return false;
  if (keyMaterial && !(await hitLimit(env, "RL_BEARER", "dash:" + keyMaterial))) return false;
  return true;
}

function signInPage(spec) {
  const error = spec.error
    ? `<p class="error" role="alert">${escapeHtml(spec.error)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>Sign in · FleetlyBots</title>
<link rel="stylesheet" href="/app/assets/dashboard.css">
<script src="/app/assets/theme.js"></script>
</head>
<body>
<main class="wrap">
  <section class="signin">
    <div class="signin-theme">
      <div class="theme-switch" role="group" aria-label="Appearance">
        <button type="button" data-theme-choice="light" aria-pressed="false">Light</button>
        <button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button>
      </div>
    </div>
    <img class="logo-light" src="/app/assets/lockup.svg" alt="FleetlyBots" width="280" height="74">
    <img class="logo-dark" src="/app/assets/lockup-dark.svg" alt="FleetlyBots" width="280" height="74">
    <h1>Sign in to FleetlyBots</h1>
    <p>Paste your FleetlyBots license key to open the dashboard.</p>
    ${error}
    <form method="post" action="/app/login" autocomplete="off">
      <input type="hidden" name="csrf" value="${escapeHtml(spec.csrf)}">
      <label for="license-key">License key</label>
      <input id="license-key" name="license_key" type="password" required maxlength="200" autocomplete="off" spellcheck="false" autocapitalize="characters">
      <p class="fine">The key looks like FL-XXXXX-XXXXX. It stays on this sign-in form and is never stored in the page.</p>
      <p><button class="btn green" type="submit">Sign in</button></p>
    </form>
    <p class="fine">No key yet? Get FleetlyBots at <a href="https://fleetlybots.com">fleetlybots.com</a>.</p>
  </section>
</main>
</body>
</html>`;
}

function dashboardPage(spec) {
  const tab = spec.tab === "tasks" ? "tasks" : "overview";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>Dashboard · FleetlyBots</title>
<link rel="stylesheet" href="/app/assets/dashboard.css">
<script src="/app/assets/theme.js"></script>
</head>
<body data-tab="${escapeHtml(tab)}" data-csrf="${escapeHtml(spec.csrf)}">
<main class="wrap">
  <header class="mast">
    <img class="logo-light" src="/app/assets/lockup.svg" alt="FleetlyBots" width="280" height="74">
    <img class="logo-dark" src="/app/assets/lockup-dark.svg" alt="FleetlyBots" width="280" height="74">
    <div class="mast-actions">
      <div class="theme-switch" role="group" aria-label="Appearance">
        <button type="button" data-theme-choice="light" aria-pressed="false">Light</button>
        <button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button>
      </div>
      <button class="btn secondary" type="button" id="refresh-btn">Refresh</button>
      <form id="signout-form" method="post" action="/app/logout">
        <input type="hidden" name="csrf" value="${escapeHtml(spec.csrf)}">
        <button class="btn" type="submit">Sign Out</button>
      </form>
    </div>
  </header>
  <nav class="tabs" aria-label="Dashboard">
    <button class="tab" type="button" data-tab-btn="overview" aria-selected="true">Overview</button>
    <button class="tab" type="button" data-tab-btn="fleet" aria-selected="false">Fleet</button>
    <button class="tab" type="button" data-tab-btn="tasks" aria-selected="false">Tasks</button>
    <button class="tab" type="button" data-tab-btn="setup" aria-selected="false">Setup</button>
    <button class="tab" type="button" data-tab-btn="settings" aria-selected="false">Settings</button>
  </nav>

  <section class="strip" data-panel="overview">
    <div class="stat"><span>Tasks moved off lead AI</span><strong id="stat-moved">0</strong><span>Estimated savings <b id="stat-savings">0</b></span></div>
    <div class="stat"><span>Active AIs</span><strong id="stat-ais">0</strong></div>
    <div class="stat"><span>Open tasks</span><strong id="stat-open">0</strong></div>
    <div class="stat"><span>Live data</span><strong>Live FleetlyBots server</strong><span>Refresh pulls the latest fleet and queue.</span></div>
  </section>

  <section class="panel" data-panel="fleet">
    <h2>Fleet &amp; Quotas</h2>
    <p><button class="btn green" type="button" id="update-quotas">Update Quotas</button></p>
    <p id="fleet-msg" hidden></p>
    <div id="fleet-body"></div>
    <details class="works">
      <summary>Works with</summary>
      <p class="muted">FleetlyBots currently works with 10 AIs and expands as new Fleetly-capable AIs become available.</p>
      <ul id="works-with"></ul>
    </details>
  </section>

  <section class="panel" data-panel="tasks">
    <h2>Live Task Queue</h2>
    <form id="queue-form" class="queue-form">
      <div>
        <label for="queue-ai">Target AI</label>
        <select id="queue-ai"></select>
      </div>
      <div>
        <label for="queue-prompt">New Task</label>
        <input id="queue-prompt" type="text" maxlength="8000" required>
      </div>
      <button class="btn green" type="submit">Queue task</button>
    </form>
    <p id="queue-msg" hidden></p>
    <div class="filters">
      <div>
        <label for="filter-status">Status</label>
        <select id="filter-status">
          <option value="">All statuses</option>
          <option value="inbox">Open</option>
          <option value="working">In progress</option>
          <option value="blocked">Blocked</option>
          <option value="needs_approval">Needs approval</option>
          <option value="done">Completed</option>
        </select>
      </div>
      <div>
        <label for="filter-ai">AI</label>
        <select id="filter-ai"></select>
      </div>
    </div>
    <div id="task-body"></div>
  </section>

  <section class="panel" data-panel="setup">
    <h2>Polling &amp; Setup Helper</h2>
    <div id="poll-body"></div>
  </section>

  <section class="panel" data-panel="settings">
    <h2>Account &amp; Transparency</h2>
    <form id="settings-form" class="settings-grid">
      <div>
        <label for="hygiene">Prompt hygiene</label>
        <select id="hygiene">
          <option value="on">On</option>
          <option value="warn">Warn Only</option>
          <option value="off">Off</option>
        </select>
      </div>
      <label><input id="pooled" type="checkbox"> Opt out of pooled usage stats</label>
      <button class="btn green" type="submit">Save settings</button>
    </form>
    <p id="settings-msg" hidden></p>
    <p>Billing and cancellation stay on the FleetlyBots support pages. This dashboard does not change Stripe or billing records.</p>
    <p><a href="${BILLING_FAQ}">Billing &amp; Cancellation</a> · <a href="${SUPPORT_FAQ}">FleetlyBots FAQ</a></p>
  </section>

  <div class="modal" id="quota-modal">
    <div class="modal-card">
      <h2>Update Quotas &amp; Reset</h2>
      <p class="muted">Blank fields keep the current value. Saving Quota % alone keeps the existing Reset note.</p>
      <p id="quota-error" class="error" hidden></p>
      <div id="quota-editor"></div>
      <p>
        <button class="btn green" type="button" id="quota-save">Save</button>
        <button class="btn secondary" type="button" id="quota-cancel">Cancel</button>
      </p>
    </div>
  </div>

  <div class="modal" id="replace-modal">
    <div class="modal-card">
      <h2>Replace check link</h2>
      <p>The old FleetlyBots check link stops working. Every AI using it must get the new one.</p>
      <p id="replace-error" class="error" hidden></p>
      <p>
        <button class="btn green" type="button" id="replace-confirm">Replace</button>
        <button class="btn secondary" type="button" id="replace-cancel">Cancel</button>
      </p>
    </div>
  </div>

  <footer class="site">FleetlyBots V1.0 dashboard</footer>
</main>
<script src="/app/assets/dashboard.js"></script>
</body>
</html>`;
}

async function sessionFromRequest(request, env, shared) {
  const token = readCookie(request, SESSION_COOKIE);
  const payload = await readSigned(env, token);
  if (!payload || !payload.lid || !payload.csrf) return null;
  const license = await shared.getLicense(payload.lid);
  if (!license || license.status !== "active" || license.shred_state === "done") return null;
  return {
    license_id: license.id,
    plan_tier: effectiveTier(license),
    channel: license.channel,
    internal: !!license.internal,
    wrapped_data_key: license.wrapped_data_key || null,
    dek_version: license.dek_version || 1,
    csrf: payload.csrf,
    email: license.email || "",
  };
}

async function siloCall(env, auth, body) {
  if (!env || !env.LICENSE_SILO) return { status: 503, body: { ok: false, error: "v1_not_configured" } };
  const payload = Object.assign({}, body, {
    license_id: auth.license_id,
    plan_tier: auth.plan_tier,
    channel: auth.channel,
    internal: !!auth.internal,
    wrapped_data_key: auth.wrapped_data_key || null,
    key_cleared: !auth.wrapped_data_key,
    dek_version: auth.dek_version || 1,
    connection_id: null,
    owner_email: auth.email || "",
  });
  const id = env.LICENSE_SILO.idFromName(auth.license_id);
  const stub = env.LICENSE_SILO.get(id);
  const response = await stub.fetch(new Request("https://silo.internal/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }));
  let parsed = {};
  try { parsed = await response.json(); } catch (e) { parsed = { ok: false, error: "bad_silo" }; }
  return { status: response.status, body: parsed };
}

async function readLoginKey(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    try {
      const body = await request.json();
      return String(body.license_key || body.key || "").trim();
    } catch (e) {
      return "";
    }
  }
  const text = await request.text();
  return String(new URLSearchParams(text).get("license_key") || "").trim();
}

export function previewDashboardAsset(request) {
  const method = String(request && request.method || "").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return null;
  const url = new URL(request.url);
  const path = dashboardPath(url.pathname);
  if (path === "/app/assets/dashboard.css") {
    return new Response(DASHBOARD_CSS, {
      headers: securityHeaders({ "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (path === "/app/assets/dashboard.js") {
    return new Response(DASHBOARD_JS, {
      headers: securityHeaders({ "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (path === "/app/assets/theme.js") {
    return new Response(DASHBOARD_THEME_JS, {
      headers: securityHeaders({ "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (path === "/app/assets/lockup-dark.svg") {
    return new Response(FLEETLYBOTS_LOCKUP_DARK_SVG, {
      headers: securityHeaders({ "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (path === "/app/assets/lockup.svg") {
    return new Response(FLEETLYBOTS_LOCKUP_SVG, {
      headers: securityHeaders({ "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  return null;
}

export async function handleDashboardRequest(request, env, deps) {
  if (!isDashboardRequest(request)) return null;
  const url = new URL(request.url);
  const path = dashboardPath(url.pathname);
  const shared = deps && typeof deps.ensureShared === "function" ? await deps.ensureShared(env || {}) : null;

  if (request.method === "GET" && path === "/app/assets/dashboard.css") {
    return new Response(DASHBOARD_CSS, {
      headers: securityHeaders({ "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (request.method === "GET" && path === "/app/assets/dashboard.js") {
    return new Response(DASHBOARD_JS, {
      headers: securityHeaders({ "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (request.method === "GET" && path === "/app/assets/theme.js") {
    return new Response(DASHBOARD_THEME_JS, {
      headers: securityHeaders({ "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (request.method === "GET" && path === "/app/assets/lockup-dark.svg") {
    return new Response(FLEETLYBOTS_LOCKUP_DARK_SVG, {
      headers: securityHeaders({ "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }
  if (request.method === "GET" && path === "/app/assets/lockup.svg") {
    return new Response(FLEETLYBOTS_LOCKUP_SVG, {
      headers: securityHeaders({ "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" }),
    });
  }

  if (!shared) {
    if (wantsHtml(request) || request.method === "GET") {
      return htmlResponse(503, signInPage({ csrf: "unavailable", error: "FleetlyBots is unavailable. Try again in a minute." }));
    }
    return jsonResponse(503, { ok: false, error: "v1_not_configured" });
  }

  if (!(await allowDashboard(request, env))) {
    if (wantsHtml(request) && request.method === "GET") {
      return htmlResponse(429, signInPage({ csrf: newCsrf(), error: "Too many attempts. Wait a minute and try again." }));
    }
    return jsonResponse(429, { ok: false, error: "rate_limited" });
  }

  const session = await sessionFromRequest(request, env, shared);

  if (request.method === "POST" && path === "/app/login") {
    const csrfCookie = readCookie(request, CSRF_COOKIE);
    if (!(await csrfOk(request, env, csrfCookie ? { csrf: csrfCookie } : null))) {
      const csrf = newCsrf();
      return htmlResponse(403, signInPage({ csrf, error: "This sign-in form expired. Try again." }), {
        "Set-Cookie": cookieHeader(CSRF_COOKIE, csrf, CSRF_TTL_SEC),
      });
    }
    const key = await readLoginKey(request);
    const keyHash = key ? (await hmacWithSessionKey(env, key) || "missing") : "missing";
    if (!(await allowDashboard(request, env, keyHash))) {
      return htmlResponse(429, signInPage({ csrf: csrfCookie || newCsrf(), error: "Too many attempts. Wait a minute and try again." }));
    }
    let auth = null;
    try {
      auth = key && deps && typeof deps.resolveCredential === "function"
        ? await deps.resolveCredential(shared, key, deps.loadLicense, env)
        : null;
    } catch (err) {
      return htmlResponse(503, signInPage({ csrf: csrfCookie || newCsrf(), error: "FleetlyBots can't check that key right now." }));
    }
    if (!auth || auth.connection_id || (auth.kind && auth.kind !== "license_key")) {
      const csrf = newCsrf();
      return htmlResponse(401, signInPage({ csrf, error: "That license key did not work. Check the key and try again." }), {
        "Set-Cookie": cookieHeader(CSRF_COOKIE, csrf, CSRF_TTL_SEC),
      });
    }
    const csrf = newCsrf();
    const token = await signPayload(env, {
      lid: auth.license_id,
      csrf,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
    });
    if (!token) {
      return htmlResponse(503, signInPage({ csrf, error: "FleetlyBots can't start a session right now." }));
    }
    const headers = new Headers(securityHeaders({
      Location: pathBase(request),
    }));
    headers.append("Set-Cookie", cookieHeader(SESSION_COOKIE, token, SESSION_TTL_SEC));
    headers.append("Set-Cookie", clearCookie(CSRF_COOKIE));
    return new Response(null, { status: 303, headers });
  }

  if (request.method === "POST" && path === "/app/logout") {
    if (!session || !(await csrfOk(request, env, session))) {
      return jsonResponse(403, { ok: false, error: "csrf" });
    }
    const headers = new Headers(securityHeaders({ Location: pathBase(request) }));
    headers.append("Set-Cookie", clearCookie(SESSION_COOKIE));
    headers.append("Set-Cookie", clearCookie(CSRF_COOKIE));
    return new Response(null, { status: 303, headers });
  }

  const api = path.startsWith("/app/api/");
  if (api) {
    if (!session) return jsonResponse(401, { ok: false, error: "unauthorized" });
    if (request.method !== "GET" && !(await csrfOk(request, env, session))) {
      return jsonResponse(403, { ok: false, error: "csrf" });
    }
    if (request.method === "GET" && path === "/app/api/state") {
      const result = await siloCall(env, session, { op: "dashboard" });
      return jsonResponse(result.body && result.body.ok ? 200 : (result.status || 400), result.body);
    }
    if (request.method === "POST" && path === "/app/api/quotas") {
      let body = {};
      try { body = await request.json(); } catch (e) { body = {}; }
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (rows.length > QUOTA_ROW_CAP) {
        return jsonResponse(400, { ok: false, error: "too_many_rows", message: "Update at most 50 quota rows at a time." });
      }
      const result = await siloCall(env, session, { op: "dashboard-quotas", rows });
      const status = result.body && result.body.ok ? 200 : 400;
      return jsonResponse(status, result.body);
    }
    if (request.method === "POST" && path === "/app/api/settings") {
      let body = {};
      try { body = await request.json(); } catch (e) { body = {}; }
      const result = await siloCall(env, session, { op: "dashboard-settings", settings: body });
      const status = result.body && result.body.ok ? 200 : 400;
      return jsonResponse(status, result.body);
    }
    if (request.method === "POST" && path === "/app/api/tasks") {
      let body = {};
      try { body = await request.json(); } catch (e) { body = {}; }
      const result = await siloCall(env, session, { op: "dashboard-queue", args: body });
      const status = result.body && result.body.ok ? 200 : (result.status && result.status >= 400 ? result.status : 400);
      return jsonResponse(status, result.body);
    }
    if (path === "/app/api/ping-url" && (request.method === "GET" || request.method === "POST")) {
      return dashboardPingUrl(request, env, session);
    }
    return jsonResponse(404, { ok: false, error: "not_found" });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse(405, { ok: false, error: "method" });
  }

  if (!session) {
    const csrf = newCsrf();
    return htmlResponse(200, signInPage({ csrf }), {
      "Set-Cookie": cookieHeader(CSRF_COOKIE, csrf, CSRF_TTL_SEC),
    });
  }

  const tab = (path === "/app/tasks" || path === "/tasks") ? "tasks" : "overview";
  return htmlResponse(200, dashboardPage({ csrf: session.csrf, tab }));
}

async function dashboardPingUrl(request, env, session) {
  const url = new URL(request.url);
  let body = {};
  if (request.method === "POST") {
    try { body = await request.json(); } catch (e) { body = {}; }
  }
  const args = {
    vendor: (body && (body.vendor || body.ai || body.name)) || url.searchParams.get("vendor") || url.searchParams.get("ai") || "",
    connection_id: (body && body.connection_id) || url.searchParams.get("connection_id") || "",
    rotate: request.method === "POST" && body && body.rotate === true,
    fetch: request.method === "GET",
    status_only: request.method === "GET",
  };
  if (request.method === "POST" && body && body.mint === true) {
    args.rotate = false;
  }
  const result = await siloCall(env, session, {
    op: "tool",
    tool: "fleet",
    action: "ping_url",
    args,
  });
  const payload = result.body || {};
  const data = payload.data || {};
  if (!payload.ok) {
    const code = payload.error || "failed";
    const status = code === "owner_only" || code === "unauthorized" || code === "forbidden" ? 403 : (code === "not_found" ? 404 : 400);
    return jsonResponse(status, { ok: false, error: code, message: payload.text || "FleetlyBots could not update that check link." });
  }
  const response = {
    ok: true,
    connection_id: data.connection_id || null,
    vendor: data.vendor || null,
    exists: !!data.exists || !!data.created || !!data.rotated || !!data.ping_url,
    recoverable: !!data.recoverable || !!data.ping_url,
  };
  if (data.ping_url) response.ping_url = data.ping_url;
  if (data.created) response.created = true;
  if (data.rotated) response.rotated = true;
  if (data.missing) {
    response.exists = false;
    response.missing = true;
    response.recoverable = false;
  }
  if (data.exists && !data.ping_url) {
    response.recoverable = false;
    response.rotate_required = true;
    response.message = "This older FleetlyBots check link cannot be shown again. Replace it to issue a new one.";
  }
  return jsonResponse(200, response);
}

function pathBase(request) {
  return isAppHost(request) ? "/" : "/app/";
}
