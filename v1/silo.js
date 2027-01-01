// Business logic for one license. It talks to storage only through the
// adapters it is given, so the same functions run on a Durable Object and
// in unit tests. License identity comes from the caller (the Worker), never
// from tool arguments.

import { insertRow, updateRow, tableColumns } from "./schema.js";
import { ulid } from "./ulid.js";
import { sha256Hex, hmacHex, encryptBytes, decryptBytes, contentAad, bytesToB64, b64ToBytes, contentHashHex, CONTENT_HASH_INFO } from "./crypto.js";
import { buildMetric } from "./metrics.js";
import { writeOpenCounts } from "./counts.js";
import { utf8, exportLicense, restoreLicense } from "./backup.js";
import { formatEt, formatEtDate, plainReply, quotaLine, QUOTA_LEGEND, rosterLines, taskLegend, taskRowLine, wrapPlain } from "./reply.js";
import { issuePingToken, pingUrlFor } from "./ping.js";
import { monthStartIso, PLAN_CAPS, slotUpgradeMessage, taskUpgradeMessage, FULL_RETENTION_DAYS, FREE_HISTORY_DAYS, FREE_HISTORY_NOTE } from "./plans.js";
import { QUERY_DISABLED_CODE, QUERY_DISABLED_MESSAGE } from "./mcp.js";
import {
  NotifyError,
  assertSafeEmail,
  assertSafeWebhookUrl,
  completionEmail,
  completionPayload,
  defaultFallbackPrefs,
  isNonTriggerableAi,
  normalizeFallbackMethod,
  normalizeNotifyMethod,
  postWebhook,
  safeDisplay,
  sendNotifyEmail,
} from "./notify.js";
import {
  canonicalHostedName,
  headlessModel,
  hostedModelFor,
  hostedNameVariants,
  hostedNamesMatch,
  headlessQueueRefusal,
  isHeadlessAllowed,
  isHeadlessAssignee,
  maybeEnqueueHeadless,
  runHeadlessAlarm,
} from "./headless.js";
import { refusalFromAccess, resolveHeadlessAccess } from "./headless-ultra.js";

export const CATEGORIES = ["research", "draft", "edit", "code", "review", "ops", "support", "other"];
const CATEGORY_SET = new Set(CATEGORIES);
const SOURCES = new Set(["self", "owner", "ai", "estimate"]);
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const OPEN_STATUSES = ["inbox", "working"];
const RESULT_INLINE_MAX = 8000;
const STALE_MS = 36 * 60 * 60 * 1000;

const DEFAULT_STYLE = "Compact tables, no intro paragraph, phone-narrow columns, units named in the spec, and one example row to imitate.";
export const STUCK_AFTER_MS = 30 * 60 * 1000;
export const STUCK_GRACE_MS = 15 * 60 * 1000;
export const KEY_ENDED_RETENTION_DAYS = 90;
export const RETENTION_FALLBACK_DAYS = 90;
export const RETENTION_WARNING_DAYS = 7;
const CONNECTION_QUEUE_LIMIT = 20;
const CONNECTION_QUEUE_WINDOW_MS = 60 * 60 * 1000;
const CONNECTION_OPEN_CAP = 50;
const CONNECTION_CHAIN_MAX = 3;
const CONNECTION_QUEUE_FIELDS = new Set(["action", "request", "prompt", "assigned_ai", "category", "type"]);
const VENDOR_ENUM = new Set(["claude", "chatgpt", "muse", "grok", "grok-bot"]);
const PLAN_ENUM = new Set(["template", "membership", "free", "pro", "plus", "premium", "ultra"]);

function metricToken(value, allowed) {
  const text = String(value || "").trim().toLowerCase().replace(/\s+/g, "-");
  if (text === "grokbot") return allowed.has("grok-bot") ? "grok-bot" : "other";
  return allowed.has(text) ? text : "other";
}

export function metricVendor(value) { return metricToken(value, VENDOR_ENUM); }
export function metricPlan(value) { return metricToken(value, PLAN_ENUM); }

async function enforcedCap(ctx, featureKey) {
  const tier = String(ctx.license && ctx.license.plan_tier || "").trim().toLowerCase();
  const caps = PLAN_CAPS[tier];
  if (!caps) return { tier, enforced: false, limit: null };
  const fallback = featureKey === "ai.slots" ? caps.aiSlots : caps.tasksMonth;
  let limit = fallback;
  if (ctx.shared && typeof ctx.shared.featureLimitOrNull === "function") {
    const stored = await ctx.shared.featureLimitOrNull(tier, featureKey);
    if (stored !== undefined) limit = stored;
  }
  return { tier, enforced: true, limit };
}

function isFreeTier(ctx) {
  return String(ctx.license && ctx.license.plan_tier || "").trim().toLowerCase() === "free";
}

function storageRetentionDays(ctx) {
  if (isFreeTier(ctx)) return FULL_RETENTION_DAYS;
  return Number(ctx.retentionDays || RETENTION_FALLBACK_DAYS);
}

function historyCutoffIso(ctx) {
  if (!isFreeTier(ctx)) return null;
  return addDaysIso(ctx.now(), -FREE_HISTORY_DAYS);
}

export function historyCutoffForLicense(license, nowIso) {
  if (String(license && license.plan_tier || "").trim().toLowerCase() !== "free") return null;
  return addDaysIso(nowIso || new Date().toISOString(), -FREE_HISTORY_DAYS);
}

function taskInsideHistory(ctx, row) {
  const cutoff = historyCutoffIso(ctx);
  if (!cutoff) return true;
  return String(row && row.created_at || "") >= cutoff;
}

function assignedAiFilterName(vendor) {
  if (vendor == null || vendor === "") return null;
  return canonicalHostedName(vendor) || String(vendor);
}

function hiddenTaskCount(ctx, cutoff, statusList, vendor) {
  const filter = assignedAiFilterName(vendor);
  const rows = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM tasks
     WHERE status IN ${statusList}
       AND created_at < ?
       AND (? IS NULL OR lower(assigned_ai) = lower(?))`,
    [cutoff, filter, filter],
  );
  return Number(rows[0] && rows[0].n || 0);
}

function historyLockedReply(taskNo) {
  return spoken(taskNo ? "Task #" + taskNo : "Tasks", [FREE_HISTORY_NOTE], {
    read: true,
    data: { task_no: taskNo || null, history_locked: true },
  });
}

function activeSlotCount(ctx) {
  const rows = ctx.sql.all(`SELECT COUNT(*) AS n FROM connections WHERE status = 'active'`);
  return Number(rows[0] && rows[0].n || 0);
}

function monthlyTaskCount(ctx) {
  const start = monthStartIso(ctx.now());
  const rows = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id IS NULL AND created_at >= ?`,
    [start],
  );
  return Number(rows[0] && rows[0].n || 0);
}

async function assertAiSlotAvailable(ctx) {
  const cap = await enforcedCap(ctx, "ai.slots");
  if (!cap.enforced || cap.limit == null) return;
  if (activeSlotCount(ctx) >= cap.limit) {
    throw new SiloError("upgrade_required", slotUpgradeMessage(cap.tier, cap.limit));
  }
}

async function assertMonthlyTaskCap(ctx) {
  const cap = await enforcedCap(ctx, "tasks.month");
  if (!cap.enforced || cap.limit == null) return;
  if (monthlyTaskCount(ctx) >= cap.limit) {
    throw new SiloError("upgrade_required", taskUpgradeMessage(cap.tier, cap.limit));
  }
}

function dekVersion(ctx) {
  return Number(ctx.license && ctx.license.dek_version || 1);
}

function assertWritable(ctx) {
  if (ctx.shredded || (ctx.license && ctx.license.shredded)) {
    throw new SiloError("shredded", "This license was deleted.");
  }
}

async function sealText(ctx, recordKey, text) {
  if (text == null) return null;
  assertWritable(ctx);
  if (!ctx.dataKey) throw new SiloError("encryption_unconfigured", "Encryption is not configured.");
  const sealed = await encryptBytes(utf8(String(text)), ctx.dataKey, {
    aad: contentAad(ctx.license.id, recordKey, dekVersion(ctx)),
    version: dekVersion(ctx),
  });
  return "enc:" + bytesToB64(sealed);
}

async function openText(ctx, recordKey, stored) {
  if (stored == null || stored === "") return stored == null ? null : "";
  if (!String(stored).startsWith("enc:")) throw new SiloError("ciphertext_required", "Content is not sealed.");
  if (!ctx.dataKey) throw new SiloError("encryption_unconfigured", "Encryption is not configured.");
  const payload = b64ToBytes(String(stored).slice(4));
  const opened = await decryptBytes(payload, ctx.dataKey, {
    aad: contentAad(ctx.license.id, recordKey, dekVersion(ctx)),
  });
  if (opened.version !== dekVersion(ctx)) throw new SiloError("key_version", "Content used a different key version.");
  return new TextDecoder().decode(opened.plain);
}

// Metadata that can carry a name, label, or buyer reference. Enums and
// timestamps stay plaintext and use the normal columns.
async function openMaybe(ctx, recordKey, stored) {
  if (stored == null || stored === "") return stored == null ? null : stored;
  if (!String(stored).startsWith("enc:")) return stored;
  return openText(ctx, recordKey, stored);
}

export class SiloError extends Error {
  constructor(code, message, httpStatus) {
    super(message || code);
    this.name = "SiloError";
    this.code = code;
    if (httpStatus) this.httpStatus = httpStatus;
  }
}

async function assertHeadlessQueueAllowed(ctx, assigned) {
  const refusal = await headlessQueueRefusal(ctx, assigned);
  if (!refusal) return;
  throw new SiloError(refusal.code, refusal.message, refusal.status);
}

async function enqueueHeadlessOrBlock(ctx, task) {
  if (!task || !isHeadlessAssignee(ctx.env || {}, task.assigned_ai)) {
    await maybeEnqueueHeadless(ctx, task);
    return;
  }
  if (task.status !== "inbox" && task.status !== "working") {
    await maybeEnqueueHeadless(ctx, task);
    return;
  }
  const queued = await maybeEnqueueHeadless(ctx, task);
  if (queued) return;
  const active = ctx.sql.all(
    `SELECT id FROM headless_jobs WHERE task_id = ? AND status IN ('queued', 'running') LIMIT 1`,
    [task.id],
  )[0];
  if (active) return;
  const access = await resolveHeadlessAccess(ctx);
  if (access.allowed) return;
  const refusal = refusalFromAccess(access);
  const now = ctx.now();
  updateRow(ctx.sql, "tasks", task.id, {
    status: "blocked",
    updated_at: now,
    claimed_by_connection: null,
    result_delivered_at: null,
  });
  try {
    await writeHeadlessNote(ctx, task, (refusal && refusal.message) || "temporarily unavailable");
  } catch (e) { /* a missing note must not hide the blocked status */ }
}

export function normalizeCategory(value) {
  const text = String(value || "").trim().toLowerCase();
  return CATEGORY_SET.has(text) ? text : "other";
}

export function normalizeMode(value) {
  const mode = String(value || "single").trim().toLowerCase();
  if (mode === "panel" || mode === "relay") return mode;
  return "single";
}

export function makeConnectionKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let text = "";
  for (const byte of bytes) text += KEY_ALPHABET[byte % KEY_ALPHABET.length];
  return "FC-" + text.slice(0, 5) + "-" + text.slice(5);
}

const TASK_ACTIONS = ["list", "results", "queue", "claim", "complete", "archive", "unarchive", "rebalance", "note", "get", "search", "bulk_get", "append", "update", "reopen"];
const FLEET_ACTIONS = ["roster", "onboard", "deactivate", "update", "rotate", "ping_url", "notifications", "set_notifications"];
const USAGE_ACTIONS = ["board", "mine", "log"];
const REPORT_ACTIONS = ["save", "load", "style"];
const SHOW_ACTIONS = ["show"];
const HELP_ACTIONS = ["show", "all"];
const KB_ACTIONS = ["show", "search"];
const QUERY_ACTIONS = ["schema", "sql"];
const TASK_GET_ALIASES = { get: "get", read: "get", show: "get", view: "get", fetch: "get" };

const TOOL_ACTIONS = {
  tasks: TASK_ACTIONS,
  fleet: FLEET_ACTIONS,
  usage: USAGE_ACTIONS,
  reports: REPORT_ACTIONS,
  setup: SHOW_ACTIONS,
  maintenance: SHOW_ACTIONS,
  help: HELP_ACTIONS,
  kb: KB_ACTIONS,
  query: QUERY_ACTIONS,
};

function unknownToolAction(tool) {
  const actions = TOOL_ACTIONS[tool] || [];
  const label = tool === "tasks" ? "Unknown action" : "Unknown " + tool + " action";
  return label + ".\nValid actions: " + actions.join(", ") + ".";
}

function spoken(view, lines, extra) {
  const opts = extra || {};
  return {
    summary: plainReply(view, lines, {
      summary: opts.summary || "",
      footer: opts.footer,
      preserve: !!opts.preserve,
      keepHeadings: !!opts.keepHeadings,
    }),
    link: null,
    read: !!opts.read,
    data: opts.data,
    task: opts.task,
    write: opts.write,
    deliver: opts.deliver || null,
  };
}

function taskLines(rows, titleOf) {
  const lines = rows.map(row => taskRowLine({
    status: row.status,
    taskNo: row.task_no,
    title: titleOf ? titleOf(row) : row.request,
    who: row.assigned_ai || "inbox",
    from: taskSourceName(row),
  }));
  const legend = taskLegend(rows.map(row => row.status));
  if (legend) lines.push(legend);
  return lines;
}

function compareName(left, right) {
  return String(left || "").localeCompare(String(right || ""), "en", { sensitivity: "base" });
}

export function featuresFor(tool, action, args) {
  if (tool === "tasks" && action === "queue") {
    return ["tasks.queue", "tasks.mode." + normalizeMode(args && args.mode)];
  }
  const feature = {
    "tasks.list": "tasks.list",
    "tasks.get": "tasks.list",
    "tasks.search": "tasks.search",
    "tasks.bulk_get": "tasks.bulk_get",
    "tasks.append": "tasks.append",
    "tasks.update": "tasks.update",
    "tasks.reopen": "tasks.reopen",
    "tasks.results": "tasks.results",
    "tasks.claim": "tasks.claim",
    "tasks.complete": "tasks.complete",
    "tasks.archive": "tasks.archive",
    "tasks.unarchive": "tasks.unarchive",
    "tasks.rebalance": "tasks.rebalance",
    "tasks.note": "tasks.note",
    "fleet.roster": "fleet.roster",
    "fleet.onboard": "fleet.onboard",
    "fleet.rotate": "fleet.rotate",
    "fleet.ping_url": "fleet.ping_url",
    "fleet.deactivate": "fleet.deactivate",
    "fleet.update": "fleet.update",
    "fleet.notifications": "fleet.roster",
    "fleet.set_notifications": "fleet.update",
    "usage.board": "usage.board",
    "usage.mine": "usage.mine",
    "usage.log": "usage.log",
    "reports.save": "reports.save",
    "reports.load": "reports.load",
    "reports.style": "reports.style",
    "setup.show": "setup",
    "maintenance.show": "maintenance",
    "help.show": "help",
    "kb.show": "kb",
    "kb.search": "kb.search",
    "query.schema": "query.schema",
    "query.sql": "query.sql",
  }[tool + "." + action];
  return [feature || tool];
}

export async function runTool(ctx, tool, action, args) {
  assertWritable(ctx);
  if (tool === "query") {
    throw new SiloError(QUERY_DISABLED_CODE, QUERY_DISABLED_MESSAGE);
  }
  if (tool === "tasks" && TASK_GET_ALIASES[action]) action = TASK_GET_ALIASES[action];
  const started = performance.now();
  if (tool === "tasks" && action === "queue" && ctx.actor && ctx.actor.kind === "connection") {
    noteConnectionQueueAttempt(ctx);
  }
  if (tool === "tasks" && action === "queue" && normalizeMode(args && args.mode) === "relay") {
    throw new SiloError("not_available", "Relay mode is not available in this version.");
  }
  if (tool === "tasks" && action === "queue" && ctx.actor && ctx.actor.kind === "connection" && normalizeMode(args && args.mode) === "panel") {
    throw new SiloError("forbidden_field", "A connection cannot set panel mode.");
  }
  if (TOOL_ACTIONS[tool] && TOOL_ACTIONS[tool].indexOf(action) < 0) {
    throw new SiloError("unknown_action", unknownToolAction(tool));
  }
  await assertEntitled(ctx, featuresFor(tool, action, args));
  const result = await perform(ctx, tool, action, args || {});
  const elapsedMs = Math.max(0, Math.round(performance.now() - started));
  await persistSideEffects(ctx, result, elapsedMs);
  markDeliveredResults(ctx, result.deliver);
  return {
    summary: result.summary,
    link: result.link || null,
    data: result.data || {},
    elapsedMs,
    read: !!result.read,
  };
}

async function assertEntitled(ctx, features) {
  for (const feature of features) {
    const enabled = await ctx.shared.featureEnabled(ctx.license.plan_tier, feature);
    if (!enabled) throw new SiloError("not_entitled", "This plan does not include " + feature + ".");
  }
}

async function perform(ctx, tool, action, args) {
  if (tool === "tasks") return performTasks(ctx, action, args);
  if (tool === "fleet") return performFleet(ctx, action, args);
  if (tool === "usage") return performUsage(ctx, action, args);
  if (tool === "reports") return performReports(ctx, action, args);
  if (tool === "maintenance" && action === "show") return health(ctx);
  if (tool === "setup" && action === "show") {
    return spoken("Setup", [
      "Send your Fleetly key as Authorization: Bearer.",
      "Or send it as the X-Fleetly-Key header.",
      "Each license stays in its own store.",
    ], { read: true });
  }
  if (tool === "help" && (action === "show" || action === "all")) return helpText(action, args);
  if (tool === "kb") return performKb(ctx, action, args);
  throw new SiloError("unknown_action", "Unknown action.");
}

const HELP_EVERYDAY = [
  "1. quota board · how full each AI is now",
  "2. my tasks · see what is open right now",
  "3. onboard · add an AI to the fleet",
  "4. roster · see which AIs are connected",
  "5. help · show these commands again",
];

const HELP_MORE = [
  "1. get #N · read the full prompt and result",
  "2. claim #N · take a task and its prompt",
  "3. complete #N · file the finished result",
  "4. results #N · read one finished report",
  "5. assign · send a task to an AI",
  "6. log usage · record how full an AI is",
  "7. reports · save or load a report",
  "8. health check · check this license",
  "9. my usage · this AI's own reading",
  "10. deactivate · turn an AI off",
  "11. results · list finished reports",
  "12. search · find tasks by keyword",
  "13. bulk_get · fetch several tasks",
  "14. append · add a follow-up entry",
  "15. update · change task fields",
  "16. reopen · send a done task back",
];

function helpWantsAll(action, args) {
  if (String(action || "").trim().toLowerCase() === "all") return true;
  const topic = args && (args.topic != null && String(args.topic).trim() !== "" ? args.topic : args.query);
  return String(topic || "").trim().toLowerCase() === "all";
}

function helpText(action, args) {
  if (helpWantsAll(action, args)) {
    return spoken("Help", HELP_MORE, {
      summary: "More commands",
      read: true,
      footer: "Next: say quota board or my tasks",
    });
  }
  return spoken("Help", HELP_EVERYDAY, { read: true });
}

async function performTasks(ctx, action, args) {
  if (action === "claim" || action === "complete") {
    await adoptOwnerConnection(ctx, args, { required: true, allowDefault: true });
  }
  if (action === "list") {
    await adoptOwnerConnection(ctx, args, { required: false, allowDefault: false });
  }
  if (action === "list") return listTasks(ctx, args);
  if (action === "results") return resultTasks(ctx, args);
  if (action === "get") return getTask(ctx, args);
  if (action === "search") return searchTasks(ctx, args);
  if (action === "bulk_get") return bulkGetTasks(ctx, args);
  if (action === "append") return appendTask(ctx, args);
  if (action === "update") return updateTask(ctx, args);
  if (action === "reopen") return reopenTask(ctx, args);
  if (action === "queue") return queueTask(ctx, args);
  if (action === "claim") return claimTask(ctx, args);
  if (action === "complete") return completeTask(ctx, args);
  if (action === "archive") return setArchived(ctx, args, true);
  if (action === "unarchive") return setArchived(ctx, args, false);
  if (action === "rebalance") return rebalance(ctx);
  if (action === "note") return noteTask(ctx, args);
  throw new SiloError("unknown_action", unknownToolAction("tasks"));
}

const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 200;

function listLimit(value) {
  if (value == null || value === "") return LIST_DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return LIST_DEFAULT_LIMIT;
  return Math.min(n, LIST_MAX_LIMIT);
}

