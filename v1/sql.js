// One SQL surface for Durable Object SQLite, D1, and the node:sqlite tests.
// Statements use ? placeholders only. Callers never pass vendor-specific SQL.

function bind(params) {
  return (params || []).map(value => value === undefined ? null : value);
}

export function plainRow(row) {
  if (!row || typeof row !== "object") return row;
  return Object.assign({}, row);
}

// Sync store: { all, run, transaction }.
export function sqlFromNodeDatabase(db) {
  return {
    all(query, params = []) {
      return db.prepare(query).all(...bind(params)).map(plainRow);
    },
    run(query, params = []) {
      const values = bind(params);
      if (!values.length && !query.includes("?")) {
        db.exec(query);
        return { changes: 0 };
      }
      const info = db.prepare(query).run(...values);
      return {
        changes: Number(info.changes || 0),
        lastInsertRowid: Number(info.lastInsertRowid || 0),
      };
    },
    transaction(fn) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch (e) { /* already closed */ }
        throw err;
      }
    },
  };
}

// Cloudflare DO ctx.storage.sql is synchronous. transactionSync rolls back
// if the function throws, and it must not do network I/O.
export function sqlFromDurableObject(ctx) {
  const storage = ctx.storage;
  function exec(query, params) {
    const cursor = storage.sql.exec(query, ...bind(params));
    const rows = typeof cursor.toArray === "function" ? cursor.toArray().map(plainRow) : [];
    return { rows, changes: Number(cursor.rowsWritten || 0) };
  }
  const api = {
    all(query, params) {
      return exec(query, params).rows;
    },
    run(query, params) {
      const result = exec(query, params);
      return { changes: result.changes, rows: result.rows };
    },
    transaction(fn) {
      if (typeof storage.transactionSync !== "function") {
        throw new Error("durable object sqlite transactions are unavailable");
      }
      let result;
      storage.transactionSync(() => { result = fn(); });
      return result;
    },
  };
  return api;
}

export function asyncSql(sync) {
  return {
    async all(query, params) { return sync.all(query, params); },
    async run(query, params) { return sync.run(query, params); },
    async transaction(statements) {
      sync.transaction(() => {
        for (const sql of statements) sync.run(sql);
      });
    },
    async batch(statements) {
      const out = [];
      sync.transaction(() => {
        for (const statement of statements) {
          const sql = statement.sql || statement;
          const params = statement.params || [];
          if (/^\s*select\b/i.test(sql)) out.push({ results: sync.all(sql, params), changes: 0 });
          else out.push({ results: [], changes: Number(sync.run(sql, params).changes || 0) });
        }
      });
      return out;
    },
  };
}

export function sqlFromD1(db) {
  async function stmt(query, params) {
    let prepared = db.prepare(query);
    const values = bind(params);
    if (values.length) prepared = prepared.bind(...values);
    return prepared;
  }
  return {
    async all(query, params) {
      const prepared = await stmt(query, params);
      const res = await prepared.all();
      return (res.results || []).map(plainRow);
    },
    async run(query, params) {
      const prepared = await stmt(query, params);
      const res = await prepared.run();
      return { changes: Number(res.meta && res.meta.changes || 0) };
    },
    // D1 batch runs as one transaction. Used to replace audit triggers
    // without leaving the previous definitions in place.
    async transaction(statements) {
      const prepared = statements.map(sql => db.prepare(sql));
      if (typeof db.batch === "function") {
        await db.batch(prepared);
        return;
      }
      for (const sql of statements) await this.run(sql);
    },
    // One D1 round trip. Each entry is { sql, params }. Selects return results.
    async batch(statements) {
      const prepared = statements.map(statement => {
        const sql = statement.sql || statement;
        const params = statement.params || [];
        let prepared = db.prepare(sql);
        const values = bind(params);
        if (values.length) prepared = prepared.bind(...values);
        return prepared;
      });
      if (typeof db.batch === "function") {
        const results = await db.batch(prepared);
        return results.map(res => ({
          results: (res && res.results || []).map(plainRow),
          changes: Number(res && res.meta && res.meta.changes || 0),
        }));
      }
      const out = [];
      for (const statement of statements) {
        const sql = statement.sql || statement;
        const params = statement.params || [];
        if (/^\s*select\b/i.test(sql)) out.push({ results: await this.all(sql, params), changes: 0 });
        else out.push({ results: [], changes: Number((await this.run(sql, params)).changes || 0) });
      }
      return out;
    },
  };
}
