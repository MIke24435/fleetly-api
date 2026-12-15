// Pure OTA update logic. No KV, no fetch, no email delivery.
// The worker wires this to licenses, the Notion sync, and Resend.

export const MEMBERSHIP_REQUIRED_NOTE = "Available with Fleetly Updates & Support";

// Registry database ids. These used to be named exports of worker.js;
// workerd rejects a worker entrypoint that exports non-function values
// at startup, so they live here and worker.js imports them (bug d).
export const REGISTRY_QUERY_DB = "4de82984-9fc8-4ee5-b269-4d5d22398504";
export const REGISTRY_DB_MISMATCH = "4d266c58-4d6d-447f-a72b-0a29d80b3a27";

export const MEMBERSHIP_WINDOW_DAYS = 182;

// Bare address. The apply-update skill rejects a display name.
export const UPDATES_FROM = "updates@fleetlybots.com";

export class UpdatesFromError extends Error {
  constructor() {
    super("UPDATES_FROM must be exactly updates@fleetlybots.com");
    this.name = "UpdatesFromError";
    this.code = "bad_sender";
  }
}

// Unset uses the pinned address. Any other value, including a display name
// around that address, is rejected.
export function pinnedUpdatesFrom(value) {
  if (value == null || String(value).trim() === "") return UPDATES_FROM;
  if (String(value).trim() !== UPDATES_FROM) throw new UpdatesFromError();
  return UPDATES_FROM;
}

// Receipts the buyer's bot sends after applying. The skill uses only this
// address and will not guess one.
export const UPDATES_RECEIPTS_TO = "fleetly+receipts@mail.grokbot.com";

// The buyer's bot stops reading an email at 50,000 characters. Stay under
// that, including the note line and the JSON wrapper.
export const UPDATE_EMAIL_MAX_CHARS = 40000;

