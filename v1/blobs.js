// Blob storage behind one adapter. The R2 binding is the default. The S3
// adapter speaks the S3-compatible API (R2 included) when BLOB_BACKEND=s3.
// Payloads are encrypted by the caller-facing wrapper before they are stored.

import { decryptBytes, encryptBytes, sha256Hex, sha256Bytes, bytesToHex } from "./crypto.js";

const enc = new TextEncoder();

export function memoryBlobs() {
  const objects = new Map();
  return {
    objects,
    async put(key, bytes) { objects.set(key, bytes); },
    async get(key) { return objects.has(key) ? objects.get(key) : null; },
    async delete(key) { objects.delete(key); },
    async deletePrefix(prefix) {
      for (const key of [...objects.keys()]) {
        if (key.startsWith(prefix)) objects.delete(key);
      }
    },
  };
}

export function blobsFromR2(bucket) {
  return {
    async put(key, bytes) {
      await bucket.put(key, bytes);
    },
    async get(key) {
      const obj = await bucket.get(key);
      if (!obj) return null;
      return new Uint8Array(await obj.arrayBuffer());
    },
    async delete(key) {
      await bucket.delete(key);
    },
    async deletePrefix(prefix) {
      let cursor;
      do {
        const page = await bucket.list({ prefix, cursor });
        const keys = (page.objects || []).map(obj => obj.key);
        if (keys.length) await bucket.delete(keys);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    },
  };
}

export function encryptingBlobs(inner, dataKey) {
  return {
    inner,
    async put(key, bytes) {
      if (!dataKey) {
        const err = new Error("encryption_unconfigured");
        err.code = "encryption_unconfigured";
        throw err;
      }
      const cipher = await encryptBytes(bytes, dataKey);
      await inner.put(key, cipher);
      return cipher;
    },
    async get(key) {
      const cipher = await inner.get(key);
      if (!cipher) return null;
      if (!dataKey) {
        const err = new Error("encryption_unconfigured");
        err.code = "encryption_unconfigured";
        throw err;
      }
      return decryptBytes(cipher, dataKey);
    },
    async raw(key) { return inner.get(key); },
    async delete(key) { return inner.delete(key); },
    async deletePrefix(prefix) { return inner.deletePrefix(prefix); },
  };
}

function encodePath(key) {
  return String(key).split("/").map(encodeURIComponent).join("/");
}

// AWS Signature Version 4 for PutObject, GetObject, and DeleteObject.
export async function signS3Request({
  method, endpoint, bucket, key, region, accessKeyId, secretAccessKey, body, now,
}) {
  const url = new URL(endpoint);
  const host = url.host;
  const amzDate = (now || new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payload = body || new Uint8Array(0);
  const payloadHash = await sha256Bytes(payload);
  const canonicalUri = "/" + bucket + "/" + encodePath(key);
  const canonicalHeaders =
    "host:" + host + "\n" +
    "x-amz-content-sha256:" + payloadHash + "\n" +
    "x-amz-date:" + amzDate + "\n";
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [
    method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const canonicalHash = await sha256Hex(canonical);
  const scope = dateStamp + "/" + region + "/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, canonicalHash].join("\n");
  const signature = await signingKeyHex(secretAccessKey, dateStamp, region, stringToSign);
  const authorization = "AWS4-HMAC-SHA256 Credential=" + accessKeyId + "/" + scope
    + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  return {
    url: url.origin + canonicalUri,
    headers: {
      Host: host,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: authorization,
    },
  };
}

async function hmacBytes(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

async function signingKeyHex(secret, dateStamp, region, stringToSign) {
  const kDate = await hmacBytes(enc.encode("AWS4" + secret), dateStamp);
  const kRegion = await hmacBytes(kDate, region);
  const kService = await hmacBytes(kRegion, "s3");
  const kSigning = await hmacBytes(kService, "aws4_request");
  const sig = await hmacBytes(kSigning, stringToSign);
  return bytesToHex(sig);
}

export function blobsFromS3(options) {
  const fetchImpl = options.fetchImpl || fetch;
  return {
    async put(key, bytes) {
      const signed = await signS3Request({
        method: "PUT",
        endpoint: options.endpoint,
        bucket: options.bucket,
        key,
        region: options.region || "auto",
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        body: bytes,
        now: options.now,
      });
      const res = await fetchImpl(signed.url, { method: "PUT", headers: signed.headers, body: bytes });
      if (!res.ok) throw new Error("s3_put_failed");
    },
    async get(key) {
      const signed = await signS3Request({
        method: "GET",
        endpoint: options.endpoint,
        bucket: options.bucket,
        key,
        region: options.region || "auto",
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        now: options.now,
      });
      const res = await fetchImpl(signed.url, { method: "GET", headers: signed.headers });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error("s3_get_failed");
      return new Uint8Array(await res.arrayBuffer());
    },
    async delete(key) {
      const signed = await signS3Request({
        method: "DELETE",
        endpoint: options.endpoint,
        bucket: options.bucket,
        key,
        region: options.region || "auto",
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        now: options.now,
      });
      const res = await fetchImpl(signed.url, { method: "DELETE", headers: signed.headers });
      if (!res.ok && res.status !== 404) throw new Error("s3_delete_failed");
    },
    async deletePrefix() {
      throw new Error("s3_prefix_delete_unsupported");
    },
  };
}

