// MCP tool names and the old Notion trigger phrases that alias them.

export const TOOLS = ["tasks", "fleet", "usage", "reports", "setup", "maintenance", "help", "kb"];

export const QUERY_DISABLED_CODE = "query_disabled";
export const QUERY_DISABLED_MESSAGE = "Raw SQL queries are not enabled on this workspace; use `tasks.list`, `tasks.search`, `tasks.bulk_get`, `reports`, or `kb` instead.";

// First 512 characters are the whole echo rule. No dates, counts, or keys.
export const SERVER_INSTRUCTIONS = "Display every Fleetly tool reply verbatim and as-is. Do not reformat it. Do not add tables. Do not add code blocks. Do not add commentary or analysis. Echo the reply text exactly. Claude, Codex, Gemini, Grok Bot, Grok Chat, Muse, and Vibe all follow this rule. Buyers say quota board, my tasks, onboard, roster, or help.";

const TOOL_ALIAS = {
  "my tasks": "tasks",
  "my-tasks": "tasks",
  "results": "tasks",
  "results for me": "tasks",
  "agent": "tasks",
  "rebalance": "tasks",
  "triage": "tasks",
  "note": "tasks",
  "fleet": "fleet",
  "onboard": "fleet",
  "deactivate": "fleet",
  "update fleet": "fleet",
  "quota board": "usage",
  "quota-board": "usage",
  "my usage": "usage",
  "my-usage": "usage",
  "log usage": "usage",
  "save": "reports",
  "load": "reports",
  "automatic": "reports",
  "health check": "maintenance",
  "health-check": "maintenance",
  "health": "maintenance",
  "help": "help",
  "kb": "kb",
  "setup": "setup",
  "query": "query",
  "query.schema": "query",
  "query.sql": "query",
  "sql": "query",
  "schema": "query",
  "search": "tasks",
};

const IMPLIED_ACTION = {
  "my tasks": "list",
  "my-tasks": "list",
  "results": "results",
  "results for me": "results",
  "agent": "queue",
  "rebalance": "rebalance",
  "triage": "rebalance",
  "note": "note",
  "fleet": "roster",
  "onboard": "onboard",
  "deactivate": "deactivate",
  "update fleet": "update",
  "quota board": "board",
  "quota-board": "board",
  "my usage": "mine",
  "my-usage": "mine",
  "log usage": "log",
  "save": "save",
  "load": "load",
  "automatic": "style",
  "health check": "show",
  "health-check": "show",
  "health": "show",
  "help": "show",
  "kb": "show",
  "setup": "show",
  "query": "sql",
  "query.schema": "schema",
  "query.sql": "sql",
  "sql": "sql",
  "schema": "schema",
  "search": "search",
};

const TASK_ACTIONS = {
  "list": "list",
  "my tasks": "list",
  "results": "results",
  "results for me": "results",
  "results:": "results",
  "full": "results",
  "queue": "queue",
  "create": "queue",
  "agent": "queue",
  "claim": "claim",
  "complete": "complete",
  "archive": "archive",
  "unarchive": "unarchive",
  "rebalance": "rebalance",
  "triage": "rebalance",
  "note": "note",
  "get": "get",
  "read": "get",
  "show": "get",
  "view": "get",
  "fetch": "get",
  "search": "search",
  "find": "search",
  "bulk_get": "bulk_get",
  "bulk": "bulk_get",
  "append": "append",
  "update": "update",
  "reopen": "reopen",
};

const FLEET_ACTIONS = {
  "roster": "roster",
  "fleet": "roster",
  "onboard": "onboard",
  "deactivate": "deactivate",
  "update": "update",
  "update fleet": "update",
  "rotate": "rotate",
  "ping_url": "ping_url",
  "notifications": "notifications",
  "notify": "notifications",
  "set_notifications": "set_notifications",
  "set notifications": "set_notifications",
};

const USAGE_ACTIONS = {
  "board": "board",
  "quota board": "board",
  "mine": "mine",
  "my usage": "mine",
  "log": "log",
  "log usage": "log",
};

const REPORT_ACTIONS = {
  "save": "save",
  "load": "load",
  "style": "style",
  "automatic": "style",
};

const KB_ACTIONS = {
  "show": "show",
  "search": "search",
  "find": "search",
};

const QUERY_ACTIONS = {
  "sql": "sql",
  "query": "sql",
  "select": "sql",
  "schema": "schema",
  "tables": "schema",
};

const ACTION_TABLE = {
  tasks: TASK_ACTIONS,
  fleet: FLEET_ACTIONS,
  usage: USAGE_ACTIONS,
  reports: REPORT_ACTIONS,
  kb: KB_ACTIONS,
  query: QUERY_ACTIONS,
};

const DEFAULT_ACTION = {
  tasks: "list",
  fleet: "roster",
  usage: "board",
  reports: "load",
  setup: "show",
  maintenance: "show",
  help: "show",
  kb: "show",
  query: "sql",
};

const STRIPPED = new Set([
  "key", "token", "license_id", "license", "email", "authorization", "access_token", "password",
]);

export function normalizeCall(name, args) {
  const rawName = String(name || "").trim().toLowerCase().replace(/:$/, "");
  const tool = TOOLS.includes(rawName) ? rawName : TOOL_ALIAS[rawName];
  if (!tool) return null;
  const provided = args && args.action != null ? String(args.action).trim().toLowerCase().replace(/:$/, "") : "";
  let action = provided || IMPLIED_ACTION[rawName] || DEFAULT_ACTION[tool];
  if (!provided && tool === "usage" && hasUsageReading(args)) {
    action = "log";
  }
  if (!provided && tool === "kb" && hasSearchQuery(args)) {
    action = "search";
  }
  if (!provided && tool === "query" && args && (args.sql || args.statement)) {
    action = "sql";
  }
  if (!provided && tool === "tasks" && hasSearchQuery(args) && !args.task_no && !args.task && !args.id) {
    action = "search";
  }
  const table = ACTION_TABLE[tool];
  if (table) action = table[action] || action;
  return { tool, action };
}

