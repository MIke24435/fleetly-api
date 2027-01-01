// Test-only. The Worker does not import this file. node:sqlite stands in for
// Durable Object SQLite and D1.

import { DatabaseSync } from "node:sqlite";
import { sqlFromNodeDatabase, asyncSql } from "./sql.js";
import { createShared } from "./shared.js";
import { memoryBlobs } from "./blobs.js";
import { memoryKv } from "./counts.js";
import { bytesToB64, sha256Hex } from "./crypto.js";
import { LicenseSilo } from "./server.js";

// Production tests boot with FLEETLY_ENV=production, which refuses the QA
// fixtures (32 bytes of 0x07, METRICS_PEPPER "test-pepper", QA audit key).
export const MASTER = bytesToB64(new Uint8Array(32).fill(9));
export const PEPPER = "harness-metrics-pepper";
export const ADMIN = "test-admin-secret";
export const ADMIN_KEY = "named-admin-key-for-tests";
export const AUDIT_CHAIN_KEY = "harness-audit-chain-key";
export const BOOTSTRAP = "bootstrap-admin-key-for-tests";

function memoryLimit(max) {
  const hits = new Map();
  return {
    async limit({ key }) {
      const n = (hits.get(key) || 0) + 1;
      hits.set(key, n);
      return { success: n <= max };
    },
  };
}

export function memoryLicenseKv() {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      if (!store.has(key)) return null;
      const value = store.get(key);
      if (type === "json") return JSON.parse(value);
      return value;
    },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async list(options) {
      const prefix = options && options.prefix || "";
      const keys = [];
      for (const name of store.keys()) {
        if (!prefix || String(name).indexOf(prefix) === 0) keys.push({ name });
      }
      return { keys, list_complete: true };
    },
  };
}

function fakeCtx(db) {
  const sync = sqlFromNodeDatabase(db);
  return {
    storage: {
      sql: {
        exec(query, ...params) {
          if (/^\s*(select|pragma|with)\b/i.test(query)) {
            const rows = sync.all(query, params);
            return { toArray() { return rows; }, rowsWritten: 0 };
          }
          const info = sync.run(query, params);
          return { toArray() { return []; }, rowsWritten: info.changes || 0 };
        },
      },
      transactionSync(fn) { return sync.transaction(fn); },
      alarmAt: null,
      async setAlarm(when) { this.alarmAt = Number(when); },
      async getAlarm() { return this.alarmAt; },
      async deleteAlarm() { this.alarmAt = null; },
    },
    blockConcurrencyWhile(fn) { return Promise.resolve(fn()); },
    pending: [],
    waitUntil(promise) { this.pending.push(Promise.resolve(promise)); },
  };
}

export async function flushSilo(silos, licenseId) {
  const entry = silos.get(licenseId);
  if (!entry || !entry.silo) return;
  const pending = [];
  if (entry.silo.ctx && Array.isArray(entry.silo.ctx.pending)) {
    pending.push(...entry.silo.ctx.pending.splice(0, entry.silo.ctx.pending.length));
  }
  await Promise.all(pending);
  await new Promise(resolve => setTimeout(resolve, 0));
}

export async function makeEnv() {
  const sharedDb = new DatabaseSync(":memory:");
  const sharedSql = sqlFromNodeDatabase(sharedDb);
  const shared = createShared(asyncSql(sharedSql), { auditKey: AUDIT_CHAIN_KEY });
  await shared.migrate();
  await shared.insertOperator({
    name: "qa",
    key_hash: await sha256Hex(ADMIN_KEY),
    created_at: "2026-12-15T00:00:00.000Z",
  });
  const kv = memoryKv();
  const blobs = memoryBlobs();
  const licenses = memoryLicenseKv();
  const silos = new Map();
  const fetches = { n: 0 };
  const env = {
    LICENSES: licenses,
    ADMIN_SECRET: ADMIN,
    ADMIN_BOOTSTRAP_KEY: BOOTSTRAP,
    __adminKey: ADMIN_KEY,
    RL_BEARER: memoryLimit(1000),
    RL_ADMIN: memoryLimit(1000),
    RL_OAUTH: memoryLimit(1000),
    DATA_KEY_MASTER: MASTER,
    METRICS_PEPPER: PEPPER,
    AUDIT_CHAIN_KEY,
    FLEETLY_ENV: "production",
    FLEETLY_PUBLIC_BASE: "https://mcp.fleetlybots.com",
    AUDIT_DIGEST_TO: "audit-digest@example.test",
    __testShared: shared,
    __testKv: kv,
    __testBlobs: blobs,
  };
  env.LICENSE_SILO = {
    idFromName(name) { return { name: String(name), toString() { return String(name); } }; },
    get(id) {
      const name = id.name || String(id);
      if (!silos.has(name)) {
        const db = new DatabaseSync(":memory:");
        silos.set(name, { db, silo: new LicenseSilo(fakeCtx(db), env) });
      }
      const silo = silos.get(name).silo;
      return {
        fetch(request) {
          fetches.n += 1;
          return silo.fetch(request);
        },
        alarm() {
          return silo.alarm();
        },
      };
    },
  };
  return { env, shared, sharedSql, kv, blobs, silos, fetches };
}

export async function attachNamedAdmin(env, key = ADMIN_KEY, name = "qa") {
  if (!env.__testShared) {
    const db = new DatabaseSync(":memory:");
    env.__testShared = createShared(asyncSql(sqlFromNodeDatabase(db)), { auditKey: env.AUDIT_CHAIN_KEY || AUDIT_CHAIN_KEY });
    await env.__testShared.migrate();
  }
  const hash = await sha256Hex(key);
  const existing = await env.__testShared.getOperator(hash);
  if (!existing) {
    await env.__testShared.insertOperator({
      name: name + "-" + hash.slice(0, 8),
      key_hash: hash,
      created_at: "2026-12-15T00:00:00.000Z",
    });
  }
  if (!env.RL_ADMIN) env.RL_ADMIN = { async limit() { return { success: true }; } };
  return env;
}

export function sqlOf(silos, licenseId) {
  const entry = silos.get(licenseId);
  if (!entry) return null;
  return sqlFromNodeDatabase(entry.db);
}
