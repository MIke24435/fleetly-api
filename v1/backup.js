// License backup. JSON is the restore format. The zip is an uncompressed
// store of that JSON so a buyer can download one file. Blobs stay encrypted.

import { TABLES } from "./schema.js";

export const EXPORT_TABLES = [
  "tasks", "entries", "task_entries", "task_audit", "connections", "usage_snapshots", "notes",
  "saved_reports", "saved_queries", "attachments", "settings",
];

function isPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateLicenseBackup(backup) {
  if (!backup || backup.format !== "fleetly-license-backup") {
    throw new Error("bad_backup");
  }
  const tables = backup.tables;
  if (!isPlainObject(tables)) throw new Error("bad_backup");
  for (const name of EXPORT_TABLES) {
    if (!Object.prototype.hasOwnProperty.call(tables, name)) throw new Error("bad_backup");
    const rows = tables[name];
    if (!Array.isArray(rows)) throw new Error("bad_backup");
    for (const row of rows) {
      if (!isPlainObject(row)) throw new Error("bad_backup");
    }
  }
}

export function backupLicenseId(backup) {
  validateLicenseBackup(backup);
  for (const row of backup.tables.settings) {
    if (row && row.key === "license_id" && row.value != null && String(row.value).trim()) {
      return String(row.value);
    }
  }
  return "";
}

function currentLicenseId(sql) {
  try {
    const rows = sql.all(`SELECT value FROM settings WHERE key = 'license_id'`);
    return rows[0] && rows[0].value != null ? String(rows[0].value) : "";
  } catch (e) {
    return "";
  }
}

export function exportLicense(sql) {
  const versionRows = sql.all(`SELECT version FROM schema_version WHERE id = 1`);
  const tables = {};
  for (const name of EXPORT_TABLES) {
    if (!TABLES.has(name)) continue;
    const cols = sql.all(`PRAGMA table_info(${name})`).map(row => row.name);
    tables[name] = cols.length
      ? sql.all(`SELECT ${cols.join(", ")} FROM ${name}`)
      : [];
  }
  return {
    format: "fleetly-license-backup",
    schema_version: versionRows.length ? Number(versionRows[0].version) : 0,
    tables,
  };
}

export function restoreLicense(sql, backup, targetLicenseId) {
  validateLicenseBackup(backup);
  const target = String(targetLicenseId || currentLicenseId(sql) || "").trim();
  const source = backupLicenseId(backup);
  if (!target || !source || source !== target) {
    throw new Error("license_mismatch");
  }
  sql.transaction(() => {
    for (const name of EXPORT_TABLES) {
      sql.run(`DELETE FROM ${name}`);
      const rows = backup.tables[name];
      for (const row of rows) {
        const keys = Object.keys(row).filter(key => row[key] !== undefined);
        if (!keys.length) continue;
        sql.run(
          `INSERT INTO ${name} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
          keys.map(key => row[key]),
        );
      }
    }
  });
}

export function utf8(text) {
  return new TextEncoder().encode(text);
}

export function exportZip(backup) {
  return zipStore([{ name: "license.json", data: utf8(JSON.stringify(backup)) }]);
}

export function exportTasksZip(payload) {
  return zipStore([{ name: "tasks.json", data: utf8(JSON.stringify(payload)) }]);
}

export function readZipJson(bytes) {
  const files = unzipStore(bytes);
  const file = files.find(item => item.name === "license.json");
  if (!file) throw new Error("zip missing license.json");
  return JSON.parse(new TextDecoder().decode(file.data));
}

export function readZipTasksJson(bytes) {
  const files = unzipStore(bytes);
  const file = files.find(item => item.name === "tasks.json");
  if (!file) throw new Error("zip missing tasks.json");
  return JSON.parse(new TextDecoder().decode(file.data));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(date) {
  const d = date || new Date();
  const time = ((d.getUTCHours() & 31) << 11) | ((d.getUTCMinutes() & 63) << 5) | ((Math.floor(d.getUTCSeconds() / 2)) & 31);
  const day = (((d.getUTCFullYear() - 1980) & 127) << 9) | (((d.getUTCMonth() + 1) & 15) << 5) | (d.getUTCDate() & 31);
  return { time, day };
}

function writeUint32(view, offset, value) {
  view.setUint32(offset, value >>> 0, true);
}
function writeUint16(view, offset, value) {
  view.setUint16(offset, value & 0xffff, true);
}

export function zipStore(files, date) {
  const stamp = dosTime(date);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const nameBytes = utf8(file.name);
    const data = file.data;
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const view = new DataView(local.buffer);
    writeUint32(view, 0, 0x04034b50);
    writeUint16(view, 4, 20);
    writeUint16(view, 8, 0);
    writeUint16(view, 10, stamp.time);
    writeUint16(view, 12, stamp.day);
    writeUint32(view, 14, crc);
    writeUint32(view, 18, data.length);
    writeUint32(view, 22, data.length);
    writeUint16(view, 26, nameBytes.length);
    writeUint16(view, 28, 0);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    writeUint32(cv, 0, 0x02014b50);
    writeUint16(cv, 4, 20);
    writeUint16(cv, 6, 20);
    writeUint16(cv, 8, 0);
    writeUint16(cv, 10, 0);
    writeUint16(cv, 12, stamp.time);
    writeUint16(cv, 14, stamp.day);
    writeUint32(cv, 16, crc);
    writeUint32(cv, 20, data.length);
    writeUint32(cv, 24, data.length);
    writeUint16(cv, 28, nameBytes.length);
    writeUint32(cv, 42, offset);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  writeUint32(ev, 0, 0x06054b50);
  writeUint16(ev, 8, files.length);
  writeUint16(ev, 10, files.length);
  writeUint32(ev, 12, centralSize);
  writeUint32(ev, 16, offset);
  const total = offset + centralSize + end.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of locals.concat(centrals, [end])) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

function readUint32(view, offset) {
  return view.getUint32(offset, true);
}
function readUint16(view, offset) {
  return view.getUint16(offset, true);
}

export function unzipStore(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (readUint32(view, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("bad zip");
  const count = readUint16(view, eocd + 10);
  let cursor = readUint32(view, eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (readUint32(view, cursor) !== 0x02014b50) throw new Error("bad zip");
    const method = readUint16(view, cursor + 10);
    const size = readUint32(view, cursor + 24);
    const nameLen = readUint16(view, cursor + 28);
    const extraLen = readUint16(view, cursor + 30);
    const commentLen = readUint16(view, cursor + 32);
    const localOffset = readUint32(view, cursor + 42);
    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    if (method !== 0) throw new Error("zip method not stored");
    const localNameLen = readUint16(view, localOffset + 26);
    const localExtraLen = readUint16(view, localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    files.push({ name, data: bytes.slice(start, start + size) });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}