// Seeded skills are stored under API slugs. Emails must use the template
// trigger the buyer actually types. The registry Trigger field wins when
// the sync has stored it; this map covers rows that only have a slug.
export const TRIGGER_TEMPLATE = {
  "agent": "agent:",
  "deactivate": "deactivate:",
  "fleet": "fleet:",
  "help": "help:",
  "load": "load:",
  "my-tasks": "my tasks:",
  "my-usage-resets": "my usage:",
  "note-is": "note:",
  "onboard": "onboard:",
  "quota-board": "quota board:",
  "rebalance": "rebalance:",
  "automatic": "automatic:",
  "results-for-me": "results for me",
  "save": "save:",
  "health-check": "health check:",
  "onboarding": "onboard:",
  "update-fleet": "update fleet:",
  "support": "support",
  "clean": "clean:",
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

export function asIsoDate(value, fallback) {
  const m = String(value == null ? "" : value).match(ISO_DATE);
  if (m) return m[1] + "-" + m[2] + "-" + m[3];
  return fallback == null ? "" : fallback;
}

export function addDays(isoDate, days) {
  const m = String(isoDate || "").match(ISO_DATE);
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function entitlementCutoff(purchased) {
  const day = asIsoDate(purchased, "");
  if (!day) return "";
  return addDays(day, MEMBERSHIP_WINDOW_DAYS);
}

export function licenseEnding(key) {
  return String(key || "").slice(-4);
}

export function licenseIsActive(lic) {
  return !!(lic && lic.status === "active");
}

// Brand-new skills gate. A skill the buyer already received does not,
// and an active membership never gates. A missing or unparseable Added
// date is treated as new, so it gates.
export function isMembershipGated(input) {
  const type = input.type || "skill";
  if (type !== "skill") return false;
  if (input.action === "deprecate") return false;
  if (input.action === "update" || input.previouslyDelivered) return false;
  if (input.plan === "membership") return false;
  const added = asIsoDate(input.added, "");
  if (!added) return true;
  const purchased = asIsoDate(input.purchased || input.created, "2026-10-09");
  return added > entitlementCutoff(purchased);
}

// Previous sync stored the whole trigger, so "archive: <numbers>" became
// "archive:-<numbers>" and never matched /api/skills/<slug>.
export function legacyTriggerToSlug(raw) {
  return String(raw || "").trim().replace(/:$/, "").replace(/\s+/g, "-").toLowerCase();
}

export function sanitizeSlug(raw) {
  return String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Command words only. Cut at the first ":", "<", "(", or "|", then keep
// [a-z0-9-]. "archive: <number>" and "automatic (logit:)" both stay one word.
export function triggerToSlug(raw) {
  let text = String(raw || "").toLowerCase();
  const cut = text.search(/[:<(|]/);
  if (cut >= 0) text = text.slice(0, cut);
  return sanitizeSlug(text);
}

export function isRetiredRegistryRow(skillName, version) {
  if (/\(retired\)/i.test(String(skillName || ""))) return true;
  return String(version || "").trim().toLowerCase() === "retired";
}

// Skills that already lived under a malformed key are not new. A missing
// Added date would gate them. 2026-10-08 is the original ship date.
export const PREEXISTING_SKILL_ADDED = "2026-10-08";

export function preservedAddedDate(notionAdded, legacyAdded, currentAdded, legacyKeyExisted) {
  const notion = asIsoDate(notionAdded, "");
  if (notion) return notion;
  const legacy = asIsoDate(legacyAdded, "");
  if (legacy) return legacy;
  const current = asIsoDate(currentAdded, "");
  if (current) return current;
  if (legacyKeyExisted) return PREEXISTING_SKILL_ADDED;
  return "";
}

export function templateTriggerFor(slug, rawTrigger) {
  const raw = String(rawTrigger || "").trim();
  if (raw) return raw;
  if (TRIGGER_TEMPLATE[slug]) return TRIGGER_TEMPLATE[slug];
  return String(slug || "").replace(/-/g, " ");
}

export function notionPlainText(prop) {
  if (prop == null) return "";
  if (typeof prop === "string") return prop;
  if (typeof prop === "number") return String(prop);
  if (Array.isArray(prop.title)) return prop.title.map(partText).join("");
  if (Array.isArray(prop.rich_text)) return prop.rich_text.map(partText).join("");
  if (prop.select && prop.select.name) return prop.select.name;
  if (prop.status && prop.status.name) return prop.status.name;
  if (Array.isArray(prop.multi_select)) return prop.multi_select.map(x => x.name || "").join(", ");
  if (prop.number != null) return String(prop.number);
  if (prop.date && prop.date.start) return String(prop.date.start);
  if (prop.formula) {
    if (prop.formula.string != null) return String(prop.formula.string);
    if (prop.formula.number != null) return String(prop.formula.number);
    if (prop.formula.date && prop.formula.date.start) return String(prop.formula.date.start);
  }
  return "";
}

function partText(part) {
  return (part && (part.plain_text || (part.text && part.text.content))) || "";
}

export function notionDate(prop) {
  if (!prop) return "";
  if (prop.date && prop.date.start) return asIsoDate(prop.date.start, "");
  if (prop.formula && prop.formula.date && prop.formula.date.start) {
    return asIsoDate(prop.formula.date.start, "");
  }
  return asIsoDate(notionPlainText(prop), "");
}

export function contentVersion(explicit, text) {
  const v = String(explicit || "").trim();
  if (v) return v;
  let h = 0x811c9dc5;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return "h" + (h >>> 0).toString(16).padStart(8, "0");
}

export function isDraftSkill(skillName, draftCheckbox) {
  if (draftCheckbox === true) return true;
  return /\bdraft\b/i.test(skillName || "");
}

// Status = Published stays in force when that property exists. A Draft
// checkbox excludes the row either way, including on databases that have
// no Status property (the template Knowledge Base).
export function isKbRowIncluded(props) {
  if (!props) return false;
  const draft = props.Draft;
  if (draft && draft.checkbox === true) return false;
  if (Object.prototype.hasOwnProperty.call(props, "Status")) {
    return statusName(props.Status) === "Published";
  }
  return true;
}

function statusName(prop) {
  if (!prop) return "";
  if (prop.select && prop.select.name) return prop.select.name;
  if (prop.status && prop.status.name) return prop.status.name;
  return "";
}

export function skillFromRegistryPage(props) {
  const properties = props || {};
  const skillName = notionPlainText(properties.Skill).trim();
  const rawTrigger = notionPlainText(properties.Trigger).trim();
  const instructions = notionPlainText(properties.Instructions).trim();
  const appliesTo = notionPlainText(properties["Applies to"]).trim().toLowerCase();
  const draftBox = properties.Draft && properties.Draft.checkbox === true;
  const explicitVersion = notionPlainText(properties.Version).trim();
  if (isDraftSkill(skillName, draftBox)) return { skip: true, reason: "draft" };
  if (isRetiredRegistryRow(skillName, explicitVersion)) return { skip: true, reason: "retired" };
  // An explicit Slug property wins. Otherwise use the command words only.
  const slug = sanitizeSlug(notionPlainText(properties.Slug)) || triggerToSlug(rawTrigger);
  if (!slug || !instructions || instructions.length < 20) return { skip: true, reason: "incomplete" };
  if (appliesTo && !appliesTo.includes("user") && !appliesTo.includes("all")) {
    return { skip: true, reason: "audience" };
  }
  const text = instructions.replace(/\bMike's\b/g, "the user's").replace(/\bMike\b/g, "the user");
  return {
    skip: false,
    name: skillName,
    slug: slug,
    legacySlug: legacyTriggerToSlug(rawTrigger),
    match: templateTriggerFor(slug, rawTrigger),
    version: contentVersion(explicitVersion, text),
    explicitVersion: explicitVersion,
    added: notionDate(properties.Added),
    updated: notionDate(properties.Updated) || notionPlainText(properties.Updated).trim(),
    text: text,
  };
}

export function kbFromContentPage(page) {
  const props = (page && page.properties) || {};
  if (!isKbRowIncluded(props)) return { skip: true, reason: "draft_or_unpublished" };
  const title = notionPlainText(props.Title).trim();
  const body = notionPlainText(props.Body).trim();
  if (!title || !body) return { skip: true, reason: "incomplete" };
  const explicitVersion = notionPlainText(props.Version).trim();
  // Full dash-stripped Notion page id. Published articles share the first
  // 8 hex chars, so a truncated key overwrites another article.
  return {
    skip: false,
    id: String(page.id || "").replace(/-/g, ""),
    title: title,
    type: statusName(props.Type) || notionPlainText(props.Type).trim(),
    body: body,
    keywords: notionPlainText(props.Keywords).trim().toLowerCase(),
    version: contentVersion(explicitVersion, body),
  };
}

function wasDelivered(prev) {
  return typeof prev === "string" && prev.length > 0 && prev !== "deprecated" && !prev.startsWith("gated:");
}

function compareItems(a, b) {
  if (a.type !== b.type) return a.type === "skill" ? -1 : 1;
  return String(a.match).localeCompare(String(b.match));
}

// catalog rows: { storageKey, type, match, version, added, text, deprecated }
// lastVersions: { "skill:<slug>": "<version>" | "gated:<version>" | "deprecated" }
export function diffForLicense(catalog, lastVersions, license) {
  const versions = lastVersions || {};
  const lic = license || {};
  const items = [];
  const seen = new Set();

  for (const row of catalog || []) {
    if (!row || !row.storageKey) continue;
    seen.add(row.storageKey);
    const prev = versions[row.storageKey];
    const delivered = wasDelivered(prev);

    if (row.deprecated) {
      if (delivered) {
        items.push(itemFrom(row, "deprecate", prev, null, false, null));
      }
      continue;
    }

    if (!delivered) {
      const gated = isMembershipGated({
        type: row.type,
        action: "add",
        added: row.added,
        plan: lic.plan,
        previouslyDelivered: false,
        purchased: lic.purchased,
        created: lic.created,
      });
      if (gated && prev === "gated:" + row.version) continue;
      items.push(itemFrom(row, "add", null, row.version, gated, gated ? null : row.text));
      continue;
    }

    if (prev !== row.version) {
      items.push(itemFrom(row, "update", prev, row.version, false, row.text));
    }
  }

  for (const key of Object.keys(versions)) {
    if (seen.has(key)) continue;
    const prev = versions[key];
    if (!wasDelivered(prev)) continue;
    const type = key.startsWith("kb:") ? "kb" : "skill";
    const idPart = key.slice(key.indexOf(":") + 1);
    const match = type === "skill" ? templateTriggerFor(idPart, "") : idPart;
    items.push({
      storageKey: key,
      type: type,
      match: match,
      action: "deprecate",
      old_version: prev,
      new_version: null,
      text: null,
      membership_required: false,
    });
  }

  items.sort(compareItems);
  return items;
}

function itemFrom(row, action, oldVersion, newVersion, gated, text) {
  return {
    storageKey: row.storageKey,
    type: row.type,
    match: row.match,
    action: action,
    old_version: oldVersion,
    new_version: newVersion,
    text: text,
    membership_required: gated,
  };
}

export function nextVersionMap(previous, items) {
  const map = Object.assign({}, previous || {});
  for (const item of items || []) {
    if (!item.storageKey) continue;
    if (item.action === "deprecate") map[item.storageKey] = "deprecated";
    else if (item.membership_required) map[item.storageKey] = "gated:" + item.new_version;
    else map[item.storageKey] = item.new_version;
  }
  return map;
}

export function licenseLast5(key) {
  return String(key || "").slice(-5);
}

// X.Y or X.Y.Z, optional leading v. Content hashes and other labels are not
// Fleetly versions and do not take part in the bump.
export function parseFleetlyVersion(value) {
  const m = String(value == null ? "" : value).trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

function cmpFleetlyVersion(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// The version apply-update stamps on every row it replaces. It has to be
// higher than any version already on a skill, including the version this
// sender stamped last time, or the bot treats the row as not older and
// will not apply.
export function nextFleetlyVersion(versions) {
  let best = null;
  for (const value of versions || []) {
    const parsed = parseFleetlyVersion(value);
    if (!parsed) continue;
    if (!best || cmpFleetlyVersion(parsed, best) > 0) best = parsed;
  }
  if (!best) return "1.0.0";
  return best[0] + "." + best[1] + "." + (best[2] + 1);
}

export function subjectLine(updateId, version) {
  return "[Fleetly Update v" + version + "] " + updateId;
}

const APPLY_UPDATE_TRIGGER = "apply update";

export function isApplyUpdateItem(item) {
  const trigger = item && (item.item || item.trigger || item.match) || "";
  const normalized = String(trigger).trim().toLowerCase().replace(/:$/, "").replace(/\s+/g, " ");
  if (normalized === APPLY_UPDATE_TRIGGER) return true;
  const key = String((item && item.storageKey) || "");
  return key === "skill:apply-update";
}

function emailAction(action) {
  if (action === "update" || action === "replace") return "replace";
  if (action === "deprecate" || action === "retire" || action === "remove") return "remove";
  return action;
}

export function formatUpdateId(date, seq) {
  const ymd = String(date || "").replace(/-/g, "");
  return "FU-" + ymd + "-" + String(seq).padStart(2, "0");
}

function publicChange(item) {
  const gated = !!item.membership_required;
  const action = emailAction(item.action);
  const removing = action === "remove";
  // Gated skills stay in the list so the buyer sees them, but the
  // content that would install the skill is not included.
  const content = gated || removing
    ? ""
    : (item.text == null ? (item.content == null ? "" : item.content) : item.text);
  const change = {
    action: action,
    item: String(item.item || item.trigger || item.match || ""),
    content: content,
    version: String(item.version || item.new_version || item.old_version || ""),
    membership_required: gated,
  };
  if (item.type) change.type = item.type;
  if (gated) change.note = MEMBERSHIP_REQUIRED_NOTE;
  return change;
}

export class LicenseKeyLeakError extends Error {
  constructor() {
    super("refusing to render an update email that contains a full license key");
    this.name = "LicenseKeyLeakError";
    this.code = "license_key_leak";
  }
}

export class UpdateTooLargeError extends Error {
  constructor(trigger, length) {
    super("a single update change exceeds " + UPDATE_EMAIL_MAX_CHARS
      + " characters (" + length + "): " + trigger);
    this.name = "UpdateTooLargeError";
    this.code = "change_too_large";
    this.trigger = trigger;
    this.length = length;
  }
}

function fleetlyVersionFor(opts, items) {
  if (opts.fleetlyUpdate) return String(opts.fleetlyUpdate);
  const versions = [];
  for (const item of items) {
    versions.push(item.version, item.new_version, item.old_version);
  }
  return nextFleetlyVersion(versions);
}

function noteLine(updateId, count, part, partsTotal) {
  return "Fleetly skill update " + updateId + ": " + count
    + " skills updated. Part " + part + " of " + partsTotal + ".";
}

// Sorted keys, no whitespace. The batch hash does not depend on the order
// a change object happened to be built in.
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  let out = "";
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function changesForItems(items) {
  return (items || []).map(publicChange);
}

// SHA-256 over the canonical JSON of every change in the batch, in order.
export async function hashUpdateBatch(changes) {
  return sha256Hex(canonicalJson(changes || []));
}

// Stable per license, recipient, and change list, so a retry finds the same
// batch and a second license that shares the inbox gets its own.
export async function batchIdFor(recipient, batchHash, licenseKeyHash) {
  const body = {
    batch_hash: batchHash,
    recipient: String(recipient || ""),
  };
  if (licenseKeyHash) body.license_key_hash = String(licenseKeyHash);
  const hex = await sha256Hex(canonicalJson(body));
  return hex.slice(0, 32);
}

export async function renderUpdateEmail(opts) {
  const items = opts.items || [];
  const changes = changesForItems(items);
  const count = changes.length;
  const version = fleetlyVersionFor(opts, items);
  const last5 = licenseLast5(opts.licenseKey);
  const part = opts.part || 1;
  const partsTotal = opts.partsTotal || 1;
  const batchHash = opts.batchHash || await hashUpdateBatch(opts.batchChanges || changes);
  const batchId = opts.batchId || await batchIdFor(opts.recipient || last5, batchHash);
  const payload = {
    fleetly_update: version,
    update_id: opts.updateId,
    count: count,
    license_last5: last5,
  };
  const receipts = opts.receiptsTo == null ? UPDATES_RECEIPTS_TO : opts.receiptsTo;
  if (receipts) payload.receipts_to = receipts;
  payload.changes = changes;
  payload.part = part;
  payload.parts_total = partsTotal;
  payload.batch_id = batchId;
  payload.batch_hash = batchHash;
  const text = noteLine(opts.updateId, count, part, partsTotal) + "\n\n" + JSON.stringify(payload);
  const key = String(opts.licenseKey || "");
  if (key.length > 5 && text.includes(key)) throw new LicenseKeyLeakError();
  return {
    subject: subjectLine(opts.updateId, version),
    text: text,
    license_ending: licenseEnding(opts.licenseKey),
    license_last5: last5,
    fleetly_update: version,
    part: part,
    parts_total: partsTotal,
    batch_id: batchId,
    batch_hash: batchHash,
    changes: changes,
  };
}

// One note line, a blank line, then one JSON object. Instruction text is
// inside the JSON string, so a blank line in a skill does not split the body.
export function parseUpdateBody(text) {
  const raw = String(text || "").replace(/\r\n/g, "\n").trim();
  const sep = raw.indexOf("\n\n");
  if (sep < 0) return null;
  const note = raw.slice(0, sep);
  if (note.includes("\n")) return null;
  return JSON.parse(raw.slice(sep + 2).trim());
}

// Same-width stand-in so packing measures the body the real id will produce.
// Part numbers use two digits, which is at least as wide as Part 1 of 3.
const PROBE_UPDATE_ID = "FU-00000000-00";
const PROBE_BATCH_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PROBE_BATCH_HASH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async function renderedLength(group, opts, updateId) {
  const mail = await renderUpdateEmail({
    updateId: updateId || PROBE_UPDATE_ID,
    licenseKey: opts.licenseKey,
    fleetlyUpdate: opts.fleetlyUpdate,
    receiptsTo: opts.receiptsTo,
    recipient: opts.recipient,
    items: group,
    part: 99,
    partsTotal: 99,
    batchId: PROBE_BATCH_ID,
    batchHash: PROBE_BATCH_HASH,
  });
  return mail.text.length;
}

// Pack changes into bodies of at most UPDATE_EMAIL_MAX_CHARS. The apply
// update skill is held for the last email so the bot parses every part
// with the skill it already has.
export async function splitUpdateItems(items, opts) {
  const list = items || [];
  const options = opts || {};
  const rest = [];
  const pinned = [];
  for (const item of list) {
    if (isApplyUpdateItem(item)) pinned.push(item);
    else rest.push(item);
  }
  const version = options.fleetlyUpdate || fleetlyVersionFor(options, list);
  const measureOpts = {
    licenseKey: options.licenseKey,
    fleetlyUpdate: version,
    receiptsTo: options.receiptsTo,
  };

  async function assertGroupFits(group, label) {
    if (!group.length) return;
    const length = await renderedLength(group, measureOpts);
    if (length > UPDATE_EMAIL_MAX_CHARS) {
      throw new UpdateTooLargeError(label, length);
    }
  }

  for (const item of rest) await assertGroupFits([item], String(item.match || item.trigger || ""));
  for (const item of pinned) await assertGroupFits([item], String(item.match || item.trigger || "apply update"));
  await assertGroupFits(pinned, "apply update");

  const groups = [];
  let current = [];
  for (const item of rest) {
    if (!current.length) {
      current = [item];
      continue;
    }
    const length = await renderedLength(current.concat([item]), measureOpts);
    if (length > UPDATE_EMAIL_MAX_CHARS) {
      groups.push(current);
      current = [item];
    } else {
      current.push(item);
    }
  }

  if (pinned.length) {
    const trial = current.concat(pinned);
    const length = current.length ? await renderedLength(trial, measureOpts) : 0;
    if (!current.length || length <= UPDATE_EMAIL_MAX_CHARS) {
      current = trial;
    } else {
      groups.push(current);
      current = pinned.slice();
    }
  }
  if (current.length) groups.push(current);
  return groups;
}

export function makeUnsubToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}
