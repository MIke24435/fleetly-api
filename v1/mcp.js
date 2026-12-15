// MCP tool names and the old Notion trigger phrases that alias them.

export const TOOLS = ["tasks", "fleet", "usage", "reports", "setup", "maintenance", "help", "kb"];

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
};

const TASK_ACTIONS = {
  "list": "list",
  "my tasks": "list",
  "results": "results",
  "results for me": "results",
  "results:": "results",
  "full": "results",
  "queue": "queue",
  "agent": "queue",
  "claim": "claim",
  "complete": "complete",
  "archive": "archive",
  "unarchive": "unarchive",
  "rebalance": "rebalance",
  "triage": "rebalance",
  "note": "note",
};

const FLEET_ACTIONS = {
  "roster": "roster",
  "fleet": "roster",
  "onboard": "onboard",
  "deactivate": "deactivate",
  "update": "update",
  "update fleet": "update",
  "rotate": "rotate",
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

const ACTION_TABLE = {
  tasks: TASK_ACTIONS,
  fleet: FLEET_ACTIONS,
  usage: USAGE_ACTIONS,
  reports: REPORT_ACTIONS,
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
  if (!provided && (rawName === "my usage" || rawName === "my-usage") && args && (args.pct_used != null || args.pct != null)) {
    action = "log";
  }
  const table = ACTION_TABLE[tool];
  if (table) action = table[action] || action;
  return { tool, action };
}

export function publicArgs(args) {
  const out = {};
  for (const [key, value] of Object.entries(args || {})) {
    if (STRIPPED.has(String(key).toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

export function toolDefinitions() {
  const actionHint = "Action name. Old Notion trigger phrases are accepted as aliases.";
  return [
    { name: "tasks", description: "Queue, list, claim, complete, archive, rebalance, and note tasks. mode=single is supported; mode=panel fans a task out; relay is later.", actions: ["list", "results", "queue", "claim", "complete", "archive", "unarchive", "rebalance", "note"] },
    { name: "fleet", description: "Roster, onboard, deactivate, update, and rotate connection keys. A new connection key is shown once.", actions: ["roster", "onboard", "deactivate", "update", "rotate"] },
    { name: "usage", description: "Quota board, this connection's usage, and a logged reading.", actions: ["board", "mine", "log"] },
    { name: "reports", description: "Save a report, load it by name, or set the report style.", actions: ["save", "load", "style"] },
    { name: "setup", description: "How to connect a Fleetly key to this server.", actions: ["show"] },
    { name: "maintenance", description: "Health check for this license's store.", actions: ["show"] },
    { name: "help", description: "Tool and alias index.", actions: ["show"] },
    { name: "kb", description: "Where knowledge-base search lives in this release.", actions: ["show"] },
  ].map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: tool.actions, description: actionHint },
      },
      additionalProperties: true,
    },
  }));
}
