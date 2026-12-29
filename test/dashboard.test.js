import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv, sqlOf } from "../v1/harness.js";
import { escapeHtml } from "../v1/dashboard.js";

const ORIGIN = "https://mcp.fleetlybots.com";
const APP = "https://app.fleetlybots.com";
const KEY = "FL-DASH1-AAAAA";
const BAD = "FL-DASH1-BADDD";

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

async function register(env, key = KEY, record) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord(record)));
  const res = await worker.fetch(new Request(ORIGIN + "/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key }),
  }), env);
  assert.equal(res.status, 200);
  return res.json();
}

async function mcp(env, key, name, args) {
  const res = await worker.fetch(new Request(ORIGIN + "/mcp", {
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

function cookiesFrom(response) {
  if (typeof response.headers.getSetCookie === "function") return response.headers.getSetCookie();
  const raw = response.headers.get("set-cookie");
  return raw ? [raw] : [];
}

function cookieValue(response, name) {
  for (const row of cookiesFrom(response)) {
    const match = String(row).match(new RegExp("^" + name + "=([^;]*)"));
    if (match) return match[1];
  }
  return "";
}

function cookieHeader(jar) {
  return Object.entries(jar).filter(([, value]) => value).map(([name, value]) => name + "=" + value).join("; ");
}

function csrfFrom(html) {
  const match = String(html).match(/name="csrf" value="([^"]+)"/);
  return match ? match[1] : "";
}

async function openSignIn(env, origin = ORIGIN, path = "/app/") {
  const res = await worker.fetch(new Request(origin + path, {
    headers: { accept: "text/html" },
  }), env);
  const html = await res.text();
  return {
    res,
    html,
    csrf: csrfFrom(html) || cookieValue(res, "__Host-fleetly_dash_csrf"),
    csrfCookie: cookieValue(res, "__Host-fleetly_dash_csrf"),
  };
}

async function signIn(env, key = KEY, origin = ORIGIN) {
  const page = await openSignIn(env, origin);
  const res = await worker.fetch(new Request(origin + "/app/login", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin,
      cookie: "__Host-fleetly_dash_csrf=" + page.csrfCookie,
      accept: "text/html",
    },
    body: new URLSearchParams({ csrf: page.csrf, license_key: key }).toString(),
  }), env);
  return {
    res,
    session: cookieValue(res, "__Host-fleetly_dash"),
    csrfCookie: page.csrfCookie,
  };
}

async function authed(env, session, path, options = {}) {
  const origin = options.origin || ORIGIN;
  const headers = Object.assign({
    cookie: "__Host-fleetly_dash=" + session,
    accept: options.accept || "application/json",
  }, options.headers || {});
  return worker.fetch(new Request(origin + path, {
    method: options.method || "GET",
    headers,
    body: options.body,
  }), env);
}

describe("FleetlyBots dashboard", { concurrency: false }, () => {
  it("shows the branded sign-in card when the browser is signed out", async () => {
    const { env } = await makeEnv();
    const page = await openSignIn(env);
    assert.equal(page.res.status, 200);
    assert.match(page.res.headers.get("content-type"), /text\/html/);
    assert.match(page.html, /FleetlyBots/);
    assert.match(page.html, /Sign in to FleetlyBots/);
    assert.match(page.html, /\/app\/assets\/lockup\.svg/);
    assert.equal(page.html.includes(KEY), false);
    assert.equal(page.res.headers.get("cache-control"), "no-store");
    assert.equal(page.res.headers.get("referrer-policy"), "same-origin");
    assert.match(page.html, /<meta name="referrer" content="same-origin">/);
    assert.equal(page.res.headers.get("x-frame-options"), "DENY");
    assert.match(page.res.headers.get("content-security-policy"), /script-src 'self'/);
    assert.equal(page.res.headers.get("content-security-policy").includes("unsafe-inline"), false);
    const slash = await worker.fetch(new Request(ORIGIN + "/app", { headers: { accept: "text/html" } }), env);
    assert.equal(slash.status, 200);
    assert.match(await slash.text(), /Sign in to FleetlyBots/);
  });

  it("signs in with an FL- key, sets a secure cookie, and rejects a bad key", async () => {
    const { env } = await makeEnv();
    await register(env);
    const bad = await signIn(env, BAD);
    assert.equal(bad.res.status, 401);
    const badHtml = await bad.res.text();
    assert.match(badHtml, /did not work/);
    assert.equal(badHtml.includes(BAD), false);
    assert.equal(cookieValue(bad.res, "__Host-fleetly_dash"), "");

    const ok = await signIn(env, KEY);
    assert.equal(ok.res.status, 303);
    const setCookie = cookiesFrom(ok.res).join("\n");
    assert.match(setCookie, /__Host-fleetly_dash=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.equal(setCookie.includes(KEY), false);

    const dash = await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + ok.session },
    }), env);
    const html = await dash.text();
    assert.equal(dash.status, 200);
    assert.match(html, /Dashboard · FleetlyBots/);
    assert.match(html, /Sign Out/);
    assert.equal(html.includes(KEY), false);
    assert.equal(html.includes("localStorage"), false);
  });

  it("keeps JSON 401 for /app/tasks API clients and opens the Tasks tab in a browser", async () => {
    const { env } = await makeEnv();
    await register(env);
    const api = await worker.fetch(new Request(ORIGIN + "/app/tasks"), env);
    assert.equal(api.status, 401);
    assert.equal((await api.json()).error, "unauthorized");

    const jsonAccept = await worker.fetch(new Request(ORIGIN + "/app/tasks", {
      headers: { accept: "application/json" },
    }), env);
    assert.equal(jsonAccept.status, 401);

    const browser = await worker.fetch(new Request(ORIGIN + "/app/tasks", {
      headers: { accept: "text/html" },
    }), env);
    assert.equal(browser.status, 200);
    assert.match(await browser.text(), /Sign in to FleetlyBots/);

    const signed = await signIn(env);
    const tasks = await worker.fetch(new Request(ORIGIN + "/app/tasks", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session },
    }), env);
    const html = await tasks.text();
    assert.match(html, /data-tab="tasks"/);
    assert.match(html, /Live Task Queue/);
  });

  it("serves the same dashboard on app.fleetlybots.com", async () => {
    const { env } = await makeEnv();
    const root = await worker.fetch(new Request(APP + "/", {
      headers: { accept: "text/html", host: "app.fleetlybots.com" },
    }), env);
    assert.equal(root.status, 200);
    assert.match(await root.text(), /Sign in to FleetlyBots/);
    const nested = await worker.fetch(new Request(APP + "/app/", {
      headers: { accept: "text/html", host: "app.fleetlybots.com" },
    }), env);
    assert.equal(nested.status, 200);
    const mcpRoot = await worker.fetch(new Request(ORIGIN + "/"), env);
    assert.equal((await mcpRoot.json()).service, "fleetly-api");
  });

  it("protects writes with CSRF, signs out, and rate-limits login", async () => {
    const { env } = await makeEnv();
    await register(env);
    const signed = await signIn(env);
    const state = await authed(env, signed.session, "/app/api/state");
    assert.equal(state.status, 200);
    const payload = await state.json();
    const csrf = (await (await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session },
    }), env)).text()).match(/data-csrf="([^"]+)"/)[1];

    const noCsrf = await authed(env, signed.session, "/app/api/settings", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ prompt_hygiene: "off" }),
    });
    assert.equal(noCsrf.status, 403);

    const cross = await authed(env, signed.session, "/app/api/settings", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ prompt_hygiene: "off" }),
    });
    assert.equal(cross.status, 403);

    const saved = await authed(env, signed.session, "/app/api/settings", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ prompt_hygiene: "warn", pooled_stats_opt_out: true }),
    });
    assert.equal(saved.status, 200);
    const settings = await saved.json();
    assert.equal(settings.data.prompt_hygiene, "warn");
    assert.equal(settings.data.pooled_stats_opt_out, true);

    const logout = await worker.fetch(new Request(ORIGIN + "/app/logout", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: "__Host-fleetly_dash=" + signed.session,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf }).toString(),
    }), env);
    assert.equal(logout.status, 303);
    const cleared = cookiesFrom(logout).join("\n");
    assert.match(cleared, /__Host-fleetly_dash=/);
    assert.match(cleared, /Max-Age=0/);
    const after = await worker.fetch(new Request(ORIGIN + "/app/api/state", {
      headers: { accept: "application/json" },
    }), env);
    assert.equal(after.status, 401);
    const signedOutPage = await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html" },
    }), env);
    assert.match(await signedOutPage.text(), /Sign in to FleetlyBots/);

    env.RL_BEARER = { async limit() { return { success: false }; } };
    const limited = await openSignIn(env);
    assert.equal(limited.res.status, 429);
    assert.equal(payload.ok, true);
  });

  it("updates quotas in one place and carries resets_at forward", async () => {
    const { env, silos } = await makeEnv();
    const created = await register(env);
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    await mcp(env, KEY, "usage", { action: "log", vendor: "Claude", pct_used: 40, resets_at: "Fri Dec 25 · +1.3B tokens" });
    const carried = await mcp(env, KEY, "usage", { action: "log", vendor: "Claude", pct_used: 55 });
    assert.equal(carried.isError, false, carried.text);
    const sql = sqlOf(silos, created.license_id);
    const latest = sql.all("SELECT pct_used, resets_at FROM usage_snapshots ORDER BY as_of DESC LIMIT 1")[0];
    assert.equal(Number(latest.pct_used), 55);
    assert.equal(latest.resets_at, "Fri Dec 25 · +1.3B tokens");

    const signed = await signIn(env);
    const html = await (await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session },
    }), env)).text();
    const csrf = html.match(/data-csrf="([^"]+)"/)[1];
    const before = await (await authed(env, signed.session, "/app/api/state")).json();
    const claude = before.data.connections.find(row => row.vendor === "Claude");
    assert.equal(claude.resets_at, "Fri Dec 25 · +1.3B tokens");
    assert.equal(claude.quota_label, "55%");

    const saved = await authed(env, signed.session, "/app/api/quotas", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ rows: [{ connection_id: claude.id, pct_used: 61 }] }),
    });
    assert.equal(saved.status, 200);
    const after = await (await authed(env, signed.session, "/app/api/state")).json();
    const updated = after.data.connections.find(row => row.vendor === "Claude");
    assert.equal(updated.pct_used, 61);
    assert.equal(updated.resets_at, "Fri Dec 25 · +1.3B tokens");

    const hosted = after.data.connections.filter(row => row.vendor === "CloudDeepSeek" || row.vendor === "CloudGLM");
    assert.equal(hosted.length, 2);
    assert.equal(hosted.every(row => row.ultra_locked || (row.quota_label === "Unlimited" && row.reset_label === "No reset")), true);
    assert.equal(after.data.works_with.length, 10);
  });

  it("persists settings and escapes task titles, results, and reset notes", async () => {
    const { env } = await makeEnv();
    await register(env);
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const xss = '<script>alert(1)</script>';
    const queued = await mcp(env, KEY, "tasks", { action: "queue", request: xss, assigned_ai: "Claude" });
    assert.equal(queued.isError, false, queued.text);
    await mcp(env, KEY, "usage", {
      action: "log",
      vendor: "Claude",
      pct_used: 12,
      resets_at: '"><img src=x onerror=alert(1)>',
    });

    const signed = await signIn(env);
    const html = await (await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session },
    }), env)).text();
    assert.equal(html.includes(xss), false);
    const csrf = html.match(/data-csrf="([^"]+)"/)[1];
    const state = await (await authed(env, signed.session, "/app/api/state")).json();
    assert.equal(state.data.settings.prompt_hygiene, "on");
    assert.equal(state.data.tasks[0].request, xss);
    assert.equal(state.data.connections.find(row => row.vendor === "Claude").resets_at.includes("<img"), true);
    assert.equal(escapeHtml(xss).includes("<script>"), false);
    assert.equal(escapeHtml('"><img src=x onerror=alert(1)>').includes("<img"), false);

    const js = await worker.fetch(new Request(ORIGIN + "/app/assets/dashboard.js"), env);
    const source = await js.text();
    assert.match(source, /escapeHtml/);
    assert.match(source, /textContent|escapeHtml/);

    const queue = await authed(env, signed.session, "/app/api/tasks", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ prompt: "Draft the memo", assigned_ai: "Claude" }),
    });
    assert.equal(queue.status, 200);

    const settings = await authed(env, signed.session, "/app/api/settings", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ prompt_hygiene: "off", pooled_stats_opt_out: true }),
    });
    assert.equal(settings.status, 200);
    const again = await (await authed(env, signed.session, "/app/api/state")).json();
    assert.equal(again.data.settings.prompt_hygiene, "off");
    assert.equal(again.data.settings.pooled_stats_opt_out, true);
    assert.equal(again.data.settings.prompt_hygiene === "on", false);
  });

  it("rejects an http Origin against the https dashboard host", async () => {
    const { env } = await makeEnv();
    await register(env);
    const signed = await signIn(env, KEY, APP);
    const html = await (await worker.fetch(new Request(APP + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session, host: "app.fleetlybots.com" },
    }), env)).text();
    const csrf = html.match(/data-csrf="([^"]+)"/)[1];
    const rejected = await worker.fetch(new Request(APP + "/app/api/settings", {
      method: "POST",
      headers: {
        origin: "http://app.fleetlybots.com",
        host: "app.fleetlybots.com",
        cookie: "__Host-fleetly_dash=" + signed.session,
        "content-type": "application/json",
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ prompt_hygiene: "off" }),
    }), env);
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json()).error, "csrf");
  });

  it("applies effectiveTier so an expired trial cannot read tasks older than 30 days", async () => {
    const { env, shared, silos } = await makeEnv();
    const created = await register(env);
    const liveEnds = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    const trialRecord = licenseRecord({
      plan: "premium",
      plan_tier: "premium",
      plan_status: "trialing",
      trial_started_at: new Date().toISOString(),
      trial_ends_at: liveEnds,
    });
    await env.LICENSES.put("license:" + KEY, JSON.stringify(trialRecord));
    await shared.db.run(
      `UPDATE licenses SET plan_tier = 'premium', plan_status = 'trialing', trial_started_at = ?, trial_ends_at = ? WHERE id = ?`,
      [trialRecord.trial_started_at, liveEnds, created.license_id],
    );

    const signed = await signIn(env);
    await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Claude" });
    const queued = await mcp(env, KEY, "tasks", { action: "queue", request: "Old trial task", assigned_ai: "Claude" });
    assert.equal(queued.isError, false, queued.text);
    const sql = sqlOf(silos, created.license_id);
    sql.run(`UPDATE tasks SET created_at = ?`, [new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()]);

    const live = await (await authed(env, signed.session, "/app/api/state")).json();
    assert.equal(live.data.plan_tier, "premium");
    assert.equal(live.data.tasks.some(task => task.request === "Old trial task"), true);

    await shared.db.run(
      `UPDATE licenses SET plan_tier = 'premium', plan_status = 'trialing', trial_ends_at = ? WHERE id = ?`,
      [new Date(Date.now() - 1000).toISOString(), created.license_id],
    );
    const expired = await (await authed(env, signed.session, "/app/api/state")).json();
    assert.equal(expired.ok, true);
    assert.equal(expired.data.plan_tier, "free");
    assert.equal(expired.data.tasks.some(task => task.request === "Old trial task"), false);
  });

  it("rejects a quota update with more than 50 rows", async () => {
    const { env } = await makeEnv();
    await register(env);
    const signed = await signIn(env);
    const html = await (await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session },
    }), env)).text();
    const csrf = html.match(/data-csrf="([^"]+)"/)[1];
    const rows = Array.from({ length: 51 }, (_, i) => ({ connection_id: "row-" + i, pct_used: 10 }));
    const rejected = await authed(env, signed.session, "/app/api/quotas", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ rows }),
    });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, "too_many_rows");
  });

  it("accepts Origin null only for same-origin form posts with CSRF", async () => {
    const { env } = await makeEnv();
    await register(env);
    const page = await openSignIn(env);
    assert.equal(page.res.headers.get("referrer-policy"), "same-origin");
    assert.match(page.html, /<meta name="referrer" content="same-origin">/);

    const missingSite = await worker.fetch(new Request(ORIGIN + "/app/login", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
        cookie: "__Host-fleetly_dash_csrf=" + page.csrfCookie,
        accept: "text/html",
      },
      body: new URLSearchParams({ csrf: page.csrf, license_key: KEY }).toString(),
    }), env);
    assert.equal(missingSite.status, 403);

    const cross = await worker.fetch(new Request(ORIGIN + "/app/login", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
        "sec-fetch-site": "cross-site",
        cookie: "__Host-fleetly_dash_csrf=" + page.csrfCookie,
        accept: "text/html",
      },
      body: new URLSearchParams({ csrf: page.csrf, license_key: KEY }).toString(),
    }), env);
    assert.equal(cross.status, 403);

    const allowed = await worker.fetch(new Request(ORIGIN + "/app/login", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
        "sec-fetch-site": "same-origin",
        cookie: "__Host-fleetly_dash_csrf=" + page.csrfCookie,
        accept: "text/html",
      },
      body: new URLSearchParams({ csrf: page.csrf, license_key: KEY }).toString(),
    }), env);
    assert.equal(allowed.status, 303);
    const session = cookieValue(allowed, "__Host-fleetly_dash");
    assert.ok(session);

    const dash = await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + session },
    }), env);
    const html = await dash.text();
    assert.equal(dash.headers.get("referrer-policy"), "same-origin");
    assert.match(html, /<meta name="referrer" content="same-origin">/);
    assert.match(html, /Live FleetlyBots server/);
    assert.equal(html.includes("LicenseSilo"), false);
    const csrf = html.match(/data-csrf="([^"]+)"/)[1];

    const logoutDenied = await worker.fetch(new Request(ORIGIN + "/app/logout", {
      method: "POST",
      headers: {
        origin: "null",
        cookie: "__Host-fleetly_dash=" + session,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf }).toString(),
    }), env);
    assert.equal(logoutDenied.status, 403);

    const logout = await worker.fetch(new Request(ORIGIN + "/app/logout", {
      method: "POST",
      headers: {
        origin: "null",
        "sec-fetch-site": "same-origin",
        cookie: "__Host-fleetly_dash=" + session,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf }).toString(),
    }), env);
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.get("location"), "/app/");
  });

  it("redirects Sign Out on app.fleetlybots.com to /", async () => {
    const { env } = await makeEnv();
    await register(env);
    const signed = await signIn(env, KEY, APP);
    const html = await (await worker.fetch(new Request(APP + "/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session, host: "app.fleetlybots.com" },
    }), env)).text();
    const csrf = html.match(/data-csrf="([^"]+)"/)[1];
    const logout = await worker.fetch(new Request(APP + "/app/logout", {
      method: "POST",
      headers: {
        origin: APP,
        host: "app.fleetlybots.com",
        cookie: "__Host-fleetly_dash=" + signed.session,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf }).toString(),
    }), env);
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.get("location"), "/");
  });

  it("shows masked owner-only check-link controls and copies only after a fetch", async () => {
    const { env } = await makeEnv();
    await register(env);
    const onboard = await mcp(env, KEY, "fleet", { action: "onboard", vendor: "Muse", plan: "pro" });
    const connectionKey = onboard.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];
    const minted = await mcp(env, KEY, "fleet", { action: "ping_url", vendor: "Muse" });
    const ping = minted.text.match(/https:\/\/mcp\.fleetlybots\.com\/api\/v1\/ping\/fp_[A-Za-z0-9_-]{43}/)[0];
    const state = await (await mcp(env, KEY, "fleet", { action: "roster" }));
    assert.equal(state.isError, false, state.text);

    const signedOut = await worker.fetch(new Request(ORIGIN + "/app/api/ping-url?vendor=Muse"), env);
    assert.equal(signedOut.status, 401);

    const signed = await signIn(env);
    const html = await (await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session },
    }), env)).text();
    assert.match(html, /Replace check link/);
    assert.match(html, /old FleetlyBots check link stops working/);
    assert.equal(html.includes(ping), false);
    assert.equal(html.includes("fp_"), false);

    const js = await (await worker.fetch(new Request(ORIGIN + "/app/assets/dashboard.js"), env)).text();
    assert.match(js, /Copy check link/);
    assert.match(js, /Check link hidden/);
    assert.match(js, /\/app\/api\/ping-url/);
    assert.match(js, /replace-confirm/);
    assert.match(js, /rotate: true/);
    assert.equal(js.includes(ping), false);

    const fetched = await authed(env, signed.session, "/app/api/ping-url?vendor=Muse");
    const fetchedBody = await fetched.json();
    assert.equal(fetched.status, 200);
    assert.equal(fetchedBody.ping_url, ping);

    const noCsrf = await worker.fetch(new Request(ORIGIN + "/app/api/ping-url", {
      method: "POST",
      headers: {
        cookie: "__Host-fleetly_dash=" + signed.session,
        "content-type": "application/json",
        origin: ORIGIN,
      },
      body: JSON.stringify({ vendor: "Muse", rotate: true }),
    }), env);
    assert.equal(noCsrf.status, 403);

    const dash = await worker.fetch(new Request(ORIGIN + "/app/", {
      headers: { accept: "text/html", cookie: "__Host-fleetly_dash=" + signed.session },
    }), env);
    const csrf = (await dash.text()).match(/data-csrf="([^"]+)"/)[1];
    const replaced = await worker.fetch(new Request(ORIGIN + "/app/api/ping-url", {
      method: "POST",
      headers: {
        cookie: "__Host-fleetly_dash=" + signed.session,
        "content-type": "application/json",
        origin: ORIGIN,
        "x-fleetly-csrf": csrf,
      },
      body: JSON.stringify({ vendor: "Muse", rotate: true }),
    }), env);
    const replacedBody = await replaced.json();
    assert.equal(replaced.status, 200);
    assert.equal(replacedBody.rotated, true);
    assert.notEqual(replacedBody.ping_url, ping);
    const oldPing = await worker.fetch(new Request(ping), env);
    assert.equal(oldPing.status, 404);

    const connectionDenied = await worker.fetch(new Request(ORIGIN + "/api/v1/connections/ping-url?vendor=Muse", {
      headers: { authorization: "Bearer " + connectionKey },
    }), env);
    assert.equal(connectionDenied.status, 403);
  });

  it("maps dashboard error codes to buyer-facing copy", async () => {
    const { env } = await makeEnv();
    const js = await worker.fetch(new Request(ORIGIN + "/app/assets/dashboard.js"), env);
    const source = await js.text();
    assert.match(source, /Auto-pick \(supported AI\)/);
    assert.match(source, /Usage percent must be from 0 to 100/);
    assert.match(source, /This form expired/);
    assert.equal(source.includes("Any AI"), false);
  });
});
