import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SqlReadError,
  applyHistoryWindow,
  assertReadOnlySql,
  stripBlockedColumns,
  usesEncryptedTextSearch,
} from "../v1/sql-read.js";

describe("sql-read parser", () => {
  it("allows a single SELECT or WITH and rejects writes, secrets, and internals", () => {
    assert.equal(assertReadOnlySql("SELECT task_no FROM tasks"), "SELECT task_no FROM tasks");
    assert.equal(
      assertReadOnlySql("WITH latest AS (SELECT 1 AS n) SELECT n FROM latest;"),
      "WITH latest AS (SELECT 1 AS n) SELECT n FROM latest",
    );
    for (const sql of [
      "INSERT INTO tasks (id, task_no) VALUES ('x', 99)",
      "UPDATE tasks SET status = 'inbox'",
      "DELETE FROM tasks",
      "DROP TABLE tasks",
      "ALTER TABLE tasks ADD COLUMN x TEXT",
      "CREATE TABLE nope (id TEXT)",
      "REPLACE INTO tasks (id, task_no) VALUES ('x', 1)",
      "ATTACH DATABASE 'x' AS other",
      "DETACH DATABASE other",
      "PRAGMA table_info(tasks)",
      "VACUUM",
      "REINDEX",
      "BEGIN",
      "COMMIT",
      "ROLLBACK",
      "SELECT task_no FROM tasks; SELECT 1",
      "SELECT request_hash FROM tasks",
      "SELECT * FROM settings",
      "SELECT name FROM sqlite_master",
      "SELECT * FROM \"settings\"",
      "SELECT * FROM `sqlite_master`",
      "SELECT \"request_hash\" FROM tasks",
      "SELECT * FROM \"main\".tasks",
      "SELECT * FROM main.tasks",
      "SELECT * FROM pragma_table_info('settings')",
      "SELECT * FROM pragma_database_list",
      "WITH RECURSIVE n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 5) SELECT x FROM n",
      "SELECT zeroblob(1000000)",
      "SELECT randomblob(1000000)",
      "SELECT 1; DROP TABLE tasks",
    ]) {
      assert.throws(() => assertReadOnlySql(sql), SqlReadError, sql);
    }
  });

  it("detects encrypted text keyword search and windows Free history", () => {
    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE request LIKE '%nebula%'"), true);
    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE INSTR(result_md, 'comet')"), true);
    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE prompt GLOB '*nebula*'"), true);
    assert.equal(usesEncryptedTextSearch("SELECT task_no FROM tasks WHERE status = 'done'"), false);

    const windowed = applyHistoryWindow("SELECT task_no FROM tasks", "2026-01-01T00:00:00.000Z");
    assert.match(windowed.sql, /created_at >= \?/);
    assert.deepEqual(windowed.params[0], "2026-01-01T00:00:00.000Z");
    assert.throws(
      () => applyHistoryWindow("WITH tasks AS (SELECT 1) SELECT * FROM tasks", "2026-01-01T00:00:00.000Z"),
      SqlReadError,
    );
  });

  it("strips blocked columns from SELECT output", () => {
    const rows = stripBlockedColumns([{ task_no: 1, request_hash: "abc", webhook_secret: "nope", status: "done" }]);
    assert.deepEqual(rows, [{ task_no: 1, status: "done" }]);
  });
});
