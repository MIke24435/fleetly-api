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

// 32-byte master key as base64, hex, or a raw 32-character string.
export function decodeMasterKey(secret) {
  if (secret == null || secret === "") return null;
  const text = String(secret).trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return hexToBytes(text);
  const decoded = b64ToBytes(text);
  if (decoded && decoded.length === 32) return decoded;
  const raw = enc.encode(text);
  if (raw.length === 32) return raw;
  throw new Error("DATA_KEY_MASTER must decode to 32 bytes");
}

export async function generateDataKey() {
  return randomBytes(32);
}

async function importWrapKey(master) {
  return crypto.subtle.importKey("raw", master, { name: "AES-KW" }, false, ["wrapKey", "unwrapKey"]);
}

async function importDataKey(raw, usages) {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, true, usages);
}

export async function wrapDataKey(dataKey, masterSecret) {
  const master = decodeMasterKey(masterSecret);
  if (!master) throw new Error("DATA_KEY_MASTER missing");
  const wrapping = await importWrapKey(master);
  const key = await importDataKey(dataKey, ["encrypt", "decrypt"]);
  const wrapped = new Uint8Array(await crypto.subtle.wrapKey("raw", key, wrapping, "AES-KW"));
  return bytesToB64(wrapped);
}

export async function unwrapDataKey(wrappedB64, masterSecret) {
  const master = decodeMasterKey(masterSecret);
  if (!master) throw new Error("DATA_KEY_MASTER missing");
  const wrapped = b64ToBytes(wrappedB64);
  if (!wrapped) throw new Error("wrapped data key is not base64");
  const wrapping = await importWrapKey(master);
  const key = await crypto.subtle.unwrapKey(
    "raw",
    wrapped,
    wrapping,
    "AES-KW",
    { name: "AES-GCM" },
    true,
    ["encrypt", "decrypt"],
  );
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

export async function encryptBytes(plain, dataKey) {
  const key = await importDataKey(dataKey, ["encrypt"]);
  const iv = randomBytes(12);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  const out = new Uint8Array(iv.length + cipher.length);
  out.set(iv, 0);
  out.set(cipher, iv.length);
  return out;
}

export async function decryptBytes(payload, dataKey) {
  if (!payload || payload.length < 13) throw new Error("ciphertext too short");
  const iv = payload.slice(0, 12);
  const cipher = payload.slice(12);
  const key = await importDataKey(dataKey, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
  return new Uint8Array(plain);
}
