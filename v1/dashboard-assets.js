// Static dashboard CSS and JS. Served from /app/assets so CSP can stay
// script-src 'self' / style-src 'self' with no unsafe-inline.

export const DASHBOARD_CSS = `
:root {
  --ink: #16181d;
  --slate: #3d4654;
  --muted: #5c6770;
  --line: #d7ddd8;
  --paper: #f6f4ef;
  --card: #ffffff;
  --green: #2f7a52;
  --green-soft: #e7f3ec;
  --warn: #8a5a12;
  --danger: #9f2d1a;
  --shadow: 0 10px 30px rgba(22, 24, 29, 0.08);
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; max-width: 100%; overflow-x: hidden; }
body {
  background: var(--paper);
  color: var(--ink);
  font-family: Georgia, "Iowan Old Style", Palatino, serif;
  line-height: 1.45;
}
img, svg { max-width: 100%; height: auto; }
button, input, select, textarea { font: inherit; max-width: 100%; }
a { color: var(--green); }
.wrap { width: min(1120px, 100%); margin: 0 auto; padding: 1rem 1rem 3rem; }
.mast {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 0.75rem; padding: 0.5rem 0 1rem;
}
.mast img { width: min(280px, 72vw); height: auto; display: block; }
.mast-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.btn, button.btn {
  appearance: none; border: 0; border-radius: 999px; min-height: 2.6rem;
  padding: 0.45rem 1rem; background: var(--btn-bg); color: var(--btn-fg); cursor: pointer;
}
.btn.secondary { background: var(--btn-secondary-bg); color: var(--ink); border: 1px solid var(--line); }
.btn.green { background: var(--green-btn); color: var(--on-green); }
.signin {
  max-width: 28rem; margin: 8vh auto 0; background: var(--card); border: 1px solid var(--line);
  border-radius: 18px; padding: 1.4rem 1.2rem 1.6rem; box-shadow: var(--shadow);
}
.signin h1 { font-size: 1.45rem; margin: 0.8rem 0 0.4rem; }
.signin p, .fine { color: var(--slate); }
label { display: block; font-family: Arial, Helvetica, sans-serif; font-weight: 700; margin: 1rem 0 0.35rem; }
input[type="text"], input[type="password"], select, textarea {
  width: 100%; padding: 0.75rem; border: 1px solid var(--field-line); border-radius: 10px; background: var(--field); color: var(--ink);
}
.error { background: var(--error-bg); border: 1px solid var(--danger); color: var(--danger); padding: 0.7rem 0.8rem; border-radius: 10px; }
.ok { background: var(--green-soft); border: 1px solid var(--green); color: var(--green); padding: 0.7rem 0.8rem; border-radius: 10px; }
.tabs { display: flex; gap: 0.4rem; overflow-x: auto; padding-bottom: 0.4rem; -webkit-overflow-scrolling: touch; }
.tab {
  border: 1px solid var(--line); background: var(--tab-bg); color: var(--ink); border-radius: 999px;
  padding: 0.45rem 0.85rem; white-space: nowrap; cursor: pointer;
}
.tab[aria-selected="true"] { background: var(--green-btn); color: var(--on-green); border-color: var(--green-btn); }
.strip { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.7rem; margin: 1rem 0; }
.stat, .panel {
  background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 0.9rem 1rem;
}
.stat strong { display: block; font-size: 1.35rem; }
.stat span, .muted { color: var(--muted); font-size: 0.92rem; }
.panel { margin: 0.9rem 0; }
.panel h2 { margin: 0 0 0.7rem; font-size: 1.15rem; }
.row-head, .ai-row, .task-row {
  display: grid; gap: 0.4rem; padding: 0.65rem 0; border-top: 1px solid var(--line);
}
.row-head { font-family: Arial, Helvetica, sans-serif; font-size: 0.82rem; color: var(--muted); border-top: 0; }
.ai-row, .task-row { grid-template-columns: 1fr; }
.group-title { margin: 0.9rem 0 0.2rem; font-family: Arial, Helvetica, sans-serif; font-size: 0.85rem; letter-spacing: 0.04em; text-transform: uppercase; color: var(--green); }
.pill {
  display: inline-block; border-radius: 999px; padding: 0.1rem 0.55rem; font-family: Arial, Helvetica, sans-serif;
  font-size: 0.78rem; background: var(--green-soft); color: var(--green);
}
.pill.blocked, .pill.needs_approval { background: var(--pill-warn-bg); color: var(--warn); }
.pill.working { background: var(--pill-working-bg); color: var(--pill-working-fg); }
.pill.done { background: var(--pill-done-bg); color: var(--pill-done-fg); }
.locked { opacity: 0.62; }
.badge {
  display: inline-block; margin-left: 0.35rem; border-radius: 999px; padding: 0.05rem 0.45rem;
  background: var(--badge-bg); color: var(--badge-fg); font-family: Arial, Helvetica, sans-serif; font-size: 0.72rem;
}
.quota-edit { cursor: pointer; text-decoration: underline dotted; }
.check-link { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; margin-top: 0.35rem; }
.check-link .muted { font-size: 0.85rem; }
.check-link .btn { min-height: 2.1rem; padding: 0.25rem 0.75rem; font-size: 0.85rem; }
#fleet-msg { margin: 0.4rem 0; }
.filters, .queue-form, .settings-grid { display: grid; gap: 0.6rem; }
details.works { margin-top: 0.8rem; }
.snippet {
  display: flex; gap: 0.4rem; align-items: center; flex-wrap: wrap;
  background: var(--snippet-bg); border-radius: 10px; padding: 0.45rem 0.6rem;
}
.snippet code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88rem; word-break: break-word; }
.result {
  display: none; white-space: pre-wrap; word-break: break-word; background: var(--result-bg);
  border-radius: 10px; padding: 0.7rem; margin-top: 0.4rem;
}
.result.open { display: block; }
.modal {
  position: fixed; inset: 0; background: rgba(22,24,29,0.45); display: none; align-items: flex-end; justify-content: center;
  padding: 0.8rem; z-index: 20;
}
.modal.open { display: flex; }
.modal-card {
  width: min(640px, 100%); max-height: 90vh; overflow: auto; background: var(--modal-bg); border-radius: 16px 16px 0 0; padding: 1rem;
}
.editor-row { display: grid; gap: 0.4rem; padding: 0.6rem 0; border-top: 1px solid var(--line); }
footer.site { color: var(--muted); font-size: 0.9rem; margin-top: 1.5rem; }
@media (min-width: 760px) {
  .strip { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .ai-row, .row-head.fleet { grid-template-columns: 1.4fr 0.7fr 1.2fr 0.9fr; align-items: center; }
  .task-row { grid-template-columns: 4.2rem 1.6fr 0.8fr 0.9fr 0.8fr; align-items: start; }
  .filters { grid-template-columns: 1fr 1fr; }
  .queue-form { grid-template-columns: 12rem 1fr auto; align-items: end; }
  .modal { align-items: center; }
  .modal-card { border-radius: 16px; }
  .editor-row { grid-template-columns: 1.2fr 0.7fr 1.3fr; align-items: center; }
}

/* Light / Dark appearance (preview). Default follows the Mac or browser
   setting (prefers-color-scheme). A saved choice sets data-theme on <html>. */
:root {
  --field: #fff;
  --field-line: #b7c0b8;
  --tab-bg: #fff;
  --btn-bg: var(--ink);
  --btn-fg: #fff;
  --btn-secondary-bg: #fff;
  --snippet-bg: #f3f6f4;
  --result-bg: #f7f7f5;
  --error-bg: #fff4f0;
  --pill-warn-bg: #fff4e5;
  --pill-working-bg: #e8eef8;
  --pill-working-fg: #234;
  --pill-done-bg: #ececec;
  --pill-done-fg: #444;
  --badge-bg: #16181d;
  --badge-fg: #fff;
  --modal-bg: #fff;
  --green-btn: var(--green);
  --on-green: #fff;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
  --ink: #f2f0ea;
  --slate: #c9d1da;
  --muted: #a3adb8;
  --line: #343b45;
  --paper: #121418;
  --card: #1b1f25;
  --green: #7cc59a;
  --green-soft: #1d3328;
  --warn: #e3b060;
  --danger: #ff9b85;
  --shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  --field: #14181d;
  --field-line: #4a5560;
  --tab-bg: #1b1f25;
  --btn-bg: #e8e6df;
  --btn-fg: #16181d;
  --btn-secondary-bg: #262c34;
  --snippet-bg: #232a30;
  --result-bg: #22272e;
  --error-bg: #3a1f1a;
  --pill-warn-bg: #3a2e17;
  --pill-working-bg: #1f2a3d;
  --pill-working-fg: #b9cbee;
  --pill-done-bg: #2c3138;
  --pill-done-fg: #cfd4d9;
  --badge-bg: #e8e6df;
  --badge-fg: #16181d;
  --modal-bg: #1b1f25;
  --green-btn: #2f7a52;
  --on-green: #ffffff;
  color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --ink: #f2f0ea;
  --slate: #c9d1da;
  --muted: #a3adb8;
  --line: #343b45;
  --paper: #121418;
  --card: #1b1f25;
  --green: #7cc59a;
  --green-soft: #1d3328;
  --warn: #e3b060;
  --danger: #ff9b85;
  --shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  --field: #14181d;
  --field-line: #4a5560;
  --tab-bg: #1b1f25;
  --btn-bg: #e8e6df;
  --btn-fg: #16181d;
  --btn-secondary-bg: #262c34;
  --snippet-bg: #232a30;
  --result-bg: #22272e;
  --error-bg: #3a1f1a;
  --pill-warn-bg: #3a2e17;
  --pill-working-bg: #1f2a3d;
  --pill-working-fg: #b9cbee;
  --pill-done-bg: #2c3138;
  --pill-done-fg: #cfd4d9;
  --badge-bg: #e8e6df;
  --badge-fg: #16181d;
  --modal-bg: #1b1f25;
  --green-btn: #2f7a52;
  --on-green: #ffffff;
  color-scheme: dark;
}
.logo-dark, .mast img.logo-dark { display: none; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .logo-light, :root:not([data-theme="light"]) .mast img.logo-light { display: none; }
  :root:not([data-theme="light"]) .logo-dark, :root:not([data-theme="light"]) .mast img.logo-dark { display: block; }
}
:root[data-theme="dark"] .logo-light, :root[data-theme="dark"] .mast img.logo-light { display: none; }
:root[data-theme="dark"] .logo-dark, :root[data-theme="dark"] .mast img.logo-dark { display: block; }
:root[data-theme="light"] .logo-light, :root[data-theme="light"] .mast img.logo-light { display: block; }
:root[data-theme="light"] .logo-dark, :root[data-theme="light"] .mast img.logo-dark { display: none; }
.theme-switch {
  display: inline-flex; align-items: center; border: 1px solid var(--line); border-radius: 999px;
  background: var(--tab-bg); padding: 2px; gap: 2px;
}
.theme-switch button {
  appearance: none; border: 0; background: transparent; color: var(--ink); cursor: pointer;
  border-radius: 999px; min-height: 2.2rem; padding: 0.3rem 0.8rem; font-family: Arial, Helvetica, sans-serif;
  font-size: 0.88rem; font-weight: 700;
}
.theme-switch button[aria-pressed="true"] { background: var(--green-btn); color: var(--on-green); }
.theme-switch button:focus-visible { outline: 2px solid var(--green); outline-offset: 2px; }
.signin-theme { display: flex; justify-content: flex-end; margin-bottom: 0.6rem; }
.mast-actions { align-items: center; }
::placeholder { color: var(--muted); opacity: 1; }
`;