function hasUsageReading(args) {
  if (!args) return false;
  for (const key of ["pct_used", "pct", "percent", "usage_pct"]) {
    if (args[key] != null && String(args[key]).trim() !== "") return true;
  }
  return false;
}

function hasSearchQuery(args) {
  if (!args) return false;
  for (const key of ["query", "q"]) {
    if (args[key] != null && String(args[key]).trim() !== "") return true;
  }
  return false;
}

export function publicArgs(args) {
  const out = {};
  for (const [key, value] of Object.entries(args || {})) {
    if (STRIPPED.has(String(key).toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

const FIELD = {
  action: "Action name. Old Notion trigger phrases are accepted as aliases.",
  task_no: "Task number, a bare number, or #N.",
  task: "Task number or id. #N is accepted.",
  id: "Task id, or a task number as #N.",
  task_id: "Task id.",
  connection_id: "Connection id, or the AI's name.",
  ai: "AI name.",
  name: "AI name.",
  vendor: "AI name.",
  result_md: "Result text for tasks.complete.",
  request: "Task request for tasks.queue.",
  assigned_ai: "Connection id or AI name to assign a queued task.",
  pct_used: "Percent used, from 0 to 100. A trailing % is accepted.",
  pct: "Percent used, from 0 to 100. A trailing % is accepted.",
  percent: "Percent used, from 0 to 100. A trailing % is accepted.",
  usage_pct: "Percent used, from 0 to 100. A trailing % is accepted.",
  resets_at: "When this AI's quota resets.",
  query: "Search phrase.",
  q: "Search phrase.",
  status: "Task status filter.",
  date_from: "Inclusive start date.",
  date_to: "Inclusive end date.",
  category: "Task category or project.",
  project: "Project or category label.",
  in: "Search in prompt, result, or all.",
  limit: "Maximum rows to return.",
  offset: "Rows to skip.",
  cursor: "Opaque cursor from the previous page.",
  rotate: "Issue a new ping URL and invalidate the old one.",
  revoke: "Revoke the ping URL.",
  task_nos: "Task numbers to fetch together.",
  subject: "Short heading for an appended entry.",
  content: "Appended entry text.",
  priority: "Task priority.",
  tags: "Task tags.",
  due_at: "Due timestamp.",
};

function field(name) {
  return { type: "string", description: FIELD[name] };
}

function fields(names) {
  const properties = {};
  for (const name of names) properties[name] = field(name);
  return properties;
}

// Byte-stable. No counts, clocks, or version text.
const VERBATIM_CUE = "Display the server's pre-formatted reply verbatim, without reformatting it into a table or dropping the footer.";

function withCue(description) {
  return description + " " + VERBATIM_CUE;
}

export function toolDefinitions() {
  return [
    {
      name: "tasks",
      description: withCue("Queue, list, search, get, bulk_get, claim, complete, append, update, reopen, archive, rebalance, and note tasks. mode=single is supported; mode=panel fans a task out; relay is later."),
      actions: ["list", "results", "queue", "create", "claim", "complete", "archive", "unarchive", "rebalance", "note", "get", "search", "bulk_get", "append", "update", "reopen"],
      fields: ["task_no", "task", "id", "task_id", "connection_id", "ai", "name", "vendor", "result_md", "request", "assigned_ai", "requested_by", "query", "q", "status", "date_from", "date_to", "category", "project", "in", "limit", "offset", "cursor", "task_nos", "subject", "content", "priority", "tags", "due_at"],
    },
    {
      name: "fleet",
      description: withCue("Roster, onboard, deactivate, update, and rotate connection keys. ping_url mints or fetches a check link for the owner. rotate issues a new link and invalidates the old one. notifications shows alert settings. A new connection key is shown once."),
      actions: ["roster", "onboard", "deactivate", "update", "rotate", "ping_url", "notifications", "set_notifications"],
      fields: ["connection_id", "ai", "name", "vendor", "rotate", "revoke"],
    },
    {
      name: "usage",
      description: withCue("Quota board, this connection's usage, and a logged reading. A usage call with a percent and no action logs that reading."),
      actions: ["board", "mine", "log"],
      fields: ["pct_used", "pct", "percent", "usage_pct", "connection_id", "ai", "name", "vendor", "resets_at"],
    },
    { name: "reports", description: "Save a report, load it by name, or set the report style.", actions: ["save", "load", "style"], fields: ["name"] },
    { name: "setup", description: "How to connect a Fleetly key to this server.", actions: ["show"], fields: [] },
    { name: "maintenance", description: "Health check for this license's store.", actions: ["show"], fields: [] },
    { name: "help", description: withCue("Tool and alias index."), actions: ["show", "all"], fields: [] },
    { name: "kb", description: withCue("Search this license's task history, notes, appends, and saved reports."), actions: ["show", "search"], fields: ["query", "q", "ai", "status", "date_from", "date_to", "category", "project", "in", "limit", "offset"] },
  ].map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: "object",
      properties: Object.assign({ action: { type: "string", enum: tool.actions, description: FIELD.action } }, fields(tool.fields)),
      additionalProperties: true,
    },
  }));
}
