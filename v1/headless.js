// Headless Workers AI execution. The owner allowlist still comes from
// Worker env bindings. Ultra access is a separate default-off flag and is
// decided from the D1 license plan, never from the client.

import { insertRow, updateRow } from "./schema.js";
import { ulid } from "./ulid.js";
import {
  TEMP_UNAVAILABLE_MESSAGE,
  consumeHeadlessCredits,
  estimateCostUsd,
  peekHeadlessCap,
  prepareUltraMeter,
  recordHeadlessCost,
  refusalFromAccess,
  releaseHeadlessCredits,
  readUltraFlag,
  resolveHeadlessAccess,
  ultraMaxTokens,
} from "./headless-ultra.js";

export const DEFAULT_HEADLESS_NAME = "CloudDeepSeek";
export const CLOUD_GLM_NAME = "CloudGLM";
export const DEFAULT_HEADLESS_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
export const CLOUD_GLM_MODEL = "@cf/zai-org/glm-5.3";
export const DEFAULT_HEADLESS_MAX_TOKENS = 48000;
export const MIN_HEADLESS_MAX_TOKENS = 1024;
export const MAX_HEADLESS_MAX_TOKENS = 48000;
export const DEFAULT_MONTHLY_TASK_CAP = 100;
export const DEFAULT_PROMPT_CHAR_CAP = 60000;
export const HEADLESS_ALARM_ENQUEUE_MS = 500;
export const HEADLESS_ALARM_CONTINUE_MS = 1000;
export const HEADLESS_STALE_MS = 15 * 60 * 1000;

// Per-model hosted runner config. CloudDeepSeek keeps the Stage 2a Workers AI
// id and HEADLESS_AI_MODEL override. CloudGLM is a second hosted name on the
// same LicenseSilo monthly pool.
export const HOSTED_MODELS = [
  {
    name: DEFAULT_HEADLESS_NAME,
    aliases: ["cds", "cdeepseek"],
    defaultModel: DEFAULT_HEADLESS_MODEL,
    modelEnv: "HEADLESS_AI_MODEL",
  },
  {
    name: CLOUD_GLM_NAME,
    aliases: ["glm", "cglm"],
    defaultModel: CLOUD_GLM_MODEL,
    modelEnv: "HEADLESS_AI_GLM_MODEL",
  },
];

function envText(env, key) {
  if (!env || env[key] == null) return "";
  return String(env[key]);
}

