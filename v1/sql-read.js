// Read-only SQL for one license Durable Object. User statements never write,
// never touch secrets, and never see sqlite_* internals.

export const SQL_DEFAULT_ROWS = 200;
export const SQL_MAX_ROWS = 500;
export const SQL_MAX_BYTES = 180000;

export const QUERYABLE_TABLES = [
  "tasks",
  "entries",
  "task_entries",
  "task_audit",
  "connections",
  "usage_snapshots",
  "notes",
  "saved_reports",
  "saved_queries",
  "attachments",
  "connection_queue_attempts",
];

const QUERYABLE_SET = new Set(QUERYABLE_TABLES);

export const BLOCKED_TABLES = new Set([
  "settings",
  "notify_log",
  "headless_jobs",
  "content_hash_meta",
  "schema_version",
  "migration_log",
  "sqlite_master",
  "sqlite_schema",
  "sqlite_temp_master",
  "sqlite_temp_schema",
  "sqlite_sequence",
]);

export const BLOCKED_COLUMNS = new Set([
  "request_hash",
  "name_hash",
  "result_r2_key",
  "r2_key",
  "webhook_url",
  "webhook_secret",
  "notify_email",
  "schedule_json",
  "ping_token_hash",
  "ping_token_enc",
  "wrapped_data_key",
  "key_hash",
  "token",
]);

// Free-text columns sealed with the license enc: envelope. Keyword operators
// cannot match the ciphertext, so search belongs on tasks.search / kb.
export const ENCRYPTED_TEXT_COLUMNS = new Set([
  "request",
  "prompt",
  "result_md",
  "body_md",
  "content",
  "report_md",
  "spec_md",
  "notes",
  "name",
  "definition",
  "filename",
  "account_label",
  "capability_tags",
  "external_ref",
  "required_tags",
  "style",
]);

export const QUERY_TEXT_NOTE = "Text columns (prompts, results, notes, entries) are encrypted at rest: `query.sql` returns them decrypted in SELECT output, while keyword/full-text search over text columns should use `tasks.search` or `kb` search.";

export const QUERY_TEXT_SEARCH_HINT = "Keyword matching on encrypted text should use tasks.search or kb search.";

const FORBIDDEN_WORDS = [
  "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "ATTACH", "DETACH",
  "PRAGMA", "VACUUM", "REINDEX", "BEGIN", "COMMIT", "ROLLBACK", "GRANT",
  "REVOKE", "TRUNCATE", "ANALYZE", "SAVEPOINT", "RELEASE",
];

const WINDOW_CTES = [
  { name: "tasks", sql: "SELECT * FROM main.tasks WHERE created_at >= ?", cutoff: true },
  { name: "entries", sql: "SELECT e.* FROM main.entries e INNER JOIN main.tasks t ON t.id = e.task_id WHERE t.created_at >= ?", cutoff: true },
  { name: "notes", sql: "SELECT n.* FROM main.notes n INNER JOIN main.tasks t ON t.id = n.task_id WHERE t.created_at >= ?", cutoff: true },
  { name: "attachments", sql: "SELECT a.* FROM main.attachments a INNER JOIN main.tasks t ON t.id = a.task_id WHERE t.created_at >= ?", cutoff: true },
  { name: "task_entries", sql: "SELECT te.* FROM main.task_entries te INNER JOIN main.tasks t ON t.id = te.task_id WHERE t.created_at >= ?", cutoff: true },
  { name: "task_audit", sql: "SELECT ta.* FROM main.task_audit ta INNER JOIN main.tasks t ON t.id = ta.task_id WHERE t.created_at >= ?", cutoff: true },
  { name: "usage_snapshots", sql: "SELECT * FROM main.usage_snapshots WHERE as_of >= ?", cutoff: true },
  { name: "saved_reports", sql: "SELECT * FROM main.saved_reports WHERE updated_at >= ?", cutoff: true },
  { name: "saved_queries", sql: "SELECT * FROM main.saved_queries WHERE updated_at >= ?", cutoff: true },
  { name: "connections", sql: "SELECT * FROM main.connections", cutoff: false },
  { name: "connection_queue_attempts", sql: "SELECT * FROM main.connection_queue_attempts WHERE created_at >= ?", cutoff: true },
];

