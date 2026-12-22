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
  padding: 0.45rem 1rem; background: var(--ink); color: #fff; cursor: pointer;
}
.btn.secondary { background: #fff; color: var(--ink); border: 1px solid var(--line); }
.btn.green { background: var(--green); }
.signin {
  max-width: 28rem; margin: 8vh auto 0; background: var(--card); border: 1px solid var(--line);
  border-radius: 18px; padding: 1.4rem 1.2rem 1.6rem; box-shadow: var(--shadow);
}
.signin h1 { font-size: 1.45rem; margin: 0.8rem 0 0.4rem; }
.signin p, .fine { color: var(--slate); }
label { display: block; font-family: Arial, Helvetica, sans-serif; font-weight: 700; margin: 1rem 0 0.35rem; }
input[type="text"], input[type="password"], select, textarea {
  width: 100%; padding: 0.75rem; border: 1px solid #b7c0b8; border-radius: 10px; background: #fff; color: var(--ink);
}
.error { background: #fff4f0; border: 1px solid var(--danger); color: var(--danger); padding: 0.7rem 0.8rem; border-radius: 10px; }
.ok { background: var(--green-soft); border: 1px solid var(--green); color: var(--green); padding: 0.7rem 0.8rem; border-radius: 10px; }
.tabs { display: flex; gap: 0.4rem; overflow-x: auto; padding-bottom: 0.4rem; -webkit-overflow-scrolling: touch; }
.tab {
  border: 1px solid var(--line); background: #fff; color: var(--ink); border-radius: 999px;
  padding: 0.45rem 0.85rem; white-space: nowrap; cursor: pointer;
}
.tab[aria-selected="true"] { background: var(--green); color: #fff; border-color: var(--green); }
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
.pill.blocked, .pill.needs_approval { background: #fff4e5; color: var(--warn); }
.pill.working { background: #e8eef8; color: #234; }
.pill.done { background: #ececec; color: #444; }
.locked { opacity: 0.62; }
.badge {
  display: inline-block; margin-left: 0.35rem; border-radius: 999px; padding: 0.05rem 0.45rem;
  background: #16181d; color: #fff; font-family: Arial, Helvetica, sans-serif; font-size: 0.72rem;
}
.quota-edit { cursor: pointer; text-decoration: underline dotted; }
.filters, .queue-form, .settings-grid { display: grid; gap: 0.6rem; }
details.works { margin-top: 0.8rem; }
.snippet {
  display: flex; gap: 0.4rem; align-items: center; flex-wrap: wrap;
  background: #f3f6f4; border-radius: 10px; padding: 0.45rem 0.6rem;
}
.snippet code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88rem; word-break: break-word; }
.result {
  display: none; white-space: pre-wrap; word-break: break-word; background: #f7f7f5;
  border-radius: 10px; padding: 0.7rem; margin-top: 0.4rem;
}
.result.open { display: block; }
.modal {
  position: fixed; inset: 0; background: rgba(22,24,29,0.45); display: none; align-items: flex-end; justify-content: center;
  padding: 0.8rem; z-index: 20;
}
.modal.open { display: flex; }
.modal-card {
  width: min(640px, 100%); max-height: 90vh; overflow: auto; background: #fff; border-radius: 16px 16px 0 0; padding: 1rem;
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
  document.addEventListener("click", function (event) {
    var t = event.target;
    if (!t) return;
    if (t.getAttribute("data-tab-btn")) setTab(t.getAttribute("data-tab-btn"));
    if (t.id === "refresh-btn") refresh();
    if (t.id === "update-quotas" || t.getAttribute("data-edit")) openEditor();
    if (t.id === "quota-cancel") closeEditor();
    if (t.id === "quota-save") saveQuotas();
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
