// Crockford base32 ULID. Time is the high 48 bits so ids sort by creation.

const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()) {
  const time = Math.max(0, Math.floor(now));
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let t = time;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = t & 0xff;
    t = Math.floor(t / 256);
  }
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    buffer = (buffer << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ENCODING[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) out += ENCODING[(buffer << (5 - bits)) & 31];
  return out.slice(0, 26);
}
