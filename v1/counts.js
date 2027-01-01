// Open-task counts in KV. The poll route reads this and does not wake a
// Durable Object. Values are integers keyed by vendor, never task text.

export function vendorSlug(vendor) {
  return String(vendor || "unassigned").trim().toLowerCase().replace(/\s+/g, "-") || "unassigned";
}

export function formatOpenSummary(counts) {
  const rows = Object.entries(counts || {})
    .map(([vendor, count]) => ({ vendor, count: Number(count) || 0 }))
    .filter(row => row.count > 0)
    .sort((a, b) => a.vendor.localeCompare(b.vendor));
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  if (total === 0) return "0 tasks";
  if (rows.length === 1) {
    const n = rows[0].count;
    return n + (n === 1 ? " task" : " tasks") + " for " + rows[0].vendor;
  }
  return total + " tasks — " + rows.map(row => row.vendor + " " + row.count).join(", ");
}

function sameCounts(left, right) {
  const a = left || {};
  const b = right || {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((Number(a[key]) || 0) !== (Number(b[key]) || 0)) return false;
  }
  return true;
}

export async function writeOpenCounts(kv, licenseId, counts) {
  if (!kv) return;
  const previous = await readOpenCounts(kv, licenseId);
  const summary = {};
  for (const [vendor, count] of Object.entries(counts || {})) summary[vendor] = Number(count) || 0;
  if (sameCounts(previous, summary)) return;
  await kv.put("open:" + licenseId, JSON.stringify(summary));
  const vendors = new Set([...Object.keys(previous), ...Object.keys(summary)]);
  for (const vendor of vendors) {
    await kv.put("open:" + licenseId + ":" + vendorSlug(vendor), String(summary[vendor] || 0));
  }
}

export async function readOpenCounts(kv, licenseId) {
  if (!kv) return {};
  const raw = await kv.get("open:" + licenseId);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

export async function deleteOpenCounts(kv, licenseId) {
  if (!kv) return;
  const keys = typeof kv.listPrefix === "function"
    ? await kv.listPrefix("open:" + licenseId)
    : ["open:" + licenseId];
  const seen = new Set(keys);
  seen.add("open:" + licenseId);
  const counts = await readOpenCounts(kv, licenseId);
  for (const vendor of Object.keys(counts)) seen.add("open:" + licenseId + ":" + vendorSlug(vendor));
  for (const key of seen) {
    if (typeof kv.delete === "function") await kv.delete(key);
    else await kv.put(key, "");
  }
}

export function kvFromBinding(kv) {
  return {
    async get(key) { return kv.get(key); },
    async put(key, value) { return kv.put(key, String(value)); },
    async delete(key) { if (kv.delete) await kv.delete(key); },
    async listPrefix(prefix) {
      if (!kv.list) return [];
      const page = await kv.list({ prefix });
      return (page.keys || []).map(item => item.name);
    },
  };
}

export function memoryKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async listPrefix(prefix) { return [...store.keys()].filter(key => key.startsWith(prefix)); },
  };
}
