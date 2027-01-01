// Fail closed unless this Worker is the production environment.
// Preview version URLs can carry production bindings; FLEETLY_ENV is the
// only signal the runtime uses to tell those copies apart.

export function isProductionEnv(env) {
  return !!(env && env.FLEETLY_ENV === "production");
}

export function previewDisabledBody() {
  return { ok: false, error: "preview_disabled" };
}

export function previewEmailSink(env) {
  if (!env || env.FLEETLY_EMAIL_SINK == null) return "";
  return String(env.FLEETLY_EMAIL_SINK).trim();
}

export function logPreviewEmailSuppressed() {
  console.log("preview: email suppressed");
}

function rewriteResendInit(init, sink) {
  const next = Object.assign({}, init || {});
  let payload = {};
  try {
    payload = init && init.body ? JSON.parse(String(init.body)) : {};
  } catch (e) {
    payload = {};
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};
  payload.to = [sink];
  delete payload.cc;
  delete payload.bcc;
  next.body = JSON.stringify(payload);
  return next;
}

export async function guardedResendFetch(env, doFetch, url, init) {
  if (isProductionEnv(env)) return doFetch(url, init);
  const sink = previewEmailSink(env);
  if (!sink) {
    logPreviewEmailSuppressed();
    return new Response("{}", { status: 503 });
  }
  return doFetch(url, rewriteResendInit(init, sink));
}

function requestMethod(init) {
  return String(init && init.method || "GET").toUpperCase();
}

function isNotionWrite(url, init) {
  if (String(url).indexOf("api.notion.com") === -1) return false;
  const method = requestMethod(init);
  if (method === "GET" || method === "HEAD") return false;
  if (method === "POST" && String(url).indexOf("/query") !== -1) return false;
  return true;
}

export async function guardedOutboundFetch(env, doFetch, url, init) {
  if (isProductionEnv(env)) return doFetch(url, init);
  const href = String(url);
  if (href.indexOf("api.resend.com") !== -1) {
    return guardedResendFetch(env, doFetch, url, init);
  }
  if (href.indexOf("api.stripe.com") !== -1) {
    console.log("preview: stripe suppressed");
    return new Response("{}", { status: 503 });
  }
  if (isNotionWrite(href, init)) {
    console.log("preview: notion write suppressed");
    return new Response("{}", { status: 503 });
  }
  return doFetch(url, init);
}

export function outboundAwareFetch(env, doFetch) {
  return (url, init) => guardedOutboundFetch(env, doFetch, url, init);
}

export function resendAwareFetch(env, doFetch) {
  return outboundAwareFetch(env, doFetch);
}

const PREVIEW_GET_PATHS = new Set([
  "/",
  "/api/health",
  "/api/v1/health",
  "/mcp",
  "/api/v1/mcp",
  "/setup-map.png",
  "/assets/email/fleetlybots-lockup.png",
  "/api/kb/search",
  "/app/assets/dashboard.css",
  "/app/assets/dashboard.js",
  "/app/assets/theme.js",
  "/app/assets/lockup.svg",
  "/app/assets/lockup-dark.svg",
]);

function previewPath(request) {
  try {
    const url = new URL(request.url);
    return url.pathname.replace(/\/+$/, "") || "/";
  } catch (e) {
    return "";
  }
}

function isOauthDiscoveryPath(path) {
  return path === "/.well-known/oauth-protected-resource"
    || path === "/.well-known/oauth-protected-resource/mcp"
    || path === "/mcp/.well-known/oauth-protected-resource"
    || path === "/.well-known/oauth-authorization-server"
    || path === "/.well-known/openid-configuration"
    || path === "/.well-known/oauth-authorization-server/mcp"
    || path === "/.well-known/openid-configuration/mcp"
    || path === "/mcp/.well-known/oauth-authorization-server"
    || path === "/mcp/.well-known/openid-configuration";
}

export function previewWorkerAllowed(request) {
  const method = String(request && request.method || "GET").toUpperCase();
  if (method === "OPTIONS") return true;
  if (method !== "GET" && method !== "HEAD") return false;
  const path = previewPath(request);
  if (!path || path.startsWith("/api/admin") || path.startsWith("/api/v1/admin")) return false;
  if (PREVIEW_GET_PATHS.has(path)) return true;
  if (isOauthDiscoveryPath(path)) return true;
  return /^\/api\/skills\/[a-z0-9-]+$/.test(path);
}

const PREVIEW_SILO_READ_OPS = new Set([
  "ping-count",
  "task-counts",
  "task-page",
  "page",
  "dashboard",
  "export-tasks",
  "export-license",
]);

export function previewSiloAllowed(body) {
  const op = body && body.op ? String(body.op) : "";
  return PREVIEW_SILO_READ_OPS.has(op);
}

export async function guardedWebhookPost(env, fetchImpl, url, init) {
  if (!env || isProductionEnv(env)) return fetchImpl(url, init);
  console.log("preview: webhook suppressed");
  return new Response("{}", { status: 503 });
}