export const DASHBOARD_JS = `
(function () {
  var state = null;
  var tab = document.body.getAttribute("data-tab") || "overview";
  var csrf = document.body.getAttribute("data-csrf") || "";

  function $(id) { return document.getElementById(id); }
  function humanError(body, fallback) {
    var code = body && body.error ? String(body.error) : "";
    var map = {
      bad_pct: "Usage percent must be from 0 to 100.",
      csrf: "This form expired. Refresh the page and try again.",
      too_many_rows: "Update at most 50 quota rows at a time.",
      unauthorized: "Please sign in again.",
      hosted_quota: "Hosted AIs are Unlimited and have No reset.",
      not_found: "That AI is not on this license.",
      owner_only: "Only the signed-in FleetlyBots owner can copy or replace a check link.",
      rotate_required: "This older FleetlyBots check link cannot be shown again. Replace it to issue a new one.",
      clipboard: "FleetlyBots could not copy the check link. Try again.",
      bad_setting: "Prompt hygiene must be On, Warn Only, or Off.",
      request_required: "Enter a task prompt.",
      rate_limited: "Too many attempts. Wait a minute and try again.",
      method: "That action is not available.",
      v1_not_configured: "FleetlyBots is unavailable. Try again in a minute.",
      bad_response: "FleetlyBots returned an unexpected response.",
    };
    if (code && map[code]) return map[code];
    var message = body && (body.message || body.text) ? String(body.message || body.text) : "";
    if (message && !/^[a-z0-9_]+$/.test(message)) return message;
    return fallback;
  }
  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch];
    });
  }
  function show(el, on) { if (el) el.hidden = !on; }
  function setTab(next) {
    tab = next;
    var tabs = document.querySelectorAll("[data-tab-btn]");
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].setAttribute("aria-selected", tabs[i].getAttribute("data-tab-btn") === tab ? "true" : "false");
    }
    var panels = document.querySelectorAll("[data-panel]");
    for (var j = 0; j < panels.length; j++) {
      panels[j].hidden = panels[j].getAttribute("data-panel") !== tab && tab !== "overview";
    }
    if (tab === "overview") {
      for (var k = 0; k < panels.length; k++) panels[k].hidden = false;
    }
  }
  async function api(path, options) {
    var opts = options || {};
    var headers = Object.assign({ "Accept": "application/json" }, opts.headers || {});
    if (opts.method && opts.method !== "GET") {
      headers["Content-Type"] = "application/json";
      headers["X-Fleetly-CSRF"] = csrf;
    }
    var res = await fetch(path, Object.assign({ credentials: "same-origin" }, opts, { headers: headers }));
    var body = {};
    try { body = await res.json(); } catch (e) { body = { ok: false, error: "bad_response" }; }
    if (res.status === 401) {
      location.reload();
      return body;
    }
    return body;
  }
  function resetCell(row) {
    var full = row.reset_label || "—";
    var short = full.length > 28 ? full.slice(0, 27) + "…" : full;
    var editable = row.editable ? " quota-edit" : "";
    return '<span class="' + editable + '" title="' + escapeHtml(full) + '" data-edit="' + escapeHtml(row.id) + '">' + escapeHtml(short) + "</span>";
  }
  function quotaCell(row) {
    var editable = row.editable ? " quota-edit" : "";
    return '<span class="' + editable + '" data-edit="' + escapeHtml(row.id) + '">' + escapeHtml(row.quota_label || "—") + "</span>";
  }
  function renderFleet() {
    var host = $("fleet-body");
    if (!host || !state) return;
    var groups = [
      ["local", "Local/Mac Pollers"],
      ["cloud", "Cloud AIs"],
      ["manual", "Manual AIs"],
    ];
    var html = '<div class="row-head fleet"><span>AI</span><span>Quota %</span><span>Reset</span><span>Polling</span></div>';
    groups.forEach(function (pair) {
      var rows = state.connections.filter(function (row) { return row.group === pair[0]; });
      if (!rows.length) return;
      html += '<div class="group-title">' + escapeHtml(pair[1]) + "</div>";
      rows.forEach(function (row) {
        var locked = row.ultra_locked ? " locked" : "";
        var badge = row.ultra_locked ? '<span class="badge" title="Included with FleetlyBots Ultra">Ultra</span>' : "";
        html += '<div class="ai-row' + locked + '"><span>' + escapeHtml(row.vendor) + badge +
          (row.ultra_locked ? '<div class="muted">Included with FleetlyBots Ultra</div>' : "") +
          (row.id ? ('<div class="check-link"><span class="muted">Check link hidden</span>' +
          '<button class="btn secondary" type="button" data-copy-check="' + escapeHtml(row.id) + '">Copy check link</button>' +
          '<button class="btn secondary" type="button" data-replace-check="' + escapeHtml(row.id) + '">Replace</button></div>') : "") +
          "</span><span>" + quotaCell(row) + "</span><span>" + resetCell(row) + "</span><span>" +
          escapeHtml(row.polling === "auto" ? "Auto-poller" : row.polling === "cloud" ? "Cloud" : "Manual") +
          "</span></div>";
      });
    });
    host.innerHTML = html;
    var works = $("works-with");
    if (works) {
      works.innerHTML = (state.works_with || []).map(function (name) {
        return "<li>" + escapeHtml(name) + "</li>";
      }).join("");
    }
  }
  function statusLabel(status) {
    if (status === "inbox") return "Open";
    if (status === "working") return "In progress";
    if (status === "needs_approval") return "Needs approval";
    return status || "";
  }
  function renderTasks() {
    var host = $("task-body");
    if (!host || !state) return;
    var status = ($("filter-status") && $("filter-status").value) || "";
    var ai = ($("filter-ai") && $("filter-ai").value) || "";
    var rows = (state.tasks || []).filter(function (task) {
      if (status && task.status !== status) return false;
      if (ai && String(task.assigned_ai || "") !== ai) return false;
      return true;
    });
    if (!rows.length) {
      host.innerHTML = '<p class="muted">No tasks match these filters.</p>';
      return;
    }
    host.innerHTML = rows.map(function (task) {
      return '<div class="task-row"><span>#' + escapeHtml(task.task_no) + '</span><span>' +
        escapeHtml(task.request || "") +
        '<div><button type="button" class="btn secondary" data-result="' + escapeHtml(task.task_no) + '">View result</button></div>' +
        '<div class="result" id="result-' + escapeHtml(task.task_no) + '">' + escapeHtml(task.result_md || "No result yet.") + "</div>" +
        '</span><span class="pill ' + escapeHtml(task.status) + '">' + escapeHtml(statusLabel(task.status)) +
        "</span><span>" + escapeHtml(task.assigned_ai || "Unassigned") + "</span><span class=\\"muted\\">" +
        escapeHtml((task.completed_at || task.created_at || "").replace("T", " ").slice(0, 16)) + "</span></div>";
    }).join("");
  }
  function fillAiSelects() {
    var names = (state.connections || []).filter(function (row) { return !row.ultra_locked; }).map(function (row) { return row.vendor; });
    ["queue-ai", "filter-ai"].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      var current = el.value;
      var first = id === "filter-ai" ? '<option value="">All AIs</option>' : '<option value="">Auto-pick (supported AI)</option>';
      el.innerHTML = first + names.map(function (name) {
        return '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + "</option>";
      }).join("");
      el.value = current;
    });
  }
  function renderPolling() {
    var host = $("poll-body");
    if (!host || !state) return;
    host.innerHTML = (state.connections || []).filter(function (row) { return !row.ultra_locked; }).map(function (row) {
      var mode = row.polling === "auto" ? "Auto-poller" : row.polling === "cloud" ? "Cloud" : 'Manual "my tasks:"';
      return '<div class="ai-row"><span>' + escapeHtml(row.vendor) + "</span><span>" + escapeHtml(mode) +
        '</span><span class="snippet"><code>' + escapeHtml(row.snippet) +
        '</code><button type="button" class="btn secondary" data-copy="' + escapeHtml(row.snippet) + '">Copy</button></span></div>';
    }).join("");
  }
  function renderSummary() {
    if (!state) return;
    var s = state.summary || {};
    $("stat-moved").textContent = String(s.tasks_moved || 0);
    $("stat-savings").textContent = String(s.estimated_savings || 0);
    $("stat-ais").textContent = String(s.active_ais || 0);
    $("stat-open").textContent = String(s.open_tasks || 0);
    if ($("hygiene")) $("hygiene").value = (state.settings && state.settings.prompt_hygiene) || "on";
    if ($("pooled")) $("pooled").checked = !!(state.settings && state.settings.pooled_stats_opt_out);
  }
  function renderAll() {
    renderSummary();
    renderFleet();
    fillAiSelects();
    renderTasks();
    renderPolling();
    setTab(tab);
  }
  async function refresh() {
    var body = await api("/app/api/state");
    if (!body || !body.ok) return;
    state = body.data;
    renderAll();
  }
  function openEditor() {
    var modal = $("quota-modal");
    var host = $("quota-editor");
    if (!modal || !host || !state) return;
    var rows = (state.connections || []).filter(function (row) { return row.editable; });
    host.innerHTML = rows.map(function (row) {
      return '<div class="editor-row"><strong>' + escapeHtml(row.vendor) + '</strong>' +
        '<input data-pct="' + escapeHtml(row.id) + '" inputmode="decimal" placeholder="' + escapeHtml(row.pct_used == null ? "Quota %" : String(row.pct_used)) + '">' +
        '<input data-reset="' + escapeHtml(row.id) + '" maxlength="120" placeholder="' + escapeHtml(row.resets_at || "Reset note") + '"></div>';
    }).join("") || '<p class="muted">No editable AIs on this license.</p>';
    modal.classList.add("open");
  }
  function closeEditor() {
    var modal = $("quota-modal");
    if (modal) modal.classList.remove("open");
  }
  async function saveQuotas() {
    if (!state) return;
    var rows = [];
    (state.connections || []).filter(function (row) { return row.editable; }).forEach(function (row) {
      var pctEl = document.querySelector('[data-pct="' + row.id + '"]');
      var resetEl = document.querySelector('[data-reset="' + row.id + '"]');
      var pct = pctEl ? pctEl.value.trim() : "";
      var reset = resetEl ? resetEl.value.trim() : "";
      if (!pct && !reset) return;
      var item = { connection_id: row.id };
      if (pct) item.pct_used = pct;
      if (reset) item.resets_at = reset;
      rows.push(item);
    });
    var body = await api("/app/api/quotas", { method: "POST", body: JSON.stringify({ rows: rows }) });
    if (body && body.ok) {
      closeEditor();
      await refresh();
    } else {
      $("quota-error").hidden = false;
      $("quota-error").textContent = humanError(body, "Could not save quotas.");
    }
  }
  var replaceId = "";
  function fleetMessage(text, ok) {
    var el = $("fleet-msg");
    if (!el) return;
    el.hidden = !text;
    el.className = ok ? "ok" : "error";
    el.textContent = text || "";
  }
  async function copyCheckLink(connectionId) {
    fleetMessage("", true);
    var body = await api("/app/api/ping-url?connection_id=" + encodeURIComponent(connectionId));
    if (body && body.ok && body.ping_url) {
      try {
        if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("clipboard");
        await navigator.clipboard.writeText(body.ping_url);
        fleetMessage("FleetlyBots check link copied.", true);
      } catch (e) {
        fleetMessage(humanError({ error: "clipboard" }, "FleetlyBots could not copy the check link."), false);
      }
      return;
    }
    if (body && body.ok && body.missing) {
      var minted = await api("/app/api/ping-url", { method: "POST", body: JSON.stringify({ connection_id: connectionId, mint: true }) });
      if (minted && minted.ok && minted.ping_url) {
        try {
          if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("clipboard");
          await navigator.clipboard.writeText(minted.ping_url);
          fleetMessage("FleetlyBots check link copied.", true);
        } catch (e) {
          fleetMessage(humanError({ error: "clipboard" }, "FleetlyBots could not copy the check link."), false);
        }
        return;
      }
      fleetMessage(humanError(minted, "FleetlyBots could not create that check link."), false);
      return;
    }
    fleetMessage(humanError(body, "FleetlyBots could not copy that check link."), false);
  }
  function openReplace(connectionId) {
    replaceId = connectionId || "";
    var err = $("replace-error");
    if (err) { err.hidden = true; err.textContent = ""; }
    var modal = $("replace-modal");
    if (modal) modal.classList.add("open");
  }
  function closeReplace() {
    replaceId = "";
    var modal = $("replace-modal");
    if (modal) modal.classList.remove("open");
  }
  async function confirmReplace() {
    if (!replaceId) return;
    var body = await api("/app/api/ping-url", { method: "POST", body: JSON.stringify({ connection_id: replaceId, rotate: true }) });
    if (body && body.ok && body.ping_url) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(body.ping_url);
      } catch (e) { /* the new link is issued even if the clipboard write fails */ }
      closeReplace();
      fleetMessage("FleetlyBots issued a new check link. The old link no longer works.", true);
      return;
    }
    var err = $("replace-error");
    if (err) {
      err.hidden = false;
      err.textContent = humanError(body, "FleetlyBots could not replace that check link.");
    }
  }
  document.addEventListener("click", function (event) {
    var t = event.target;
    if (!t) return;
    if (t.getAttribute("data-tab-btn")) setTab(t.getAttribute("data-tab-btn"));
    if (t.id === "refresh-btn") refresh();
    if (t.id === "update-quotas" || t.getAttribute("data-edit")) openEditor();
    if (t.id === "quota-cancel") closeEditor();
    if (t.id === "quota-save") saveQuotas();
    if (t.getAttribute("data-copy-check")) copyCheckLink(t.getAttribute("data-copy-check"));
    if (t.getAttribute("data-replace-check")) openReplace(t.getAttribute("data-replace-check"));
    if (t.id === "replace-cancel") closeReplace();
    if (t.id === "replace-confirm") confirmReplace();
    if (t.getAttribute("data-result")) {
      var box = $("result-" + t.getAttribute("data-result"));
      if (box) box.classList.toggle("open");
    }
    if (t.getAttribute("data-copy")) {
      var text = t.getAttribute("data-copy");
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text);
    }
  });
  document.addEventListener("change", function (event) {
    if (event.target && (event.target.id === "filter-status" || event.target.id === "filter-ai")) renderTasks();
  });
  var queueForm = $("queue-form");
  if (queueForm) {
    queueForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      var prompt = $("queue-prompt").value.trim();
      var ai = $("queue-ai").value;
      var body = await api("/app/api/tasks", { method: "POST", body: JSON.stringify({ prompt: prompt, assigned_ai: ai }) });
      $("queue-msg").hidden = false;
      if (body && body.ok) {
        $("queue-msg").className = "ok";
        $("queue-msg").textContent = "Task queued.";
        $("queue-prompt").value = "";
        await refresh();
      } else {
        $("queue-msg").className = "error";
        $("queue-msg").textContent = humanError(body, "Could not queue that task.");
      }
    });
  }
  var settingsForm = $("settings-form");
  if (settingsForm) {
    settingsForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      var body = await api("/app/api/settings", {
        method: "POST",
        body: JSON.stringify({
          prompt_hygiene: $("hygiene").value,
          pooled_stats_opt_out: $("pooled").checked,
        }),
      });
      $("settings-msg").hidden = false;
      $("settings-msg").className = body && body.ok ? "ok" : "error";
      $("settings-msg").textContent = body && body.ok ? "Settings saved." : humanError(body, "Could not save settings.");
    });
  }
  var signout = $("signout-form");
  if (signout) {
    signout.addEventListener("submit", function () {
      /* native POST clears the cookie */
    });
  }
  refresh();
})();
`;

