// Per-license SQLite schema. Migrations are numbered and additive.
// Version 1 is the previous schema; version 2 adds nullable complexity columns.
// The read path only selects columns that exist, so both schemas work.

export const SCHEMA_VERSION = 14;

export const TABLES = new Set([
  "tasks",
  "entries",
  "connections",
  "usage_snapshots",
  "notes",
  "saved_reports",
  "saved_queries",
  "attachments",
  "settings",
  "connection_queue_attempts",
  "task_entries",
  "task_audit",
  "notify_log",
  "headless_jobs",
]);

const V1 = [
  `CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    task_no INTEGER NOT NULL,
    request TEXT,
    prompt TEXT,
    expanded_by TEXT,
    parent_task_id TEXT,
    mode TEXT,
    round INTEGER,
    required_tags TEXT,
    routing_reason TEXT,
    category TEXT,
    task_type TEXT,
    assigned_ai TEXT,
    status TEXT,
    created_at TEXT,
    requested_at TEXT,
    retrieved_at TEXT,
    started_at TEXT,
    completed_at TEXT,
    delivered_at TEXT,
    claimed_by_connection TEXT,
    reassigned_from TEXT,
    request_hash TEXT,
    needs_approval INTEGER,
    approved_at TEXT,
    recurrence_rule TEXT,
    next_run_at TEXT,
    est_grok_units_saved REAL,
    retain_until TEXT,
    external_ref TEXT,
    channel TEXT,
    result_md TEXT,
    result_r2_key TEXT
  )`,
  `CREATE INDEX idx_tasks_status_created ON tasks(status, created_at)`,
  `CREATE INDEX idx_tasks_claimed_status ON tasks(claimed_by_connection, status)`,
  `CREATE INDEX idx_tasks_parent ON tasks(parent_task_id)`,
  `CREATE INDEX idx_tasks_request_hash ON tasks(request_hash)`,
  `CREATE INDEX idx_tasks_status_next ON tasks(status, next_run_at)`,
  `CREATE TABLE entries (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    author TEXT,
    kind TEXT,
    round INTEGER,
    seq INTEGER,
    body_md TEXT,
    r2_key TEXT,
    created_at TEXT,
    updated_at TEXT
  )`,
  `CREATE INDEX idx_entries_task_round_seq ON entries(task_id, round, seq)`,
  `CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    vendor TEXT,
    plan TEXT,
    account_label TEXT,
    connect_method TEXT,
    wakeable INTEGER,
    webhook_url TEXT,
    schedule_json TEXT,
    reset_cycle TEXT,
    reset_anchor TEXT,
    last_check_at TEXT,
    checks_total INTEGER,
    checks_empty INTEGER,
    capability_tags TEXT,
    status TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE usage_snapshots (
    id TEXT PRIMARY KEY,
    connection_id TEXT,
    pct_used REAL,
    resets_at TEXT,
    source TEXT,
    as_of TEXT
  )`,
  `CREATE INDEX idx_usage_conn_asof ON usage_snapshots(connection_id, as_of DESC)`,
  `CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    author TEXT,
    body_md TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE saved_reports (
    id TEXT PRIMARY KEY,
    name TEXT,
    spec_md TEXT,
    style TEXT,
    updated_at TEXT,
    saved_by TEXT
  )`,
  `CREATE TABLE saved_queries (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    definition TEXT,
    updated_at TEXT
  )`,
  `CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    entry_id TEXT,
    filename TEXT,
    bytes INTEGER,
    r2_key TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
];

const COMPLEXITY_COLUMNS = [
  ["prompt_len", "INTEGER"],
  ["result_len", "INTEGER"],
  ["sources_count", "INTEGER"],
  ["attachments_count", "INTEGER"],
  ["attachments_bytes", "INTEGER"],
  ["rounds", "INTEGER"],
  ["ais_involved", "INTEGER"],
  ["reassignments", "INTEGER"],
  ["follow_ups", "INTEGER"],
  ["work_ms", "INTEGER"],
  ["ai_tool_calls", "INTEGER"],
  ["ai_searches", "INTEGER"],
  ["ai_sources", "INTEGER"],
  ["ai_subagents", "INTEGER"],
  ["ai_steps", "INTEGER"],
  ["ai_model", "TEXT"],
  ["ai_reasoning_mode", "TEXT"],
  ["requester_difficulty", "INTEGER"],
  ["ai_difficulty", "INTEGER"],
];

const V2 = COMPLEXITY_COLUMNS.map(([name, type]) =>
  `ALTER TABLE tasks ADD COLUMN ${name} ${type}`);

const V3 = [
  `ALTER TABLE tasks ADD COLUMN status_before_archive TEXT`,
  `ALTER TABLE tasks ADD COLUMN retention_warned INTEGER`,
];

// name_hash is the lookup key for sealed report and query names.
const V4 = [
  `ALTER TABLE saved_reports ADD COLUMN name_hash TEXT`,
  `ALTER TABLE saved_queries ADD COLUMN name_hash TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_saved_reports_name_hash ON saved_reports(name_hash)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_queries_name_hash ON saved_queries(name_hash)`,
];

// Marker for the keyed content-hash migration. Recomputing request_hash and
// name_hash needs the license data key, so the SQL step only adds this table.
// The Durable Object fills it after HKDF, once existing rows are rewritten.
const V5 = [
  `CREATE TABLE IF NOT EXISTS content_hash_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    scheme TEXT
  )`,
];

const V6 = [
  `ALTER TABLE tasks ADD COLUMN claimed_at TEXT`,
  `UPDATE tasks SET claimed_at = started_at
   WHERE claimed_at IS NULL AND started_at IS NOT NULL AND status = 'working'`,
];

// Connection-queued tasks record who created them, how deep the AI-to-AI
// chain is, and the exact assignee connection. Owner-queued rows leave these null.
const V7 = [
  `ALTER TABLE tasks ADD COLUMN created_by_connection TEXT`,
  `ALTER TABLE tasks ADD COLUMN chain_depth INTEGER`,
  `ALTER TABLE tasks ADD COLUMN assigned_connection TEXT`,
];

// One row per connection queue attempt, including dedupe hits and rejections.
// Created tasks are not the counter: a rejected attempt has no task row.
const V8 = [
  `CREATE TABLE connection_queue_attempts (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX idx_queue_attempts_conn_at ON connection_queue_attempts(connection_id, created_at DESC)`,
];

// Chain links are their own columns. parent_task_id stays the panel-child link.
// Sweep, note, rebalance, and claim never write these.
const V9 = [
  `ALTER TABLE tasks ADD COLUMN chain_parent_id TEXT`,
  `UPDATE tasks SET chain_parent_id = parent_task_id
   WHERE chain_parent_id IS NULL
     AND created_by_connection IS NOT NULL
     AND parent_task_id IS NOT NULL`,
  `UPDATE tasks SET parent_task_id = NULL
   WHERE created_by_connection IS NOT NULL
     AND parent_task_id IS NOT NULL`,
];

// Follow-up appends, field-update audit, and mutable task labels.
// Original result_md stays on the task row; appends live in task_entries.
const V10 = [
  `ALTER TABLE tasks ADD COLUMN priority TEXT`,
  `ALTER TABLE tasks ADD COLUMN project TEXT`,
  `ALTER TABLE tasks ADD COLUMN tags TEXT`,
  `ALTER TABLE tasks ADD COLUMN due_at TEXT`,
  `ALTER TABLE tasks ADD COLUMN updated_at TEXT`,
  `ALTER TABLE tasks ADD COLUMN completed_by TEXT`,
  `CREATE TABLE task_entries (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    task_no INTEGER NOT NULL,
    subject TEXT,
    ai TEXT,
    content TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX idx_task_entries_task_no ON task_entries(task_no, created_at)`,
  `CREATE INDEX idx_task_entries_ai ON task_entries(ai, created_at)`,
  `CREATE TABLE task_audit (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    task_no INTEGER,
    action TEXT,
    actor TEXT,
    detail TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX idx_task_audit_task_no ON task_audit(task_no, created_at)`,
];

// Per-AI completion alerts and a delivery log with no secrets or bodies.
const V11 = [
  `ALTER TABLE connections ADD COLUMN notify_method TEXT`,
  `ALTER TABLE connections ADD COLUMN notify_email TEXT`,
  `ALTER TABLE connections ADD COLUMN webhook_secret TEXT`,
  `CREATE TABLE notify_log (
    id TEXT PRIMARY KEY,
    task_no INTEGER,
    channel TEXT,
    status TEXT,
    error_code TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX idx_notify_log_created ON notify_log(created_at)`,
];

// Headless Workers AI jobs. One active queued/running row per task.
const V12 = [
  `CREATE TABLE IF NOT EXISTS headless_jobs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    status TEXT NOT NULL,
    model TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    latency_ms INTEGER,
    error TEXT,
    created_at TEXT,
    started_at TEXT,
    completed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_headless_jobs_status_created ON headless_jobs(status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_headless_jobs_task_status ON headless_jobs(task_id, status)`,
];

// Requester callback delivery (Stage 3). A task an AI queued for another AI
// stays unacknowledged for its requester until the requester reads it with
// "my tasks:". Rows already finished before this migration are marked
// delivered so old results do not wake anyone.
const V13 = [
  `ALTER TABLE tasks ADD COLUMN result_delivered_at TEXT`,
  `UPDATE tasks SET result_delivered_at = COALESCE(completed_at, created_at)
   WHERE created_by_connection IS NOT NULL
     AND status IN ('done', 'blocked', 'archived', 'expired')`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_requester_delivered
     ON tasks(created_by_connection, result_delivered_at)`,
];

// Owner-recoverable ping tokens. The public lookup still uses the D1 hash.
// The silo keeps an AES-GCM copy so the owner can copy an existing check link
// without rotating it. Tokens minted before this column stay hash-only.
const V14 = [
  `ALTER TABLE connections ADD COLUMN ping_token_enc TEXT`,
];

export const MIGRATIONS = [
  { version: 1, statements: V1 },
  { version: 2, statements: V2 },
  { version: 3, statements: V3 },
  { version: 4, statements: V4 },
  { version: 5, statements: V5 },
  { version: 6, statements: V6 },
  { version: 7, statements: V7 },
  { version: 8, statements: V8 },
  { version: 9, statements: V9 },
  { version: 10, statements: V10 },
  { version: 11, statements: V11 },
  { version: 12, statements: V12 },
  { version: 13, statements: V13 },
  { version: 14, statements: V14 },
];

export function ensureMeta(sql) {
  sql.run(`CREATE TABLE IF NOT EXISTS schema_version (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL
  )`);
  sql.run(`CREATE TABLE IF NOT EXISTS migration_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    license_id TEXT,
    version INTEGER,
    error TEXT,
    at TEXT
  )`);
  sql.run(`INSERT INTO schema_version (id, version)
    SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM schema_version WHERE id = 1)`);
}

export function currentVersion(sql) {
  ensureMeta(sql);
  const rows = sql.all(`SELECT version FROM schema_version WHERE id = 1`);
  return rows.length ? Number(rows[0].version) : 0;
}

export function tableColumns(sql, table) {
  if (!TABLES.has(table) && table !== "schema_version" && table !== "migration_log") {
    throw new Error("unknown table");
  }
  const rows = sql.all(`PRAGMA table_info(${table})`);
  return new Set(rows.map(row => row.name));
}

// Applies every migration newer than the database. Each version commits on
// its own, so a failed step leaves the previous version in place.
export function migrateDo(sql, licenseId, migrations = MIGRATIONS, sourceId) {
  ensureMeta(sql);
  let version = currentVersion(sql);
  for (const step of migrations) {
    if (step.version <= version) continue;
    try {
      sql.transaction(() => {
        for (const statement of step.statements) sql.run(statement);
        sql.run(`UPDATE schema_version SET version = ? WHERE id = 1`, [step.version]);
      });
      version = step.version;
    } catch (err) {
      const message = String(err && err.message || err).slice(0, 300);
      try {
        sql.run(
          `INSERT INTO migration_log (license_id, version, error, at) VALUES (?, ?, ?, ?)`,
          [licenseId || "", step.version, message, new Date().toISOString()],
        );
      } catch (logErr) { /* meta table itself failed */ }
      console.log(JSON.stringify({
        event: "do_migration_failed",
        source_id: sourceId || "redacted",
        version: step.version,
      }));
      const wrapped = new Error("migration_failed");
      wrapped.code = "migration_failed";
      wrapped.version = step.version;
      wrapped.cause = err;
      throw wrapped;
    }
  }
  return version;
}

export function insertRow(sql, table, data) {
  if (!TABLES.has(table)) throw new Error("unknown table");
  const cols = tableColumns(sql, table);
  const keys = Object.keys(data).filter(key => cols.has(key) && data[key] !== undefined);
  if (!keys.length) throw new Error("nothing to insert");
  sql.run(
    `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
    keys.map(key => data[key]),
  );
}

export function updateRow(sql, table, id, data) {
  if (!TABLES.has(table)) throw new Error("unknown table");
  const cols = tableColumns(sql, table);
  const keys = Object.keys(data).filter(key => cols.has(key) && key !== "id" && data[key] !== undefined);
  if (!keys.length) return 0;
  const result = sql.run(
    `UPDATE ${table} SET ${keys.map(key => key + " = ?").join(", ")} WHERE id = ?`,
    keys.map(key => data[key]).concat([id]),
  );
  return result.changes;
}