function parsePositiveInt(value, fallback) {
  if (value == null || String(value).trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.floor(n);
}

function timingSafeEqualText(left, right) {
  const a = String(left);
  const b = String(right);
  const len = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function hostedModelFor(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return null;
  for (const model of HOSTED_MODELS) {
    if (model.name.toLowerCase() === key) return model;
    if (model.aliases.includes(key)) return model;
  }
  return null;
}

export function canonicalHostedName(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const hosted = hostedModelFor(text);
  return hosted ? hosted.name : text;
}

export function hostedNameVariants(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const hosted = hostedModelFor(text);
  if (!hosted) return [text];
  return [hosted.name].concat(hosted.aliases);
}

export function hostedNamesMatch(left, right) {
  const a = canonicalHostedName(left).toLowerCase();
  const b = canonicalHostedName(right).toLowerCase();
  return !!a && a === b;
}

export function defaultHeadlessNames() {
  return HOSTED_MODELS.map(model => model.name);
}

export function headlessAiNames(env) {
  const raw = envText(env, "HEADLESS_AI_NAMES").trim();
  const source = raw || defaultHeadlessNames().join(",");
  const names = source.split(",").map(item => canonicalHostedName(item).toLowerCase()).filter(Boolean);
  return names.length ? names : defaultHeadlessNames().map(name => name.toLowerCase());
}

export function isHeadlessAssignee(env, assigned) {
  const name = canonicalHostedName(assigned).toLowerCase();
  if (!name) return false;
  return headlessAiNames(env).includes(name);
}

export function allowedLicenseIds(env) {
  return envText(env, "HEADLESS_AI_ALLOWED_LICENSES")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

// Gate stays in one helper so a later Ultra+ tier check can land here
// without rewriting the worker.
export function isHeadlessAllowed(env, licenseId) {
  if (!env || !env.AI || typeof env.AI.run !== "function") return false;
  const id = String(licenseId || "").trim();
  if (!id) return false;
  const allowed = allowedLicenseIds(env);
  if (!allowed.length) return false;
  let matched = false;
  for (const item of allowed) {
    if (timingSafeEqualText(item, id)) matched = true;
  }
  return matched;
}

export function headlessModel(env, assigned) {
  const hosted = hostedModelFor(assigned) || hostedModelFor(DEFAULT_HEADLESS_NAME);
  if (hosted && hosted.modelEnv) {
    const override = envText(env, hosted.modelEnv).trim();
    if (override) return override;
  }
  if (hosted) return hosted.defaultModel;
  const raw = envText(env, "HEADLESS_AI_MODEL").trim();
  return raw || DEFAULT_HEADLESS_MODEL;
}

export function modelForHeadlessAssignee(env, assigned) {
  if (!isHeadlessAssignee(env, assigned)) return null;
  return headlessModel(env, assigned);
}

export function headlessMaxTokens(env) {
  const parsed = parsePositiveInt(env && env.HEADLESS_AI_MAX_TOKENS, DEFAULT_HEADLESS_MAX_TOKENS);
  return Math.min(MAX_HEADLESS_MAX_TOKENS, Math.max(MIN_HEADLESS_MAX_TOKENS, parsed));
}

export function monthlyTaskCap(env) {
  const parsed = parsePositiveInt(env && env.HEADLESS_AI_MONTHLY_TASK_CAP, DEFAULT_MONTHLY_TASK_CAP);
  return parsed > 0 ? parsed : DEFAULT_MONTHLY_TASK_CAP;
}

export function promptCharCap(env) {
  const parsed = parsePositiveInt(env && env.HEADLESS_AI_PROMPT_CHAR_CAP, DEFAULT_PROMPT_CHAR_CAP);
  return parsed > 0 ? parsed : DEFAULT_PROMPT_CHAR_CAP;
}

export function utcMonthStartIso(nowIso) {
  const date = new Date(nowIso || Date.now());
  if (Number.isNaN(date.getTime())) {
    const fallback = new Date();
    return new Date(Date.UTC(fallback.getUTCFullYear(), fallback.getUTCMonth(), 1)).toISOString();
  }
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
}

export function stripThinkWrappers(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

function isReasoningPart(part) {
  if (!part || typeof part !== "object") return false;
  const type = String(part.type || part.kind || "").trim().toLowerCase();
  return type === "reasoning" || type === "thinking" || type === "think" || type === "reasoning_content";
}

function textFromContent(content, depth) {
  const level = depth || 0;
  if (level > 8) return "";
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      if (isReasoningPart(part)) return "";
      if (part.text != null) return String(part.text);
      if (part.content != null) return textFromContent(part.content, level + 1);
      return "";
    }).join("");
  }
  if (typeof content === "object") {
    if (isReasoningPart(content)) return "";
    if (content.text != null) return String(content.text);
    if (content.content != null) return textFromContent(content.content, level + 1);
  }
  return String(content);
}

function isTruncatedFinish(reason) {
  const value = String(reason || "").trim().toLowerCase();
  return value === "length" || value === "max_tokens";
}

export function parseHeadlessResponse(raw) {
  const empty = { text: "", finishReason: null, inputTokens: null, outputTokens: null, reasoningTokens: null };
  if (raw == null) return empty;
  if (typeof raw === "string") {
    return { text: stripThinkWrappers(raw), finishReason: null, inputTokens: null, outputTokens: null, reasoningTokens: null };
  }
  if (typeof raw !== "object") return empty;

  let content = "";
  let finishReason = null;
  if (Array.isArray(raw.choices) && raw.choices[0]) {
    const choice = raw.choices[0];
    const message = choice.message || {};
    // GLM returns the deliverable in message.content and keeps
    // chain-of-thought in reasoning_content / reasoning / thinking. Those
    // fields are ignored even when content is empty.
    if (message.content != null) content = textFromContent(message.content);
    else if (choice.text != null) content = textFromContent(choice.text);
    finishReason = choice.finish_reason || raw.finish_reason || null;
  } else if (raw.response != null) {
    content = textFromContent(raw.response);
    finishReason = raw.finish_reason || null;
  } else if (raw.result && typeof raw.result === "object" && raw.result.response != null) {
    content = textFromContent(raw.result.response);
  }

  const usage = raw.usage || (raw.result && raw.result.usage) || {};
  const inputTokens = numberOrNull(usage.prompt_tokens != null ? usage.prompt_tokens : usage.input_tokens);
  const outputTokens = numberOrNull(usage.completion_tokens != null ? usage.completion_tokens : usage.output_tokens);
  const reasoningTokens = numberOrNull(usage.reasoning_tokens);
  return {
    text: stripThinkWrappers(content),
    finishReason: finishReason ? String(finishReason) : null,
    inputTokens,
    outputTokens,
    reasoningTokens,
  };
}

export function billedOutputTokens(parsed) {
  if (!parsed) return null;
  const completion = parsed.outputTokens;
  const reasoning = parsed.reasoningTokens;
  // GLM bills reasoning tokens. A one-word answer can still report hundreds
  // of output tokens when reasoning is counted separately from completion.
  if (reasoning != null && (completion == null || reasoning > completion)) {
    return (completion || 0) + reasoning;
  }
  return completion;
}

function numberOrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function hasHeadlessTable(ctx) {
  try {
    return ctx.sql.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'headless_jobs'`).length > 0;
  } catch (e) {
    return false;
  }
}

function activeJobForTask(ctx, taskId) {
  return ctx.sql.all(
    `SELECT * FROM headless_jobs
     WHERE task_id = ? AND status IN ('queued', 'running')
     ORDER BY created_at, id
     LIMIT 1`,
    [taskId],
  )[0] || null;
}

function jobMatchesAssignee(env, job, task) {
  if (!job || !task) return false;
  const currentModel = modelForHeadlessAssignee(env, task.assigned_ai);
  if (!currentModel) return false;
  const queuedModel = job.model || currentModel;
  return currentModel === queuedModel;
}

function systemPromptFor(assigned) {
  const name = canonicalHostedName(assigned) || DEFAULT_HEADLESS_NAME;
  return [
    "You are " + name + ", Fleetly's headless AI worker.",
    "Return ONLY the final deliverable.",
    "Do not include workflow headers such as \"Status: Done\" or agent labels.",
  ].join(" ");
}

function hasHeadlessWorkerTable(ctx) {
  return hasHeadlessTable(ctx);
}

export async function headlessQueueRefusal(ctx, assigned) {
  const env = (ctx && ctx.env) || {};
  if (!isHeadlessAssignee(env, assigned)) return null;
  if (!hasHeadlessWorkerTable(ctx)) {
    return refusalFromAccess({ allowed: false, reason: "no_worker" });
  }
  const access = await resolveHeadlessAccess(ctx);
  if (!access.allowed) return refusalFromAccess(access);
  const peek = await peekHeadlessCap(ctx, assigned);
  if (!peek.ok) return refusalFromAccess(peek.access);
  return null;
}

export async function maybeEnqueueHeadless(ctx, task) {
  if (!ctx || !task || !task.id) return false;
  const env = ctx.env || {};
  const access = await resolveHeadlessAccess(ctx);
  if (!access.allowed) return false;
  if (task.status !== "inbox" && task.status !== "working") return false;
  if (task.status === "archived" || (task.needs_approval && !task.approved_at)) return false;
  if (!hasHeadlessTable(ctx)) return false;

  const wantedModel = modelForHeadlessAssignee(env, task.assigned_ai);
  const active = activeJobForTask(ctx, task.id);
  if (active) {
    if (active.status === "queued" && (!wantedModel || active.model !== wantedModel)) {
      failJob(ctx, active, "task_changed_midflight", ctx.now());
    } else {
      return false;
    }
  }
  if (!wantedModel) return false;

  const now = ctx.now();
  insertRow(ctx.sql, "headless_jobs", {
    id: ulid(Date.parse(now) || Date.now()),
    task_id: task.id,
    status: "queued",
    model: wantedModel,
    input_tokens: null,
    output_tokens: null,
    latency_ms: null,
    error: null,
    created_at: now,
    started_at: null,
    completed_at: null,
  });
  if (typeof ctx.scheduleAlarm === "function") {
    await ctx.scheduleAlarm(HEADLESS_ALARM_ENQUEUE_MS);
  }
  return true;
}

async function recoverStaleJobs(ctx, nowIso, hooks) {
  const cutoff = new Date(Date.parse(nowIso) - HEADLESS_STALE_MS).toISOString();
  const stale = ctx.sql.all(
    `SELECT * FROM headless_jobs
     WHERE status = 'running' AND started_at IS NOT NULL AND started_at <= ?`,
    [cutoff],
  );
  for (const job of stale) {
    updateRow(ctx.sql, "headless_jobs", job.id, {
      status: "failed",
      error: "stale_timeout",
      completed_at: nowIso,
    });
    const task = ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [job.task_id])[0];
    if (task && task.status !== "done" && task.status !== "archived") {
      await blockTask(ctx, task, "Headless run timed out after 15 minutes.", hooks);
    }
  }
}

function monthlyUsage(ctx, nowIso) {
  const start = utcMonthStartIso(nowIso);
  const rows = ctx.sql.all(
    `SELECT COUNT(*) AS n FROM headless_jobs
     WHERE status IN ('done', 'running') AND created_at >= ?`,
    [start],
  );
  return Number(rows[0] && rows[0].n || 0);
}

function claimOldestQueued(ctx, nowIso) {
  const job = ctx.sql.all(
    `SELECT * FROM headless_jobs WHERE status = 'queued' ORDER BY created_at, id LIMIT 1`,
  )[0];
  if (!job) return null;
  updateRow(ctx.sql, "headless_jobs", job.id, {
    status: "running",
    started_at: nowIso,
    error: null,
  });
  return ctx.sql.all(`SELECT * FROM headless_jobs WHERE id = ?`, [job.id])[0];
}

function queuedRemain(ctx) {
  const rows = ctx.sql.all(`SELECT COUNT(*) AS n FROM headless_jobs WHERE status = 'queued'`);
  return Number(rows[0] && rows[0].n || 0) > 0;
}

function failJob(ctx, job, code, nowIso) {
  updateRow(ctx.sql, "headless_jobs", job.id, {
    status: "failed",
    error: String(code || "headless_failed").slice(0, 120),
    completed_at: nowIso,
  });
}

async function blockTask(ctx, task, explanation, hooks) {
  if (!task || !task.id) return;
  const now = ctx.now();
  updateRow(ctx.sql, "tasks", task.id, {
    status: "blocked",
    updated_at: now,
    claimed_by_connection: null,
    // A fresh block is unread for the AI that requested the task.
    result_delivered_at: null,
  });
  if (hooks && typeof hooks.writeNote === "function") {
    try {
      await hooks.writeNote(ctx, task, String(explanation || "Headless run failed.").slice(0, 8000));
    } catch (e) { /* a missing note must not hide the blocked status */ }
  }
}

function startTaskIfPending(ctx, task) {
  if (!task || task.status !== "inbox") return task;
  const now = ctx.now();
  updateRow(ctx.sql, "tasks", task.id, {
    status: "working",
    started_at: now,
    retrieved_at: now,
    updated_at: now,
  });
  return ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [task.id])[0];
}

function buildUserPrompt(bundle) {
  const parts = [];
  if (bundle.request) parts.push("Title: " + bundle.request);
  if (bundle.prompt && bundle.prompt !== bundle.request) {
    parts.push("Instructions: " + bundle.prompt);
  } else if (!bundle.request && bundle.prompt) {
    parts.push("Instructions: " + bundle.prompt);
  }
  if (bundle.notes && bundle.notes.length) {
    parts.push("Notes:\n" + bundle.notes.map(note => "- " + note).join("\n"));
  }
  if (bundle.appends && bundle.appends.length) {
    parts.push("Appended notes:\n" + bundle.appends.map(item => {
      const subject = item.subject ? item.subject + ": " : "";
      return "- " + subject + (item.content || "");
    }).join("\n"));
  }
  return parts.join("\n\n");
}

function reloadTask(ctx, taskId) {
  if (!taskId) return null;
  return ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [taskId])[0] || null;
}

function taskChangedMidflight(env, task, job) {
  if (!task) return true;
  if (task.status === "done" || task.status === "archived") return true;
  if (!isHeadlessAssignee(env, task.assigned_ai)) return true;
  if (job && !jobMatchesAssignee(env, job, task)) return true;
  return false;
}

async function requeueIfReassignedHeadless(ctx, task) {
  const current = reloadTask(ctx, task && task.id);
  if (!current) return false;
  if (current.status !== "inbox" && current.status !== "working") return false;
  if (!isHeadlessAssignee(ctx.env || {}, current.assigned_ai)) return false;
  return maybeEnqueueHeadless(ctx, current);
}

async function failAndBlock(ctx, job, task, code, explanation, nowIso, hooks) {
  const current = reloadTask(ctx, task && task.id);
  if (taskChangedMidflight(ctx.env || {}, current, job)) {
    failJob(ctx, job, "task_changed_midflight", nowIso);
    await requeueIfReassignedHeadless(ctx, current);
    return current;
  }
  failJob(ctx, job, code, nowIso);
  await blockTask(ctx, current, explanation, hooks);
  return current;
}

async function meterOrBlock(ctx, job, task, assigned, hooks) {
  const prepared = await prepareUltraMeter(ctx, job, assigned);
  if (prepared.ok) return prepared;
  const refusal = refusalFromAccess(prepared.access);
  const reason = prepared.access && prepared.access.reason;
  const message = (refusal && refusal.message) || (prepared.access && prepared.access.message) || TEMP_UNAVAILABLE_MESSAGE;
  const code = reason === "cap"
    ? "headless_ai_cap_reached"
    : ((refusal && refusal.code) || "headless_ai_unavailable");
  await failAndBlock(ctx, job, task, code, message, ctx.now(), hooks);
  return prepared;
}

async function finishMeter(ctx, job, ranModel) {
  const db = ctx && ctx.shared && ctx.shared.db;
  if (!db || !job) return;
  try {
    if (ranModel) await consumeHeadlessCredits(db, job.id);
    else await releaseHeadlessCredits(db, job.id, ctx.now());
  } catch (e) { /* a meter write failure must not hide the task result */ }
}

function aiForRanJob(env, job, fallbackAssigned) {
  const model = String(job && job.model || "");
  if (model) {
    const glm = headlessModel(env, CLOUD_GLM_NAME);
    const deepseek = headlessModel(env, DEFAULT_HEADLESS_NAME);
    if (model === glm) return CLOUD_GLM_NAME;
    if (model === deepseek) return DEFAULT_HEADLESS_NAME;
  }
  return canonicalHostedName(fallbackAssigned) || DEFAULT_HEADLESS_NAME;
}

async function logHeadlessCost(ctx, task, job, model, parsed, ranAi) {
  const env = ctx.env || {};
  const ai = ranAi || aiForRanJob(env, job, task && task.assigned_ai);
  const estimated = estimateCostUsd(env, model, parsed && parsed.inputTokens, billedOutputTokens(parsed));
  await recordHeadlessCost(ctx, {
    licenseId: ctx.license && ctx.license.id,
    ai,
    model,
    inputTokens: parsed && parsed.inputTokens,
    outputTokens: billedOutputTokens(parsed),
    estimatedCostUsd: estimated,
    taskId: task && task.id,
    jobId: job && job.id,
    createdAt: ctx.now(),
  });
}

export async function runHeadlessAlarm(ctx, hooks) {
  const env = ctx.env || {};
  if (!hasHeadlessTable(ctx)) return { ran: false };
  const access = await resolveHeadlessAccess(ctx);
  const flag = await readUltraFlag(env);
  // Keep draining queued jobs even after the flag turns off or the worker
  // disappears, so a refused task is blocked instead of sitting in inbox.
  if (!queuedRemain(ctx) && !access.allowed && !access.failClosed && !(flag.ok && flag.on)) {
    return { ran: false };
  }

  const nowIso = ctx.now();
  await recoverStaleJobs(ctx, nowIso, hooks);

  const job = claimOldestQueued(ctx, nowIso);
  if (!job) return { ran: false };

  let task = ctx.sql.all(`SELECT * FROM tasks WHERE id = ?`, [job.task_id])[0] || null;
  let metered = false;
  let modelRan = false;
  try {
    if (!task) {
      failJob(ctx, job, "task_missing", ctx.now());
      return { ran: true };
    }
    if (isHeadlessAssignee(env, task.assigned_ai) && !jobMatchesAssignee(env, job, task)
      && (task.status === "inbox" || task.status === "working")) {
      failJob(ctx, job, "task_changed_midflight", ctx.now());
      await requeueIfReassignedHeadless(ctx, task);
      return { ran: true };
    }
    if (!isHeadlessAssignee(env, task.assigned_ai) || (task.status !== "inbox" && task.status !== "working")) {
      failJob(ctx, job, "task_not_runnable", ctx.now());
      return { ran: true };
    }

    const liveAccess = await resolveHeadlessAccess(ctx);
    if (!liveAccess.allowed) {
      const refusal = refusalFromAccess(liveAccess);
      await failAndBlock(
        ctx, job, task,
        refusal && refusal.code ? refusal.code : "headless_ai_unavailable",
        (refusal && refusal.message) || liveAccess.message || TEMP_UNAVAILABLE_MESSAGE,
        ctx.now(),
        hooks,
      );
      return { ran: true };
    }

    const bundle = await hooks.readTaskBundle(ctx, task);
    const userPrompt = buildUserPrompt(bundle);
    if (userPrompt.length > promptCharCap(env)) {
      await failAndBlock(
        ctx, job, task, "prompt_too_large",
        "Headless prompt exceeded the input character cap. This task was blocked without calling the model.",
        ctx.now(),
        hooks,
      );
      return { ran: true };
    }
    if (String(bundle.request || "").startsWith("enc:") || String(bundle.prompt || "").startsWith("enc:")) {
      await failAndBlock(
        ctx, job, task, "decrypt_failed",
        "Headless run could not decrypt the task prompt.",
        ctx.now(),
        hooks,
      );
      return { ran: true };
    }

    const meter = await meterOrBlock(ctx, job, task, task.assigned_ai, hooks);
    if (!meter.ok) return { ran: true };
    metered = !!meter.meter;
    if (!meter.meter && monthlyUsage(ctx, ctx.now()) > monthlyTaskCap(env)) {
      await failAndBlock(
        ctx, job, task, "monthly_headless_cap_reached",
        "Headless monthly task cap reached. This task was blocked without calling the model.",
        ctx.now(),
        hooks,
      );
      return { ran: true };
    }

    task = startTaskIfPending(ctx, task);
    const model = job.model || headlessModel(env, task.assigned_ai);
    const ranAi = aiForRanJob(env, job, task.assigned_ai);
    const maxTokens = meter.access && meter.access.via === "ultra"
      ? ultraMaxTokens(env)
      : headlessMaxTokens(env);
    const started = Date.now();
    let raw;
    try {
      raw = await env.AI.run(model, {
        messages: [
          { role: "system", content: systemPromptFor(task.assigned_ai) },
          { role: "user", content: userPrompt },
        ],
        max_tokens: maxTokens,
      });
      modelRan = true;
    } catch (err) {
      modelRan = true;
      if (metered) await finishMeter(ctx, job, true);
      await failAndBlock(
        ctx, job, task, "ai_run_failed",
        "Headless model call failed. The task was blocked.",
        ctx.now(),
        hooks,
      );
      return { ran: true };
    }
    if (metered) await finishMeter(ctx, job, true);
    task = reloadTask(ctx, task.id);
    const latency = Math.max(0, Date.now() - started);
    const parsed = parseHeadlessResponse(raw);
    await logHeadlessCost(ctx, task, job, model, parsed, ranAi);
    if (taskChangedMidflight(env, task, job)) {
      failJob(ctx, job, "task_changed_midflight", ctx.now());
      await requeueIfReassignedHeadless(ctx, task);
      return { ran: true };
    }
    if (isTruncatedFinish(parsed.finishReason)) {
      updateRow(ctx.sql, "headless_jobs", job.id, {
        input_tokens: parsed.inputTokens,
        output_tokens: parsed.outputTokens,
        latency_ms: latency,
      });
      await failAndBlock(
        ctx, job, task, "truncated_max_tokens",
        "Headless model output was truncated at max_tokens. The task was blocked and not marked done.",
        ctx.now(),
        hooks,
      );
      return { ran: true };
    }
    if (!parsed.text) {
      updateRow(ctx.sql, "headless_jobs", job.id, {
        input_tokens: parsed.inputTokens,
        output_tokens: parsed.outputTokens,
        latency_ms: latency,
      });
      await failAndBlock(
        ctx, job, task, "empty_response",
        "Headless model returned an empty answer. The task was blocked and not marked done.",
        ctx.now(),
        hooks,
      );
      return { ran: true };
    }

    await hooks.completeTask(ctx, task, parsed.text);
    updateRow(ctx.sql, "headless_jobs", job.id, {
      status: "done",
      input_tokens: parsed.inputTokens,
      output_tokens: parsed.outputTokens,
      latency_ms: latency,
      error: null,
      completed_at: ctx.now(),
    });
    return { ran: true };
  } catch (err) {
    if (metered) await finishMeter(ctx, job, modelRan);
    const current = ctx.sql.all(`SELECT * FROM headless_jobs WHERE id = ?`, [job.id])[0];
    if (current && current.status === "running") {
      const code = err && err.code === "task_changed_midflight" ? "task_changed_midflight" : "headless_exception";
      await failAndBlock(
        ctx, current, task, code,
        "Headless run failed unexpectedly. The task was blocked.",
        ctx.now(),
        hooks,
      );
    }
    return { ran: true };
  } finally {
    if (queuedRemain(ctx) && typeof ctx.scheduleAlarm === "function") {
      await ctx.scheduleAlarm(HEADLESS_ALARM_CONTINUE_MS);
    }
  }
}