function encodeListCursor(row) {
  if (!row) return null;
  return bytesToB64(new TextEncoder().encode(JSON.stringify({
    created_at: row.created_at || "",
    task_no: Number(row.task_no) || 0,
  }))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeListCursor(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  try {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
    const parsed = JSON.parse(new TextDecoder().decode(b64ToBytes(padded)));
    if (!parsed || typeof parsed !== "object") throw new Error("bad");
    const taskNo = Number(parsed.task_no);
    if (!Number.isInteger(taskNo) || taskNo < 1) throw new Error("bad");
    return { created_at: String(parsed.created_at || ""), task_no: taskNo };
  } catch (e) {
    throw new SiloError("bad_cursor", "cursor is not valid.");
  }
}

function queuedWorkingCounts(sql, vendor, cutoff) {
  const filter = assignedAiFilterName(vendor);
  const rows = sql.all(
    `SELECT COALESCE(assigned_ai, 'Unassigned') AS vendor, status, COUNT(*) AS n
     FROM tasks
     WHERE status IN ('inbox', 'working')
       AND (? IS NULL OR created_at >= ?)
       AND (? IS NULL OR lower(assigned_ai) = lower(?))
     GROUP BY assigned_ai, status`,
    [cutoff, cutoff, filter, filter],
  );
  const byAi = {};
  let queued = 0;
  let working = 0;
  for (const row of rows) {
    const name = row.vendor || "Unassigned";
    if (!byAi[name]) byAi[name] = { queued: 0, working: 0, queued_working: 0 };
    const n = Number(row.n) || 0;
    if (row.status === "working") {
      byAi[name].working += n;
      working += n;
    } else {
      byAi[name].queued += n;
      queued += n;
    }
    byAi[name].queued_working = byAi[name].queued + byAi[name].working;
  }
  return { queued, working, queued_working: queued + working, by_ai: byAi };
}

export function taskQueueCounts(ctx, args) {
  requireActor(ctx);
  if (ctx.actor.kind === "connection") {
    throw new SiloError("owner_only", "Only the license owner can read fleet task counts.");
  }
  const vendor = assignedAiFilterName((args && (args.vendor || args.ai)) || null);
  const cutoff = historyCutoffIso(ctx);
  return queuedWorkingCounts(ctx.sql, vendor, cutoff);
}

export async function listTasksPage(ctx, args) {
  requireActor(ctx);
  if (ctx.actor.kind === "connection") {
    throw new SiloError("owner_only", "Only the license owner can page the fleet task list.");
  }
  const vendor = assignedAiFilterName((args && (args.vendor || args.ai)) || null);
  const cutoff = historyCutoffIso(ctx);
  const limit = listLimit(args && args.limit);
  const cursor = decodeListCursor(args && args.cursor);
  const rows = ctx.sql.all(
    `SELECT id, task_no, request, status, assigned_ai, mode, round, category, created_at
     FROM tasks
     WHERE status IN ('inbox', 'working', 'needs_approval', 'blocked')
       AND (? IS NULL OR created_at >= ?)
       AND (? IS NULL OR lower(assigned_ai) = lower(?))
       AND (? IS NULL OR created_at > ? OR (created_at = ? AND task_no > ?))
     ORDER BY created_at, task_no
     LIMIT ?`,
    [cutoff, cutoff, vendor, vendor, cursor ? 1 : null, cursor && cursor.created_at, cursor && cursor.created_at, cursor && cursor.task_no, limit + 1],
  );
  const page = rows.slice(0, limit);
  for (const row of page) row.request = await openText(ctx, "tasks:" + row.id + ":request", row.request);
  const next = rows.length > limit ? encodeListCursor(page[page.length - 1]) : null;
  return {
    tasks: page.map(publicTask),
    next_cursor: next,
    limit,
    counts: queuedWorkingCounts(ctx.sql, vendor, cutoff),
  };
}

async function listTasks(ctx, args) {
  requireActor(ctx);
  if (ctx.actor.on_behalf) {
    await auditOnBehalf(ctx, "list");
    return listConnectionTasks(ctx, args);
  }
  if (ctx.actor.kind === "connection") return listConnectionTasks(ctx, args);
  const vendor = assignedAiFilterName(args.vendor || args.ai || null);
  const cutoff = historyCutoffIso(ctx);
  const limit = listLimit(args.limit);
  const cursor = decodeListCursor(args.cursor);
  const rows = ctx.sql.all(
    `SELECT id, task_no, request, status, assigned_ai, mode, round, category, created_at
     FROM tasks
     WHERE status IN ('inbox', 'working', 'needs_approval', 'blocked')
       AND (? IS NULL OR created_at >= ?)
       AND (? IS NULL OR lower(assigned_ai) = lower(?))
       AND (? IS NULL OR created_at > ? OR (created_at = ? AND task_no > ?))
     ORDER BY created_at, task_no
     LIMIT ?`,
    [cutoff, cutoff, vendor, vendor, cursor ? 1 : null, cursor && cursor.created_at, cursor && cursor.created_at, cursor && cursor.task_no, limit + 1],
  );
  const page = rows.slice(0, limit);
  for (const row of page) row.request = await openText(ctx, "tasks:" + row.id + ":request", row.request);
  const next = rows.length > limit ? encodeListCursor(page[page.length - 1]) : null;
  const counts = queuedWorkingCounts(ctx.sql, vendor, cutoff);
  const who = vendor || "the fleet";
  const summary = page.length
    ? page.length + (page.length === 1 ? " task" : " tasks") + " for " + who
    : "0 tasks for " + who;
  const lines = page.length ? taskLines(page) : ["Nothing is open."];
  for (const row of page) {
    if (row.status !== "blocked") continue;
    const notes = await taskNotes(ctx, row);
    if (notes.length) lines.push("#" + row.task_no + " notes: " + notes.join(" "));
  }
  lines.push("Queued+working: " + counts.queued_working + ".");
  if (next) lines.push("More tasks: pass cursor=" + next + ".");
  if (cutoff && hiddenTaskCount(ctx, cutoff, "('inbox', 'working', 'needs_approval', 'blocked')", vendor)) lines.push(FREE_HISTORY_NOTE);
  const finished = await unackedFleetRequestedResults(ctx, vendor);
  const finishedData = [];
  if (finished.length) {
    lines.push(finished.length + (finished.length === 1 ? " finished task" : " finished tasks") + " assigned to other AIs:");
    for (const row of finished) {
      const resultText = await taskResult(ctx, row);
      const whoAi = row.assigned_ai || "another AI";
      lines.push("#" + row.task_no + " · " + row.status + " · " + whoAi);
      if (row.status === "blocked") {
        const notes = await taskNotes(ctx, row);
        if (notes.length) lines.push("Notes: " + notes.join("\n"));
      }
      lines.push("Result: " + (resultText || "(no result text)"));
      finishedData.push({
        task_no: row.task_no,
        status: row.status,
        assigned_ai: row.assigned_ai,
        requested_by: row.created_by_vendor || "",
        result_md: resultText || null,
      });
    }
  }
  return spoken("My Tasks", lines, {
    summary: finished.length
      ? summary + ", " + finished.length + " finished task" + (finished.length === 1 ? "" : "s") + " assigned to other AIs"
      : summary,
    read: true,
    footer: next ? "Next: say my tasks with the cursor, or claim #N" : "Next: say claim #N or get #N",
    data: {
      tasks: page.map(publicTask),
      next_cursor: next,
      limit,
      counts,
      finished_requested: finishedData,
    },
    write: finished.length ? { stage: "list", status: "open", task_category: "ops", vendor: vendor || "" } : null,
    deliver: finished.map(row => row.id),
  });
}

async function resultTasks(ctx, args) {
  if (taskLookup(args)) return oneResult(ctx, args);
  const vendor = ctx.actor.kind === "connection" ? assignedAiFilterName(ctx.actor.vendor) : null;
  const cutoff = historyCutoffIso(ctx);
  const rows = ctx.sql.all(
    `SELECT id, task_no, request, status, assigned_ai, result_md, completed_at, created_at
     FROM tasks
     WHERE status = 'done'
       AND (? IS NULL OR created_at >= ?)
       AND (? IS NULL OR lower(assigned_ai) = lower(?))
     ORDER BY completed_at DESC
     LIMIT 20`,
    [cutoff, cutoff, vendor, vendor],
  );
  for (const row of rows) {
    row.result_md = await openText(ctx, "tasks:" + row.id + ":result_md", row.result_md);
    row.request = await openText(ctx, "tasks:" + row.id + ":request", row.request);
  }
  const summary = rows.length
    ? rows.length + " done task" + (rows.length === 1 ? "" : "s")
    : "0 done tasks";
  const lines = rows.length
    ? taskLines(rows, row => row.result_md || row.request)
    : ["Nothing finished yet."];
  if (cutoff && hiddenTaskCount(ctx, cutoff, "('done')", vendor)) lines.push(FREE_HISTORY_NOTE);
  return spoken("Results", lines, {
    summary,
    read: true,
    footer: "Next: say results #N or get #N for the full report",
    data: { tasks: rows.map(row => ({ task_no: row.task_no, assigned_ai: row.assigned_ai, summary: clip(row.result_md || "", 180) })) },
  });
}

async function getTask(ctx, args) {
  requireActor(ctx);
  if (bulkTaskNos(args).length > 1) return bulkGetTasks(ctx, args);
  const task = requireTask(ctx, args);
  assertTaskReadable(ctx, task);
  if (!taskInsideHistory(ctx, task)) return historyLockedReply(task.task_no);
  const packed = await packTask(ctx, task);
  const lines = [
    "Status: " + (packed.status || "open"),
    "Assignee: " + (packed.assigned_ai || "inbox"),
  ];
  const completed = completedLabel(task);
  if (completed) lines.push("Completed: " + completed);
  pushLabeled(lines, "Prompt", packed.request);
  if (packed.notes.length) pushLabeled(lines, "Notes", packed.notes.join("\n"));
  if (packed.result_md) pushLabeled(lines, "Result", packed.result_md);
  for (const entry of packed.appends) lines.push(entry.block);
  return spoken("Task #" + task.task_no, lines, {
    read: true,
    preserve: true,
    keepHeadings: true,
    footer: "Next: say my tasks or results",
    data: packed,
  });
}

async function oneResult(ctx, args) {
  requireActor(ctx);
  const task = requireTask(ctx, args);
  assertTaskReadable(ctx, task);
  if (!taskInsideHistory(ctx, task)) return historyLockedReply(task.task_no);
  const promptText = await taskPrompt(ctx, task);
  const resultText = await taskResult(ctx, task);
  const who = task.assigned_ai || "inbox";
  const lines = ["#" + task.task_no + " · " + who + " · " + (task.status || "open")];
  const completed = completedLabel(task);
  if (completed) lines.push("Completed: " + completed);
  pushLabeled(lines, "Prompt", promptText);
  pushLabeled(lines, "Result", resultText);
  const appends = await taskAppends(ctx, task);
  for (const entry of appends) lines.push(entry.block);
  return spoken("Results", lines, {
    read: true,
    preserve: true,
    keepHeadings: true,
    summary: "Task " + task.task_no,
    footer: "Next: say my tasks or help",
    data: {
      task_no: task.task_no,
      status: task.status,
      assigned_ai: task.assigned_ai,
      request: promptText,
      result_md: resultText,
      completed_at: task.completed_at || null,
      appends,
    },
  });
}

function pushLabeled(lines, label, text) {
  const value = String(text || "");
  if (!value) return;
  lines.push(label + ": " + value);
}

function completedLabel(task) {
  if (!task || !task.completed_at) return "";
  return formatEt(task.completed_at) || String(task.completed_at);
}

function assertTaskReadable(ctx, task) {
  if (taskVisibleToActor(ctx, task)) return;
  throw new SiloError(
    "not_found",
    "No task with that task_no. Pass task_no, \"#N\", or id. List tasks to see what is open.",
  );
}

function taskVisibleToActor(ctx, task) {
  if (!ctx.actor) return false;
  if (ctx.actor.kind === "owner") return true;
  if (ctx.actor.kind !== "connection") return false;
  if (task.claimed_by_connection && task.claimed_by_connection === ctx.actor.connection_id) return true;
  if (task.assigned_connection && task.assigned_connection === ctx.actor.connection_id) return true;
  if (!task.assigned_connection && namesMatch(task.assigned_ai, ctx.actor.vendor)) return true;
  // The AI that queued a task for another AI can read that task and its result.
  if (task.created_by_connection && task.created_by_connection === ctx.actor.connection_id) return true;
  return false;
}

async function taskPrompt(ctx, task) {
  const request = await openTaskField(ctx, task, "request");
  const prompt = await openTaskField(ctx, task, "prompt");
  if (prompt && prompt.length >= request.length) return prompt;
  return request || prompt;
}

async function openTaskField(ctx, task, field) {
  const stored = task[field];
  if (stored == null || stored === "") return "";
  return String(await openText(ctx, "tasks:" + task.id + ":" + field, stored) || "");
}

async function taskResult(ctx, task) {
  if (task.result_r2_key && ctx.blobs && typeof ctx.blobs.get === "function") {
    try {
      const bytes = await ctx.blobs.get(task.result_r2_key);
      if (bytes && bytes.length) return new TextDecoder().decode(bytes);
    } catch (e) { /* the sealed inline copy is the fallback */ }
  }
  if (!task.result_md) return "";
  return String(await openText(ctx, "tasks:" + task.id + ":result_md", task.result_md) || "");
}

async function taskNotes(ctx, task) {
  const rows = ctx.sql.all(
    `SELECT id, body_md FROM notes WHERE task_id = ? ORDER BY created_at`,
    [task.id],
  );
  const notes = [];
  for (const row of rows) {
    const body = await openText(ctx, "notes:" + row.id + ":body_md", row.body_md);
    if (body) notes.push(String(body));
  }
  return notes;
}

function rosterShowsInactive(args) {
  if (!args) return false;
  if (flagOn(args.include_inactive) || flagOn(args.all)) return true;
  return String(args.scope || "").trim().toLowerCase() === "all";
}

function flagOn(value) {
  if (value === true || value === 1) return true;
  const text = String(value == null ? "" : value).trim().toLowerCase();
  return text === "true" || text === "1" || text === "yes";
}

function rosterDispatch(row) {
  const method = String(row.connect_method || "").trim().toLowerCase();
  if (method === "webhook" || method === "push") return method;
  if (row.webhook_url) return "webhook";
  if (row.wakeable) return "push";
  return "";
}

async function queueTask(ctx, args) {
  if (ctx.actor && ctx.actor.kind === "connection") return queueTaskFromConnection(ctx, args);
  requireOwner(ctx);
  const mode = normalizeMode(args.mode);
  if (mode === "relay") {
    throw new SiloError("not_available", "Relay mode is not available in this version.");
  }
  const request = clip(requiredText(args.request || args.prompt, "request_required", "A request is required."), 8000);
  const prompt = args.prompt ? clip(args.prompt, 16000) : request;
  const hash = await lookupHash(ctx, request);
  if (!args.force) {
    const existing = ctx.sql.all(
      `SELECT * FROM tasks WHERE request_hash = ? AND parent_task_id IS NULL
       AND status IN ('inbox', 'working', 'needs_approval', 'scheduled') LIMIT 1`,
      [hash],
    );
    if (existing[0]) {
      return spoken("Queued", ["Task " + existing[0].task_no + " is already open."], {
        data: { task_no: existing[0].task_no, id: existing[0].id, deduped: true },
      });
    }
  }
  await assertMonthlyTaskCap(ctx);
  const now = ctx.now();
  const scheduled = args.next_run_at && String(args.next_run_at) > now;
  const needsApproval = !!args.needs_approval;
  const recurring = args.recurrence_rule === "daily" || args.recurrence_rule === "weekly";
  const pastOneTime = args.next_run_at && String(args.next_run_at) <= now && !recurring;
  let status = "inbox";
  if (needsApproval) status = "needs_approval";
  else if (scheduled) status = "scheduled";
  const category = normalizeCategory(args.category || args.type);
  const base = {
    request,
    prompt,
    expanded_by: args.prompt && args.prompt !== request ? (clip(args.expanded_by || "owner", 40)) : "verbatim",
    mode,
    round: 1,
    required_tags: JSON.stringify(asList(args.required_tags)),
    routing_reason: clip(args.routing_reason || (mode === "panel" ? "panel" : "owner"), 200),
    category,
    task_type: args.type ? clip(args.type, 80) : null,
    status,
    created_at: now,
    requested_at: now,
    request_hash: hash,
    needs_approval: needsApproval ? 1 : 0,
    approved_at: needsApproval ? null : now,
    recurrence_rule: args.recurrence_rule ? clip(args.recurrence_rule, 40) : null,
    next_run_at: pastOneTime && !needsApproval ? null : (args.next_run_at || null),
    est_grok_units_saved: numberOrNull(args.est_grok_units_saved),
    external_ref: args.external_ref ? clip(args.external_ref, 200) : null,
    channel: ctx.license.channel,
    prompt_len: prompt.length,
    retain_until: addDaysIso(now, storageRetentionDays(ctx)),
  };

  if (mode === "panel") {
    const assignees = panelAssignees(ctx, args);
    const requester = await ownerNamedRequester(ctx, args.requested_by);
    if (requester && assignees.some(vendor => namesMatch(vendor, requester.vendor))) {
      throw new SiloError("self_assignment", "requested_by cannot be the same AI as an assignee.");
    }
    const requesterFields = requester
      ? { created_by_connection: requester.id, routing_reason: clip("ai:" + (requester.vendor || "connection"), 200) }
      : {};
    for (const vendor of assignees) await assertHeadlessQueueAllowed(ctx, vendor);
    const parentPrepared = await prepareTask(ctx, Object.assign({}, base, { assigned_ai: null, mode: "panel" }, requesterFields));
    const childPrepared = [];
    for (const vendor of assignees) {
      childPrepared.push(await prepareTask(ctx, Object.assign({}, base, {
        assigned_ai: vendor,
        parent_task_id: parentPrepared.id,
        mode: "single",
        routing_reason: requester ? requesterFields.routing_reason : "panel",
        request_hash: null,
      }, requester ? { created_by_connection: requester.id } : {})));
    }
    const created = ctx.sql.transaction(() => {
      const parent = commitTask(ctx, parentPrepared);
      const children = childPrepared.map(row => commitTask(ctx, row));
      return { parent, children };
    });
    for (const child of created.children) await enqueueHeadlessOrBlock(ctx, child);
    return spoken("Queued", [
      "Queued panel task " + created.parent.task_no + " for " + assignees.join(", ") + ".",
    ], {
      data: { task_no: created.parent.task_no, id: created.parent.id, assignees },
      task: created.parent,
      write: { stage: "queue", status, task_category: category, vendor: assignees[0] || "" },
    });
  }

  const assignment = await ownerAssignment(ctx, args.assigned_ai || args.assigned_to || args.ai || args.vendor || null);
  await assertHeadlessQueueAllowed(ctx, assignment.assigned_ai);
  // Owner-level queue on behalf of an AI: only when the call names the
  // requesting AI in requested_by. Owner queues without it stay unattributed.
  const requester = await ownerNamedRequester(ctx, args.requested_by);
  if (requester && ownerRequestIsSelf(assignment, requester)) {
    throw new SiloError("self_assignment", "requested_by cannot be the same AI as the assignee.");
  }
  const prepared = await prepareTask(ctx, Object.assign({}, base, assignment, requester
    ? { created_by_connection: requester.id, routing_reason: clip('ai:' + (requester.vendor || 'connection'), 200) }
    : {}));
  const task = commitTask(ctx, prepared);
  await addEntry(ctx, task, "request", request);
  await enqueueHeadlessOrBlock(ctx, task);
  return spoken("Queued", [
    "Queued task " + task.task_no + (task.assigned_ai ? " for " + task.assigned_ai : "") + ".",
  ], {
    data: { task_no: task.task_no, id: task.id, status: task.status },
    task,
    write: { stage: "queue", status: task.status, task_category: category, vendor: task.assigned_ai || "" },
  });
}

async function listConnectionTasks(ctx, args) {
  const vendor = ctx.actor.vendor;
  const assignedName = assignedAiFilterName(vendor);
  const cutoff = historyCutoffIso(ctx);
  const limit = listLimit(args && args.limit);
  const cursor = decodeListCursor(args && args.cursor);
  const rows = ctx.sql.all(
    `SELECT t.id, t.task_no, t.request, t.status, t.assigned_ai, t.mode, t.round, t.category, t.created_at,
            t.created_by_connection, c.vendor AS created_by_vendor
     FROM tasks t
     LEFT JOIN connections c ON c.id = t.created_by_connection
     WHERE t.status IN ('inbox', 'working', 'needs_approval')
       AND (? IS NULL OR t.created_at >= ?)
       AND (
         t.assigned_connection = ?
         OR (t.assigned_connection IS NULL AND lower(t.assigned_ai) = lower(?))
       )
       AND (? IS NULL OR t.created_at > ? OR (t.created_at = ? AND t.task_no > ?))
     ORDER BY t.created_at, t.task_no
     LIMIT ?`,
    [cutoff, cutoff, ctx.actor.connection_id, assignedName, cursor ? 1 : null, cursor && cursor.created_at, cursor && cursor.created_at, cursor && cursor.task_no, limit + 1],
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  rows.length = 0;
  for (const row of page) rows.push(row);
  const nextCursor = hasMore ? encodeListCursor(page[page.length - 1]) : null;
  for (const row of rows) row.request = await openText(ctx, "tasks:" + row.id + ":request", row.request);
  bumpChecks(ctx, rows.length === 0);
  const who = vendor || "the fleet";
  const summary = rows.length
    ? rows.length + (rows.length === 1 ? " task" : " tasks") + " for " + who
    : "0 tasks for " + who;
  const lines = rows.length ? taskLines(rows) : ["Nothing is open."];
  if (cutoff) {
    const hidden = ctx.sql.all(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE status IN ('inbox', 'working', 'needs_approval')
         AND created_at < ?
         AND (
           assigned_connection = ?
           OR (assigned_connection IS NULL AND lower(assigned_ai) = lower(?))
         )`,
      [cutoff, ctx.actor.connection_id, assignedName],
    );
    if (Number(hidden[0] && hidden[0].n || 0) > 0) lines.push(FREE_HISTORY_NOTE);
  }
  // Requester callback: finished tasks this AI queued for other AIs.
  const finished = await unackedRequestedResults(ctx);
  const finishedData = [];
  if (finished.length) {
    lines.push(finished.length + (finished.length === 1 ? " finished task" : " finished tasks") + " you assigned to other AIs:");
    for (const row of finished) {
      const resultText = await taskResult(ctx, row);
      const who = row.assigned_ai || "another AI";
      lines.push("#" + row.task_no + " · " + row.status + " · " + who);
      if (row.status === "blocked") {
        const notes = await taskNotes(ctx, row);
        if (notes.length) lines.push("Notes: " + notes.join("\n"));
      }
      lines.push("Result: " + (resultText || "(no result text)"));
      finishedData.push({
        task_no: row.task_no,
        status: row.status,
        assigned_ai: row.assigned_ai,
        requested_by: ctx.actor.vendor || "",
        result_md: resultText || null,
      });
    }
  }
  const openSummary = rows.length
    ? rows.length + (rows.length === 1 ? " task" : " tasks") + " for " + who
    : "0 tasks for " + who;
  const counts = queuedWorkingCounts(ctx.sql, vendor, cutoff);
  lines.push("Queued+working: " + counts.queued_working + ".");
  if (nextCursor) lines.push("More tasks: pass cursor=" + nextCursor + ".");
  return spoken("My Tasks", lines, {
    summary: finished.length
      ? openSummary + ", " + finished.length + " finished task" + (finished.length === 1 ? "" : "s") + " you assigned"
      : summary,
    read: true,
    footer: nextCursor ? "Next: say my tasks with the cursor, or claim #N" : "Next: say claim #N or get #N",
    data: {
      tasks: rows.map(row => {
        const task = publicTask(row);
        const from = taskSourceName(row);
        if (from) task.from_ai = from;
        return task;
      }),
      finished_requested: finishedData,
      unacked_done_count: countUnackedRequestedResults(ctx.sql, ctx.actor.connection_id, cutoff),
      counts,
      next_cursor: nextCursor,
      limit,
    },
    write: {
      stage: "list",
      status: "open",
      task_category: "ops",
      vendor: ctx.actor.vendor,
    },
    deliver: finished.map(row => row.id),
  });
}

function taskSourceName(row) {
  if (!row || !row.created_by_connection) return "";
  return row.created_by_vendor || "another AI";
}

function rejectConnectionQueueFields(args) {
  for (const key of Object.keys(args || {})) {
    const value = args[key];
    if (value == null || value === "" || value === false) continue;
    if (CONNECTION_QUEUE_FIELDS.has(key)) continue;
    if (key === "mode") {
      if (normalizeMode(value) === "single") continue;
      throw new SiloError("forbidden_field", "A connection cannot set panel mode.");
    }
    throw new SiloError("forbidden_field", "A connection cannot set " + key + ".");
  }
}

// A display name stays in assigned_ai. Claim still matches that name the
// way PR #14 does. A value that is an active connection id on this license
// is stored as that connection: the vendor name plus the id.
// Resolves requested_by on an owner-level queue to one active connection.
async function ownerNamedRequester(ctx, raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  const resolved = await resolveAssignee(ctx, text);
  if (!resolved.assignee) {
    throw new SiloError('requester_rejected', 'requested_by must name one active AI on this license. ' + (resolved.error || ''));
  }
  return resolved.assignee;
}

async function ownerAssignment(ctx, raw) {
  const text = String(raw || "").trim();
  if (!text) return { assigned_ai: null, assigned_connection: null };
  const byId = ctx.sql.all(
    `SELECT id, vendor, status FROM connections WHERE id = ?`,
    [text],
  )[0];
  if (byId && await connectionOnThisLicense(ctx, byId)) {
    return { assigned_ai: clip(canonicalHostedName(byId.vendor) || byId.vendor, 80), assigned_connection: byId.id };
  }
  return { assigned_ai: clip(canonicalHostedName(text), 80), assigned_connection: null };
}

function ownerRequestIsSelf(assignment, requester) {
  if (!assignment || !requester) return false;
  if (assignment.assigned_connection && assignment.assigned_connection === requester.id) return true;
  if (assignment.assigned_ai && namesMatch(assignment.assigned_ai, requester.vendor)) return true;
  return false;
}

async function connectionOnThisLicense(ctx, row) {
  if (!row || row.status !== "active") return false;
  if (!ctx.shared || typeof ctx.shared.connectionForLicense !== "function") return false;
  const remote = await ctx.shared.connectionForLicense(ctx.license.id, row.id);
  return !!(remote && remote.status === "active" && remote.license_id === ctx.license.id);
}

// An id is exact. A display name is the vendor, case-insensitive, and only
// when one active connection on this license has that name.
async function resolveAssignee(ctx, raw) {
  const text = String(raw || "").trim();
  if (!text) {
    return { error: "assigned_ai must name an active connection on this license.", reason: "missing" };
  }
  const byId = ctx.sql.all(
    `SELECT id, vendor, status FROM connections WHERE id = ?`,
    [text],
  )[0];
  if (byId) {
    if (await connectionOnThisLicense(ctx, byId)) return { assignee: byId };
    return { error: "assigned_ai must be an active connection id on this license.", reason: "other_license" };
  }
  const named = connectionRowsForName(ctx, canonicalHostedName(text) || text);
  const matches = [];
  for (const row of named) {
    if (await connectionOnThisLicense(ctx, row)) matches.push(row);
  }
  const choices = await activeConnectionChoices(ctx);
  if (matches.length === 1) return { assignee: matches[0] };
  if (matches.length > 1) {
    return {
      error: '"' + text + '" matches more than one active connection. Active connections: ' + choices + ".",
      reason: "ambiguous",
    };
  }
  return {
    error: 'No active connection named "' + text + '". Active connections: ' + choices + ".",
    reason: "missing",
  };
}

function connectionSelector(args, explicitOnly) {
  const source = args || {};
  if (source.connection_id != null && String(source.connection_id).trim()) {
    return { value: String(source.connection_id).trim(), strict: true };
  }
  if (source.name != null && String(source.name).trim()) {
    return { value: String(source.name).trim(), strict: true };
  }
  if (explicitOnly) return null;
  const vendor = source.vendor != null && String(source.vendor).trim()
    ? String(source.vendor).trim()
    : (source.ai != null && String(source.ai).trim() ? String(source.ai).trim() : "");
  if (vendor) return { value: vendor, strict: false };
  return null;
}

function behalfMessage(resolved, selector) {
  const lead = "Pass connection_id, or use the AI's connection key.";
  if (selector && selector.strict && resolved && resolved.reason === "other_license") {
    return lead + " That connection is not on this license.";
  }
  if (resolved && resolved.error) return lead + " " + resolved.error;
  return lead;
}

async function soleActiveConnection(ctx) {
  const rows = ctx.sql.all(
    `SELECT id, vendor, status FROM connections WHERE status = 'active' ORDER BY id`,
  );
  const active = [];
  for (const row of rows) {
    if (await connectionOnThisLicense(ctx, row)) active.push(row);
  }
  return active.length === 1 ? active[0] : null;
}

// Owner keys have no connection id. Claim and complete can act as one
// connection on this license, including the single-connection default.
// List and usage.mine adopt only when connection_id or name is passed.
// A connection key keeps its own id.
async function adoptOwnerConnection(ctx, args, options) {
  if (!ctx.actor || ctx.actor.kind !== "owner" || ctx.actor.on_behalf) return;
  const opts = options || {};
  const picked = connectionSelector(args, !!opts.explicitOnly);
  let assignee = null;
  if (picked) {
    const resolved = await resolveAssignee(ctx, picked.value);
    if (!resolved.assignee) {
      throw new SiloError("assignee_rejected", behalfMessage(resolved, picked));
    }
    assignee = resolved.assignee;
  } else if (opts.allowDefault) {
    assignee = await soleActiveConnection(ctx);
  }
  if (!assignee) {
    if (opts.required) {
      const choices = await activeConnectionChoices(ctx);
      throw new SiloError(
        "connection_required",
        "Pass connection_id, or use the AI's connection key. Active connections: " + choices + ".",
      );
    }
    return;
  }
  ctx.actor = {
    kind: "owner",
    connection_id: assignee.id,
    vendor: assignee.vendor,
    on_behalf: true,
    on_behalf_of: assignee.id,
  };
}

function actingFor(ctx) {
  if (!ctx.actor || !ctx.actor.connection_id) return null;
  if (ctx.actor.kind === "connection") {
    return { id: ctx.actor.connection_id, vendor: ctx.actor.vendor || "", on_behalf: false };
  }
  if (ctx.actor.on_behalf) {
    return { id: ctx.actor.connection_id, vendor: ctx.actor.vendor || "", on_behalf: true };
  }
  return null;
}

function onBehalfHistory(ctx, action) {
  const vendor = ctx.actor.vendor || "AI";
  return "actor=owner on_behalf_of=" + vendor + " (" + ctx.actor.connection_id + ") action=" + action;
}

async function auditOnBehalf(ctx, action) {
  if (!ctx.actor || !ctx.actor.on_behalf) return;
  if (!ctx.shared || typeof ctx.shared.audit !== "function") {
    throw new SiloError("audit_unavailable", "The audit chain is not available.");
  }
  await ctx.shared.audit({
    id: ulid(),
    operator_name: "owner",
    action: "tasks." + action,
    target_ref: ctx.actor.on_behalf_of || ctx.actor.connection_id,
    result: "on_behalf",
    ip_hash: "",
    created_at: ctx.now(),
  });
}

async function finishOnBehalf(ctx, action, task, undo) {
  if (!ctx.actor || !ctx.actor.on_behalf) return;
  let entryId = null;
  try {
    if (task) entryId = await addEntry(ctx, task, "note", onBehalfHistory(ctx, action));
    await auditOnBehalf(ctx, action);
  } catch (err) {
    if (entryId) ctx.sql.run(`DELETE FROM entries WHERE id = ?`, [entryId]);
    if (undo) undo();
    throw err;
  }
}

async function connectionLabel(ctx, connectionId) {
  if (!connectionId) return null;
  const row = ctx.sql.all(
    `SELECT id, vendor, status FROM connections WHERE id = ?`,
    [String(connectionId)],
  )[0];
  if (!row || !(await connectionOnThisLicense(ctx, row))) return null;
  return { id: row.id, vendor: row.vendor || "AI" };
}

function connectionRowsForName(ctx, vendor) {
  const names = hostedNameVariants(vendor);
  const source = names.length ? names : [String(vendor || "").trim()].filter(Boolean);
  const rows = [];
  const seen = new Set();
  for (const name of source) {
    const found = ctx.sql.all(
      `SELECT id, vendor, status FROM connections WHERE lower(vendor) = lower(?) ORDER BY id`,
      [name],
    );
    for (const row of found) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }
  return rows;
}

async function uniqueNamedConnection(ctx, vendor) {
  const text = String(vendor || "").trim();
  if (!text) return null;
  const named = connectionRowsForName(ctx, text);
  const matches = [];
  for (const row of named) {
    if (await connectionOnThisLicense(ctx, row)) matches.push(row);
  }
  return matches.length === 1 ? { id: matches[0].id, vendor: matches[0].vendor || "AI" } : null;
}

async function assigneePhrase(ctx, task) {
  if (task.assigned_connection) {
    const label = await connectionLabel(ctx, task.assigned_connection);
    if (label) return label.vendor + " (" + label.id + ")";
    return "";
  }
  const named = await uniqueNamedConnection(ctx, task.assigned_ai);
  if (named) return named.vendor + " (" + named.id + ")";
  return task.assigned_ai ? String(task.assigned_ai) : "";
}

async function claimerPhrase(ctx, connectionId) {
  const label = await connectionLabel(ctx, connectionId);
  return label ? label.vendor + " (" + label.id + ")" : "";
}

async function activeConnectionChoices(ctx) {
  const rows = ctx.sql.all(
    `SELECT id, vendor, status FROM connections WHERE status = 'active' ORDER BY vendor, id`,
  );
  const names = [];
  for (const row of rows) {
    if (await connectionOnThisLicense(ctx, row)) names.push((row.vendor || "AI") + " (" + row.id + ")");
  }
  return names.length ? names.join(", ") : "none";
}

// Depth follows tasks assigned to this connection. assigned_connection is set
// once at queue time. Claim, the stuck sweep, and another-round notes clear
// claimed_by_connection and must not be the chain source.
function connectionChainParent(ctx) {
  const rows = ctx.sql.all(
    `SELECT id, chain_depth FROM tasks
     WHERE assigned_connection = ?
       AND chain_depth IS NOT NULL
     ORDER BY chain_depth DESC, created_at DESC
     LIMIT 1`,
    [ctx.actor.connection_id],
  );
  return rows[0] || null;
}

function connectionOpenTasks(ctx) {
  const rows = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM tasks
     WHERE created_by_connection = ?
       AND status NOT IN ('done', 'archived', 'expired')`,
    [ctx.actor.connection_id],
  );
  return Number(rows[0] && rows[0].n || 0);
}

function noteConnectionQueueAttempt(ctx) {
  const since = new Date(Date.parse(ctx.now()) - CONNECTION_QUEUE_WINDOW_MS).toISOString();
  const rows = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM connection_queue_attempts
     WHERE connection_id = ? AND created_at >= ?`,
    [ctx.actor.connection_id, since],
  );
  if (Number(rows[0] && rows[0].n || 0) >= CONNECTION_QUEUE_LIMIT) {
    throw new SiloError("rate_limited", "A connection can queue " + CONNECTION_QUEUE_LIMIT + " tasks per hour.");
  }
  ctx.sql.run(
    `INSERT INTO connection_queue_attempts (id, connection_id, created_at) VALUES (?, ?, ?)`,
    [ulid(), ctx.actor.connection_id, ctx.now()],
  );
}

async function queueTaskFromConnection(ctx, args) {
  requireActor(ctx);
  rejectConnectionQueueFields(args);
  if (!ctx.shared || typeof ctx.shared.audit !== "function") {
    throw new SiloError("audit_unavailable", "The audit chain is not available.");
  }
  const resolved = await resolveAssignee(ctx, args.assigned_ai);
  if (!resolved.assignee) {
    throw new SiloError("assignee_rejected", resolved.error);
  }
  const assignee = resolved.assignee;
  if (assignee.id === ctx.actor.connection_id) {
    throw new SiloError("self_assignment", "A connection cannot assign a task to itself.");
  }
  await assertHeadlessQueueAllowed(ctx, assignee.vendor);
  const request = clip(requiredText(args.request || args.prompt, "request_required", "A request is required."), 8000);
  const prompt = args.prompt ? clip(String(args.prompt), 16000) : request;
  const hash = await lookupHash(ctx, request);
  const existing = ctx.sql.all(
    `SELECT * FROM tasks
     WHERE request_hash = ?
       AND created_by_connection = ?
       AND status IN ('inbox', 'working', 'needs_approval', 'scheduled')
     LIMIT 1`,
    [hash, ctx.actor.connection_id],
  );
  if (existing[0]) {
    return spoken("Queued", ["Task " + existing[0].task_no + " is already open."], {
      data: { task_no: existing[0].task_no, id: existing[0].id, deduped: true },
    });
  }
  await assertMonthlyTaskCap(ctx);
  if (connectionOpenTasks(ctx) >= CONNECTION_OPEN_CAP) {
    throw new SiloError("open_cap", "A connection can have " + CONNECTION_OPEN_CAP + " open tasks.");
  }
  const parent = connectionChainParent(ctx);
  const chainDepth = parent ? Number(parent.chain_depth) + 1 : 1;
  if (chainDepth > CONNECTION_CHAIN_MAX) {
    throw new SiloError("chain_depth", "AI-to-AI task chains stop at depth " + CONNECTION_CHAIN_MAX + ".");
  }
  const now = ctx.now();
  const category = normalizeCategory(args.category || args.type);
  const callerVendor = String(ctx.actor.vendor || "");
  const prepared = await prepareTask(ctx, {
    request,
    prompt,
    expanded_by: prompt !== request ? clip(callerVendor, 40) : "verbatim",
    mode: "single",
    round: 1,
    required_tags: null,
    routing_reason: clip("ai:" + callerVendor, 200),
    category,
    task_type: args.type ? clip(args.type, 80) : null,
    status: "inbox",
    created_at: now,
    requested_at: now,
    request_hash: hash,
    needs_approval: 0,
    approved_at: now,
    recurrence_rule: null,
    next_run_at: null,
    est_grok_units_saved: null,
    external_ref: null,
    channel: ctx.license.channel,
    prompt_len: prompt.length,
    retain_until: addDaysIso(now, storageRetentionDays(ctx)),
    assigned_ai: clip(assignee.vendor, 80),
    assigned_connection: assignee.id,
    created_by_connection: ctx.actor.connection_id,
    chain_parent_id: parent ? parent.id : null,
    chain_depth: chainDepth,
  });
  const task = commitTask(ctx, prepared);
  await addEntry(ctx, task, "request", request);
  try {
    await ctx.shared.audit({
      id: ulid(),
      operator_name: "connection",
      action: "tasks.queue",
      target_ref: ctx.actor.connection_id,
      result: "ok",
      ip_hash: "",
      created_at: now,
    });
  } catch (err) {
    ctx.sql.run(`DELETE FROM entries WHERE task_id = ?`, [task.id]);
    ctx.sql.run(`DELETE FROM tasks WHERE id = ?`, [task.id]);
    throw err;
  }
  const stored = reload(ctx, task.id);
  await enqueueHeadlessOrBlock(ctx, stored);
  return spoken("Queued", [
    "Queued task " + stored.task_no + (stored.assigned_ai ? " for " + stored.assigned_ai : "") + ".",
  ], {
    data: { task_no: stored.task_no, id: stored.id, status: stored.status },
    task: stored,
    write: { stage: "queue", status: stored.status, task_category: category, vendor: stored.assigned_ai || "" },
  });
}

async function claimTask(ctx, args) {
  const acting = actingFor(ctx);
  if (!acting) {
    throw new SiloError("connection_only", "Pass connection_id, or use the AI's connection key.");
  }
  const task = requireTask(ctx, args);
  if (!taskInsideHistory(ctx, task)) throw new SiloError("history_window", FREE_HISTORY_NOTE);
  if (task.status !== "inbox") throw new SiloError("not_claimable", await notClaimableMessage(ctx, task));
  if (task.needs_approval && !task.approved_at) throw new SiloError("needs_approval", "That task is waiting for approval.");
  if (task.assigned_connection) {
    if (task.assigned_connection !== acting.id) {
      throw new SiloError("not_assigned", await assignedElsewhereMessage(ctx, task));
    }
  } else if (task.assigned_ai && !namesMatch(task.assigned_ai, acting.vendor)) {
    throw new SiloError("not_assigned", await assignedElsewhereMessage(ctx, task));
  }
  const now = ctx.now();
  const days = storageRetentionDays(ctx);
  const before = {
    status: task.status,
    assigned_ai: task.assigned_ai,
    claimed_by_connection: task.claimed_by_connection,
    claimed_at: task.claimed_at,
    retrieved_at: task.retrieved_at,
    started_at: task.started_at,
    retain_until: task.retain_until,
    assigned_connection: task.assigned_connection,
  };
  const patch = {
    status: "working",
    assigned_ai: task.assigned_ai || acting.vendor,
    claimed_by_connection: acting.id,
    claimed_at: now,
    retrieved_at: now,
    started_at: now,
    retain_until: addDaysIso(now, days),
  };
  if (task.chain_depth != null && task.assigned_connection == null) {
    patch.assigned_connection = acting.id;
  }
  updateRow(ctx.sql, "tasks", task.id, patch);
  const updated = reload(ctx, task.id);
  await finishOnBehalf(ctx, "claim", updated, () => {
    updateRow(ctx.sql, "tasks", task.id, before);
  });
  const from = sourceVendor(ctx, updated);
  const promptText = await taskPrompt(ctx, updated);
  const notes = await taskNotes(ctx, updated);
  const data = { task_no: updated.task_no, status: "working", request: promptText };
  if (from) data.from_ai = from;
  const summary = acting.on_behalf
    ? "Claimed task " + updated.task_no + " on behalf of " + acting.vendor + "."
    : "Claimed task " + updated.task_no + (from ? " from " + from : "") + ".";
  const lines = [
    summary,
    "Assignee: " + (updated.assigned_ai || acting.vendor || "inbox"),
    "Status: working",
  ];
  if (notes.length) lines.push("Notes: " + notes.join("\n"));
  lines.push("Prompt: " + promptText);
  return spoken("Claimed", lines, {
    preserve: true,
    data,
    task: updated,
    write: { stage: "claim", status: "working", task_category: updated.category, vendor: acting.vendor },
  });
}

async function notClaimableMessage(ctx, task) {
  const status = task.status || "unknown";
  if (status === "working") {
    const who = await claimerPhrase(ctx, task.claimed_by_connection);
    const claimed = who ? "already claimed by " + who : "already claimed";
    return "That task is not waiting to be claimed. It is working, " + claimed + ". That AI can complete it, or the owner can complete it on that AI's behalf.";
  }
  if (status === "done") {
    return await alreadyCompleteMessage(ctx, task);
  }
  if (status === "archived") {
    return "That task is not waiting to be claimed. It is archived. The owner can unarchive it.";
  }
  if (status === "needs_approval") {
    return "That task is not waiting to be claimed. It is needs_approval. The owner approves it before anyone claims it.";
  }
  if (status === "scheduled") {
    return "That task is not waiting to be claimed. It is scheduled. It enters the inbox at its next run.";
  }
  if (status === "expired") {
    return "That task is not waiting to be claimed. It is expired. Queue a new task.";
  }
  if (status === "blocked") {
    return "That task is not waiting to be claimed. It is blocked. Read the note, then update or queue a new task.";
  }
  return "That task is not waiting to be claimed. It is " + status + ".";
}

async function alreadyCompleteMessage(ctx, task) {
  const who = await claimerPhrase(ctx, task.claimed_by_connection);
  const by = who ? " by " + who : "";
  const when = task.completed_at ? " at " + task.completed_at : "";
  return "That task is already complete" + by + when + ". Read the result, or queue a new task.";
}

async function assignedElsewhereMessage(ctx, task) {
  const who = await assigneePhrase(ctx, task);
  const named = who ? ", " + who : "";
  return "That task is assigned to another AI" + named + ". Only that AI or the owner on its behalf can claim it.";
}

async function claimedByOtherMessage(ctx, task) {
  const who = await claimerPhrase(ctx, task.claimed_by_connection);
  const named = who ? ": " + who : "";
  return "Another connection claimed that task" + named + ". That AI can complete it. The owner can complete it on that AI's behalf.";
}

export async function completeTask(ctx, args) {
  complexityPatch(args);
  const task = requireTask(ctx, args);
  const acting = actingFor(ctx);
  if (task.status === "done") throw new SiloError("already_complete", await alreadyCompleteMessage(ctx, task));
  if (task.status !== "working") {
    throw new SiloError("not_working", "Claim the task before completing it. It is " + (task.status || "unknown") + ".");
  }
  if (acting && task.claimed_by_connection && task.claimed_by_connection !== acting.id) {
    throw new SiloError("not_assigned", await claimedByOtherMessage(ctx, task));
  }
  if (acting && !task.claimed_by_connection) {
    throw new SiloError("not_working", "Claim the task before completing it. It is working and not claimed yet.");
  }
  const stored = await storeResult(ctx, task, requiredText(args.result_md, "result_required", "A result is required."));
  const resultPreview = stored.result_md;
  const files = await storeAttachments(ctx, task, null, args.attachments);
  const now = ctx.now();
  const queueMs = millisBetween(task.requested_at, task.started_at || now);
  const workMs = numberOrNull(args.work_ms);
  const computedWork = millisBetween(task.started_at, now);
  const entryId = await addEntry(ctx, task, "result", stored.result_md);
  stored.result_md = await sealText(ctx, "tasks:" + task.id + ":result_md", stored.result_md);
  if (files.ids.length) {
    for (const id of files.ids) updateRow(ctx.sql, "attachments", id, { entry_id: entryId });
  }
  const recurring = task.recurrence_rule === "daily" || task.recurrence_rule === "weekly";
  const patch = Object.assign({
    status: "done",
    // A fresh completion is unread for the AI that requested it.
    result_delivered_at: null,
    result_md: stored.result_md,
    result_r2_key: stored.result_r2_key,
    result_len: stored.result_len,
    completed_at: now,
    completed_by: (acting && acting.vendor) || task.assigned_ai || (ctx.actor && ctx.actor.vendor) || "owner",
    prompt_len: task.prompt_len != null ? Number(task.prompt_len) : (task.prompt ? String(task.prompt).length : null),
    attachments_count: files.count || optionalInt(args.attachments_count, 0, 100000, "bad_complexity"),
    attachments_bytes: files.bytes || optionalInt(args.attachments_bytes, 0, 1e12, "bad_complexity"),
    work_ms: workMs == null ? computedWork : workMs,
    queue_ms_unused: null,
  }, complexityPatch(args));
  delete patch.queue_ms_unused;
  if (recurring) {
    const days = task.recurrence_rule === "weekly" ? 7 : 1;
    patch.next_run_at = addDaysIso(now, days);
  }
  updateRow(ctx.sql, "tasks", task.id, patch);
  const updated = reload(ctx, task.id);
  await finishOnBehalf(ctx, "complete", updated, () => {
    ctx.sql.run(`DELETE FROM entries WHERE id = ?`, [entryId]);
    updateRow(ctx.sql, "tasks", task.id, {
      status: task.status,
      result_md: task.result_md,
      result_r2_key: task.result_r2_key,
      result_len: task.result_len,
      completed_at: task.completed_at,
      work_ms: task.work_ms,
    });
  });
  scheduleCompletionAlert(ctx, task, updated, acting, resultPreview);
  const behalf = acting && acting.on_behalf ? " on behalf of " + acting.vendor + "." : "";
  return spoken("Completed", ["Completed task " + updated.task_no + behalf + "."], {
    data: { task_no: updated.task_no, status: "done", result_r2_key: updated.result_r2_key || null },
    task: updated,
    write: {
      stage: "complete",
      status: "done",
      task_category: updated.category,
      vendor: updated.assigned_ai || ctx.actor.vendor || "",
      queue_ms: queueMs,
      work_ms: patch.work_ms,
    },
  });
}

function setArchived(ctx, args, archive) {
  requireOwner(ctx);
  const task = requireTask(ctx, args);
  if (archive && task.status === "archived") throw new SiloError("already_archived", "That task is already archived.");
  if (!archive && task.status !== "archived") throw new SiloError("not_archived", "That task is not archived.");
  const status = archive
    ? "archived"
    : (task.status_before_archive && task.status_before_archive !== "archived" ? task.status_before_archive : "done");
  const patch = archive
    ? { status, status_before_archive: task.status }
    : { status, status_before_archive: null };
  updateRow(ctx.sql, "tasks", task.id, patch);
  const updated = reload(ctx, task.id);
  return spoken(archive ? "Archived" : "Restored", [
    (archive ? "Archived task " : "Restored task ") + updated.task_no + ".",
  ], {
    data: { task_no: updated.task_no, status },
    task: updated,
    write: { stage: archive ? "archive" : "unarchive", status, task_category: updated.category, vendor: updated.assigned_ai || "" },
  });
}

async function rebalance(ctx) {
  requireOwner(ctx);
  const connections = ctx.sql.all(`SELECT * FROM connections WHERE status = 'active'`);
  const tasks = ctx.sql.all(
    `SELECT * FROM tasks WHERE status IN ('inbox', 'working') AND parent_task_id IS NULL`,
  );
  const moves = [];
  for (const task of tasks) {
    const from = connections.find(row => namesMatch(row.vendor, task.assigned_ai));
    if (!from || !exhausted(ctx, from)) continue;
    const tags = parseList(await openMaybe(ctx, "tasks:" + task.id + ":required_tags", task.required_tags));
    const opened = [];
    for (const row of connections) {
      opened.push({
        row,
        tags: parseList(await openMaybe(ctx, "connections:" + row.id + ":capability_tags", row.capability_tags)),
      });
    }
    const candidates = opened.filter(item => {
      if (item.row.id === from.id) return false;
      if (exhausted(ctx, item.row)) return false;
      return tags.every(tag => item.tags.map(value => value.toLowerCase()).includes(String(tag).toLowerCase()));
    }).map(item => item.row);
    candidates.sort((a, b) => (latestPct(ctx, a.id) ?? 0) - (latestPct(ctx, b.id) ?? 0));
    const target = candidates[0];
    if (!target) continue;
    updateRow(ctx.sql, "tasks", task.id, {
      assigned_ai: target.vendor,
      assigned_connection: activeConnectionIdForVendor(ctx, target.vendor),
      reassigned_from: from.vendor,
      reassignments: Number(task.reassignments || 0) + 1,
      routing_reason: exhaustedReason(ctx, from),
      status: "inbox",
      claimed_by_connection: null,
      claimed_at: null,
    });
    moves.push({ task_no: task.task_no, from: from.vendor, to: target.vendor, why: exhaustedReason(ctx, from) });
  }
  const lines = moves.length
    ? ["Moved " + moves.length + " task" + (moves.length === 1 ? "" : "s") + "."]
      .concat(moves.map(move => move.task_no + ". " + move.from + " → " + move.to + " (" + move.why + ")"))
    : ["Nothing to move."];
  return spoken("Rebalance", lines, {
    data: { moves },
    write: { stage: "rebalance", status: moves.length ? "inbox" : "unchanged", task_category: "ops" },
  });
}

async function noteTask(ctx, args) {
  requireOwner(ctx);
  const task = requireTask(ctx, args);
  const body = requiredText(args.body || args.note || args.text, "note_required", "A note is required.");
  await addEntry(ctx, task, "note", clip(body, 8000));
  const noteId = ulid(Date.parse(ctx.now()));
  insertRow(ctx.sql, "notes", {
    id: noteId,
    task_id: task.id,
    author: "owner",
    body_md: await sealText(ctx, "notes:" + noteId + ":body_md", clip(body, 8000)),
    created_at: ctx.now(),
  });
  const patch = {};
  let summary = "Noted on task " + task.task_no + ".";
  if ((args.another_round || args.next_round) && (args.approve || !taskAwaitsApproval(task))) {
    patch.round = Number(task.round || 1) + 1;
    patch.follow_ups = Number(task.follow_ups || 0) + 1;
    patch.status = "inbox";
    patch.claimed_by_connection = null;
    patch.started_at = null;
    summary = "Noted on task " + task.task_no + " and started round " + patch.round + ".";
  }
  if (args.approve) {
    const now = ctx.now();
    patch.approved_at = now;
    patch.needs_approval = 0;
    if (task.status === "needs_approval") {
      const stillScheduled = task.next_run_at && String(task.next_run_at) > now;
      if (stillScheduled) {
        if (!patch.status) patch.status = "scheduled";
      } else {
        if (!patch.status) patch.status = "inbox";
        if (task.next_run_at) patch.next_run_at = nextRecurringRunAfter(task, now);
      }
    }
    summary = "Approved task " + task.task_no + ".";
  }
  if (Object.keys(patch).length) updateRow(ctx.sql, "tasks", task.id, patch);
  const updated = reload(ctx, task.id);
  if (args.approve || args.another_round || args.next_round) {
    await enqueueHeadlessOrBlock(ctx, updated);
  }
  return spoken("Noted", [summary], {
    data: { task_no: updated.task_no, round: updated.round, status: updated.status },
    task: updated,
    write: { stage: "note", status: updated.status, task_category: updated.category, vendor: updated.assigned_ai || "" },
  });
}

async function presentConnection(ctx, row) {
  const copy = Object.assign({}, row);
  copy.account_label = await openMaybe(ctx, "connections:" + row.id + ":account_label", row.account_label);
  copy.webhook_url = await openMaybe(ctx, "connections:" + row.id + ":webhook_url", row.webhook_url);
  copy.schedule_json = await openMaybe(ctx, "connections:" + row.id + ":schedule_json", row.schedule_json);
  copy.capability_tags = await openMaybe(ctx, "connections:" + row.id + ":capability_tags", row.capability_tags);
  return copy;
}

async function performFleet(ctx, action, args) {
  if (action === "ping_url") return issueConnectionPing(ctx, args);
  if (action === "notifications") return viewNotifications(ctx, args);
  if (action === "set_notifications") return setNotifications(ctx, args);
  requireOwner(ctx);
  if (action === "roster") {
    const stored = ctx.sql.all(`SELECT id, vendor, plan, account_label, connect_method, wakeable, webhook_url, capability_tags, status FROM connections ORDER BY vendor, id`);
    const rows = [];
    for (const row of stored) rows.push(await presentConnection(ctx, row));
    rows.sort((a, b) => compareName(a.vendor, b.vendor) || String(a.id).localeCompare(String(b.id)));
    const activeCount = rows.filter(row => row.status === "active").length;
    const inactiveCount = rows.length - activeCount;
    const visible = rosterShowsInactive(args) ? rows : rows.filter(row => row.status === "active");
    const lines = [];
    for (const row of visible) {
      lines.push(...rosterLines({
        vendor: row.vendor || "AI",
        plan: row.plan || "",
        status: row.status || "inactive",
        dispatch: rosterDispatch(row),
        label: row.account_label || "",
      }));
    }
    let summary = "";
    if (inactiveCount > 0) summary = activeCount + " active · " + inactiveCount + " inactive";
    else if (visible.length === 1) summary = "1 AI";
    else if (visible.length) summary = visible.length + " AIs";
    const body = lines.length ? lines : [rows.length ? "No active AIs." : "No AIs onboarded."];
    return spoken("Roster", body, {
      summary,
      read: true,
      data: { connections: visible },
    });
  }
  if (action === "onboard") return onboard(ctx, args);
  if (action === "rotate") return rotateConnection(ctx, args);
  if (action === "deactivate") return setConnectionActive(ctx, args, false);
  if (action === "update") return updateConnection(ctx, args);
  if (action === "notifications") return viewNotifications(ctx, args);
  if (action === "set_notifications") return setNotifications(ctx, args);
  throw new SiloError("unknown_action", unknownToolAction("fleet"));
}

async function issueConnectionPing(ctx, args) {
  let row;
  const rotate = args.rotate === true;
  const revoke = args.revoke === true;
  const statusOnly = args.status_only === true;
  if (ctx.actor && ctx.actor.kind === "connection") {
    if (rotate || revoke || statusOnly) {
      throw new SiloError("owner_only", "Only the license owner can read or rotate a ping URL.");
    }
    row = ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [ctx.actor.connection_id])[0];
    if (!row || row.status !== "active") throw new SiloError("not_found", "No AI with that name.");
    const requested = args.connection_id || args.vendor || args.ai || args.name;
    if (requested) {
      const text = String(requested).trim();
      const same = text === row.id || text.toLowerCase() === String(row.vendor || "").toLowerCase();
      if (!same) throw new SiloError("forbidden", "A connection can only change its own ping URL.");
    }
  } else {
    requireOwner(ctx);
    row = requireConnection(ctx, args);
    if (row.status !== "active") throw new SiloError("inactive", "That AI is not active.");
  }
  if (statusOnly || args.fetch === true) {
    requireOwner(ctx);
    const current = await ctx.shared.pingHashFor(ctx.license.id, row.id);
    const exists = !!(current && current.ping_token_hash);
    const token = exists ? await readPingSecret(ctx, row.id) : null;
    if (token) {
      return spoken("Setup", ["Check link ready for " + (row.vendor || "AI") + "."], {
        read: true,
        data: {
          connection_id: row.id,
          vendor: row.vendor || "",
          exists: true,
          recoverable: true,
          ping_url: pingUrlFor(ctx.publicBase, token),
        },
      });
    }
    return spoken("Setup", exists
      ? ["Ping URL already exists.", "This older link cannot be shown again. Replace it to issue a new one."]
      : ["No ping URL yet."], {
      read: true,
      data: { connection_id: row.id, vendor: row.vendor || "", exists, missing: !exists, recoverable: false },
    });
  }
  let outcome;
  try {
    outcome = await issuePingToken(ctx.shared, {
      licenseId: ctx.license.id,
      connectionId: row.id,
      rotate,
      revoke,
      publicBase: ctx.publicBase,
    });
  } catch (err) {
    if (err && err.code === "bad_ping") throw new SiloError("bad_ping", "Pass rotate or revoke, not both.");
    throw new SiloError("not_found", "No AI with that name.");
  }
  if (outcome.revoked) {
    await storePingSecret(ctx, row.id, null);
    return spoken("Updated", ["Ping URL revoked for " + (row.vendor || "AI") + "."], {
      data: { connection_id: row.id, vendor: row.vendor || "", revoked: true },
      write: { stage: "ping_url", status: "revoked", task_category: "ops", vendor: row.vendor || "" },
    });
  }
  if (outcome.exists) {
    const token = await readPingSecret(ctx, row.id);
    if (token && ctx.actor && ctx.actor.kind === "owner") {
      return spoken("Setup", ["Check link ready for " + (row.vendor || "AI") + "."], {
        read: true,
        data: {
          connection_id: row.id,
          vendor: row.vendor || "",
          exists: true,
          recoverable: true,
          ping_url: pingUrlFor(ctx.publicBase, token),
        },
      });
    }
    return spoken("Setup", [
      "Ping URL already exists.",
      "This older link cannot be shown again.",
      "Replace it to issue a new one.",
    ], {
      read: true,
      data: { connection_id: row.id, vendor: row.vendor || "", exists: true, recoverable: false },
    });
  }
  const minted = String(outcome.ping_url || "").split("/").pop();
  await storePingSecret(ctx, row.id, minted);
  return spoken("Setup", [
    (outcome.rotated ? "Rotated ping URL for " : "Ping URL for ") + (row.vendor || "AI") + ".",
    "Shown once. Store it now.",
    outcome.ping_url,
  ], {
    data: {
      connection_id: row.id,
      vendor: row.vendor || "",
      ping_url: outcome.ping_url,
      created: !!outcome.created,
      rotated: !!outcome.rotated,
      recoverable: true,
    },
    write: { stage: "ping_url", status: "active", task_category: "ops", vendor: row.vendor || "" },
  });
}

async function storePingSecret(ctx, connectionId, token) {
  if (!tableColumns(ctx.sql, "connections").has("ping_token_enc")) return;
  const sealed = token ? await sealText(ctx, "connections:" + connectionId + ":ping_token", token) : null;
  updateRow(ctx.sql, "connections", connectionId, { ping_token_enc: sealed });
}

async function readPingSecret(ctx, connectionId) {
  if (!tableColumns(ctx.sql, "connections").has("ping_token_enc")) return null;
  const row = ctx.sql.all(`SELECT ping_token_enc FROM connections WHERE id = ?`, [connectionId])[0];
  if (!row || !row.ping_token_enc) return null;
  try {
    return await openText(ctx, "connections:" + connectionId + ":ping_token", row.ping_token_enc);
  } catch (e) {
    return null;
  }
}

async function onboard(ctx, args) {
  await assertAiSlotAvailable(ctx);
  const vendor = clip(canonicalHostedName(requiredText(args.vendor || args.ai || args.name, "vendor_required", "Name the AI to onboard.")), 80);
  if (hostedModelFor(vendor)) {
    const existing = connectionRowsForName(ctx, vendor).filter(row => row.status === "active");
    if (existing.length) {
      throw new SiloError("already_onboarded", vendor + " is already on the roster.");
    }
  }
  const now = ctx.now();
  const id = ulid(Date.parse(now));
  const rawKey = makeConnectionKey();
  const keyHash = await sha256Hex(rawKey);
  const row = {
    id,
    vendor,
    plan: args.plan ? clip(args.plan, 40) : null,
    account_label: args.account_label
      ? await sealText(ctx, "connections:" + id + ":account_label", clip(args.account_label, 80))
      : null,
    connect_method: args.connect_method ? clip(args.connect_method, 40) : "bearer",
    wakeable: args.wakeable ? 1 : 0,
    webhook_url: args.webhook_url
      ? await sealText(ctx, "connections:" + id + ":webhook_url", safeWebhookOrThrow(args.webhook_url))
      : null,
    notify_method: "fallback",
    notify_email: null,
    webhook_secret: null,
    schedule_json: args.schedule
      ? await sealText(ctx, "connections:" + id + ":schedule_json", JSON.stringify(args.schedule))
      : null,
    reset_cycle: args.reset_cycle ? clip(args.reset_cycle, 40) : null,
    reset_anchor: args.reset_anchor ? clip(args.reset_anchor, 40) : null,
    capability_tags: await sealText(
      ctx,
      "connections:" + id + ":capability_tags",
      JSON.stringify(asList(args.capability_tags || args.tags)),
    ),
    status: "active",
    created_at: now,
    checks_total: 0,
    checks_empty: 0,
  };
  insertRow(ctx.sql, "connections", row);
  await ctx.shared.upsertConnection({
    id,
    license_id: ctx.license.id,
    vendor,
    plan: row.plan,
    connect_method: row.connect_method,
    wakeable: row.wakeable,
    status: "active",
    created_at: now,
  });
  await ctx.shared.insertKey({
    key_hash: keyHash,
    license_id: ctx.license.id,
    connection_id: id,
    kind: "connection",
    channel: null,
    status: "active",
    created_at: now,
  });
  return spoken("Onboard", [
    "Onboarded " + vendor + ".",
    "Key shown once. Store it now.",
    rawKey,
  ], {
    data: { connection_id: id, vendor, issued_key: rawKey },
    write: { stage: "onboard", status: "active", task_category: "ops", vendor, plan: row.plan || ctx.license.plan_tier },
  });
}

async function rotateConnection(ctx, args) {
  const row = requireConnection(ctx, args);
  const rawKey = makeConnectionKey();
  const keyHash = await sha256Hex(rawKey);
  const now = ctx.now();
  await ctx.shared.revokeConnectionKeys(ctx.license.id, row.id);
  await ctx.shared.insertKey({
    key_hash: keyHash,
    license_id: ctx.license.id,
    connection_id: row.id,
    kind: "connection",
    channel: null,
    status: "active",
    created_at: now,
  });
  return spoken("Rotated", [
    "Rotated " + row.vendor + ".",
    "Key shown once. Store it now.",
    rawKey,
  ], {
    data: { connection_id: row.id, vendor: row.vendor, issued_key: rawKey },
    write: { stage: "rotate", status: "active", task_category: "ops", vendor: row.vendor },
  });
}

async function setConnectionActive(ctx, args, active) {
  const row = requireConnection(ctx, args);
  if (active && row.status !== "active") await assertAiSlotAvailable(ctx);
  const status = active ? "active" : "inactive";
  updateRow(ctx.sql, "connections", row.id, { status });
  await ctx.shared.setConnectionStatus(ctx.license.id, row.id, status);
  return spoken(active ? "Updated" : "Deactivated", [
    (active ? "Reactivated " : "Deactivated ") + row.vendor + ".",
  ], {
    data: { connection_id: row.id, status },
    write: { stage: active ? "activate" : "deactivate", status, task_category: "ops", vendor: row.vendor },
  });
}

async function updateConnection(ctx, args) {
  const row = requireConnection(ctx, args);
  const patch = {};
  for (const key of ["plan", "connect_method", "reset_cycle", "reset_anchor"]) {
    if (args[key] != null) patch[key] = clip(args[key], 300);
  }
  if (args.account_label != null) {
    patch.account_label = await sealText(ctx, "connections:" + row.id + ":account_label", clip(args.account_label, 80));
  }
  if (args.webhook_url != null) {
    const nextUrl = String(args.webhook_url).trim();
    patch.webhook_url = nextUrl
      ? await sealText(ctx, "connections:" + row.id + ":webhook_url", safeWebhookOrThrow(nextUrl))
      : null;
  }
  if (args.notify_method != null || args.notify_email != null || args.webhook_secret != null) {
    await applyConnectionNotifyPatch(ctx, row, args, patch);
  }
  if (args.wakeable != null) patch.wakeable = args.wakeable ? 1 : 0;
  if (args.capability_tags || args.tags) {
    patch.capability_tags = await sealText(
      ctx,
      "connections:" + row.id + ":capability_tags",
      JSON.stringify(asList(args.capability_tags || args.tags)),
    );
  }
  if (args.schedule) {
    patch.schedule_json = await sealText(ctx, "connections:" + row.id + ":schedule_json", JSON.stringify(args.schedule));
  }
  if (args.status === "active" || args.status === "inactive") patch.status = args.status;
  if (patch.status === "active" && row.status !== "active") await assertAiSlotAvailable(ctx);
  updateRow(ctx.sql, "connections", row.id, patch);
  const updated = ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [row.id])[0];
  await ctx.shared.upsertConnection({
    id: updated.id,
    license_id: ctx.license.id,
    vendor: updated.vendor,
    plan: updated.plan,
    connect_method: updated.connect_method,
    wakeable: updated.wakeable,
    status: updated.status,
    created_at: updated.created_at,
  });
  if (updated.status !== "active") await ctx.shared.setConnectionStatus(ctx.license.id, updated.id, updated.status);
  return spoken("Updated", ["Updated " + updated.vendor + "."], {
    data: { connection_id: updated.id, vendor: updated.vendor, status: updated.status },
    write: { stage: "update", status: updated.status, task_category: "ops", vendor: updated.vendor, plan: updated.plan || ctx.license.plan_tier },
  });
}

function notifyFail(err) {
  if (err instanceof NotifyError) throw new SiloError(err.code, err.message);
  throw err;
}

function safeWebhookOrThrow(raw) {
  try {
    return assertSafeWebhookUrl(raw);
  } catch (err) {
    notifyFail(err);
  }
}

function safeEmailOrThrow(raw, field) {
  try {
    return assertSafeEmail(raw, field);
  } catch (err) {
    notifyFail(err);
  }
}

function connectionNotifyMethod(row) {
  const text = String(row && row.notify_method || "").trim().toLowerCase();
  return NOTIFY_METHOD_OR_DEFAULT(text);
}

function NOTIFY_METHOD_OR_DEFAULT(text) {
  if (text === "webhook" || text === "email" || text === "none" || text === "fallback") return text;
  return "fallback";
}

async function openConnectionNotify(ctx, row) {
  return {
    id: row.id,
    vendor: row.vendor || "",
    status: row.status || "",
    notify_method: connectionNotifyMethod(row),
    notify_email: row.notify_email
      ? await openMaybe(ctx, "connections:" + row.id + ":notify_email", row.notify_email)
      : "",
    webhook_url: row.webhook_url
      ? await openMaybe(ctx, "connections:" + row.id + ":webhook_url", row.webhook_url)
      : "",
    webhook_secret_set: !!row.webhook_secret,
  };
}

async function readFallbackPrefs(ctx) {
  const prefs = defaultFallbackPrefs();
  const stored = getSetting(ctx.sql, "notify_fallback");
  if (!stored) return prefs;
  let parsed = {};
  try {
    const plain = await openMaybe(ctx, "settings:notify_fallback", stored);
    parsed = JSON.parse(plain || "{}");
  } catch (e) {
    parsed = {};
  }
  try {
    prefs.fallback_method = normalizeFallbackMethod(parsed.fallback_method, "email");
  } catch (e) {
    prefs.fallback_method = "email";
  }
  prefs.fallback_email = parsed.fallback_email ? String(parsed.fallback_email) : "";
  prefs.fallback_ai = parsed.fallback_ai ? String(parsed.fallback_ai) : "";
  prefs.fallback_webhook_url = parsed.fallback_webhook_url ? String(parsed.fallback_webhook_url) : "";
  prefs.fallback_webhook_secret = parsed.fallback_webhook_secret ? String(parsed.fallback_webhook_secret) : "";
  return prefs;
}

async function writeFallbackPrefs(ctx, prefs) {
  const sealed = await sealText(ctx, "settings:notify_fallback", JSON.stringify({
    fallback_method: prefs.fallback_method || "email",
    fallback_email: prefs.fallback_email || "",
    fallback_ai: prefs.fallback_ai || "",
    fallback_webhook_url: prefs.fallback_webhook_url || "",
    fallback_webhook_secret: prefs.fallback_webhook_secret || "",
  }));
  setSetting(ctx.sql, "notify_fallback", sealed);
  if (ctx.shared && typeof ctx.shared.updateNotifyPrefs === "function") {
    await ctx.shared.updateNotifyPrefs(ctx.license.id, {
      fallback_method: prefs.fallback_method || "email",
      fallback_email: prefs.fallback_email || "",
      fallback_ai: prefs.fallback_ai || "",
      fallback_webhook_configured: !!prefs.fallback_webhook_url,
      fallback_webhook_secret_set: !!prefs.fallback_webhook_secret,
    });
  }
}

function publicFallbackView(prefs, ownerEmail) {
  return {
    fallback_method: prefs.fallback_method || "email",
    fallback_email: prefs.fallback_email || "",
    fallback_email_effective: prefs.fallback_email || ownerEmail || "",
    fallback_ai: prefs.fallback_ai || "",
    fallback_webhook_configured: !!prefs.fallback_webhook_url,
    fallback_webhook_secret_set: !!prefs.fallback_webhook_secret,
  };
}

function webhookOrigin(url) {
  try {
    return new URL(String(url || "")).origin;
  } catch (e) {
    return "";
  }
}

function publicConnectionNotify(opened, ownerView) {
  const view = {
    connection_id: opened.id,
    vendor: opened.vendor,
    notify_method: opened.notify_method,
    notify_email: opened.notify_email || "",
    webhook_configured: !!opened.webhook_url,
    webhook_secret_set: !!opened.webhook_secret_set,
  };
  if (ownerView && opened.webhook_url) view.webhook_origin = webhookOrigin(opened.webhook_url);
  return view;
}

async function applyConnectionNotifyPatch(ctx, row, args, patch) {
  if (args.notify_method != null) {
    try {
      patch.notify_method = normalizeNotifyMethod(args.notify_method, "fallback");
    } catch (err) {
      notifyFail(err);
    }
  }
  if (args.notify_email != null) {
    const email = String(args.notify_email).trim();
    patch.notify_email = email
      ? await sealText(ctx, "connections:" + row.id + ":notify_email", safeEmailOrThrow(email, "notify_email"))
      : null;
  }
  if (args.webhook_secret != null) {
    const secret = String(args.webhook_secret);
    if (/[\r\n\u0000-\u001F\u007F]/.test(secret) || secret.length > 200) {
      throw new SiloError("bad_webhook_secret", "That webhook secret is not allowed.");
    }
    patch.webhook_secret = secret
      ? await sealText(ctx, "connections:" + row.id + ":webhook_secret", secret)
      : null;
  }
}

function wantsNotifyTarget(args) {
  return !!(args && (args.connection_id || args.vendor || args.ai || args.name));
}

function wantsFallbackPatch(args) {
  if (!args) return false;
  return ["fallback_method", "fallback_email", "fallback_ai", "fallback_webhook_url", "fallback_webhook_secret"]
    .some(key => args[key] != null);
}

async function viewNotifications(ctx, args) {
  requireActor(ctx);
  const ownerEmail = ctx.ownerEmail || "";
  if (ctx.actor.kind === "connection") {
    const row = ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [ctx.actor.connection_id])[0];
    if (!row) throw new SiloError("not_found", "No AI with that name.");
    const opened = await openConnectionNotify(ctx, row);
    const view = publicConnectionNotify(opened, false);
    return spoken("Notifications", [
      (opened.vendor || "AI") + " · " + view.notify_method,
      view.notify_email ? "Email configured" : "No notify email",
      view.webhook_configured ? "Webhook configured" : "No webhook",
      view.webhook_secret_set ? "Webhook secret set" : "No webhook secret",
    ], {
      read: true,
      data: { connection: view },
    });
  }
  requireOwner(ctx);
  const prefs = await readFallbackPrefs(ctx);
  const fallback = publicFallbackView(prefs, ownerEmail);
  const stored = ctx.sql.all(`SELECT * FROM connections ORDER BY vendor, id`);
  const connections = [];
  for (const row of stored) connections.push(publicConnectionNotify(await openConnectionNotify(ctx, row), true));
  const lines = [
    "Fallback · " + fallback.fallback_method,
    fallback.fallback_email_effective ? "Fallback email · " + fallback.fallback_email_effective : "No fallback email",
    fallback.fallback_ai ? "Fallback AI · " + fallback.fallback_ai : "No fallback AI",
    fallback.fallback_webhook_configured ? "Fallback webhook configured" : "No fallback webhook",
    fallback.fallback_webhook_secret_set ? "Fallback webhook secret set" : "No fallback webhook secret",
  ];
  for (const row of connections) {
    lines.push((row.vendor || "AI") + " · " + row.notify_method
      + (row.notify_email ? " · email set" : "")
      + (row.webhook_configured ? " · webhook set" : "")
      + (row.webhook_secret_set ? " · secret set" : ""));
  }
  return spoken("Notifications", lines, {
    read: true,
    data: { fallback, connections },
  });
}

async function setNotifications(ctx, args) {
  if (!ctx.actor || ctx.actor.kind !== "owner") {
    throw new SiloError("owner_only", "Only the license owner can change notification settings.");
  }
  const patchArgs = args || {};
  let updatedAi = null;
  if (wantsNotifyTarget(patchArgs) || patchArgs.notify_method != null || patchArgs.notify_email != null
    || patchArgs.webhook_url != null || patchArgs.webhook_secret != null) {
    if (!wantsNotifyTarget(patchArgs)) {
      throw new SiloError("connection_required", "Name the AI to update notification settings.");
    }
    const row = requireConnection(ctx, patchArgs);
    const patch = {};
    if (patchArgs.webhook_url != null) {
      const nextUrl = String(patchArgs.webhook_url).trim();
      patch.webhook_url = nextUrl
        ? await sealText(ctx, "connections:" + row.id + ":webhook_url", safeWebhookOrThrow(nextUrl))
        : null;
    }
    await applyConnectionNotifyPatch(ctx, row, patchArgs, patch);
    if (!Object.keys(patch).length) {
      throw new SiloError("nothing_to_update", "Pass notify_method, notify_email, webhook_url, or webhook_secret.");
    }
    updateRow(ctx.sql, "connections", row.id, patch);
    updatedAi = row.vendor;
  }
  if (wantsFallbackPatch(patchArgs) || (!updatedAi && !wantsNotifyTarget(patchArgs))) {
    if (!wantsFallbackPatch(patchArgs) && !updatedAi) {
      throw new SiloError("nothing_to_update", "Pass a notification field to update.");
    }
    if (wantsFallbackPatch(patchArgs)) {
      const prefs = await readFallbackPrefs(ctx);
      if (patchArgs.fallback_method != null) {
        try {
          prefs.fallback_method = normalizeFallbackMethod(patchArgs.fallback_method, "email");
        } catch (err) {
          notifyFail(err);
        }
      }
      if (patchArgs.fallback_email != null) {
        const email = String(patchArgs.fallback_email).trim();
        prefs.fallback_email = email ? safeEmailOrThrow(email, "fallback_email") : "";
      }
      if (patchArgs.fallback_ai != null) prefs.fallback_ai = clip(patchArgs.fallback_ai, 80);
      if (patchArgs.fallback_webhook_url != null) {
        const nextUrl = String(patchArgs.fallback_webhook_url).trim();
        prefs.fallback_webhook_url = nextUrl ? safeWebhookOrThrow(nextUrl) : "";
      }
      if (patchArgs.fallback_webhook_secret != null) {
        const secret = String(patchArgs.fallback_webhook_secret);
        if (/[\r\n\u0000-\u001F\u007F]/.test(secret) || secret.length > 200) {
          throw new SiloError("bad_webhook_secret", "That webhook secret is not allowed.");
        }
        prefs.fallback_webhook_secret = secret;
      }
      await writeFallbackPrefs(ctx, prefs);
    }
  }
  const viewed = await viewNotifications(ctx, {});
  const summary = updatedAi
    ? "Updated notifications for " + updatedAi + "."
    : "Updated account notification fallback.";
  return spoken("Updated", [summary], {
    data: viewed.data,
    write: { stage: "notifications", status: "saved", task_category: "ops", vendor: updatedAi || "" },
  });
}

function recordNotifyLog(ctx, taskNo, channel, status, errorCode) {
  try {
    insertRow(ctx.sql, "notify_log", {
      id: ulid(),
      task_no: taskNo || null,
      channel: channel || "",
      status: status || "",
      error_code: errorCode ? String(errorCode).slice(0, 80) : null,
      created_at: ctx.now(),
    });
  } catch (e) { /* diagnostics must not fail completion */ }
}

function scheduleNotifyWork(ctx, work) {
  const promise = Promise.resolve().then(work).catch(() => {
    console.log(JSON.stringify({ event: "notify_failed" }));
  });
  if (ctx) {
    if (!ctx.notifyPending) ctx.notifyPending = [];
    ctx.notifyPending.push(promise);
  }
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(promise);
  }
}

function scheduleCompletionAlert(ctx, original, updated, acting, preview) {
  scheduleNotifyWork(ctx, () => deliverCompletionAlert(ctx, original, updated, acting, preview));
}

async function connectionById(ctx, id) {
  if (!id) return null;
  return ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [id])[0] || null;
}

async function resolveFallbackTarget(ctx, prefs) {
  const method = prefs.fallback_method || "email";
  if (method === "none") return { skip: true, channel: "none" };
  if (method === "webhook") {
    if (!prefs.fallback_webhook_url) return { skip: true, channel: "webhook", error: "missing_webhook" };
    return {
      channel: "webhook",
      url: prefs.fallback_webhook_url,
      secret: prefs.fallback_webhook_secret || "",
    };
  }
  if (method === "ai") {
    if (!prefs.fallback_ai) return { skip: true, channel: "ai", error: "missing_fallback_ai" };
    let row = null;
    try { row = requireConnection(ctx, { ai: prefs.fallback_ai, name: prefs.fallback_ai, connection_id: prefs.fallback_ai }); }
    catch (e) { row = null; }
    if (!row) {
      const named = ctx.sql.all(`SELECT * FROM connections WHERE lower(vendor) = lower(?)`, [prefs.fallback_ai]);
      row = named[0] || null;
    }
    if (!row) return { skip: true, channel: "ai", error: "fallback_ai_missing" };
    if (row.status !== "active") return { skip: true, channel: "ai", error: "fallback_ai_inactive" };
    return resolveAiTarget(ctx, row, true);
  }
  const email = prefs.fallback_email || ctx.ownerEmail || "";
  if (!email) return { skip: true, channel: "email", error: "missing_email" };
  return { channel: "email", email };
}

async function resolveAiTarget(ctx, row, fromFallback) {
  if (!row || row.status !== "active") {
    return { skip: true, channel: fromFallback ? "ai" : "none", error: fromFallback ? "fallback_ai_inactive" : "requester_inactive" };
  }
  const opened = await openConnectionNotify(ctx, row);
  const method = opened.notify_method || "fallback";
  if (fromFallback) {
    if (method === "none") return { skip: true, channel: "none" };
    if (method === "email" && opened.notify_email) return { channel: "email", email: opened.notify_email };
    if (opened.webhook_url && method !== "email") {
      const secret = row.webhook_secret
        ? await openMaybe(ctx, "connections:" + row.id + ":webhook_secret", row.webhook_secret)
        : "";
      return { channel: "webhook", url: opened.webhook_url, secret: secret || "" };
    }
    if (opened.notify_email) return { channel: "email", email: opened.notify_email };
    return { skip: true, channel: "ai", error: "fallback_ai_unconfigured" };
  }
  if (method === "none") return { skip: true, channel: "none" };
  if (method === "email") {
    if (!opened.notify_email) return resolveFallbackTarget(ctx, await readFallbackPrefs(ctx));
    return { channel: "email", email: opened.notify_email };
  }
  if (method === "webhook") {
    if (!opened.webhook_url) return resolveFallbackTarget(ctx, await readFallbackPrefs(ctx));
    const secret = row.webhook_secret
      ? await openMaybe(ctx, "connections:" + row.id + ":webhook_secret", row.webhook_secret)
      : "";
    return { channel: "webhook", url: opened.webhook_url, secret: secret || "" };
  }
  if (method === "fallback" || isNonTriggerableAi(opened.vendor)) {
    return resolveFallbackTarget(ctx, await readFallbackPrefs(ctx));
  }
  return resolveFallbackTarget(ctx, await readFallbackPrefs(ctx));
}

async function deliverCompletionAlert(ctx, original, updated, acting, preview) {
  const task = updated || original;
  const requesterId = original && original.created_by_connection;
  const completerId = acting && acting.id;
  if (requesterId && completerId && requesterId === completerId) {
    recordNotifyLog(ctx, task.task_no, "none", "skipped", "self_complete");
    return;
  }
  const requester = await connectionById(ctx, requesterId);
  const requestedBy = requester ? (requester.vendor || "another AI") : "owner";
  const completedBy = (acting && acting.vendor) || task.completed_by || "owner";
  let target;
  if (!requester) {
    target = await resolveFallbackTarget(ctx, await readFallbackPrefs(ctx));
  } else {
    target = await resolveAiTarget(ctx, requester, false);
  }
  if (!target || target.skip) {
    recordNotifyLog(ctx, task.task_no, target && target.channel || "none", "skipped", target && target.error || "none");
    return;
  }
  const fields = {
    task_no: task.task_no,
    requested_by: requestedBy,
    completed_by: completedBy,
    preview: safeDisplay(preview, 140),
  };
  try {
    if (target.channel === "webhook") {
      const payload = completionPayload(fields);
      const rawBody = JSON.stringify(payload);
      const result = await postWebhook(ctx.fetch, target.url, rawBody, target.secret, Math.floor(Date.now() / 1000), ctx.env);
      recordNotifyLog(ctx, task.task_no, "webhook", result.ok ? "sent" : "failed", result.ok ? null : (result.error || "http"));
      return;
    }
    const mail = completionEmail(fields);
    const env = {
      RESEND_API_KEY: ctx.resendApiKey,
      fetch: ctx.fetch,
      FLEETLY_ENV: ctx.env && ctx.env.FLEETLY_ENV,
      FLEETLY_EMAIL_SINK: ctx.env && ctx.env.FLEETLY_EMAIL_SINK,
    };
    const result = await sendNotifyEmail(env, target.email, mail.subject, mail.text);
    recordNotifyLog(ctx, task.task_no, "email", result.ok ? "sent" : "failed", result.ok ? null : (result.error || "email"));
  } catch (err) {
    const code = err && err.code ? err.code : "notify_error";
    recordNotifyLog(ctx, task.task_no, target.channel, "failed", code);
  }
}

async function performUsage(ctx, action, args) {
  if (action === "log") {
    await adoptOwnerConnection(ctx, args, { required: true, allowDefault: true });
  }
  if (action === "board") return usageBoard(ctx);
  if (action === "mine") return usageMine(ctx, args);
  if (action === "log") return usageLog(ctx, args);
  throw new SiloError("unknown_action", unknownToolAction("usage"));
}

function usageBoard(ctx) {
  requireOwner(ctx);
  const connections = ctx.sql.all(`SELECT * FROM connections WHERE status = 'active'`);
  connections.sort((a, b) => compareName(a.vendor, b.vendor) || String(a.id).localeCompare(String(b.id)));
  const rows = [];
  const lines = [];
  for (const row of connections) {
    const view = usageView(ctx, row);
    lines.push(quotaLine({
      name: row.vendor,
      pct: view.pct_used,
      asOf: view.as_of,
      stale: view.stale || view.pct_used == null,
    }));
    rows.push(Object.assign({ ai: row.vendor }, view));
  }
  if (lines.length) lines.push(QUOTA_LEGEND);
  const summary = rows.length === 1 ? "1 active" : rows.length + " active";
  return spoken("Quota Board", lines.length ? lines : ["No active AIs."], {
    summary: rows.length ? summary : "",
    read: true,
    data: { rows },
  });
}

async function usageMine(ctx, args) {
  if (!ctx.actor || (ctx.actor.kind !== "connection" && !ctx.actor.on_behalf)) {
    await adoptOwnerConnection(ctx, args, { required: true, allowDefault: false, explicitOnly: true });
  }
  const acting = actingFor(ctx);
  const row = acting
    ? ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [acting.id])[0]
    : null;
  if (!row) throw new SiloError("not_found", "Pass connection_id, or use the AI's connection key.");
  const view = usageView(ctx, row);
  const lines = [quotaLine({
    name: row.vendor,
    pct: view.pct_used,
    asOf: view.as_of,
    stale: view.stale || view.pct_used == null,
  })];
  if (view.resets_at) lines.push("Resets " + view.resets_at);
  return spoken("My Usage", lines, {
    read: true,
    data: Object.assign({ ai: row.vendor }, view),
  });
}

async function usageLog(ctx, args) {
  if (!ctx.actor || (ctx.actor.kind !== "connection" && !ctx.actor.on_behalf)) {
    await adoptOwnerConnection(ctx, args, { required: true, allowDefault: true });
  }
  const acting = actingFor(ctx);
  let row = acting
    ? ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [acting.id])[0]
    : null;
  if (row && !(await connectionOnThisLicense(ctx, row))) row = null;
  if (!row) {
    const choices = await activeConnectionChoices(ctx);
    throw new SiloError(
      "not_found",
      "Pass connection_id, or use the AI's connection key. Active connections: " + choices + ".",
    );
  }
  const pct = readUsagePercent(args);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw new SiloError("bad_pct", "Usage percent must be from 0 to 100.");
  let source = String(args.source || (ctx.actor.kind === "connection" ? "self" : "owner")).toLowerCase();
  if (!SOURCES.has(source)) throw new SiloError("bad_source", "Source must be self, owner, ai, or estimate.");
  const now = ctx.now();
  insertRow(ctx.sql, "usage_snapshots", {
    id: ulid(Date.parse(now)),
    connection_id: row.id,
    pct_used: pct,
    resets_at: resolveResetsAt(ctx, row.id, args.resets_at),
    source,
    as_of: now,
  });
  return spoken("Logged", ["Logged " + row.vendor + " at " + pct + "%."], {
    data: { ai: row.vendor, pct_used: pct, as_of: now },
    write: {
      stage: "usage",
      status: "logged",
      task_category: "ops",
      vendor: row.vendor,
      plan: row.plan || ctx.license.plan_tier,
      usage_pct: pct,
    },
  });
}

function performReports(ctx, action, args) {
  requireOwner(ctx);
  if (action === "save") return saveReport(ctx, args);
  if (action === "load") return loadReport(ctx, args);
  if (action === "style") return reportStyle(ctx, args);
  throw new SiloError("unknown_action", unknownToolAction("reports"));
}

async function saveReport(ctx, args) {
  const name = clip(requiredText(args.name, "name_required", "A report name is required."), 80);
  const spec = requiredText(args.spec || args.spec_md, "spec_required", "A report spec is required.");
  const now = ctx.now();
  const nameHash = await lookupHash(ctx, name);
  const existing = ctx.sql.all(`SELECT id FROM saved_reports WHERE name_hash = ?`, [nameHash]);
  const reportId = existing[0] ? existing[0].id : ulid(Date.parse(now));
  const sealedName = await sealText(ctx, "saved_reports:" + reportId + ":name", name);
  if (existing[0]) {
    updateRow(ctx.sql, "saved_reports", existing[0].id, {
      name: sealedName,
      name_hash: nameHash,
      spec_md: await sealText(ctx, "saved_reports:" + existing[0].id + ":spec_md", spec),
      style: args.style ? await sealText(ctx, "saved_reports:" + existing[0].id + ":style", args.style) : null,
      updated_at: now,
      saved_by: "owner",
    });
  } else {
    insertRow(ctx.sql, "saved_reports", {
      id: reportId,
      name: sealedName,
      name_hash: nameHash,
      spec_md: await sealText(ctx, "saved_reports:" + reportId + ":spec_md", spec),
      style: args.style ? await sealText(ctx, "saved_reports:" + reportId + ":style", args.style) : null,
      updated_at: now,
      saved_by: "owner",
    });
  }
  if (args.query) {
    const definition = JSON.stringify(args.query);
    const prior = ctx.sql.all(`SELECT id FROM saved_queries WHERE name_hash = ?`, [nameHash]);
    const qid = prior[0] ? prior[0].id : ulid(Date.parse(now) + 1);
    const sealed = await sealText(ctx, "saved_queries:" + qid + ":definition", definition);
    const sealedQueryName = await sealText(ctx, "saved_queries:" + qid + ":name", name);
    if (prior[0]) {
      updateRow(ctx.sql, "saved_queries", prior[0].id, {
        name: sealedQueryName, name_hash: nameHash, definition: sealed, updated_at: now,
      });
    } else {
      insertRow(ctx.sql, "saved_queries", {
        id: qid, name: sealedQueryName, name_hash: nameHash, definition: sealed, updated_at: now,
      });
    }
  }
  return spoken("Saved", ["Saved " + name + "."], {
    data: { name },
    write: { stage: "save", status: "saved", task_category: "ops" },
  });
}

async function loadReport(ctx, args) {
  const name = requiredText(args.name, "name_required", "A report name is required.");
  const nameHash = await lookupHash(ctx, name);
  const rows = ctx.sql.all(`SELECT id, name, spec_md, style, updated_at FROM saved_reports WHERE name_hash = ?`, [nameHash]);
  if (!rows[0]) {
    const stored = ctx.sql.all(`SELECT id, name FROM saved_reports ORDER BY updated_at LIMIT 20`);
    const names = [];
    for (const row of stored) names.push(await openMaybe(ctx, "saved_reports:" + row.id + ":name", row.name));
    throw new SiloError("not_found", names.length ? "No report named that. Saved: " + names.join(", ") : "No saved reports.");
  }
  rows[0].name = await openMaybe(ctx, "saved_reports:" + rows[0].id + ":name", rows[0].name);
  rows[0].spec_md = await openText(ctx, "saved_reports:" + rows[0].id + ":spec_md", rows[0].spec_md);
  if (rows[0].style) rows[0].style = await openText(ctx, "saved_reports:" + rows[0].id + ":style", rows[0].style);
  const style = rows[0].style || await readReportStyle(ctx);
  return spoken("Report", [
    rows[0].name,
    ...wrapPlain(clip(rows[0].spec_md, 500)),
    ...wrapPlain("Style: " + clip(style, 180)),
  ], {
    read: true,
    data: { name: rows[0].name, spec_md: rows[0].spec_md, style, updated_at: rows[0].updated_at },
  });
}

async function readReportStyle(ctx) {
  const stored = getSetting(ctx.sql, "report_style");
  if (!stored) return DEFAULT_STYLE;
  return openMaybe(ctx, "settings:report_style", stored);
}

async function reportStyle(ctx, args) {
  if (args.style) {
    const plain = clip(args.style, 1000);
    setSetting(ctx.sql, "report_style", await sealText(ctx, "settings:report_style", plain));
    return spoken("Style", ["Report style saved."], {
      data: { style: plain },
      write: { stage: "style", status: "saved", task_category: "ops" },
    });
  }
  const style = await readReportStyle(ctx);
  return spoken("Style", wrapPlain(style), { read: true, data: { style } });
}

function health(ctx) {
  requireOwner(ctx);
  const version = ctx.sql.all(`SELECT version FROM schema_version WHERE id = 1`);
  const counts = ctx.sql.all(`SELECT status, COUNT(*) AS n FROM tasks GROUP BY status`);
  const connections = ctx.sql.all(`SELECT COUNT(*) AS n FROM connections`);
  const parts = counts.map(row => row.status + " " + row.n);
  return spoken("Health", [
    "schema v" + (version[0] ? version[0].version : 0),
    parts.length ? parts.join(", ") : "no tasks",
    Number(connections[0].n) + " connections",
  ], {
    read: true,
    data: {
      schema_version: version[0] ? Number(version[0].version) : 0,
      tasks: counts,
      connections: Number(connections[0].n),
    },
  });
}

export function taskAwaitsApproval(task) {
  return !!(task && (task.status === "needs_approval" || (task.needs_approval && !task.approved_at)));
}

export async function enqueueFiredHeadless(ctx, task) {
  if (!task || task.status === "archived" || taskAwaitsApproval(task)) return;
  await enqueueHeadlessOrBlock(ctx, task);
}

export function fireScheduled(sql, taskId, nowIso) {
  const rows = sql.all(`SELECT * FROM tasks WHERE id = ?`, [taskId]);
  const task = rows[0];
  if (!task || !task.next_run_at || task.next_run_at > nowIso) return null;
  if (task.status === "archived" || taskAwaitsApproval(task)) return null;
  if (task.status === "inbox" || task.status === "working" || task.status === "expired" || task.status === "blocked") return null;
  if (!task.request && !task.prompt) return null;
  updateRow(sql, "tasks", task.id, {
    status: "inbox",
    next_run_at: null,
    round: Number(task.round || 1) + (task.status === "done" ? 1 : 0),
    claimed_by_connection: null,
  });
  return sql.all(`SELECT * FROM tasks WHERE id = ?`, [taskId])[0];
}

function nullLinkableHashes(sql) {
  const jobs = [
    ["tasks", "request_hash"],
    ["saved_reports", "name_hash"],
    ["saved_queries", "name_hash"],
  ];
  for (const [table, column] of jobs) {
    if (!tableColumns(sql, table).has(column)) continue;
    sql.run(`UPDATE ${table} SET ${column} = NULL WHERE ${column} IS NOT NULL`);
  }
}

export async function shredSilo(ctx) {
  // Drop the local copy of the data key before blob deletion. A retry that
  // fails on R2 still leaves the ciphertext unreadable. Hashes go first so a
  // failed blob delete cannot leave a lookup key for the deleted text.
  nullLinkableHashes(ctx.sql);
  ctx.sql.run(`DELETE FROM settings WHERE key = 'wrapped_data_key'`);
  ctx.dataKey = null;
  ctx.hashKey = null;
  if (ctx.license) ctx.license.wrapped_data_key = null;
  setSetting(ctx.sql, "shred_progress", "key_dropped");
  if (ctx.blobs && ctx.blobs.deletePrefix) await ctx.blobs.deletePrefix(ctx.license.id + "/");
  for (const table of ["tasks", "entries", "task_entries", "task_audit", "connections", "usage_snapshots", "notes", "saved_reports", "saved_queries", "attachments", "connection_queue_attempts", "notify_log", "headless_jobs"]) {
    ctx.sql.run(`DELETE FROM ${table}`);
  }
  ctx.sql.run(`DELETE FROM settings WHERE key != 'shredded' AND key != 'license_id' AND key != 'shred_progress'`);
  setSetting(ctx.sql, "shredded", "1");
  setSetting(ctx.sql, "license_id", ctx.license.id);
  setSetting(ctx.sql, "shred_progress", "silo");
  ctx.shredded = true;
}

const SWEEP_PAGE = 50;

async function deleteBlobKey(ctx, key) {
  if (!key || !ctx.blobs || typeof ctx.blobs.delete !== "function") return 0;
  await ctx.blobs.delete(key);
  return 1;
}

export async function sweepLicense(ctx, options) {
  const opts = options || {};
  const now = ctx.now();
  pruneQueueAttempts(ctx);
  let stuck = 0;
  let warned = 0;
  let expired = 0;
  let blobs = 0;
  if (opts.stuck !== false) {
    let after = "";
    for (;;) {
      const rows = ctx.sql.all(
        `SELECT * FROM tasks WHERE status = 'working' AND started_at IS NOT NULL AND id > ?
         ORDER BY id LIMIT ?`,
        [after, SWEEP_PAGE],
      );
      if (!rows.length) break;
      for (const task of rows) {
        after = task.id;
        const deadline = await stuckDeadline(ctx, task);
        if (Date.parse(now) < deadline) continue;
        if (requeueStuckTask(ctx.sql, task)) stuck += 1;
      }
    }
  }
  if (opts.retention && isFreeTier(ctx)) {
    const cutoff = addDaysIso(now, -FULL_RETENTION_DAYS);
    if (cutoff) {
      for (;;) {
        const due = ctx.sql.all(
          `SELECT id, result_r2_key, created_at FROM tasks
           WHERE created_at IS NOT NULL AND created_at <= ? AND status != 'expired'
           ORDER BY id LIMIT ?`,
          [cutoff, SWEEP_PAGE],
        );
        if (!due.length) break;
        for (const task of due) {
          const attachments = ctx.sql.all(`SELECT r2_key FROM attachments WHERE task_id = ?`, [task.id]);
          const entries = ctx.sql.all(`SELECT r2_key FROM entries WHERE task_id = ? AND r2_key IS NOT NULL`, [task.id]);
          if (task.result_r2_key) blobs += await deleteBlobKey(ctx, task.result_r2_key);
          for (const row of attachments) blobs += await deleteBlobKey(ctx, row.r2_key);
          for (const row of entries) blobs += await deleteBlobKey(ctx, row.r2_key);
          ctx.sql.run(`DELETE FROM entries WHERE task_id = ?`, [task.id]);
          ctx.sql.run(`DELETE FROM task_entries WHERE task_id = ?`, [task.id]);
          ctx.sql.run(`DELETE FROM notes WHERE task_id = ?`, [task.id]);
          ctx.sql.run(`DELETE FROM attachments WHERE task_id = ?`, [task.id]);
          const expiredPatch = {
            request: null,
            prompt: null,
            result_md: null,
            result_r2_key: null,
            external_ref: null,
            required_tags: null,
            request_hash: null,
            status: "expired",
          };
          if (tableColumns(ctx.sql, "tasks").has("result_delivered_at")) {
            expiredPatch.result_delivered_at = now;
          }
          updateRow(ctx.sql, "tasks", task.id, expiredPatch);
          expired += 1;
        }
      }
    }
  } else if (opts.retention) {
    const warnUntil = addDaysIso(now, RETENTION_WARNING_DAYS);
    for (;;) {
      const dueWarn = ctx.sql.all(
        `SELECT id FROM tasks
         WHERE retain_until IS NOT NULL AND retain_until > ? AND retain_until <= ?
           AND (retention_warned IS NULL OR retention_warned = 0)
         ORDER BY id LIMIT ?`,
        [now, warnUntil, SWEEP_PAGE],
      );
      if (!dueWarn.length) break;
      for (const task of dueWarn) {
        updateRow(ctx.sql, "tasks", task.id, { retention_warned: 1 });
        warned += 1;
      }
    }
    for (;;) {
      const due = ctx.sql.all(
        `SELECT id, result_r2_key FROM tasks
         WHERE retain_until IS NOT NULL AND retain_until <= ? AND status != 'expired'
         ORDER BY id LIMIT ?`,
        [now, SWEEP_PAGE],
      );
      if (!due.length) break;
      for (const task of due) {
        const attachments = ctx.sql.all(`SELECT r2_key FROM attachments WHERE task_id = ?`, [task.id]);
        const entries = ctx.sql.all(`SELECT r2_key FROM entries WHERE task_id = ? AND r2_key IS NOT NULL`, [task.id]);
        if (task.result_r2_key) blobs += await deleteBlobKey(ctx, task.result_r2_key);
        for (const row of attachments) blobs += await deleteBlobKey(ctx, row.r2_key);
        for (const row of entries) blobs += await deleteBlobKey(ctx, row.r2_key);
        ctx.sql.run(`DELETE FROM entries WHERE task_id = ?`, [task.id]);
        ctx.sql.run(`DELETE FROM task_entries WHERE task_id = ?`, [task.id]);
        ctx.sql.run(`DELETE FROM notes WHERE task_id = ?`, [task.id]);
        ctx.sql.run(`DELETE FROM attachments WHERE task_id = ?`, [task.id]);
        const expiredPatch = {
          request: null,
          prompt: null,
          result_md: null,
          result_r2_key: null,
          external_ref: null,
          required_tags: null,
          request_hash: null,
          status: "expired",
        };
        if (tableColumns(ctx.sql, "tasks").has("result_delivered_at")) {
          expiredPatch.result_delivered_at = now;
        }
        updateRow(ctx.sql, "tasks", task.id, expiredPatch);
        expired += 1;
      }
    }
  }
  return { stuck, warned, expired, blobs };
}

function pruneQueueAttempts(ctx) {
  if (!tableColumns(ctx.sql, "connection_queue_attempts").has("created_at")) return;
  const cutoff = new Date(Date.parse(ctx.now()) - CONNECTION_QUEUE_WINDOW_MS).toISOString();
  ctx.sql.run(`DELETE FROM connection_queue_attempts WHERE created_at < ?`, [cutoff]);
}

export async function describeTask(ctx, taskNo) {
  if (taskNo == null || taskNo === "") {
    return plainReply("My Tasks", ["Nothing is open."], { summary: "0 tasks" });
  }
  const rows = ctx.sql.all(
    `SELECT id, task_no, status, assigned_ai, request, created_at FROM tasks WHERE task_no = ?`,
    [Number(taskNo)],
  );
  if (!rows[0]) return plainReply("My Tasks", ["That task is not here."]);
  if (!taskInsideHistory(ctx, rows[0])) return plainReply("My Tasks", [FREE_HISTORY_NOTE]);
  const request = await openText(ctx, "tasks:" + rows[0].id + ":request", rows[0].request);
  return plainReply("My Tasks", [taskRowLine({
    status: rows[0].status,
    taskNo: rows[0].task_no,
    title: request,
    who: rows[0].assigned_ai || "inbox",
  })]);
}

async function emit(ctx, write) {
  if (pooledStatsOptedOut(ctx)) return;
  if (!ctx.pepper) {
    console.log(JSON.stringify({
      event: "metrics_skipped",
      reason: "pepper_missing",
      source_id: ctx.pepper ? await hmacHex(ctx.pepper, ctx.license.id) : "redacted",
    }));
    return;
  }
  const event = buildMetric({
    id: ulid(),
    source_id: await hmacHex(ctx.pepper, ctx.license.id),
    vendor: metricVendor(write.vendor || ctx.actor.vendor || ""),
    plan: metricPlan(write.plan || ctx.license.plan_tier || ""),
    task_category: normalizeCategory(write.task_category),
    stage: write.stage || "",
    status: write.status || "",
    usage_pct: write.usage_pct == null ? null : Number(write.usage_pct),
    queue_ms: write.queue_ms == null ? null : Number(write.queue_ms),
    work_ms: write.work_ms == null ? null : Number(write.work_ms),
    tool_latency_ms: write.tool_latency_ms == null ? null : Number(write.tool_latency_ms),
    version: ctx.version,
    internal: ctx.license.internal ? 1 : 0,
    created_at: ctx.now(),
  });
  await ctx.shared.insertMetric(event);
}

async function syncOpenCounts(ctx) {
  const rows = ctx.sql.all(
    `SELECT COALESCE(assigned_ai, 'Unassigned') AS vendor, COUNT(*) AS n
     FROM tasks WHERE status IN ('inbox', 'working') GROUP BY assigned_ai`,
  );
  const counts = {};
  for (const row of rows) counts[row.vendor] = Number(row.n);
  try {
    await writeOpenCounts(ctx.kv, ctx.license.id, counts);
  } catch (err) {
    // The task write already committed. A KV 429 or outage must not turn
    // that saved work into HTTP 500. The next successful write refreshes counts.
    console.log(JSON.stringify({
      event: "open_counts_write_failed",
      source_id: ctx.pepper && ctx.license ? await hmacHex(ctx.pepper, ctx.license.id) : "redacted",
    }));
  }
}

function markDeliveredResults(ctx, ids) {
  if (!ids || !ids.length) return;
  if (!tableColumns(ctx.sql, "tasks").has("result_delivered_at")) return;
  const deliveredAt = ctx.now();
  for (const id of ids) {
    ctx.sql.run(
      "UPDATE tasks SET result_delivered_at = ? WHERE id = ? AND result_delivered_at IS NULL",
      [deliveredAt, id],
    );
  }
}

async function syncCron(ctx, task) {
  const due = task.next_run_at
    && task.status !== "inbox"
    && task.status !== "working"
    && task.status !== "archived"
    && task.status !== "expired"
    && task.status !== "blocked"
    && !taskAwaitsApproval(task);
  await ctx.shared.upsertCron({
    license_id: ctx.license.id,
    task_id: task.id,
    status: task.status,
    next_run_at: due ? task.next_run_at : null,
  });
}

export async function dropSkippedCron(ctx, taskId) {
  if (!ctx || !ctx.shared || typeof ctx.shared.upsertCron !== "function" || !taskId) return;
  const rows = ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [taskId]);
  const task = rows[0];
  const future = !!(task && task.next_run_at && String(task.next_run_at) > ctx.now());
  const drop = !task
    || task.status === "archived"
    || task.status === "expired"
    || task.status === "blocked"
    || taskAwaitsApproval(task)
    || !future;
  if (!drop) {
    await ctx.shared.upsertCron({
      license_id: ctx.license.id,
      task_id: taskId,
      status: task.status,
      next_run_at: task.next_run_at,
    });
    return;
  }
  await ctx.shared.upsertCron({
    license_id: ctx.license.id,
    task_id: taskId,
    status: task && task.status || "",
    next_run_at: null,
  });
}

export async function retireEmptyScheduled(ctx, taskId) {
  if (!ctx || !taskId) return null;
  const rows = ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [taskId]);
  const task = rows[0];
  if (!task) return null;
  if (task.status === "archived" || taskAwaitsApproval(task)) return task;
  if (task.request || task.prompt) return task;
  const now = ctx.now();
  if (task.status !== "expired" && task.status !== "blocked") {
    updateRow(ctx.sql, "tasks", task.id, {
      status: "expired",
      next_run_at: null,
      updated_at: now,
    });
  } else if (task.next_run_at) {
    updateRow(ctx.sql, "tasks", task.id, { next_run_at: null, updated_at: now });
  }
  const note = "Scheduled task skipped because its content was removed by retention.";
  await addEntry(ctx, task, "note", note);
  const noteId = ulid(Date.parse(now));
  insertRow(ctx.sql, "notes", {
    id: noteId,
    task_id: task.id,
    author: "owner",
    body_md: await sealText(ctx, "notes:" + noteId + ":body_md", note),
    created_at: now,
  });
  return ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [taskId])[0];
}

// status 'working' is the claimed state. claimed_by_connection and claimed_at
// are the claim. A completion or a newer claim changes one of them, so this
// update does not steal the task.
export function requeueStuckTask(sql, task) {
  const result = sql.run(
    `UPDATE tasks
     SET status = 'inbox', claimed_by_connection = NULL, claimed_at = NULL,
         reassigned_from = ?, routing_reason = 'stuck'
     WHERE id = ?
       AND status = 'working'
       AND claimed_by_connection IS ?
       AND claimed_at IS ?`,
    [
      task.assigned_ai || task.reassigned_from || null,
      task.id,
      task.claimed_by_connection,
      task.claimed_at,
    ],
  );
  return Number(result && result.changes || 0);
}

async function stuckDeadline(ctx, task) {
  const started = Date.parse(task.started_at);
  const fallback = (Number.isFinite(started) ? started : Date.parse(ctx.now())) + STUCK_AFTER_MS;
  if (!task.claimed_by_connection) return fallback;
  const conn = ctx.sql.all(
    `SELECT id, schedule_json, last_check_at FROM connections WHERE id = ?`,
    [task.claimed_by_connection],
  )[0];
  if (!conn) return fallback;
  const raw = await openMaybe(ctx, "connections:" + conn.id + ":schedule_json", conn.schedule_json);
  let schedule = null;
  try { schedule = raw ? JSON.parse(raw) : null; } catch (e) { schedule = null; }
  const nowMs = Date.parse(ctx.now());
  let nextMs = null;
  const minutes = schedule && Number(schedule.every_minutes || schedule.interval_minutes);
  if (schedule && schedule.next_check_at) {
    const parsed = Date.parse(schedule.next_check_at);
    if (Number.isFinite(parsed) && parsed > nowMs) nextMs = parsed;
    else if (Number.isFinite(parsed)) {
      // A past absolute time would become due within the 15-minute grace.
      // The next expected check is one interval from now, or the 30-minute fallback.
      if (minutes > 0) nextMs = nowMs + minutes * 60 * 1000;
      else return fallback;
    }
  }
  if (nextMs == null && minutes > 0 && conn.last_check_at) {
    nextMs = Date.parse(conn.last_check_at) + minutes * 60 * 1000;
  }
  if (nextMs == null || !Number.isFinite(nextMs)) return fallback;
  return nextMs + STUCK_GRACE_MS;
}

async function lookupHash(ctx, text) {
  if (!ctx.hashKey) throw new SiloError("encryption_unconfigured", "Encryption is not configured.");
  return contentHashHex(ctx.hashKey, String(text || "").trim().toLowerCase());
}

async function plainField(ctx, recordKey, stored) {
  if (stored == null || stored === "") return null;
  if (String(stored).startsWith("enc:")) {
    try { return await openText(ctx, recordKey, stored); } catch (e) { return null; }
  }
  return String(stored);
}

// Rewrites unsalted SHA-256 lookup hashes to the per-license HMAC. Safe to
// run again: the scheme flag skips a silo that already finished.
export async function migrateContentHashes(ctx) {
  if (!ctx || !ctx.hashKey || ctx.shredded) return { skipped: true };
  if (getSetting(ctx.sql, "content_hash_scheme") === CONTENT_HASH_INFO) return { skipped: true };
  let tasks = 0;
  let reports = 0;
  let queries = 0;
  const taskRows = ctx.sql.all(`SELECT id, request, request_hash FROM tasks WHERE request_hash IS NOT NULL`);
  for (const row of taskRows) {
    const plain = await plainField(ctx, "tasks:" + row.id + ":request", row.request);
    const next = plain ? await contentHashHex(ctx.hashKey, plain.trim().toLowerCase()) : null;
    updateRow(ctx.sql, "tasks", row.id, { request_hash: next });
    tasks += 1;
  }
  if (tableColumns(ctx.sql, "saved_reports").has("name_hash")) {
    const rows = ctx.sql.all(`SELECT id, name FROM saved_reports WHERE name IS NOT NULL OR name_hash IS NOT NULL`);
    for (const row of rows) {
      const plain = await plainField(ctx, "saved_reports:" + row.id + ":name", row.name);
      updateRow(ctx.sql, "saved_reports", row.id, {
        name_hash: plain ? await contentHashHex(ctx.hashKey, plain.trim().toLowerCase()) : null,
      });
      reports += 1;
    }
  }
  if (tableColumns(ctx.sql, "saved_queries").has("name_hash")) {
    const rows = ctx.sql.all(`SELECT id, name FROM saved_queries WHERE name IS NOT NULL OR name_hash IS NOT NULL`);
    for (const row of rows) {
      const plain = await plainField(ctx, "saved_queries:" + row.id + ":name", row.name);
      updateRow(ctx.sql, "saved_queries", row.id, {
        name_hash: plain ? await contentHashHex(ctx.hashKey, plain.trim().toLowerCase()) : null,
      });
      queries += 1;
    }
  }
  setSetting(ctx.sql, "content_hash_scheme", CONTENT_HASH_INFO);
  const meta = ctx.sql.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'content_hash_meta'`);
  if (meta.length) {
    const existing = ctx.sql.all(`SELECT id FROM content_hash_meta WHERE id = 1`);
    if (existing.length) ctx.sql.run(`UPDATE content_hash_meta SET scheme = ? WHERE id = 1`, [CONTENT_HASH_INFO]);
    else ctx.sql.run(`INSERT INTO content_hash_meta (id, scheme) VALUES (1, ?)`, [CONTENT_HASH_INFO]);
  }
  return { tasks, reports, queries };
}

async function prepareTask(ctx, fields) {
  const id = ulid(Date.parse(ctx.now()));
  return Object.assign({}, fields, {
    id,
    request: await sealText(ctx, "tasks:" + id + ":request", fields.request),
    prompt: await sealText(ctx, "tasks:" + id + ":prompt", fields.prompt),
    external_ref: fields.external_ref
      ? await sealText(ctx, "tasks:" + id + ":external_ref", fields.external_ref)
      : null,
    required_tags: fields.required_tags
      ? await sealText(ctx, "tasks:" + id + ":required_tags", fields.required_tags)
      : null,
  });
}

function commitTask(ctx, fields) {
  const taskNo = nextTaskNo(ctx.sql);
  const row = Object.assign({ task_no: taskNo }, fields);
  insertRow(ctx.sql, "tasks", row);
  return ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [fields.id])[0];
}

async function addEntry(ctx, task, kind, body) {
  const round = Number(task.round || 1);
  const seqRows = ctx.sql.all(
    `SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM entries WHERE task_id = ? AND round = ?`,
    [task.id, round],
  );
  const id = ulid();
  const now = ctx.now();
  insertRow(ctx.sql, "entries", {
    id,
    task_id: task.id,
    author: ctx.actor.kind === "owner" ? "owner" : (ctx.actor.vendor || "connection"),
    kind,
    round,
    seq: Number(seqRows[0].n),
    body_md: await sealText(ctx, "entries:" + id + ":body_md", body),
    created_at: now,
    updated_at: now,
  });
  return id;
}

async function storeResult(ctx, task, resultMd) {
  const text = String(resultMd);
  if (text.length > 200000) throw new SiloError("result_too_large", "Result is too large.");
  if (text.length <= RESULT_INLINE_MAX) {
    return { result_md: text, result_r2_key: null, result_len: text.length };
  }
  if (!ctx.blobs) throw new SiloError("blobs_unconfigured", "Blob storage is not configured.");
  const key = ctx.license.id + "/results/" + task.id;
  await ctx.blobs.put(key, utf8(text));
  return { result_md: clip(text, 280), result_r2_key: key, result_len: text.length };
}

async function storeAttachments(ctx, task, entryId, files) {
  const list = Array.isArray(files) ? files.slice(0, 4) : [];
  if (!list.length) return { count: 0, bytes: 0, ids: [] };
  if (!ctx.blobs) throw new SiloError("blobs_unconfigured", "Blob storage is not configured.");
  let bytes = 0;
  const ids = [];
  for (const file of list) {
    const raw = decodeB64(file.content_base64 || file.body_base64 || "");
    if (!raw) throw new SiloError("bad_attachment", "Attachment was not base64.");
    if (raw.length > 200000) throw new SiloError("attachment_too_large", "Attachment is too large.");
    const id = ulid();
    const r2Key = ctx.license.id + "/attachments/" + id;
    await ctx.blobs.put(r2Key, raw);
    insertRow(ctx.sql, "attachments", {
      id,
      task_id: task.id,
      entry_id: entryId,
      filename: await sealText(ctx, "attachments:" + id + ":filename", clip(file.filename || "file", 120)),
      bytes: raw.length,
      r2_key: r2Key,
      created_at: ctx.now(),
    });
    ids.push(id);
    bytes += raw.length;
  }
  return { count: list.length, bytes, ids };
}

function complexityPatch(args) {
  const patch = {};
  for (const key of ["sources_count", "rounds", "ais_involved", "reassignments", "follow_ups", "ai_tool_calls", "ai_searches", "ai_sources", "ai_subagents", "ai_steps"]) {
    if (args[key] != null && args[key] !== "") patch[key] = optionalInt(args[key], 0, 1000000, "bad_complexity");
  }
  if (args.ai_model) patch.ai_model = clip(args.ai_model, 80);
  if (args.ai_reasoning_mode) patch.ai_reasoning_mode = clip(args.ai_reasoning_mode, 80);
  if (args.requester_difficulty != null && args.requester_difficulty !== "") {
    patch.requester_difficulty = optionalInt(args.requester_difficulty, 1, 5, "bad_difficulty");
  }
  if (args.ai_difficulty != null && args.ai_difficulty !== "") {
    patch.ai_difficulty = optionalInt(args.ai_difficulty, 1, 5, "bad_difficulty");
  }
  return patch;
}

function usageView(ctx, connection) {
  const snaps = ctx.sql.all(
    `SELECT pct_used, resets_at, as_of, source FROM usage_snapshots
     WHERE connection_id = ? ORDER BY as_of DESC LIMIT 2`,
    [connection.id],
  );
  const latest = snaps[0];
  const older = snaps[1];
  const now = Date.parse(ctx.now());
  const asOfMs = latest ? Date.parse(latest.as_of) : NaN;
  const stale = !latest || !Number.isFinite(asOfMs) || (now - asOfMs) > STALE_MS;
  const pct = latest && latest.pct_used != null ? Number(latest.pct_used) : null;
  let burn = null;
  if (latest && older) {
    const days = (Date.parse(latest.as_of) - Date.parse(older.as_of)) / 86400000;
    if (days > 0) burn = (Number(latest.pct_used) - Number(older.pct_used)) / days;
  }
  const runway = burn != null && burn > 0 && pct != null ? (100 - pct) / burn : null;
  return {
    pct_used: pct,
    pctLabel: pct == null || stale ? "—" : pct + "%",
    as_of: latest ? latest.as_of : null,
    asOfLabel: latest && !stale ? latest.as_of.slice(0, 16).replace("T", " ") : (stale ? "stale" : "—"),
    resets_at: latest ? latest.resets_at : null,
    burn,
    burnLabel: burn == null ? "—" : (Math.round(burn * 10) / 10) + "%/d",
    runway,
    runwayLabel: runway == null ? "—" : (Math.round(runway * 10) / 10) + "d",
    dot: statusDot(pct, stale),
    stale,
  };
}

function statusDot(pct, stale) {
  if (stale || pct == null || Number.isNaN(pct)) return "⚪";
  if (pct >= 90) return "🔴";
  if (pct >= 70) return "🟡";
  return "🟢";
}

function latestPct(ctx, connectionId) {
  const rows = ctx.sql.all(
    `SELECT pct_used, as_of FROM usage_snapshots WHERE connection_id = ? ORDER BY as_of DESC LIMIT 1`,
    [connectionId],
  );
  if (!rows[0] || rows[0].pct_used == null) return null;
  const age = Date.parse(ctx.now()) - Date.parse(rows[0].as_of);
  if (!Number.isFinite(age) || age > STALE_MS) return null;
  return Number(rows[0].pct_used);
}

function exhausted(ctx, connection) {
  if (connection.status !== "active") return true;
  const pct = latestPct(ctx, connection.id);
  return pct != null && pct >= 90;
}

function exhaustedReason(ctx, connection) {
  if (connection.status !== "active") return "inactive";
  const pct = latestPct(ctx, connection.id);
  return pct != null && pct >= 90 ? "quota" : "headroom";
}

function panelAssignees(ctx, args) {
  let names = asList(args.assignees || args.ais);
  if (!names.length) {
    names = ctx.sql.all(`SELECT vendor FROM connections WHERE status = 'active' ORDER BY vendor`).map(row => row.vendor);
  }
  names = [...new Set(names.map(name => canonicalHostedName(name)).filter(Boolean))];
  if (names.length < 2) throw new SiloError("panel_needs_two", "Panel mode needs two or more AIs.");
  return names;
}

function bumpChecks(ctx, empty) {
  const row = ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [ctx.actor.connection_id])[0];
  if (!row) return;
  updateRow(ctx.sql, "connections", row.id, {
    checks_total: Number(row.checks_total || 0) + 1,
    checks_empty: Number(row.checks_empty || 0) + (empty ? 1 : 0),
    last_check_at: ctx.now(),
  });
}

function sourceVendor(ctx, task) {
  if (!task || !task.created_by_connection) return "";
  const row = ctx.sql.all(
    `SELECT vendor FROM connections WHERE id = ?`,
    [task.created_by_connection],
  )[0];
  return row && row.vendor ? row.vendor : "another AI";
}

function requireOwner(ctx) {
  if (!ctx.actor || ctx.actor.kind !== "owner") {
    throw new SiloError("owner_only", "Only the license owner can do that.");
  }
}

function requireActor(ctx) {
  if (!ctx.actor || (ctx.actor.kind !== "owner" && ctx.actor.kind !== "connection")) {
    throw new SiloError("unauthorized", "Unauthorized.");
  }
}

const SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_MAX_LIMIT = 200;
const BULK_MAX = 50;
const IMMUTABLE_TASK_FIELDS = new Set([
  "task_no", "id", "created_at", "completed_by", "completed_at",
  "request_hash", "result_md", "result_r2_key", "claimed_by_connection",
  "status", "started_at", "retrieved_at",
]);
const MUTABLE_TASK_FIELDS = new Set([
  "assigned_ai", "priority", "project", "category", "tags", "due_at", "request",
]);

function searchLimit(value) {
  if (value == null || value === "") return SEARCH_DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return SEARCH_DEFAULT_LIMIT;
  return Math.min(n, SEARCH_MAX_LIMIT);
}

function searchOffset(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return 0;
  return n;
}

function historyNoteLines(ctx, lines) {
  if (historyCutoffIso(ctx)) lines.push("History is windowed to the last 30 days on Free.");
  if (historyCutoffIso(ctx)) lines.push(FREE_HISTORY_NOTE);
  return lines;
}

function clipKeep(value, max) {
  const text = String(value || "");
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

function matchesQuery(haystack, query) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return true;
  return String(haystack || "").toLowerCase().includes(needle);
}

function dateBound(value, endOfDay) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return endOfDay ? text + "T23:59:59.999Z" : text + "T00:00:00.000Z";
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

async function packTask(ctx, task) {
  const promptText = await taskPrompt(ctx, task);
  const notes = await taskNotes(ctx, task);
  const resultText = task.result_md || task.result_r2_key ? await taskResult(ctx, task) : "";
  const appends = await taskAppends(ctx, task);
  return {
    task_no: task.task_no,
    id: task.id,
    status: task.status,
    assigned_ai: task.assigned_ai,
    category: task.category || null,
    project: task.project || null,
    priority: task.priority || null,
    tags: task.tags || null,
    due_at: task.due_at || null,
    request: promptText,
    notes,
    result_md: resultText || null,
    completed_at: task.completed_at || null,
    completed_by: task.completed_by || null,
    created_at: task.created_at || null,
    updated_at: task.updated_at || null,
    appends,
  };
}

function formatAppendBlock(subject, ai, createdAt, content) {
  return "---\n### " + subject + "\n**AI:** " + ai
    + " · **Date:** " + (formatEtDate(createdAt) || createdAt)
    + " · **Time:** " + (formatEt(createdAt) || createdAt)
    + "\n\n" + content;
}

async function taskAppends(ctx, task) {
  const rows = ctx.sql.all(
    `SELECT id, task_no, subject, ai, content, created_at
     FROM task_entries WHERE task_id = ? ORDER BY created_at, id`,
    [task.id],
  );
  const out = [];
  for (const row of rows) {
    const content = await openText(ctx, "task_entries:" + row.id + ":content", row.content);
    const subject = row.subject || "Follow-up";
    const ai = row.ai || "AI";
    out.push({
      id: row.id,
      task_no: row.task_no,
      subject,
      ai,
      content: content || "",
      created_at: row.created_at,
      block: formatAppendBlock(subject, ai, row.created_at, content || ""),
    });
  }
  return out;
}

async function searchCorpus(ctx, task, scope) {
  const prompt = await taskPrompt(ctx, task);
  const result = (task.result_md || task.result_r2_key) ? await taskResult(ctx, task) : "";
  const notes = await taskNotes(ctx, task);
  const appends = await taskAppends(ctx, task);
  const appendText = appends.map(item => [item.subject, item.ai, item.content].join("\n")).join("\n");
  if (scope === "prompt") return prompt;
  if (scope === "result") return [result, appendText].join("\n");
  return [prompt, result, notes.join("\n"), appendText, task.category, task.project, task.tags, task.priority].join("\n");
}

async function searchTasks(ctx, args) {
  requireActor(ctx);
  const query = String(args.query || args.q || "").trim();
  const vendor = assignedAiFilterName(args.ai || args.assigned_ai || args.vendor || (ctx.actor.kind === "connection" ? ctx.actor.vendor : null));
  const status = args.status ? String(args.status).trim().toLowerCase() : null;
  const category = args.category || args.project || null;
  const scope = String(args.in || "all").trim().toLowerCase();
  const dateFrom = dateBound(args.date_from, false);
  const dateTo = dateBound(args.date_to, true);
  const cutoff = historyCutoffIso(ctx);
  const limit = searchLimit(args.limit);
  const offset = searchOffset(args.offset);
  const rows = ctx.sql.all(
    `SELECT * FROM tasks
     WHERE (? IS NULL OR created_at >= ?)
       AND (? IS NULL OR created_at >= ?)
       AND (? IS NULL OR created_at <= ?)
       AND (? IS NULL OR lower(status) = lower(?))
       AND (? IS NULL OR lower(assigned_ai) = lower(?))
       AND (? IS NULL OR lower(category) = lower(?) OR lower(COALESCE(project, '')) = lower(?))
     ORDER BY created_at DESC, task_no DESC`,
    [cutoff, cutoff, dateFrom, dateFrom, dateTo, dateTo, status, status, vendor, vendor, category, category, category],
  );
  const matched = [];
  for (const row of rows) {
    if (!taskVisibleToActor(ctx, row)) continue;
    const corpus = await searchCorpus(ctx, row, scope === "prompt" || scope === "result" ? scope : "all");
    if (!matchesQuery(corpus, query)) continue;
    matched.push(row);
  }
  const reportHits = [];
  if (ctx.actor.kind === "owner" && scope !== "prompt" && scope !== "result") {
    const reports = ctx.sql.all(`SELECT id, name, spec_md, updated_at FROM saved_reports ORDER BY updated_at DESC`);
    for (const report of reports) {
      if (cutoff && String(report.updated_at || "") < cutoff) continue;
      const name = await openMaybe(ctx, "saved_reports:" + report.id + ":name", report.name);
      const spec = await openMaybe(ctx, "saved_reports:" + report.id + ":spec_md", report.spec_md);
      if (!matchesQuery(String(name || "") + "\n" + String(spec || ""), query)) continue;
      reportHits.push({ name: name || "report", updated_at: report.updated_at, snippet: clip(spec || name || "", 120) });
    }
  }
  const page = matched.slice(offset, offset + limit);
  const lines = [];
  if (!page.length && !reportHits.length) lines.push(query ? "No matches for that search." : "Nothing matched those filters.");
  for (const row of page) {
    const title = clip(await taskPrompt(ctx, row), 80);
    lines.push("#" + row.task_no + " · " + (row.status || "open") + " · " + (row.assigned_ai || "inbox") + " · " + title);
  }
  for (const report of reportHits.slice(0, Math.max(0, limit - page.length))) {
    lines.push("Report · " + report.name + " · " + report.snippet);
  }
  historyNoteLines(ctx, lines);
  return spoken("Search", lines, {
    summary: (page.length + reportHits.length) + " match" + ((page.length + reportHits.length) === 1 ? "" : "es"),
    read: true,
    footer: "Next: say get #N or bulk_get",
    data: {
      query,
      total: matched.length,
      offset,
      limit,
      history_days: cutoff ? FREE_HISTORY_DAYS : null,
      tasks: page.map(row => ({
        task_no: row.task_no,
        status: row.status,
        assigned_ai: row.assigned_ai,
        category: row.category,
        project: row.project || null,
        created_at: row.created_at,
      })),
      reports: reportHits,
    },
  });
}

async function bulkGetTasks(ctx, args) {
  requireActor(ctx);
  const nos = bulkTaskNos(args);
  if (!nos.length) {
    throw new SiloError("task_required", "Pass task_nos, for example [274, 275] or \"#274, #275\".");
  }
  if (nos.length > BULK_MAX) {
    throw new SiloError("too_many_tasks", "Fetch at most " + BULK_MAX + " tasks in one call.");
  }
  const packed = [];
  const lines = [];
  for (const taskNo of nos) {
    const rows = ctx.sql.all(`SELECT * FROM tasks WHERE task_no = ?`, [taskNo]);
    const task = rows[0];
    if (!task || !taskVisibleToActor(ctx, task)) {
      lines.push("#" + taskNo + " · not found");
      continue;
    }
    if (!taskInsideHistory(ctx, task)) {
      lines.push("#" + taskNo + " · " + FREE_HISTORY_NOTE);
      packed.push({ task_no: taskNo, history_locked: true });
      continue;
    }
    const item = await packTask(ctx, task);
    packed.push(item);
    lines.push("#" + item.task_no + " · " + (item.status || "open") + " · " + (item.assigned_ai || "inbox"));
    pushLabeled(lines, "Prompt", item.request);
    if (item.result_md) pushLabeled(lines, "Result", item.result_md);
    for (const entry of item.appends) lines.push(entry.block);
  }
  historyNoteLines(ctx, lines);
  return spoken("Tasks", lines, {
    summary: packed.length + " task" + (packed.length === 1 ? "" : "s"),
    read: true,
    preserve: true,
    keepHeadings: true,
    footer: "Next: say search or get #N",
    data: { tasks: packed, history_days: historyCutoffIso(ctx) ? FREE_HISTORY_DAYS : null },
  });
}

function callingAiName(ctx, args) {
  if (ctx.actor && ctx.actor.kind === "connection") {
    return clip(ctx.actor.vendor || "connection", 80);
  }
  const named = args && (args.ai || args.assigned_ai || args.vendor || args.name);
  if (named && String(named).trim()) return clip(named, 80);
  if (ctx.actor && ctx.actor.vendor) return ctx.actor.vendor;
  return "owner";
}

async function appendTask(ctx, args) {
  requireActor(ctx);
  const task = requireTask(ctx, args);
  assertTaskReadable(ctx, task);
  if (!taskInsideHistory(ctx, task)) throw new SiloError("history_window", FREE_HISTORY_NOTE);
  const subject = clip(requiredText(args.subject, "subject_required", "A subject is required."), 120);
  const content = clipKeep(requiredText(args.content || args.result_md || args.body, "content_required", "Append content is required."), 16000);
  const ai = callingAiName(ctx, args);
  const now = ctx.now();
  const id = ulid(Date.parse(now));
  const originalResult = task.result_md;
  insertRow(ctx.sql, "task_entries", {
    id,
    task_id: task.id,
    task_no: task.task_no,
    subject,
    ai,
    content: await sealText(ctx, "task_entries:" + id + ":content", content),
    created_at: now,
  });
  await addEntry(ctx, task, "append", formatAppendBlock(subject, ai, now, content));
  updateRow(ctx.sql, "tasks", task.id, { updated_at: now });
  const stored = ctx.sql.all(`SELECT result_md FROM tasks WHERE id = ?`, [task.id])[0];
  if ((stored && stored.result_md) !== originalResult) {
    throw new SiloError("append_overwrite", "Append refused to change the original result.");
  }
  const block = formatAppendBlock(subject, ai, now, content);
  return spoken("Appended", [
    "Appended to task " + task.task_no + ".",
    block,
  ], {
    preserve: true,
    keepHeadings: true,
    data: { task_no: task.task_no, subject, ai, created_at: now, result_md: originalResult ? await taskResult(ctx, task) : null },
    task: reload(ctx, task.id),
    write: { stage: "append", status: task.status, task_category: task.category, vendor: ai },
  });
}

function rejectImmutable(args, task) {
  const source = args || {};
  if (source.created_at != null && source.created_at !== "") {
    throw new SiloError("immutable_field", "created_at cannot be changed.");
  }
  if (source.completed_at != null && source.completed_at !== "") {
    throw new SiloError("immutable_field", "completed_at cannot be changed.");
  }
  if (source.completed_by != null && source.completed_by !== "") {
    throw new SiloError("immutable_field", "completed_by cannot be changed.");
  }
  if (source.result_md != null && source.result_md !== "") {
    throw new SiloError("immutable_field", "result_md cannot be changed.");
  }
  if (source.status != null && source.status !== "") {
    throw new SiloError("immutable_field", "status cannot be changed with update. Use reopen, complete, or archive.");
  }
  if (task && source.id != null && String(source.id) !== String(task.id) && !/^\d+$/.test(String(source.id)) && !/^#\d+$/.test(String(source.id))) {
    throw new SiloError("immutable_field", "id cannot be changed.");
  }
  if (task && source.task_no != null && String(source.task_no).replace(/^#/, "") !== String(task.task_no) && bulkTaskNos({ task_no: source.task_no }).length <= 1) {
    const wanted = Number(String(source.task_no).replace(/^#/, ""));
    if (Number.isInteger(wanted) && wanted !== Number(task.task_no)) {
      throw new SiloError("immutable_field", "task_no cannot be changed.");
    }
  }
}

async function updateTask(ctx, args) {
  requireOwner(ctx);
  const task = requireTask(ctx, args);
  rejectImmutable(args, task);
  if (!taskInsideHistory(ctx, task)) throw new SiloError("history_window", FREE_HISTORY_NOTE);
  const patch = {};
  if (args.assigned_ai != null || args.assigned_to != null || args.ai != null) {
    const assignment = await ownerAssignment(ctx, args.assigned_ai || args.assigned_to || args.ai);
    await assertHeadlessQueueAllowed(ctx, assignment.assigned_ai);
    patch.assigned_ai = assignment.assigned_ai;
    patch.assigned_connection = assignment.assigned_connection;
  }
  if (args.priority != null) patch.priority = clip(args.priority, 40);
  if (args.project != null) patch.project = clip(args.project, 120);
  if (args.category != null) patch.category = normalizeCategory(args.category);
  if (args.tags != null) patch.tags = asList(args.tags).join(", ");
  if (args.due_at != null) patch.due_at = dateBound(args.due_at, false) || String(args.due_at);
  if (args.request != null || args.prompt != null) {
    const request = clip(requiredText(args.request || args.prompt, "request_required", "A request is required."), 8000);
    patch.request = await sealText(ctx, "tasks:" + task.id + ":request", request);
    const currentPrompt = await openTaskField(ctx, task, "prompt");
    const currentRequest = await openTaskField(ctx, task, "request");
    if (!currentPrompt || currentPrompt === currentRequest) {
      patch.prompt = await sealText(ctx, "tasks:" + task.id + ":prompt", request);
      patch.prompt_len = request.length;
    }
    patch.request_hash = await lookupHash(ctx, request);
  }
  const changed = Object.keys(patch).filter(key => MUTABLE_TASK_FIELDS.has(key) || key === "assigned_connection" || key === "prompt" || key === "prompt_len" || key === "request_hash");
  if (!changed.length) throw new SiloError("nothing_to_update", "Pass assigned_ai, priority, project, category, tags, due_at, or request.");
  const now = ctx.now();
  patch.updated_at = now;
  updateRow(ctx.sql, "tasks", task.id, patch);
  insertRow(ctx.sql, "task_audit", {
    id: ulid(Date.parse(now)),
    task_id: task.id,
    task_no: task.task_no,
    action: "update",
    actor: "owner",
    detail: JSON.stringify(changed.filter(key => key !== "request_hash")),
    created_at: now,
  });
  const updated = reload(ctx, task.id);
  await enqueueHeadlessOrBlock(ctx, updated);
  return spoken("Updated", ["Updated task " + updated.task_no + "."], {
    data: {
      task_no: updated.task_no,
      assigned_ai: updated.assigned_ai,
      priority: updated.priority || null,
      project: updated.project || null,
      category: updated.category || null,
      tags: updated.tags || null,
      due_at: updated.due_at || null,
      updated_at: updated.updated_at,
    },
    task: updated,
    write: { stage: "update", status: updated.status, task_category: updated.category, vendor: updated.assigned_ai || "" },
  });
}

async function reopenTask(ctx, args) {
  requireOwner(ctx);
  const task = requireTask(ctx, args);
  if (!taskInsideHistory(ctx, task)) throw new SiloError("history_window", FREE_HISTORY_NOTE);
  if (task.status !== "done") throw new SiloError("not_done", "Only a completed task can be reopened.");
  const originalResult = task.result_md;
  const originalCompletedAt = task.completed_at;
  const originalCompletedBy = task.completed_by;
  const now = ctx.now();
  const patch = {
    status: "inbox",
    claimed_by_connection: null,
    claimed_at: null,
    started_at: null,
    retrieved_at: null,
    updated_at: now,
  };
  if (args.assigned_ai != null || args.assigned_to != null || args.ai != null) {
    const assignment = await ownerAssignment(ctx, args.assigned_ai || args.assigned_to || args.ai);
    await assertHeadlessQueueAllowed(ctx, assignment.assigned_ai);
    patch.assigned_ai = assignment.assigned_ai;
    patch.assigned_connection = assignment.assigned_connection;
  } else {
    await assertHeadlessQueueAllowed(ctx, task.assigned_ai);
  }
  updateRow(ctx.sql, "tasks", task.id, patch);
  insertRow(ctx.sql, "task_audit", {
    id: ulid(Date.parse(now)),
    task_id: task.id,
    task_no: task.task_no,
    action: "reopen",
    actor: "owner",
    detail: patch.assigned_ai ? ("assigned_ai=" + patch.assigned_ai) : "inbox",
    created_at: now,
  });
  const updated = reload(ctx, task.id);
  if (updated.result_md !== originalResult || updated.completed_at !== originalCompletedAt || updated.completed_by !== originalCompletedBy) {
    throw new SiloError("reopen_integrity", "Reopen kept the prior result.");
  }
  await enqueueHeadlessOrBlock(ctx, updated);
  return spoken("Reopened", [
    "Reopened task " + updated.task_no + (updated.assigned_ai ? " for " + updated.assigned_ai : "") + ".",
  ], {
    data: {
      task_no: updated.task_no,
      status: updated.status,
      assigned_ai: updated.assigned_ai,
      result_md: await taskResult(ctx, updated),
      completed_at: updated.completed_at,
    },
    task: updated,
    write: { stage: "reopen", status: "inbox", task_category: updated.category, vendor: updated.assigned_ai || "" },
  });
}

async function performKb(ctx, action, args) {
  if (action === "search" || (args && (args.query || args.q))) return searchTasks(ctx, args);
  return spoken("Search", [
    "Pass query or q to search tasks, results, notes, appends, and reports.",
    "Filters: ai, status, date_from, date_to, category, in, limit, offset.",
  ], { read: true });
}

export async function exportBuyerTasks(ctx) {
  requireOwner(ctx);
  const cutoff = historyCutoffIso(ctx);
  const rows = ctx.sql.all(
    `SELECT id, task_no, status, assigned_ai, category, priority, project, tags,
            request, prompt, result_md, result_r2_key, created_at, completed_at, due_at
     FROM tasks
     WHERE (? IS NULL OR created_at >= ?)
     ORDER BY task_no`,
    [cutoff, cutoff],
  );
  const tasks = [];
  for (const row of rows) {
    tasks.push(await exportBuyerTask(ctx, row));
  }
  return {
    format: "fleetly-tasks-export",
    exported_at: ctx.now(),
    tasks,
  };
}

async function exportBuyerTask(ctx, task) {
  const request = await taskPrompt(ctx, task);
  const result = (task.result_md || task.result_r2_key) ? await taskResult(ctx, task) : "";
  const notes = await exportBuyerNotes(ctx, task);
  return {
    task_no: task.task_no,
    status: task.status || null,
    assigned_ai: task.assigned_ai || null,
    category: task.category || null,
    priority: task.priority || null,
    project: task.project || null,
    tags: task.tags || null,
    request: request || "",
    result: result || "",
    notes,
    created_at: task.created_at || null,
    completed_at: task.completed_at || null,
    due_at: task.due_at || null,
  };
}

async function exportBuyerNotes(ctx, task) {
  const notes = [];
  const noteRows = ctx.sql.all(
    `SELECT id, author, body_md, created_at FROM notes WHERE task_id = ? ORDER BY created_at, id`,
    [task.id],
  );
  for (const row of noteRows) {
    const content = await openText(ctx, "notes:" + row.id + ":body_md", row.body_md);
    notes.push({
      author: row.author || "owner",
      ai: null,
      subject: "Note",
      content: content || "",
      created_at: row.created_at || null,
    });
  }
  const entryRows = ctx.sql.all(
    `SELECT id, subject, ai, content, created_at FROM task_entries WHERE task_id = ? ORDER BY created_at, id`,
    [task.id],
  );
  for (const row of entryRows) {
    const content = await openText(ctx, "task_entries:" + row.id + ":content", row.content);
    notes.push({
      author: row.ai || "AI",
      ai: row.ai || null,
      subject: row.subject || "Follow-up",
      content: content || "",
      created_at: row.created_at || null,
    });
  }
  notes.sort((left, right) => String(left.created_at || "").localeCompare(String(right.created_at || "")));
  return notes;
}

export function exportAdminBackup(sql) {
  return exportLicense(sql);
}

export function restoreAdminBackup(sql, backup, targetLicenseId) {
  restoreLicense(sql, backup, targetLicenseId);
}

function taskLookup(args) {
  const source = args || {};
  const many = bulkTaskNos(source);
  if (many.length === 1) return { task_no: many[0] };
  for (const field of ["task_no", "task", "id", "task_id"]) {
    if (source[field] == null || source[field] === "") continue;
    const text = String(source[field]).trim();
    if (!text) continue;
    const hashed = text.match(/^#(\d+)$/);
    if (hashed) return { task_no: Number(hashed[1]) };
    if (/^\d+$/.test(text)) return { task_no: Number(text) };
    return { task_id: text };
  }
  return null;
}

function bulkTaskNos(args) {
  const source = args || {};
  const found = [];
  const push = (value) => {
    if (value == null || value === "") return;
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    const text = String(value);
    const matches = text.match(/#?\d+/g) || [];
    if (matches.length > 1 || /[, ]/.test(text)) {
      for (const item of matches) {
        const n = Number(String(item).replace(/^#/, ""));
        if (Number.isInteger(n) && n > 0) found.push(n);
      }
      return;
    }
    const hashed = text.trim().match(/^#?(\d+)$/);
    if (hashed) found.push(Number(hashed[1]));
  };
  push(source.task_nos);
  push(source.tasks);
  if (!found.length) {
    push(source.task_no);
    push(source.task);
  }
  const unique = [];
  for (const n of found) {
    if (!unique.includes(n)) unique.push(n);
  }
  return unique;
}

function requireTask(ctx, args) {
  const ref = taskLookup(args);
  let rows = [];
  if (ref && ref.task_id) rows = ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [ref.task_id]);
  else if (ref && ref.task_no != null) rows = ctx.sql.all(`SELECT * FROM tasks WHERE task_no = ?`, [ref.task_no]);
  if (!rows[0]) {
    throw new SiloError(
      "not_found",
      "No task with that task_no. Pass task_no, \"#N\", or id. List tasks to see what is open.",
    );
  }
  return rows[0];
}

function readUsagePercent(args) {
  const source = args || {};
  const keys = ["pct_used", "pct", "percent", "usage_pct"];
  let raw = null;
  for (const key of keys) {
    if (source[key] != null && String(source[key]).trim() !== "") {
      raw = source[key];
      break;
    }
  }
  if (raw == null) return NaN;
  return Number(String(raw).trim().replace(/\s*%$/, ""));
}

function requireConnection(ctx, args) {
  if (args.connection_id) {
    const rows = ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [String(args.connection_id)]);
    if (rows[0]) return rows[0];
  }
  const vendor = args.vendor || args.ai || args.name;
  if (vendor) {
    const rows = ctx.sql.all(`SELECT * FROM connections WHERE lower(vendor) = lower(?)`, [String(vendor)]);
    if (rows[0]) return rows[0];
    const hosted = connectionRowsForName(ctx, vendor);
    if (hosted[0]) {
      const full = ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [hosted[0].id])[0];
      if (full) return full;
    }
  }
  throw new SiloError("not_found", "No AI with that name.");
}

function reload(ctx, id) {
  return ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [id])[0];
}

function nextTaskNo(sql) {
  const rows = sql.all(`SELECT COALESCE(MAX(task_no), 0) + 1 AS n FROM tasks`);
  return Number(rows[0].n);
}

// Inbox and working tasks this connection can claim or already holds.
// Name match covers owner-queued rows that store the vendor and no id.
export function countClaimableTasks(sql, connectionId, cutoff) {
  const id = String(connectionId || "");
  const conn = sql.all(`SELECT id, vendor, status FROM connections WHERE id = ?`, [id])[0];
  if (!conn || conn.status !== "active") return 0;
  const rows = sql.all(
    `SELECT COUNT(*) AS n FROM tasks
     WHERE status IN ('inbox', 'working')
       AND (? IS NULL OR created_at >= ?)
       AND (
         assigned_connection = ?
         OR (assigned_connection IS NULL AND lower(assigned_ai) = lower(?))
         OR (assigned_connection IS NULL AND lower(assigned_ai) = lower(?))
       )`,
    [cutoff || null, cutoff || null, id, conn.vendor || "", canonicalHostedName(conn.vendor) || conn.vendor || ""],
  );
  const assigned = Number(rows[0] && rows[0].n || 0);
  return assigned + countUnackedRequestedResults(sql, id, cutoff);
}

// Finished (done, blocked, or archived) tasks this AI queued for another AI,
// whose result the requesting AI has not yet read with "my tasks:".
export function countUnackedRequestedResults(sql, connectionId, cutoff) {
  const id = String(connectionId || "");
  if (!id || !tableColumns(sql, "tasks").has("result_delivered_at")) return 0;
  const conn = sql.all(`SELECT vendor FROM connections WHERE id = ?`, [id])[0] || {};
  const vendor = String(conn.vendor || "");
  const hosted = canonicalHostedName(vendor) || vendor;
  const rows = sql.all(
    "SELECT COUNT(*) AS n FROM tasks" +
    " WHERE created_by_connection = ?" +
    "   AND status IN ('done', 'blocked', 'archived')" +
    "   AND result_delivered_at IS NULL" +
    "   AND (assigned_connection IS NULL OR assigned_connection != ?)" +
    "   AND NOT (assigned_connection IS NULL AND (" +
    "     lower(COALESCE(assigned_ai, '')) = lower(?)" +
    "     OR lower(COALESCE(assigned_ai, '')) = lower(?)" +
    "   ))" +
    "   AND (? IS NULL OR created_at >= ?)",
    [id, id, vendor, hosted, cutoff || null, cutoff || null],
  );
  return Number(rows[0] && rows[0].n || 0);
}

async function unackedRequestedResults(ctx) {
  const id = ctx.actor.connection_id;
  if (!id || !tableColumns(ctx.sql, "tasks").has("result_delivered_at")) return [];
  const cutoff = historyCutoffIso(ctx);
  const vendor = String(ctx.actor.vendor || "");
  const hosted = canonicalHostedName(vendor) || vendor;
  return ctx.sql.all(
    "SELECT t.*, c.vendor AS created_by_vendor FROM tasks t" +
    " LEFT JOIN connections c ON c.id = t.created_by_connection" +
    " WHERE t.created_by_connection = ?" +
    "   AND t.status IN ('done', 'blocked', 'archived')" +
    "   AND t.result_delivered_at IS NULL" +
    "   AND (t.assigned_connection IS NULL OR t.assigned_connection != ?)" +
    "   AND NOT (t.assigned_connection IS NULL AND (" +
    "     lower(COALESCE(t.assigned_ai, '')) = lower(?)" +
    "     OR lower(COALESCE(t.assigned_ai, '')) = lower(?)" +
    "   ))" +
    "   AND (? IS NULL OR t.created_at >= ?)" +
    " ORDER BY t.completed_at, t.task_no",
    [id, id, vendor, hosted, cutoff, cutoff],
  );
}

async function unackedFleetRequestedResults(ctx, vendor) {
  if (!tableColumns(ctx.sql, "tasks").has("result_delivered_at")) return [];
  const cutoff = historyCutoffIso(ctx);
  const filter = assignedAiFilterName(vendor);
  return ctx.sql.all(
    "SELECT t.*, c.vendor AS created_by_vendor FROM tasks t" +
    " LEFT JOIN connections c ON c.id = t.created_by_connection" +
    " WHERE t.created_by_connection IS NOT NULL" +
    "   AND t.status IN ('done', 'blocked', 'archived')" +
    "   AND t.result_delivered_at IS NULL" +
    "   AND (t.assigned_connection IS NULL OR t.assigned_connection != t.created_by_connection)" +
    "   AND (? IS NULL OR t.created_at >= ?)" +
    "   AND (? IS NULL OR lower(c.vendor) = lower(?))" +
    " ORDER BY t.completed_at, t.task_no",
    [cutoff, cutoff, filter, filter],
  );
}

function publicTask(row) {
  return {
    task_no: row.task_no,
    status: row.status,
    assigned_ai: row.assigned_ai,
    mode: row.mode,
    request: clip(row.request, 80),
  };
}

function getSetting(sql, key) {
  const rows = sql.all(`SELECT value FROM settings WHERE key = ?`, [key]);
  return rows.length ? rows[0].value : null;
}

function setSetting(sql, key, value) {
  const existing = getSetting(sql, key);
  if (existing == null) sql.run(`INSERT INTO settings (key, value) VALUES (?, ?)`, [key, value]);
  else sql.run(`UPDATE settings SET value = ? WHERE key = ?`, [value, key]);
}

export function rememberLicense(sql, license, options) {
  const allowShredded = options && options.allowShredded;
  if (getSetting(sql, "shredded") === "1" && !allowShredded) {
    throw new SiloError("shredded", "This license was deleted.");
  }
  if (!getSetting(sql, "license_id")) {
    sql.run(`INSERT INTO settings (key, value) VALUES ('license_id', ?)`, [license.id]);
  }
  const locked = getSetting(sql, "license_id");
  if (locked !== license.id) {
    throw new SiloError("isolation", "License mismatch.");
  }
  if (license.wrapped_data_key) setSetting(sql, "wrapped_data_key", license.wrapped_data_key);
  if (license.channel) setSetting(sql, "channel", license.channel);
  if (license.plan_tier) setSetting(sql, "plan_tier", license.plan_tier);
  if (license.dek_version) setSetting(sql, "dek_version", String(license.dek_version));
  setSetting(sql, "internal", license.internal ? "1" : "0");
  return getSetting(sql, "wrapped_data_key");
}

export function storedLicense(sql, fallback) {
  const id = getSetting(sql, "license_id");
  if (!id) return null;
  return {
    id,
    plan_tier: getSetting(sql, "plan_tier") || (fallback && fallback.plan_tier) || "template",
    channel: getSetting(sql, "channel") || (fallback && fallback.channel) || "stable",
    internal: getSetting(sql, "internal") === "1" || !!(fallback && fallback.internal),
    wrapped_data_key: getSetting(sql, "wrapped_data_key") || (fallback && fallback.wrapped_data_key) || null,
    dek_version: Number(getSetting(sql, "dek_version") || (fallback && fallback.dek_version) || 1),
    shredded: getSetting(sql, "shredded") === "1",
  };
}

export async function readHeadlessTaskBundle(ctx, task) {
  const request = await openTaskField(ctx, task, "request");
  const prompt = await openTaskField(ctx, task, "prompt");
  const notes = await taskNotes(ctx, task);
  const appends = await taskAppends(ctx, task);
  return { request, prompt, notes, appends };
}

export async function writeHeadlessNote(ctx, task, body) {
  const noteId = ulid(Date.parse(ctx.now()));
  insertRow(ctx.sql, "notes", {
    id: noteId,
    task_id: task.id,
    author: canonicalHostedName(task && task.assigned_ai) || "headless",
    body_md: await sealText(ctx, "notes:" + noteId + ":body_md", clip(body, 8000)),
    created_at: ctx.now(),
  });
}

export async function completeHeadlessTask(ctx, task, resultMd) {
  const current = reload(ctx, task.id);
  const worker = canonicalHostedName(current && current.assigned_ai) || "the headless worker";
  if (!current) throw new SiloError("task_changed_midflight", "The task changed while " + worker + " was running.");
  if (current.status === "done" || current.status === "archived") {
    throw new SiloError("task_changed_midflight", "The task changed while " + worker + " was running.");
  }
  if (!isHeadlessAssignee(ctx.env || {}, current.assigned_ai)) {
    throw new SiloError("task_changed_midflight", "The task changed while " + worker + " was running.");
  }
  const running = ctx.sql.all(
    `SELECT * FROM headless_jobs WHERE task_id = ? AND status = 'running' ORDER BY started_at DESC, id DESC LIMIT 1`,
    [current.id],
  )[0];
  if (running && running.model && headlessModel(ctx.env || {}, current.assigned_ai) !== running.model) {
    throw new SiloError("task_changed_midflight", "The task changed while " + worker + " was running.");
  }
  if (current.status === "inbox") {
    const now = ctx.now();
    updateRow(ctx.sql, "tasks", current.id, {
      status: "working",
      started_at: current.started_at || now,
      retrieved_at: current.retrieved_at || now,
    });
  }
  const result = await completeTask(ctx, { id: current.id, result_md: resultMd });
  await persistSideEffects(ctx, result, 0);
  return result;
}

export async function runLicenseHeadlessAlarm(ctx) {
  return runHeadlessAlarm(ctx, {
    readTaskBundle: readHeadlessTaskBundle,
    completeTask: completeHeadlessTask,
    writeNote: writeHeadlessNote,
  });
}

export async function persistSideEffects(ctx, result, elapsedMs = 0) {
  if (!result || !result.write) return;
  await syncOpenCounts(ctx);
  try {
    if (result.task) await syncCron(ctx, result.task);
  } catch (err) {
    console.log(JSON.stringify({
      event: "cron_sync_failed",
      source_id: ctx.pepper && ctx.license ? await hmacHex(ctx.pepper, ctx.license.id) : "redacted",
    }));
  }
  try {
    await emit(ctx, Object.assign({}, result.write, { tool_latency_ms: elapsedMs }));
  } catch (err) {
    console.log(JSON.stringify({
      event: "metric_write_failed",
      source_id: ctx.pepper && ctx.license ? await hmacHex(ctx.pepper, ctx.license.id) : "redacted",
    }));
  }
}

function requiredText(value, code, message) {
  const text = String(value || "").trim();
  if (!text) throw new SiloError(code, message);
  return text;
}

function clip(value, max) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

function asList(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  if (value == null || value === "") return [];
  return String(value).split(",").map(item => item.trim()).filter(Boolean);
}

function parseList(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function optionalInt(value, min, max, code) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new SiloError(code, "Value out of range.");
  return n;
}

function numberOrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function namesMatch(left, right) {
  if (hostedNamesMatch(left, right)) return true;
  return String(left || "").trim().toLowerCase() === String(right || "").trim().toLowerCase();
}

// Case-insensitive vendor on this license. Two active connections that fold
// to the same name, or a name that is not a connection, leave the task unpinned.
function activeConnectionIdForVendor(ctx, vendor) {
  const name = vendor == null ? "" : String(vendor);
  if (!name) return null;
  const rows = connectionRowsForName(ctx, name).filter(row => row.status === "active");
  return rows.length === 1 ? rows[0].id : null;
}

function millisBetween(start, end) {
  const a = Date.parse(start || "");
  const b = Date.parse(end || "");
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return b - a;
}

function addDaysIso(iso, days) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function nextRecurringRunAfter(task, nowIso) {
  const rule = task && task.recurrence_rule;
  if (rule !== "daily" && rule !== "weekly") return null;
  const days = rule === "weekly" ? 7 : 1;
  const start = Date.parse(task.next_run_at || "");
  const now = Date.parse(nowIso);
  if (!Number.isFinite(start) || !Number.isFinite(now)) return addDaysIso(nowIso, days);
  if (start > now) return task.next_run_at;
  const step = days * 24 * 60 * 60 * 1000;
  const jumps = Math.floor((now - start) / step) + 1;
  return new Date(start + jumps * step).toISOString();
}

function decodeB64(value) {
  try {
    const bin = atob(String(value || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (e) {
    return null;
  }
}

const IMPORT_MAX = 100;
const IMPORT_TEXT_MAX = 200000;
const IMPORT_REF_MAX = 500;

function failImport(code, message, status, conflicts, planned) {
  const err = new SiloError(code, message || code);
  err.httpStatus = status || 400;
  err.conflicts = conflicts || [];
  if (planned) err.planned = planned;
  return err;
}

function positiveInt(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 1000000000) return null;
  return value;
}

function boundedText(value, max, code) {
  if (value == null) return "";
  const text = String(value);
  if (text.length > max) throw failImport(code, "Text is too large.");
  return text;
}

function parseImportDate(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw failImport("bad_date", "Invalid date.");
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(text)) {
    throw failImport("bad_date", "Invalid date.");
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw failImport("bad_date", "Invalid date.");
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text + "T00:00:00.000Z";
  return new Date(ms).toISOString();
}

function importStatus(value) {
  if (value == null || value === "") return "inbox";
  const text = String(value).trim().toLowerCase();
  if (text === "inbox" || text === "working" || text === "done" || text === "archived") return text;
  throw failImport("bad_status", "Status must be inbox, working, done, or archived.");
}

function uniqueSorted(nums) {
  return [...new Set(nums)].sort((a, b) => a - b);
}

async function importAssignment(ctx, raw) {
  const connectionId = raw.connection_id == null ? "" : String(raw.connection_id).trim();
  const name = raw.assigned_ai == null ? "" : String(raw.assigned_ai).trim();
  if (connectionId) {
    const resolved = await resolveAssignee(ctx, connectionId);
    if (resolved.assignee) {
      return { assigned_ai: clip(resolved.assignee.vendor, 80), assigned_connection: resolved.assignee.id };
    }
  }
  if (name) {
    const resolved = await resolveAssignee(ctx, name);
    if (resolved.assignee) {
      return { assigned_ai: clip(resolved.assignee.vendor, 80), assigned_connection: resolved.assignee.id };
    }
    return { assigned_ai: clip(canonicalHostedName(name) || name, 80), assigned_connection: null };
  }
  return { assigned_ai: null, assigned_connection: null };
}

async function loadExistingTasks(ctx) {
  const rows = ctx.sql.all(`SELECT * FROM tasks`);
  for (const row of rows) {
    row.task_no = Number(row.task_no);
    row.external_plain = null;
    if (row.external_ref) {
      row.external_plain = await openMaybe(ctx, "tasks:" + row.id + ":external_ref", row.external_ref);
    }
  }
  return rows;
}

async function readStoredResult(ctx, row) {
  if (!row) return null;
  if (row.result_r2_key) {
    if (!ctx.blobs) throw new SiloError("blobs_unconfigured", "Blob storage is not configured.");
    const bytes = await ctx.blobs.get(row.result_r2_key);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }
  if (!row.result_md) return null;
  return openText(ctx, "tasks:" + row.id + ":result_md", row.result_md);
}

async function writeResultFields(ctx, id, plain, staged) {
  const stored = await storeResult(ctx, { id }, plain);
  if (stored.result_r2_key) staged.push(stored.result_r2_key);
  const sealed = await sealText(ctx, "tasks:" + id + ":result_md", stored.result_md);
  const opened = await openText(ctx, "tasks:" + id + ":result_md", sealed);
  if (opened !== stored.result_md) throw failImport("fold_unverified", "Folded result did not verify.");
  if (stored.result_r2_key) {
    const bytes = await ctx.blobs.get(stored.result_r2_key);
    const got = bytes ? new TextDecoder().decode(bytes) : "";
    if (got !== plain) throw failImport("fold_unverified", "Folded result did not verify.");
  } else if (opened !== plain) {
    throw failImport("fold_unverified", "Folded result did not verify.");
  }
  return { result_md: sealed, result_r2_key: stored.result_r2_key, result_len: stored.result_len };
}

async function materializeImport(ctx, task, staged) {
  const id = ulid(Date.parse(task.created_at) || Date.now());
  const result = task.result_md
    ? await writeResultFields(ctx, id, task.result_md, staged)
    : { result_md: null, result_r2_key: null, result_len: null };
  const cols = tableColumns(ctx.sql, "tasks");
  const row = {
    id,
    task_no: task.task_no,
    request: await sealText(ctx, "tasks:" + id + ":request", task.request),
    prompt: await sealText(ctx, "tasks:" + id + ":prompt", task.prompt),
    external_ref: task.external_ref
      ? await sealText(ctx, "tasks:" + id + ":external_ref", task.external_ref)
      : null,
    status: task.status,
    assigned_ai: task.assigned_ai,
    assigned_connection: task.assigned_connection,
    category: task.category != null && String(task.category).trim() ? normalizeCategory(task.category) : null,
    created_at: task.created_at,
    requested_at: task.created_at,
    completed_at: task.completed_at,
    mode: "single",
    round: 1,
    channel: ctx.license.channel,
    request_hash: await lookupHash(ctx, task.request),
    prompt_len: task.prompt.length,
    result_md: result.result_md,
    result_r2_key: result.result_r2_key,
    result_len: result.result_len,
    routing_reason: "import",
    expanded_by: "import",
    needs_approval: 0,
    approved_at: task.created_at,
    retain_until: addDaysIso(task.created_at, storageRetentionDays(ctx)),
  };
  if (cols.has("updated_at") && task.updated_at) row.updated_at = task.updated_at;
  if (cols.has("priority") && task.priority != null && String(task.priority).trim()) {
    row.priority = clip(String(task.priority), 40);
  }
  if (cols.has("project") && task.project != null && String(task.project).trim()) {
    row.project = clip(String(task.project), 120);
  }
  return row;
}

async function discardBlobs(ctx, keys) {
  if (!ctx.blobs) return;
  for (const key of keys) {
    if (!key) continue;
    try { await ctx.blobs.delete(key); } catch (e) { /* the row write owns the failure */ }
  }
}

// Operator bulk import. Encryption uses this license's data key and each new
// row's ULID. Renumber changes only task_no. Nothing here sends mail or metrics.
export async function importLicenseTasks(ctx, body) {
  assertWritable(ctx);
  const source = body || {};
  if (source.dry_run != null && typeof source.dry_run !== "boolean") {
    throw failImport("bad_dry_run", "dry_run must be a boolean.");
  }
  if (source.batch_id != null && typeof source.batch_id !== "string") {
    throw failImport("bad_batch", "batch_id must be a string.");
  }
  if (source.batch_id && source.batch_id.length > 200) throw failImport("bad_batch", "batch_id is too long.");
  const dryRun = source.dry_run === true;
  const batchId = source.batch_id ? source.batch_id : null;
  const tasks = source.tasks == null ? [] : source.tasks;
  const renumberIn = source.renumber == null ? [] : source.renumber;
  const foldIn = source.fold == null ? [] : source.fold;
  if (!Array.isArray(tasks) || !Array.isArray(renumberIn) || !Array.isArray(foldIn)) {
    throw failImport("bad_body", "tasks, renumber, and fold must be arrays.");
  }
  if (tasks.length > IMPORT_MAX || renumberIn.length > IMPORT_MAX || foldIn.length > IMPORT_MAX) {
    throw failImport("too_many_tasks", "At most 100 tasks, renumbers, or folds per call.");
  }

  const parsed = [];
  for (const raw of tasks) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw failImport("bad_task", "Each task must be an object.");
    const taskNo = positiveInt(raw.task_no);
    if (!taskNo) throw failImport("bad_task_no", "task_no must be a positive integer.");
    const prompt = boundedText(raw.prompt, IMPORT_TEXT_MAX, "prompt_too_large");
    const requestIn = boundedText(raw.request, IMPORT_TEXT_MAX, "request_too_large");
    const result = boundedText(raw.result_md, IMPORT_TEXT_MAX, "result_too_large");
    const request = requestIn.trim() ? requestIn : (prompt.trim() ? prompt.slice(0, 8000) : "");
    const promptText = prompt.trim() ? prompt : request;
    if (!String(request).trim()) throw failImport("request_required", "A request or prompt is required.");
    let external = raw.external_ref == null || raw.external_ref === "" ? null : String(raw.external_ref).trim();
    if (external && external.length > IMPORT_REF_MAX) throw failImport("bad_external_ref", "external_ref is too long.");
    const assignment = await importAssignment(ctx, raw);
    parsed.push({
      task_no: taskNo,
      status: importStatus(raw.status),
      request,
      prompt: promptText,
      result_md: result,
      external_ref: external,
      created_at: parseImportDate(raw.created_at) || ctx.now(),
      updated_at: parseImportDate(raw.updated_at),
      completed_at: parseImportDate(raw.completed_at),
      category: raw.category,
      priority: raw.priority,
      project: raw.project,
      assigned_ai: assignment.assigned_ai,
      assigned_connection: assignment.assigned_connection,
    });
  }

  const renumbers = renumberIn.map(raw => {
    if (!raw || typeof raw !== "object") throw failImport("bad_renumber", "Renumber entries must be objects.");
    const from = positiveInt(raw.from_task_no);
    const to = positiveInt(raw.to_task_no);
    if (!from || !to) throw failImport("bad_renumber", "Renumber task numbers must be positive integers.");
    return { from, to };
  });
  const folds = foldIn.map(raw => {
    if (!raw || typeof raw !== "object") throw failImport("bad_fold", "Fold entries must be objects.");
    const from = positiveInt(raw.from_task_no);
    const into = positiveInt(raw.into_task_no);
    if (!from || !into) throw failImport("bad_fold", "Fold task numbers must be positive integers.");
    return { from, into };
  });

  const existing = await loadExistingTasks(ctx);
  const byNo = new Map();
  const byRef = new Map();
  const dupNos = [];
  for (const row of existing) {
    if (byNo.has(row.task_no)) dupNos.push(row.task_no);
    else byNo.set(row.task_no, row);
    if (row.external_plain && !byRef.has(row.external_plain)) byRef.set(row.external_plain, row);
  }
  if (dupNos.length) throw failImport("task_no_conflict", "Task number already taken.", 409, uniqueSorted(dupNos));

  const seenRef = new Set();
  const inserts = [];
  const skips = [];
  for (const task of parsed) {
    if (task.external_ref && (byRef.has(task.external_ref) || seenRef.has(task.external_ref))) {
      skips.push(task);
      seenRef.add(task.external_ref);
      continue;
    }
    if (task.external_ref) seenRef.add(task.external_ref);
    inserts.push(task);
  }

  const renumberById = new Map();
  const seenFrom = new Set();
  for (const move of renumbers) {
    if (move.from === move.to) throw failImport("bad_renumber", "Renumber from and to must differ.");
    const row = byNo.get(move.from);
    if (!row) throw failImport("bad_renumber", "Renumber source was not found.");
    if (seenFrom.has(row.id)) throw failImport("bad_renumber", "A task was renumbered twice.");
    seenFrom.add(row.id);
    renumberById.set(row.id, move.to);
  }
  const foldById = new Map();
  for (const fold of folds) {
    if (fold.from === fold.into) throw failImport("bad_fold", "Fold source and target must differ.");
    const row = byNo.get(fold.from);
    if (!row) throw failImport("bad_fold", "Fold source was not found.");
    if (renumberById.has(row.id) || foldById.has(row.id)) {
      throw failImport("bad_fold", "A task cannot be renumbered and folded.");
    }
    foldById.set(row.id, fold.into);
  }

  const finalExisting = new Map();
  const conflicts = [];
  for (const row of existing) {
    if (foldById.has(row.id)) continue;
    const nextNo = renumberById.has(row.id) ? renumberById.get(row.id) : row.task_no;
    if (finalExisting.has(nextNo)) conflicts.push(nextNo);
    else finalExisting.set(nextNo, row.id);
  }
  const insertNos = new Set();
  for (const task of inserts) {
    if (finalExisting.has(task.task_no) || insertNos.has(task.task_no)) conflicts.push(task.task_no);
    else insertNos.add(task.task_no);
  }
  const planned = {
    insert: inserts.length,
    skip: skips.length,
    renumber: renumbers.length,
    fold: folds.length,
  };
  const uniqueConflicts = uniqueSorted(conflicts);
  if (uniqueConflicts.length) {
    throw failImport("task_no_conflict", "Task number already taken.", 409, uniqueConflicts, planned);
  }

  const foldPlans = [];
  for (const [fromId, intoNo] of foldById) {
    const from = existing.find(row => row.id === fromId);
    const insert = inserts.find(task => task.task_no === intoNo) || null;
    const intoId = insert ? null : (finalExisting.get(intoNo) || null);
    if (!insert && !intoId) throw failImport("fold_target_missing", "Fold target was not found.", 400, [], planned);
    const intoExisting = intoId ? existing.find(row => row.id === intoId) : null;
    const intoHas = insert
      ? !!String(insert.result_md || "").length
      : !!(intoExisting && (intoExisting.result_md || intoExisting.result_r2_key));
    const fromHas = !!(from && (from.result_md || from.result_r2_key));
    if (!intoHas && !fromHas) throw failImport("fold_result_missing", "Fold target has no result.", 400, [], planned);
    foldPlans.push({ from, intoNo, intoId, move: !intoHas && fromHas });
  }

  if (dryRun) {
    return { ok: true, dry_run: true, batch_id: batchId, planned, conflicts: [] };
  }

  const staged = [];
  let committed = false;
  try {
    const preparedInserts = [];
    for (const task of inserts) preparedInserts.push(await materializeImport(ctx, task, staged));
    const moves = [];
    for (const fold of foldPlans) {
      if (!fold.move) continue;
      const prepared = preparedInserts.find(row => row.task_no === fold.intoNo);
      const targetId = fold.intoId || (prepared && prepared.id);
      const plain = await readStoredResult(ctx, fold.from);
      if (!plain || !targetId) throw failImport("fold_result_missing", "Fold target has no result.");
      const applied = await writeResultFields(ctx, targetId, plain, staged);
      if (fold.intoId) moves.push({ id: targetId, fields: applied });
      else if (prepared) {
        prepared.result_md = applied.result_md;
        prepared.result_r2_key = applied.result_r2_key;
        prepared.result_len = applied.result_len;
      }
    }
    const removed = [];
    ctx.sql.transaction(() => {
      for (const [id, to] of renumberById) {
        ctx.sql.run(`UPDATE tasks SET task_no = ? WHERE id = ?`, [to, id]);
      }
      for (const move of moves) updateRow(ctx.sql, "tasks", move.id, move.fields);
      for (const row of preparedInserts) insertRow(ctx.sql, "tasks", row);
      for (const fold of foldPlans) {
        const prepared = preparedInserts.find(row => row.task_no === fold.intoNo);
        const intoId = fold.intoId || (prepared && prepared.id);
        const into = ctx.sql.all(
          `SELECT id, result_md, result_r2_key FROM tasks WHERE id = ?`,
          [intoId],
        )[0];
        if (!into || (!into.result_md && !into.result_r2_key)) {
          throw failImport("fold_unverified", "Folded result did not verify.");
        }
        removed.push({ id: fold.from.id, blob: fold.from.result_r2_key || null });
        ctx.sql.run(`DELETE FROM entries WHERE task_id = ?`, [fold.from.id]);
        ctx.sql.run(`DELETE FROM task_entries WHERE task_id = ?`, [fold.from.id]);
        ctx.sql.run(`DELETE FROM notes WHERE task_id = ?`, [fold.from.id]);
        ctx.sql.run(`DELETE FROM attachments WHERE task_id = ?`, [fold.from.id]);
        ctx.sql.run(`DELETE FROM tasks WHERE id = ?`, [fold.from.id]);
      }
    });
    committed = true;
    await discardBlobs(ctx, removed.map(item => item.blob));
    if (ctx.shared && typeof ctx.shared.upsertCron === "function") {
      for (const item of removed) {
        await ctx.shared.upsertCron({
          license_id: ctx.license.id,
          task_id: item.id,
          status: "archived",
          next_run_at: null,
        });
      }
    }
    await syncOpenCounts(ctx);
    return {
      ok: true,
      dry_run: false,
      batch_id: batchId,
      inserted: inserts.length,
      skipped: skips.length,
      renumbered: renumbers.length,
      folded: folds.length,
      planned,
      conflicts: [],
    };
  } catch (err) {
    if (!committed) await discardBlobs(ctx, staged);
    throw err;
  }
}

const HOSTED_DASHBOARD_AIS = ["CloudDeepSeek", "CloudGLM"];
const WORKS_WITH_AIS = [
  "Claude", "ChatGPT", "Gemini", "Grok", "Grok Bot",
  "Muse", "Codex", "Vibe", "CloudDeepSeek", "CloudGLM",
];
const PROMPT_HYGIENE_VALUES = new Set(["on", "warn", "off"]);
const RESET_NOTE_MAX = 120;

function incomingResetNote(value) {
  if (value == null) return "";
  return String(value).trim();
}

function clipResetNote(value) {
  const text = incomingResetNote(value);
  if (!text) return "";
  return text.length <= RESET_NOTE_MAX ? text : text.slice(0, RESET_NOTE_MAX);
}

function lastNonEmptyResetsAt(ctx, connectionId) {
  const rows = ctx.sql.all(
    `SELECT resets_at FROM usage_snapshots
     WHERE connection_id = ? AND resets_at IS NOT NULL AND TRIM(resets_at) != ''
     ORDER BY as_of DESC LIMIT 1`,
    [connectionId],
  );
  return rows[0] ? rows[0].resets_at : null;
}

function resolveResetsAt(ctx, connectionId, incoming) {
  const text = incomingResetNote(incoming);
  if (text) return text;
  return lastNonEmptyResetsAt(ctx, connectionId);
}

function pooledStatsOptedOut(ctx) {
  return getSetting(ctx.sql, "pooled_stats_opt_out") === "1";
}

function promptHygieneSetting(ctx) {
  const stored = String(getSetting(ctx.sql, "prompt_hygiene") || "on").trim().toLowerCase();
  return PROMPT_HYGIENE_VALUES.has(stored) ? stored : "on";
}

function isHostedVendor(name) {
  return !!hostedModelFor(name);
}

function hostedEnabledOnLicense(ctx, name, connections) {
  const tier = String(ctx.license && ctx.license.plan_tier || "").trim().toLowerCase();
  if (tier === "ultra") return true;
  if (isHeadlessAllowed(ctx.env || {}, ctx.license && ctx.license.id)) return true;
  return (connections || []).some(row => hostedNamesMatch(row.vendor, name) && row.status === "active");
}

function dashboardGroup(row) {
  if (isHostedVendor(row.vendor)) return "cloud";
  const vendor = String(row.vendor || "").trim().toLowerCase();
  if (row.wakeable || vendor === "grok bot") return "local";
  return "manual";
}

function pollingMode(row) {
  if (isHostedVendor(row.vendor)) return "cloud";
  const vendor = String(row.vendor || "").trim().toLowerCase();
  if (row.wakeable || vendor === "grok bot") return "auto";
  return "manual";
}

function pollingSnippet(row) {
  const mode = pollingMode(row);
  if (mode === "cloud") return "FleetlyBots runs this hosted AI. No chat poll is required.";
  if (mode === "auto") return "This AI auto-polls FleetlyBots. Keep the local poller running.";
  return "my tasks:";
}

async function dashboardTaskRow(ctx, row, includeResult) {
  const request = await openText(ctx, "tasks:" + row.id + ":request", row.request);
  const result = includeResult
    ? await openText(ctx, "tasks:" + row.id + ":result_md", row.result_md)
    : "";
  return {
    task_no: row.task_no,
    status: row.status,
    assigned_ai: row.assigned_ai || "",
    request: request || "",
    result_md: result || "",
    created_at: row.created_at || "",
    started_at: row.started_at || "",
    completed_at: row.completed_at || "",
    reassigned_from: row.reassigned_from || "",
  };
}

export async function dashboardSnapshot(ctx) {
  requireOwner(ctx);
  const stored = ctx.sql.all(
    `SELECT id, vendor, plan, connect_method, wakeable, status FROM connections ORDER BY vendor, id`,
  );
  stored.sort((a, b) => compareName(a.vendor, b.vendor) || String(a.id).localeCompare(String(b.id)));
  const connections = [];
  for (const row of stored) {
    if (row.status !== "active") continue;
    const hosted = isHostedVendor(row.vendor);
    const view = usageView(ctx, row);
    connections.push({
      id: row.id,
      vendor: row.vendor,
      plan: row.plan || "",
      group: dashboardGroup(row),
      polling: pollingMode(row),
      snippet: pollingSnippet(row),
      hosted,
      editable: !hosted,
      unlimited: hosted,
      ultra_locked: false,
      pct_used: hosted ? null : view.pct_used,
      quota_label: hosted ? "Unlimited" : (view.pct_used == null ? "—" : view.pct_used + "%"),
      resets_at: hosted ? "" : (view.resets_at || ""),
      reset_label: hosted ? "No reset" : (view.resets_at || "—"),
      as_of: view.as_of,
      stale: !!view.stale,
    });
  }
  for (const name of HOSTED_DASHBOARD_AIS) {
    const present = connections.some(row => hostedNamesMatch(row.vendor, name));
    if (present) continue;
    const enabled = hostedEnabledOnLicense(ctx, name, stored);
    connections.push({
      id: "",
      vendor: name,
      plan: "",
      group: "cloud",
      polling: "cloud",
      snippet: pollingSnippet({ vendor: name }),
      hosted: true,
      editable: false,
      unlimited: enabled,
      ultra_locked: !enabled,
      pct_used: null,
      quota_label: enabled ? "Unlimited" : "—",
      resets_at: "",
      reset_label: enabled ? "No reset" : "—",
      as_of: null,
      stale: false,
    });
  }

  const cutoff = historyCutoffIso(ctx);
  const openRows = ctx.sql.all(
    `SELECT id, task_no, request, result_md, status, assigned_ai, created_at, started_at, completed_at, reassigned_from
     FROM tasks
     WHERE status IN ('inbox', 'working', 'needs_approval', 'blocked')
       AND (? IS NULL OR created_at >= ?)
     ORDER BY created_at DESC
     LIMIT 50`,
    [cutoff, cutoff],
  );
  const doneRows = ctx.sql.all(
    `SELECT id, task_no, request, result_md, status, assigned_ai, created_at, started_at, completed_at, reassigned_from
     FROM tasks
     WHERE status = 'done'
       AND (? IS NULL OR created_at >= ?)
     ORDER BY completed_at DESC
     LIMIT 20`,
    [cutoff, cutoff],
  );
  const tasks = [];
  for (const row of openRows) tasks.push(await dashboardTaskRow(ctx, row, true));
  for (const row of doneRows) tasks.push(await dashboardTaskRow(ctx, row, true));

  const moved = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM tasks WHERE reassigned_from IS NOT NULL AND TRIM(reassigned_from) != ''`,
  );
  const savedRows = ctx.sql.all(
    `SELECT est_grok_units_saved FROM tasks WHERE est_grok_units_saved IS NOT NULL`,
  );
  let savings = 0;
  for (const row of savedRows) savings += Number(row.est_grok_units_saved) || 0;
  const doneField = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM tasks
     WHERE status = 'done' AND assigned_ai IS NOT NULL AND lower(assigned_ai) != 'grok bot'`,
  );
  const openCount = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM tasks WHERE status IN ('inbox', 'working', 'needs_approval', 'blocked')`,
  );

  return {
    plan_tier: ctx.license.plan_tier || "",
    summary: {
      tasks_moved: Number(moved[0] && moved[0].n) || 0,
      estimated_savings: Math.round(savings * 10) / 10,
      completed_off_lead: Number(doneField[0] && doneField[0].n) || 0,
      active_ais: connections.filter(row => !row.ultra_locked).length,
      open_tasks: Number(openCount[0] && openCount[0].n) || 0,
    },
    connections,
    works_with: WORKS_WITH_AIS.slice(),
    tasks,
    settings: {
      prompt_hygiene: promptHygieneSetting(ctx),
      pooled_stats_opt_out: pooledStatsOptedOut(ctx),
    },
  };
}

export async function dashboardUpdateQuotas(ctx, rows) {
  requireOwner(ctx);
  const list = Array.isArray(rows) ? rows : [];
  if (list.length > 50) throw new SiloError("too_many_rows", "Update at most 50 quota rows at a time.");
  const updated = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.connection_id || item.id || "").trim();
    const name = String(item.ai || item.vendor || item.name || "").trim();
    let row = null;
    if (id) row = ctx.sql.all(`SELECT * FROM connections WHERE id = ?`, [id])[0] || null;
    if (!row && name) {
      row = ctx.sql.all(
        `SELECT * FROM connections WHERE lower(vendor) = lower(?) AND status = 'active'`,
        [canonicalHostedName(name)],
      )[0] || null;
    }
    if (!row || row.status !== "active") {
      throw new SiloError("not_found", "That AI is not on this license.");
    }
    if (isHostedVendor(row.vendor)) {
      throw new SiloError("hosted_quota", row.vendor + " is Unlimited and has No reset.");
    }
    const view = usageView(ctx, row);
    const pctRaw = item.pct_used != null ? item.pct_used : item.quota;
    const pctBlank = pctRaw == null || String(pctRaw).trim() === "";
    const resetBlank = item.resets_at == null || String(item.resets_at).trim() === "";
    if (pctBlank && resetBlank) continue;
    const pct = pctBlank ? view.pct_used : readUsagePercent({ pct_used: pctRaw });
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new SiloError("bad_pct", "Usage percent must be from 0 to 100.");
    }
    const resets = resetBlank ? (view.resets_at || lastNonEmptyResetsAt(ctx, row.id)) : clipResetNote(item.resets_at);
    const now = ctx.now();
    insertRow(ctx.sql, "usage_snapshots", {
      id: ulid(Date.parse(now)),
      connection_id: row.id,
      pct_used: pct,
      resets_at: resets || null,
      source: "owner",
      as_of: now,
    });
    updated.push({ ai: row.vendor, pct_used: pct, resets_at: resets || null });
  }
  return { updated };
}

export function dashboardUpdateSettings(ctx, args) {
  requireOwner(ctx);
  const body = args || {};
  if (body.prompt_hygiene != null && String(body.prompt_hygiene).trim() !== "") {
    const value = String(body.prompt_hygiene).trim().toLowerCase();
    const normalized = value === "warn only" || value === "warn_only" ? "warn" : value;
    if (!PROMPT_HYGIENE_VALUES.has(normalized)) {
      throw new SiloError("bad_setting", "Prompt hygiene must be On, Warn Only, or Off.");
    }
    setSetting(ctx.sql, "prompt_hygiene", normalized);
  }
  if (body.pooled_stats_opt_out != null && body.pooled_stats_opt_out !== "") {
    const on = body.pooled_stats_opt_out === true
      || body.pooled_stats_opt_out === 1
      || /^(1|true|yes|on)$/i.test(String(body.pooled_stats_opt_out).trim());
    setSetting(ctx.sql, "pooled_stats_opt_out", on ? "1" : "0");
  }
  return {
    prompt_hygiene: promptHygieneSetting(ctx),
    pooled_stats_opt_out: pooledStatsOptedOut(ctx),
  };
}

export async function dashboardQueueTask(ctx, args) {
  requireOwner(ctx);
  return queueTask(ctx, {
    request: args && (args.request || args.prompt),
    prompt: args && (args.prompt || args.request),
    assigned_ai: args && (args.assigned_ai || args.ai || args.vendor),
  });
}