export const DASHBOARD_THEME_JS = "\n// Light / Dark control. Stores only the appearance choice (\"light\" or\n// \"dark\") in this browser. With no saved choice, follows prefers-color-scheme.\n(function () {\n  var KEY = \"fleetlybots-dashboard-theme\";\n  var root = document.documentElement;\n  var media = window.matchMedia ? window.matchMedia(\"(prefers-color-scheme: dark)\") : null;\n  function saved() {\n    try {\n      var v = window.localStorage.getItem(KEY);\n      return v === \"light\" || v === \"dark\" ? v : \"\";\n    } catch (e) { return \"\"; }\n  }\n  function current() {\n    var s = saved();\n    if (s) return s;\n    return media && media.matches ? \"dark\" : \"light\";\n  }\n  function apply() {\n    var s = saved();\n    if (s) root.setAttribute(\"data-theme\", s);\n    else root.removeAttribute(\"data-theme\");\n    var now = current();\n    var buttons = document.querySelectorAll(\"[data-theme-choice]\");\n    for (var i = 0; i < buttons.length; i++) {\n      buttons[i].setAttribute(\"aria-pressed\", buttons[i].getAttribute(\"data-theme-choice\") === now ? \"true\" : \"false\");\n    }\n  }\n  function choose(next) {\n    if (next !== \"light\" && next !== \"dark\") return;\n    try { window.localStorage.setItem(KEY, next); } catch (e) {}\n    apply();\n  }\n  apply();\n  document.addEventListener(\"click\", function (event) {\n    var t = event.target;\n    while (t && t !== document && !(t.getAttribute && t.getAttribute(\"data-theme-choice\"))) t = t.parentNode;\n    if (t && t !== document) choose(t.getAttribute(\"data-theme-choice\"));\n  });\n  document.addEventListener(\"DOMContentLoaded\", apply);\n  if (media) {\n    if (media.addEventListener) media.addEventListener(\"change\", apply);\n    else if (media.addListener) media.addListener(apply);\n  }\n  window.addEventListener(\"storage\", function (event) { if (!event.key || event.key === KEY) apply(); });\n})();\n";