export class SqlReadError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "SqlReadError";
    this.code = code;
  }
}

function readQuoted(text, start, quote) {
  let i = start;
  let ident = "";
  while (i < text.length) {
    if (text[i] === quote) {
      if (text[i + 1] === quote) {
        ident += quote;
        i += 2;
        continue;
      }
      return { ident, next: i + 1 };
    }
    ident += text[i];
    i += 1;
  }
  return { ident, next: i };
}

// Strip comments and single-quoted string literals. Quoted identifiers are
// unwrapped so "settings", `sqlite_master`, and [main].tasks stay visible
// to the later safety checks.
export function stripSqlNoise(sql) {
  const text = String(sql || "");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'") {
      const read = readQuoted(text, i + 1, "'");
      out += " ";
      i = read.next;
      continue;
    }
    if (ch === "\"" || ch === "`") {
      const read = readQuoted(text, i + 1, ch);
      out += read.ident;
      i = read.next;
      continue;
    }
    if (ch === "[") {
      i += 1;
      let ident = "";
      while (i < text.length) {
        if (text[i] === "]") {
          if (text[i + 1] === "]") {
            ident += "]";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        ident += text[i];
        i += 1;
      }
      out += ident;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function firstKeyword(stripped) {
  const match = String(stripped || "").trim().match(/^([A-Za-z]+)/);
  return match ? match[1].toUpperCase() : "";
}

function hasWord(stripped, word) {
  return new RegExp("\\b" + word + "\\b", "i").test(stripped);
}

export function assertReadOnlySql(sql) {
  const raw = String(sql || "").trim();
  if (!raw) throw new SqlReadError("sql_required", "A SELECT or WITH query is required.");
  const stripped = stripSqlNoise(raw).trim();
  if (!stripped) throw new SqlReadError("sql_required", "A SELECT or WITH query is required.");
  const withoutTrailing = stripped.replace(/;+\s*$/, "").trim();
  if (withoutTrailing.includes(";")) {
    throw new SqlReadError("sql_multi", "Only one statement is allowed. Remove extra semicolons.");
  }
  const start = firstKeyword(withoutTrailing);
  if (start !== "SELECT" && start !== "WITH") {
    throw new SqlReadError("sql_readonly", "Only a single SELECT or WITH query is allowed.");
  }
  if (/\brecursive\b/i.test(withoutTrailing)) {
    throw new SqlReadError("sql_forbidden", "RECURSIVE queries are not allowed.");
  }
  if (/\b(zeroblob|randomblob)\s*\(/i.test(withoutTrailing)) {
    throw new SqlReadError("sql_forbidden", "Blob allocation functions are not allowed.");
  }
  for (const word of FORBIDDEN_WORDS) {
    if (hasWord(withoutTrailing, word)) {
      throw new SqlReadError("sql_readonly", "Only a single SELECT or WITH query is allowed.");
    }
  }
  if (/\bpragma_/i.test(withoutTrailing)) {
    throw new SqlReadError("sql_forbidden", "PRAGMA functions are not queryable.");
  }
  if (/\bREPLACE\s+INTO\b/i.test(withoutTrailing) || /^REPLACE\b/i.test(withoutTrailing)) {
    throw new SqlReadError("sql_readonly", "Only a single SELECT or WITH query is allowed.");
  }
  if (/\b(main|temp)\s*\./i.test(withoutTrailing) || /\b[A-Za-z_][A-Za-z0-9_]*\s*\.\s*(tasks|entries|settings|sqlite_)/i.test(withoutTrailing)) {
    throw new SqlReadError("sql_forbidden", "Qualify tables without a schema prefix.");
  }
  for (const table of BLOCKED_TABLES) {
    if (hasWord(withoutTrailing, table) || /\bsqlite_/i.test(withoutTrailing)) {
      throw new SqlReadError("sql_forbidden", "That table is not queryable.");
    }
  }
  for (const column of BLOCKED_COLUMNS) {
    if (hasWord(withoutTrailing, column)) {
      throw new SqlReadError("sql_forbidden", "That column is not queryable.");
    }
  }
  return raw.replace(/;+\s*$/, "").trim();
}

export function rowLimit(value) {
  if (value == null || value === "") return SQL_DEFAULT_ROWS;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return SQL_DEFAULT_ROWS;
  return Math.min(n, SQL_MAX_ROWS);
}

export function wrapLimitedSql(sql, limit) {
  return "SELECT * FROM (" + sql + ") AS fleetly_q LIMIT " + (Number(limit) + 1);
}

function userCteNames(sql) {
  const stripped = stripSqlNoise(sql).trim();
  if (!/^WITH\b/i.test(stripped)) return [];
  const names = [];
  const body = stripped.replace(/^WITH\s+(RECURSIVE\s+)?/i, "");
  const re = /(?:^|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/gi;
  let match;
  while ((match = re.exec(body))) names.push(match[1].toLowerCase());
  return names;
}

export function historyScopedTableSql(table, cutoff) {
  const name = String(table || "");
  const cte = WINDOW_CTES.find(row => row.name === name);
  if (!cte || !cutoff || !cte.cutoff) {
    return { sql: "SELECT * FROM " + name, params: [] };
  }
  return { sql: cte.sql, params: [cutoff] };
}

export function applyHistoryWindow(sql, cutoff) {
  if (!cutoff) return { sql, params: [] };
  const names = new Set(userCteNames(sql));
  for (const cte of WINDOW_CTES) {
    if (names.has(cte.name)) {
      throw new SqlReadError("sql_forbidden", "WITH cannot redefine " + cte.name + " on this plan.");
    }
  }
  const ctes = WINDOW_CTES.map(cte => cte.name + " AS (" + cte.sql + ")");
  const params = WINDOW_CTES.filter(cte => cte.cutoff).map(() => cutoff);
  const trimmed = String(sql || "").trim();
  if (/^WITH\b/i.test(stripSqlNoise(trimmed))) {
    return {
      sql: "WITH " + ctes.join(", ") + ", " + trimmed.replace(/^WITH\s+/i, ""),
      params,
    };
  }
  return { sql: "WITH " + ctes.join(", ") + " " + trimmed, params };
}

export function stripBlockedColumns(rows) {
  return (rows || []).map(row => {
    const copy = {};
    for (const [key, value] of Object.entries(row || {})) {
      if (BLOCKED_COLUMNS.has(String(key || "").toLowerCase())) continue;
      copy[key] = value;
    }
    return copy;
  });
}

export function discoverSchema(sql) {
  const tables = [];
  for (const name of QUERYABLE_TABLES) {
    let info = [];
    try {
      info = sql.all(`PRAGMA table_info(${name})`);
    } catch (e) {
      continue;
    }
    if (!info.length) continue;
    const columns = info
      .filter(col => !BLOCKED_COLUMNS.has(String(col.name || "").toLowerCase()))
      .map(col => ({ name: col.name, type: col.type || "" }));
    tables.push({ name, columns });
  }
  return tables;
}

export function encodeSqlResult(rows) {
  const text = JSON.stringify(rows);
  if (text.length > SQL_MAX_BYTES) {
    throw new SqlReadError(
      "sql_too_large",
      "That query returned too much data. Add LIMIT or select fewer columns.",
    );
  }
  return text;
}

export function usesEncryptedTextSearch(sql) {
  const stripped = stripSqlNoise(sql);
  if (!/\b(LIKE|INSTR|GLOB)\b/i.test(stripped)) return false;
  for (const column of ENCRYPTED_TEXT_COLUMNS) {
    if (hasWord(stripped, column)) return true;
  }
  return false;
}

export function isQueryableTable(name) {
  return QUERYABLE_SET.has(String(name || ""));
}
