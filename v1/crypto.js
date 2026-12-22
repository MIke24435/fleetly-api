// Hashing, HMAC, and per-license AES-256-GCM. The master key never lives in
// D1 or the Durable Object. Only the wrapped data key is stored.

const enc = new TextEncoder();

export function bytesToHex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToB64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64ToBytes(value) {
  try {
    const bin = atob(String(value || "").trim());
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (e) {
    return null;
  }
}

export function randomBytes(n) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return bytes;
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(value)));
  return bytesToHex(new Uint8Array(digest));
}

export async function sha256Bytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(message)));
  return bytesToHex(new Uint8Array(sig));
}

export const CONTENT_HASH_INFO = "fleetly-hash-v1";
export const DASHBOARD_SESSION_INFO = "fleetly-dashboard-session-v1";
export const QA_PEPPER = "test-pepper";
// Test fixture only. Production and staging must set their own AUDIT_CHAIN_KEY.
export const QA_AUDIT_CHAIN_KEY = "qa-audit-chain-key";

// The QA fixture is 32 bytes of 0x07. Production and staging must not boot with it.
export function isQaMasterKey(secret) {
  let raw;
  try { raw = decodeMasterKey(secret); } catch (e) { return false; }
  if (!raw || raw.length !== 32) return false;
  for (let i = 0; i < raw.length; i++) if (raw[i] !== 7) return false;
  return true;
}

// Non-empty master that is not a real 32-byte key, or is the QA fixture.
// An unset master is not this fingerprint (legacy routes still run).
export function masterFingerprintRejected(secret) {
  if (secret == null || String(secret).trim() === "") return false;
  try {
    const raw = decodeMasterKey(secret);
    if (!raw || raw.length !== 32) return true;
    let qa = true;
    for (let i = 0; i < raw.length; i++) if (raw[i] !== 7) qa = false;
    return qa;
  } catch (e) {
    return true;
  }
}

export function deployedSecretRejected(env) {
  if (!env) return false;
  const stage = String(env.FLEETLY_ENV || "");
  if (stage !== "production" && stage !== "staging") return false;
  if (masterFingerprintRejected(env.DATA_KEY_MASTER)) return true;
  if (env.METRICS_PEPPER === QA_PEPPER) return true;
  if (!env.AUDIT_CHAIN_KEY || env.AUDIT_CHAIN_KEY === QA_AUDIT_CHAIN_KEY) return true;
  return false;
}

export const stagingSecretRejected = deployedSecretRejected;

export async function deriveHashKey(raw) {
  return deriveHmacKey(raw, CONTENT_HASH_INFO);
}

export async function deriveDashboardSessionKey(raw) {
  return deriveHmacKey(raw, DASHBOARD_SESSION_INFO);
}

async function deriveHmacKey(raw, info) {
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: enc.encode(info),
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

export async function contentHashHex(hashKey, text) {
  const sig = await crypto.subtle.sign("HMAC", hashKey, enc.encode(String(text)));
  return bytesToHex(new Uint8Array(sig));
}

// 32-byte master key as base64 or hex only. A raw string is not a key.
export function decodeMasterKey(secret) {
  if (secret == null || secret === "") return null;
  const text = String(secret).trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return hexToBytes(text);
  if (/^[A-Za-z0-9+/]+=*$/.test(text)) {
    const decoded = b64ToBytes(text);
    if (decoded && decoded.length === 32) return decoded;
  }
  throw new Error("DATA_KEY_MASTER must be base64 or hex for 32 bytes");
}

export async function generateDataKey() {
  // extractable so AES-KW can wrap it. unwrapDataKey returns extractable: false.
  return crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

async function importWrapKey(master) {
  return crypto.subtle.importKey("raw", master, { name: "AES-KW" }, false, ["wrapKey", "unwrapKey"]);
}

async function importDataKey(raw, usages) {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, usages);
}

function asDataKey(dataKey, usages) {
  if (dataKey instanceof CryptoKey) return Promise.resolve(dataKey);
  return importDataKey(dataKey, usages);
}

export async function wrapDataKey(dataKey, masterSecret) {
  const master = decodeMasterKey(masterSecret);
  if (!master) throw new Error("DATA_KEY_MASTER missing");
  const wrapping = await importWrapKey(master);
  const key = await asDataKey(dataKey, ["encrypt", "decrypt"]);
  const wrapped = new Uint8Array(await crypto.subtle.wrapKey("raw", key, wrapping, "AES-KW"));
  return bytesToB64(wrapped);
}

export async function unwrapLicenseKeys(wrappedB64, masterSecret) {
  const master = decodeMasterKey(masterSecret);
  if (!master) throw new Error("DATA_KEY_MASTER missing");
  const wrapped = b64ToBytes(wrappedB64);
  if (!wrapped) throw new Error("wrapped data key is not base64");
  const wrapping = await importWrapKey(master);
  // Extract once so HKDF can derive the hash subkey, then re-import the
  // data key as non-extractable and wipe the raw bytes.
  const extractable = await crypto.subtle.unwrapKey(
    "raw",
    wrapped,
    wrapping,
    "AES-KW",
    { name: "AES-GCM" },
    true,
    ["encrypt", "decrypt"],
  );
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", extractable));
  const dataKey = await importDataKey(raw, ["encrypt", "decrypt"]);
  const hashKey = await deriveHashKey(raw);
  raw.fill(0);
  return { dataKey, hashKey };
}

export async function unwrapDataKey(wrappedB64, masterSecret) {
  const keys = await unwrapLicenseKeys(wrappedB64, masterSecret);
  return keys.dataKey;
}

export function contentAad(licenseId, recordKey, version) {
  return enc.encode(String(licenseId) + "\0" + String(recordKey) + "\0" + String(version || 1));
}

// Header: 1 version byte, 12-byte IV, then AES-GCM ciphertext.
export async function encryptBytes(plain, dataKey, options) {
  const opts = options || {};
  const version = Number(opts.version || 1) & 0xff;
  const key = await asDataKey(dataKey, ["encrypt"]);
  const iv = randomBytes(12);
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: opts.aad },
    key,
    plain,
  ));
  const out = new Uint8Array(1 + iv.length + cipher.length);
  out[0] = version;
  out.set(iv, 1);
  out.set(cipher, 13);
  return out;
}

export async function decryptBytes(payload, dataKey, options) {
  const opts = options || {};
  if (!payload || payload.length < 14) throw new Error("ciphertext too short");
  const version = payload[0];
  const iv = payload.slice(1, 13);
  const cipher = payload.slice(13);
  const key = await asDataKey(dataKey, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: opts.aad },
    key,
    cipher,
  );
  return { plain: new Uint8Array(plain), version };
}
