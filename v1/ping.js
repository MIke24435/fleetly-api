// Open-task ping tokens. D1 stores only the SHA-256 hash used for public
// lookup. The license silo may keep an encrypted copy so the owner can fetch
// the current URL. The raw token is never logged or written into an audit row.

import { bytesToB64, randomBytes, sha256Hex } from "./crypto.js";

export const PING_TOKEN_LIMIT = 120;
export const PING_IP_LIMIT = 300;

const TOKEN_RE = /^fp_[A-Za-z0-9_-]{43}$/;

export function mintPingToken() {
  const body = bytesToB64(randomBytes(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return "fp_" + body;
}

export function isPingToken(token) {
  return TOKEN_RE.test(String(token || ""));
}

export function pingUrlFor(publicBase, token) {
  const base = String(publicBase || "https://mcp.fleetlybots.com").replace(/\/+$/, "");
  return base + "/api/v1/ping/" + token;
}

function hourStamp(now) {
  return new Date(now).toISOString().slice(0, 13);
}

function limitValue(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

export async function issuePingToken(shared, options) {
  const opts = options || {};
  const rotate = opts.rotate === true;
  const revoke = opts.revoke === true;
  if (rotate && revoke) {
    const err = new Error("bad_ping");
    err.code = "bad_ping";
    throw err;
  }
  const current = await shared.pingHashFor(opts.licenseId, opts.connectionId);
  if (!current || current.status !== "active") {
    const err = new Error("not_found");
    err.code = "not_found";
    throw err;
  }
  if (revoke) {
    await shared.setPingToken(opts.licenseId, opts.connectionId, null);
    return { ok: true, revoked: true };
  }
  if (current.ping_token_hash && !rotate) return { ok: true, exists: true };
  const token = mintPingToken();
  await shared.setPingToken(opts.licenseId, opts.connectionId, await sha256Hex(token));
  return {
    ok: true,
    created: !current.ping_token_hash,
    rotated: !!current.ping_token_hash,
    ping_url: pingUrlFor(opts.publicBase, token),
  };
}

// Fixed hourly windows. A hit over the cap still counts, so the rest of the
// hour stays limited. Buckets are hashes, not the raw token or IP.
export async function pingRateLimited(shared, env, ipHash, tokenHash) {
  const now = Date.now();
  const hour = hourStamp(now);
  const cutoff = hourStamp(now - 2 * 60 * 60 * 1000);
  const ipHits = await shared.bumpPingRate("ip:" + ipHash + ":" + hour, hour, cutoff);
  if (ipHits > limitValue(env && env.PING_IP_LIMIT, PING_IP_LIMIT)) return true;
  if (!tokenHash) return false;
  const tokenHits = await shared.bumpPingRate("tok:" + tokenHash + ":" + hour, hour, cutoff);
  return tokenHits > limitValue(env && env.PING_TOKEN_LIMIT, PING_TOKEN_LIMIT);
}
