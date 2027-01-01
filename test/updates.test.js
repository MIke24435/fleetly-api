import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { before, describe, it } from "node:test";
import worker from "../worker.js";
import {
  coordinatorUsedByActiveLicense,
  ensureUpdateSendSchema,
  forgetUpdateLicense,
  purgeUpdateSendsForLicense,
  rememberUpdateLicense,
} from "../update-sends.js";
import {
  MEMBERSHIP_REQUIRED_NOTE,
  REGISTRY_DB_MISMATCH,
  REGISTRY_QUERY_DB,
  UPDATE_EMAIL_MAX_CHARS,
  UPDATES_FROM,
  UPDATES_RECEIPTS_TO,
  UpdateTooLargeError,
  UpdatesFromError,
  batchIdFor,
  changesForItems,
  contentVersion,
  diffForLicense,
  entitlementCutoff,
  isKbRowIncluded,
  isMembershipGated,
  kbFromContentPage,
  hashUpdateBatch,
  sha256Hex,
  licenseEnding,
  licenseLast5,
  nextFleetlyVersion,
  nextVersionMap,
  parseUpdateBody,
  pinnedUpdatesFrom,
  renderUpdateEmail,
  splitUpdateItems,
  isRetiredRegistryRow,
  legacyTriggerToSlug,
  PREEXISTING_SKILL_ADDED,
  preservedAddedDate,
  skillFromRegistryPage,
  templateTriggerFor,
  triggerToSlug,
} from "../updates.js";
import { attachNamedAdmin } from "../v1/harness.js";

const KEY = "FL-HELLO-WXYZ";
const OTHER = "FL-OTHER-ABCD";

function memoryKv() {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      if (!store.has(key)) return null;
      const value = store.get(key);
      if (type === "json") return JSON.parse(value);
      return value;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix } = {}) {
      const keys = [...store.keys()]
        .filter(name => name.startsWith(prefix || ""))
        .sort()
        .map(name => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function memoryD1() {
  const db = new DatabaseSync(":memory:");
  const api = {
    prepare(sql) {
      const run = (params) => db.prepare(sql).run(...params);
      const all = (params) => db.prepare(sql).all(...params);
      const first = (params) => db.prepare(sql).get(...params) ?? null;
      return {
        bind(...params) {
          return {
            async run() {
              const info = run(params);
              return { success: true, meta: { changes: info && info.changes || 0 } };
            },
            async all() { return { results: all(params) }; },
            async first() { return first(params); },
          };
        },
        async run() {
          const info = run([]);
          return { success: true, meta: { changes: info && info.changes || 0 } };
        },
        async all() { return { results: all([]) }; },
        async first() { return first([]); },
      };
    },
  };
  return api;
}

function testEnv(kv, extra = {}) {
  return Object.assign({
    LICENSES: kv,
    ADMIN_SECRET: "s3cret",
    RESEND_API_KEY: "re_test",
    NOTION_TOKEN: "ntn_test",
    FLEETLY_ENV: "production",
    AUDIT_CHAIN_KEY: "harness-audit-chain-key",
    AUDIT_DIGEST_TO: "audit-digest@example.test",
    DB: memoryD1(),
  }, extra);
}

function title(text) {
  return { title: [{ plain_text: text }] };
}
function rich(text) {
  return { rich_text: [{ plain_text: text }] };
}

const NAMED_ADMIN_KEY = "named-operator-key";

function namedAdmin(extra) {
  return Object.assign({ "x-admin-key": NAMED_ADMIN_KEY }, extra || {});
}

async function post(env, path, body, headers) {
  const hdrs = Object.assign({ "Content-Type": "application/json" }, headers || {});
  if (hdrs["x-admin-key"]) {
    await attachNamedAdmin(env, hdrs["x-admin-key"]);
    if (path === "/api/admin/send-updates" && env.LICENSES && !(await env.LICENSES.get("updates-release-version"))) {
      await env.LICENSES.put("updates-release-version", "1.3.0");
    }
  }
  return worker.fetch(new Request("https://api.fleetlybots.com" + path, {
    method: "POST",
    headers: hdrs,
    body: JSON.stringify(body == null ? {} : body),
  }), env);
}

function license(overrides) {
  return Object.assign({
    email: "buyer@example.com",
    status: "active",
    plan: "template",
    purchased: "2026-10-08",
    created: "2026-10-08",
  }, overrides || {});
}

function skillRow(overrides) {
  return Object.assign({
    storageKey: "skill:my-tasks",
    type: "skill",
    match: "my tasks:",
    version: "1.2",
    added: "2026-10-08",
    text: "When the user says my tasks: list the open work.",
    deprecated: false,
  }, overrides || {});
}

describe("membership gating", () => {
  it("treats a missing Added date as new", () => {
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "", plan: "template", purchased: "2026-10-08",
    }), true);
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "not-a-date", plan: "template", purchased: "2026-10-08",
    }), true);
  });

  it("gates a skill added after purchase plus 182 days", () => {
    assert.equal(entitlementCutoff("2026-10-08"), "2027-04-08");
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "2027-04-08", plan: "template", purchased: "2026-10-08",
    }), false);
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "2027-04-09", plan: "template", purchased: "2026-10-08",
    }), true);
  });

  it("does not gate an active membership", () => {
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "", plan: "membership", purchased: "2026-10-08",
    }), false);
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "2030-01-01", plan: "membership", purchased: "2026-10-08",
    }), false);
  });

  it("does not gate an update to a skill the buyer already has", () => {
    assert.equal(isMembershipGated({
      type: "skill", action: "update", added: "2030-01-01", plan: "template",
      previouslyDelivered: true, purchased: "2026-10-08",
    }), false);
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "2030-01-01", plan: "template",
      previouslyDelivered: true, purchased: "2026-10-08",
    }), false);
  });

  it("does not gate knowledge-base rows or deprecations", () => {
    assert.equal(isMembershipGated({
      type: "kb", action: "add", added: "", plan: "template", purchased: "2026-10-08",
    }), false);
    assert.equal(isMembershipGated({
      type: "skill", action: "deprecate", added: "", plan: "template", purchased: "2026-10-08",
    }), false);
  });

  it("reads a timestamp purchase date as a calendar day", () => {
    assert.equal(isMembershipGated({
      type: "skill", action: "add", added: "2027-04-08", plan: "template",
      created: "2026-10-08T15:04:00.000Z",
    }), false);
  });
});

describe("draft exclusion", () => {
  const instructions = "When the user says my tasks: list every open task in the queue.";

  it("skips a skill with the Draft checkbox or the word draft in the name", () => {
    const drafted = skillFromRegistryPage({
      Skill: title("My Tasks"),
      Trigger: rich("my tasks:"),
      Instructions: rich(instructions),
      Draft: { checkbox: true },
    });
    assert.equal(drafted.skip, true);
    assert.equal(drafted.reason, "draft");

    const named = skillFromRegistryPage({
      Skill: title("Draft helper"),
      Trigger: rich("draft helper:"),
      Instructions: rich(instructions),
      Draft: { checkbox: false },
    });
    assert.equal(named.reason, "draft");
  });

  it("keeps a published skill and remembers the template trigger and Added date", () => {
    const row = skillFromRegistryPage({
      Skill: title("My Tasks"),
      Trigger: rich("my tasks:"),
      Instructions: rich("When Mike says my tasks: list every open task today."),
      Added: { date: { start: "2026-10-08" } },
      Version: rich("1.4"),
    });
    assert.equal(row.skip, false);
    assert.equal(row.slug, "my-tasks");
    assert.equal(row.match, "my tasks:");
    assert.equal(row.added, "2026-10-08");
    assert.equal(row.version, "1.4");
    assert.equal(row.text.includes("Mike"), false);
    assert.match(row.text, /the user/);
  });

  it("records a blank Added date instead of inventing one", () => {
    const row = skillFromRegistryPage({
      Skill: title("Clean"),
      Trigger: rich("clean:"),
      Instructions: rich("When the user says clean: remove every sample row."),
    });
    assert.equal(row.skip, false);
    assert.equal(row.added, "");
  });

  it("excludes Draft-checked KB rows and still honors Status", () => {
    assert.equal(isKbRowIncluded({
      Status: { select: { name: "Published" } },
      Draft: { checkbox: false },
    }), true);
    assert.equal(isKbRowIncluded({
      Status: { select: { name: "Published" } },
      Draft: { checkbox: true },
    }), false);
    assert.equal(isKbRowIncluded({
      Status: { select: { name: "Draft" } },
      Draft: { checkbox: false },
    }), false);
    assert.equal(isKbRowIncluded({
      Status: { status: { name: "Published" } },
    }), true);
    assert.equal(isKbRowIncluded({
      Draft: { checkbox: false },
    }), true);
    assert.equal(isKbRowIncluded({
      Draft: { checkbox: true },
    }), false);

    const published = kbFromContentPage({
      id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      properties: {
        Title: title("Reset a license"),
        Body: rich("Ask the buyer for the last four characters only."),
        Status: { select: { name: "Published" } },
        Draft: { checkbox: false },
        Version: rich("3"),
      },
    });
    assert.equal(published.skip, false);
    assert.equal(published.id, "aaaaaaaabbbbccccddddeeeeeeeeeeee");
    assert.equal(published.title, "Reset a license");
    assert.equal(published.version, "3");

    const drafted = kbFromContentPage({
      id: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee",
      properties: {
        Title: title("Secret draft"),
        Body: rich("This draft must never be mailed or searched."),
        Status: { select: { name: "Published" } },
        Draft: { checkbox: true },
      },
    });
    assert.equal(drafted.reason, "draft_or_unpublished");
  });
});

describe("trigger form", () => {
  it("maps API slugs to the template phrase and prefers the registry trigger", () => {
    assert.equal(triggerToSlug("my tasks:"), "my-tasks");
    assert.equal(triggerToSlug("complete my setup"), "complete-my-setup");
    assert.equal(templateTriggerFor("my-tasks", ""), "my tasks:");
    assert.equal(templateTriggerFor("my-tasks", "my tasks:"), "my tasks:");
    assert.equal(templateTriggerFor("complete-my-setup", "complete my setup"), "complete my setup");
    assert.equal(templateTriggerFor("results-for-me", ""), "results for me");
  });

  // Triggers checked against the seeded skill text and the live malformed keys.
  // Old key is what the previous slug function wrote; new key is the command word.
  const moved = [
    ["archive: <numbers>", "archive:-<numbers>", "archive"],
    ["archive: <number>", "archive:-<number>", "archive"],
    ["unarchive: <number>", "unarchive:-<number>", "unarchive"],
    ["Agent <name>: <prompt>", "agent-<name>:-<prompt>", "agent"],
    ["my usage: 40%, resets Oct 9", "my-usage:-40%,-resets-oct-9", "my-usage"],
    ["note strength: <observation>", "note-strength:-<observation>", "note-strength"],
    ["session logging: <note>", "session-logging:-<note>", "session-logging"],
    ["automatic (logit:)", "automatic-(logit:)", "automatic"],
    ["automatic (log it:)", "automatic-(log-it:)", "automatic"],
  ];

  it("slugs only the command words and keeps a Slug property", () => {
    for (const [trigger, oldKey, slug] of moved) {
      assert.equal(legacyTriggerToSlug(trigger), oldKey, trigger);
      assert.equal(triggerToSlug(trigger), slug, trigger);
    }
    assert.equal(triggerToSlug("quota board:"), "quota-board");
    assert.equal(triggerToSlug("update fleet: <change>"), "update-fleet");
    assert.equal(triggerToSlug("results for me"), "results-for-me");
    assert.equal(triggerToSlug("help: <trigger> | details"), "help");

    const instructions = "When the user says note strength: record the observation on the roster.";
    const fromTrigger = skillFromRegistryPage({
      Skill: title("Note strength"),
      Trigger: rich("note strength: <observation>"),
      Instructions: rich(instructions),
    });
    assert.equal(fromTrigger.slug, "note-strength");
    assert.equal(fromTrigger.legacySlug, "note-strength:-<observation>");

    const fromSlug = skillFromRegistryPage({
      Skill: title("Note strength"),
      Slug: rich("Note Strength"),
      Trigger: rich("note: <observation>"),
      Instructions: rich(instructions),
    });
    assert.equal(fromSlug.slug, "note-strength");
    assert.equal(fromSlug.legacySlug, "note:-<observation>");
  });

  it("skips retired versions and retired names before they share a slug", () => {
    assert.equal(isRetiredRegistryRow("Route", "retired"), true);
    assert.equal(isRetiredRegistryRow("Route", "Retired"), true);
    assert.equal(isRetiredRegistryRow("grok-bot-queue (retired)", "1.2"), true);
    assert.equal(isRetiredRegistryRow("route (Retired)", "2"), true);
    assert.equal(isRetiredRegistryRow("Route", "1.2"), false);

    const instructions = "When the user says route: send the task to the right agent.";
    const byVersion = skillFromRegistryPage({
      Skill: title("Route"),
      Trigger: rich("retired"),
      Instructions: rich(instructions),
      Version: { select: { name: "Retired" } },
    });
    assert.equal(byVersion.reason, "retired");
    const byName = skillFromRegistryPage({
      Skill: title("grok-bot-queue (retired)"),
      Trigger: rich("grok bot queue:"),
      Instructions: rich(instructions),
      Version: rich("1.0"),
    });
    assert.equal(byName.reason, "retired");
  });

  it("keeps a moved skill's Added date, or treats a dateless prior key as not new", () => {
    assert.equal(preservedAddedDate("2026-11-02", "2026-10-08", "", true), "2026-11-02");
    assert.equal(preservedAddedDate("", "2026-10-01", "", true), "2026-10-01");
    assert.equal(preservedAddedDate("", "", "2026-10-08", false), "2026-10-08");
    assert.equal(preservedAddedDate("", "", "", true), PREEXISTING_SKILL_ADDED);
    assert.equal(preservedAddedDate("", "", "", false), "");
  });
});

describe("last-sent diffing", () => {
  const buyer = license();

  it("treats a first run as adds", () => {
    const items = diffForLicense([
      skillRow(),
      skillRow({
        storageKey: "skill:clean",
        match: "clean:",
        version: "1.0",
        added: "2030-01-01",
        text: "GATED_SECRET_INSTRUCTIONS for clean.",
      }),
    ], {}, buyer);
    assert.equal(items.length, 2);
    const open = items.find(item => item.match === "my tasks:");
    const gated = items.find(item => item.match === "clean:");
    assert.equal(open.action, "add");
    assert.equal(open.membership_required, false);
    assert.match(open.text, /open work/);
    assert.equal(gated.action, "add");
    assert.equal(gated.membership_required, true);
    assert.equal(gated.text, null);
  });

  it("sends only version changes after the map that was sent", () => {
    const catalog = [skillRow({ version: "1.3", text: "Updated my tasks instructions." })];
    const same = diffForLicense(catalog, { "skill:my-tasks": "1.3" }, buyer);
    assert.deepEqual(same, []);
    const changed = diffForLicense(catalog, { "skill:my-tasks": "1.2" }, buyer);
    assert.equal(changed.length, 1);
    assert.equal(changed[0].action, "update");
    assert.equal(changed[0].old_version, "1.2");
    assert.equal(changed[0].new_version, "1.3");
    assert.equal(changed[0].membership_required, false);
    assert.equal(changed[0].text, "Updated my tasks instructions.");
  });

  it("does not gate an update the buyer already received, even after the window", () => {
    const items = diffForLicense([
      skillRow({ added: "2030-06-01", version: "2.0", text: "Full update text." }),
    ], { "skill:my-tasks": "1.9" }, buyer);
    assert.equal(items.length, 1);
    assert.equal(items[0].action, "update");
    assert.equal(items[0].membership_required, false);
    assert.equal(items[0].text, "Full update text.");
  });

  it("deprecates a row the buyer had and does not repeat a gated notice", () => {
    const retired = diffForLicense([
      skillRow({ deprecated: true, version: "1.2" }),
    ], { "skill:my-tasks": "1.2" }, buyer);
    assert.equal(retired.length, 1);
    assert.equal(retired[0].action, "deprecate");
    assert.equal(retired[0].text, null);
    assert.equal(retired[0].match, "my tasks:");

    const quiet = diffForLicense([
      skillRow({
        storageKey: "skill:clean",
        match: "clean:",
        version: "1.0",
        added: "2030-01-01",
        text: "GATED_SECRET_INSTRUCTIONS",
      }),
    ], { "skill:clean": "gated:1.0" }, buyer);
    assert.deepEqual(quiet, []);

    const unlocked = diffForLicense([
      skillRow({
        storageKey: "skill:clean",
        match: "clean:",
        version: "1.0",
        added: "2030-01-01",
        text: "Now included.",
      }),
    ], { "skill:clean": "gated:1.0" }, license({ plan: "membership" }));
    assert.equal(unlocked[0].action, "add");
    assert.equal(unlocked[0].text, "Now included.");
  });

  it("stores the map that was sent, including gated markers", () => {
    const items = diffForLicense([
      skillRow({ version: "1.3" }),
      skillRow({
        storageKey: "skill:clean", match: "clean:", version: "1.0",
        added: "2030-01-01", text: "hidden",
      }),
    ], { "skill:my-tasks": "1.2" }, buyer);
    const map = nextVersionMap({ "skill:my-tasks": "1.2" }, items);
    assert.equal(map["skill:my-tasks"], "1.3");
    assert.equal(map["skill:clean"], "gated:1.0");
    assert.deepEqual(diffForLicense([
      skillRow({ version: "1.3" }),
      skillRow({
        storageKey: "skill:clean", match: "clean:", version: "1.0",
        added: "2030-01-01", text: "hidden",
      }),
    ], map, buyer), []);
  });

  it("uses the template trigger when a sent skill disappears from the catalog", () => {
    const items = diffForLicense([], { "skill:my-tasks": "1.2" }, buyer);
    assert.equal(items[0].action, "deprecate");
    assert.equal(items[0].match, "my tasks:");
  });
});

function assertApplyUpdateMail(mail, updateId) {
  assert.equal(UPDATES_FROM, "updates@fleetlybots.com");
  assert.match(mail.subject, /^\[Fleetly Update v\d+\.\d+\.\d+\] FU-\d{8}-\d{2}$/);
  assert.equal(mail.subject, "[Fleetly Update v" + mail.fleetly_update + "] " + updateId);
  const parts = mail.text.split("\n\n");
  assert.equal(parts.length, 2);
  assert.equal(parts[0].includes("\n"), false);
  const parsed = parseUpdateBody(mail.text);
  assert.deepEqual(parsed, JSON.parse(parts[1]));
  assert.equal(parsed.fleetly_update, mail.fleetly_update);
  assert.match(parsed.fleetly_update, /^\d+\.\d+\.\d+$/);
  assert.equal(parsed.update_id, updateId);
  assert.equal(parsed.count, parsed.changes.length);
  assert.equal(parts[0], "Fleetly skill update " + updateId + ": " + parsed.count
    + " skills updated. Part " + parsed.part + " of " + parsed.parts_total + ".");
  assert.equal(typeof parsed.part, "number");
  assert.equal(typeof parsed.parts_total, "number");
  assert.equal(typeof parsed.batch_id, "string");
  assert.equal(parsed.batch_id.length, 32);
  assert.equal(typeof parsed.batch_hash, "string");
  assert.equal(parsed.batch_hash.length, 64);
  assert.equal(typeof parsed.count, "number");
  assert.equal(typeof parsed.fleetly_update, "string");
  assert.equal(typeof parsed.update_id, "string");
  assert.equal(typeof parsed.license_last5, "string");
  assert.equal(Object.prototype.hasOwnProperty.call(mail, "html"), false);
  return parsed;
}

describe("email rendering", () => {
  let rendered;
  before(async () => {
    rendered = await renderUpdateEmail({
    updateId: "FU-20261015-01",
    date: "2026-10-15",
    licenseKey: KEY,
    plan: "template",
    unsubscribeUrl: "https://api.fleetlybots.com/api/updates/unsubscribe?token=abc123",
    items: [
      {
        storageKey: "skill:my-tasks",
        type: "skill",
        match: "my tasks:",
        action: "update",
        old_version: "1.2",
        new_version: "1.3",
        text: "When the user says my tasks: list the open work. <b>phone</b>",
        membership_required: false,
      },
      {
        storageKey: "skill:clean",
        type: "skill",
        match: "clean:",
        action: "add",
        old_version: null,
        new_version: "1.0",
        text: null,
        membership_required: true,
      },
      {
        storageKey: "kb:aaaabbbb",
        type: "kb",
        match: "Reset a license",
        action: "add",
        old_version: null,
        new_version: "3",
        text: "Ask for the last four characters only.",
        membership_required: false,
      },
    ],
    });
  });

  it("uses the apply-update subject, note line, and JSON body", () => {
    assert.equal(nextFleetlyVersion(["1.3", "1.0", "3"]), "1.3.1");
    assert.equal(rendered.subject, "[Fleetly Update v1.3.1] FU-20261015-01");
    assert.equal(rendered.fleetly_update, "1.3.1");
    const parsed = assertApplyUpdateMail(rendered, "FU-20261015-01");
    assert.equal(parsed.count, 3);
    assert.equal(parsed.license_last5, licenseLast5(KEY));
    assert.equal(parsed.license_last5, "-WXYZ");
    assert.equal(parsed.receipts_to, UPDATES_RECEIPTS_TO);
    assert.equal(rendered.text.includes("=== BEGIN FLEETLY UPDATE"), false);
    assert.equal(rendered.text.includes("Key ending:"), false);
    assert.equal(rendered.text.includes("unsubscribe"), false);
  });

  it("never includes the full license key", () => {
    assert.equal(licenseEnding(KEY), "WXYZ");
    assert.equal(licenseLast5(KEY), "-WXYZ");
    const blob = rendered.subject + "\n" + rendered.text;
    assert.equal(blob.includes(KEY), false);
    assert.equal(blob.includes("FL-HELLO"), false);
    assert.equal(blob.includes("HELLO-WXYZ"), false);
    assert.ok(blob.includes("-WXYZ"));
  });

  it("puts the template trigger and the full new text in the JSON changes", () => {
    const parsed = parseUpdateBody(rendered.text);
    assert.equal(parsed.license_last5, "-WXYZ");
    const skill = parsed.changes.find(item => item.item === "my tasks:");
    assert.equal(skill.action, "replace");
    assert.equal(skill.version, "1.3");
    assert.equal(skill.membership_required, false);
    assert.match(skill.content, /list the open work/);
    assert.match(skill.content, /<b>phone<\/b>/);
    assert.equal(JSON.stringify(parsed).includes("my-tasks"), false);
    const gated = parsed.changes.find(item => item.item === "clean:");
    assert.equal(gated.action, "add");
    assert.equal(gated.membership_required, true);
    assert.equal(gated.note, MEMBERSHIP_REQUIRED_NOTE);
    assert.equal(gated.content, "");
    assert.equal(rendered.text.includes("GATED_SECRET_INSTRUCTIONS"), false);
    const article = parsed.changes.find(item => item.type === "kb");
    assert.equal(article.item, "Reset a license");
    assert.equal(article.action, "add");
    assert.equal(article.content, "Ask for the last four characters only.");
  });

  it("retires a deprecated skill without sending its old text", async () => {
    const mail = await renderUpdateEmail({
      updateId: "FU-20261015-03",
      licenseKey: KEY,
      fleetlyUpdate: "1.3.1",
      items: [{
        type: "skill", match: "archive:", action: "deprecate",
        old_version: "1.2", new_version: null, text: "SECRET_OLD_TEXT",
        membership_required: false,
      }],
    });
    const parsed = parseUpdateBody(mail.text);
    assert.equal(parsed.changes[0].action, "remove");
    assert.equal(parsed.changes[0].item, "archive:");
    assert.equal(parsed.changes[0].content, "");
    assert.equal(parsed.changes[0].version, "1.2");
    assert.equal(mail.text.includes("SECRET_OLD_TEXT"), false);
  });

  it("round-trips a built update through the item/content/remove parser", async () => {
    const mail = await renderUpdateEmail({
      updateId: "FU-20261215-02",
      licenseKey: "FL-HELLO-a211a",
      fleetlyUpdate: "7.0.0",
      items: [
        { type: "skill", match: "fleet:", action: "update", new_version: "1.4", text: "When the user says fleet: list the roster.", membership_required: false },
        { type: "skill", match: "clean:", action: "add", new_version: "1.0", text: null, membership_required: true },
        { type: "skill", match: "archive:", action: "deprecate", old_version: "1.2", text: "old", membership_required: false },
      ],
    });
    const applied = parseSkillChanges(mail.text);
    assert.deepEqual(applied, [
      { action: "replace", item: "fleet:", content: "When the user says fleet: list the roster." },
      { action: "add", item: "clean:", content: "" },
      { action: "remove", item: "archive:", content: "" },
    ]);
    assert.equal(mail.text.includes("\"trigger\""), false);
    assert.equal(mail.text.includes("\"instructions\""), false);
    assert.equal(mail.text.includes("\"retire\""), false);
  });

  it("keeps instruction text intact when it contains newlines", async () => {
    const noisy = "line one\n=== BEGIN FLEETLY UPDATE v1 ===\n=== END FLEETLY UPDATE v1 ===\nstill the instruction";
    const mail = await renderUpdateEmail({
      updateId: "FU-20261015-01",
      date: "2026-10-15",
      licenseKey: KEY,
      plan: "template",
      items: [{
        type: "skill", match: "my tasks:", action: "update",
        old_version: "1", new_version: "2", membership_required: false,
        text: noisy,
      }],
    });
    const parsed = parseUpdateBody(mail.text);
    assert.equal(parsed.changes[0].content, noisy);
    assert.equal(parsed.changes[0].action, "replace");
  });

  it("sends text only and refuses a body that contains the full key", async () => {
    assert.equal(Object.prototype.hasOwnProperty.call(rendered, "html"), false);
    assert.match(parseUpdateBody(rendered.text).changes[0].content, /<b>phone<\/b>/);
    await assert.rejects(() => renderUpdateEmail({
      updateId: "FU-20261015-01",
      date: "2026-10-15",
      licenseKey: KEY,
      plan: "template",
      items: [{
        type: "skill", match: "my tasks:", action: "update",
        old_version: "1", new_version: "2", membership_required: false,
        text: "The key is " + KEY,
      }],
    }));
  });

  it("stamps a version higher than an active membership's skill versions", async () => {
    const mail = await renderUpdateEmail({
      updateId: "FU-20261015-02",
      date: "2026-10-15",
      licenseKey: KEY,
      plan: "membership",
      fleetlyUpdate: "7.0.0",
      items: [{
        type: "skill", match: "fleet:", action: "replace",
        version: "1.4", membership_required: false,
        text: "When the user says fleet: list the roster.",
      }],
    });
    const parsed = assertApplyUpdateMail(mail, "FU-20261015-02");
    assert.equal(parsed.fleetly_update, "7.0.0");
    assert.equal(parsed.changes[0].version, "1.4");
    assert.equal(parsed.changes[0].action, "replace");
    assert.equal(mail.text.includes(KEY), false);
  });
});

describe("update email splitting", () => {
  const fakeKey = "FL-HELLO-a211a";

  function longChange(n, instructions) {
    return {
      storageKey: "skill:skill-" + n,
      type: "skill",
      match: "skill " + n + ":",
      action: "update",
      old_version: "1.0",
      new_version: "1.4",
      text: instructions,
      membership_required: false,
    };
  }

  it("bumps above the highest Fleetly skill version and ignores content hashes", () => {
    assert.equal(nextFleetlyVersion(["1.4", "1.10", "h00a1b2c3", "retired"]), "1.10.1");
    assert.equal(nextFleetlyVersion(["6.2.5", "1.4.9"]), "6.2.6");
    assert.equal(nextFleetlyVersion(["v7.0.0"]), "7.0.1");
    assert.equal(nextFleetlyVersion([]), "1.0.0");
  });

  it("splits a 32-change update of about 90k characters and keeps apply update last", async () => {
    const filler = "When the user says skill: follow this instruction. ".repeat(56);
    assert.ok(filler.length > 2500);
    const items = [];
    items.push({
      storageKey: "skill:apply-update",
      type: "skill",
      match: "apply update",
      action: "update",
      old_version: "1.3",
      new_version: "1.4",
      text: "Apply the Fleetly update email that just arrived.",
      membership_required: false,
    });
    for (let n = 1; n <= 31; n++) items.push(longChange(n, filler + " item " + n));

    const whole = await renderUpdateEmail({
      updateId: "FU-20261215-01",
      licenseKey: fakeKey,
      fleetlyUpdate: "7.0.0",
      items: items,
    });
    assert.ok(whole.text.length > 85000 && whole.text.length < 100000, "got " + whole.text.length);
    assert.ok(whole.text.length > UPDATE_EMAIL_MAX_CHARS);

    const groups = await splitUpdateItems(items, {
      licenseKey: fakeKey,
      fleetlyUpdate: "7.0.0",
    });
    assert.ok(groups.length >= 3, "parts " + groups.length);
    assert.equal(groups.reduce((n, group) => n + group.length, 0), 32);
    const batchChanges = changesForItems(groups.flat());
    const batchHash = await hashUpdateBatch(batchChanges);
    const batchId = await batchIdFor("buyer@example.com", batchHash);
    const mails = [];
    for (let index = 0; index < groups.length; index++) {
      mails.push(await renderUpdateEmail({
        updateId: "FU-20261215-" + String(index + 1).padStart(2, "0"),
        licenseKey: fakeKey,
        recipient: "buyer@example.com",
        fleetlyUpdate: "7.0.0",
        items: groups[index],
        part: index + 1,
        partsTotal: groups.length,
        batchId: batchId,
        batchHash: batchHash,
        batchChanges: batchChanges,
      }));
    }
    const seen = [];
    const parsedParts = [];
    mails.forEach((mail, index) => {
      const updateId = "FU-20261215-" + String(index + 1).padStart(2, "0");
      const parsed = assertApplyUpdateMail(mail, updateId);
      parsedParts.push(parsed);
      assert.equal(mail.text.length <= UPDATE_EMAIL_MAX_CHARS, true, mail.text.length);
      assert.equal(parsed.fleetly_update, "7.0.0");
      assert.equal(parsed.license_last5, "a211a");
      assert.equal(parsed.part, index + 1);
      assert.equal(parsed.parts_total, groups.length);
      assert.equal(parsed.batch_id, batchId);
      assert.equal(parsed.batch_hash, batchHash);
      assert.equal(parsed.count, groups[index].length);
      assert.equal(parsed.changes.length, groups[index].length);
      assert.match(mail.text, new RegExp("Part " + (index + 1) + " of " + groups.length));
      const payload = { from: UPDATES_FROM, subject: mail.subject, text: mail.text };
      assert.equal(payload.from, "updates@fleetlybots.com");
      assert.equal(JSON.parse(mail.text.split("\n\n")[1]).update_id, updateId);
      for (const change of parsed.changes) seen.push(change.item);
      const applyAt = parsed.changes.findIndex(change => change.item === "apply update");
      if (index < mails.length - 1) assert.equal(applyAt, -1);
      else {
        assert.equal(applyAt, parsed.changes.length - 1);
        assert.equal(parsed.changes[applyAt].action, "replace");
        assert.equal(parsed.changes[applyAt].version, "1.4");
      }
    });
    const joined = parsedParts.flatMap(part => part.changes);
    assert.equal(await hashUpdateBatch(joined), batchHash);
    assert.equal(seen.filter(trigger => trigger === "apply update").length, 1);
    for (let n = 1; n <= 31; n++) assert.ok(seen.includes("skill " + n + ":"));
    assert.equal(mailHigher(mails[0].fleetly_update, "1.4"), true);
  });

  it("fails when one change cannot fit in a single email", async () => {
    const huge = "x".repeat(UPDATE_EMAIL_MAX_CHARS);
    await assert.rejects(() => splitUpdateItems([
      longChange(1, huge),
    ], { licenseKey: fakeKey, fleetlyUpdate: "7.0.0" }), UpdateTooLargeError);
    try {
      await splitUpdateItems([longChange(1, huge)], { licenseKey: fakeKey, fleetlyUpdate: "7.0.0" });
      assert.fail("expected a throw");
    } catch (e) {
      assert.equal(e.code, "change_too_large");
      assert.match(e.message, /40000/);
      assert.equal(e.trigger, "skill 1:");
    }
  });

  it("leaves a short update in one email with apply update still included", async () => {
    const items = [
      longChange(1, "When the user says skill 1: do the small thing."),
      {
        storageKey: "skill:apply-update",
        type: "skill",
        match: "apply update",
        action: "update",
        old_version: "1.3",
        new_version: "1.4",
        text: "Apply the newest Fleetly update.",
        membership_required: false,
      },
    ];
    const groups = await splitUpdateItems(items, { licenseKey: fakeKey, fleetlyUpdate: "7.0.1" });
    assert.equal(groups.length, 1);
    assert.equal(groups[0][1].match, "apply update");
  });

  it("pins the from address and rejects a display name", () => {
    assert.equal(pinnedUpdatesFrom(undefined), "updates@fleetlybots.com");
    assert.equal(pinnedUpdatesFrom(""), "updates@fleetlybots.com");
    assert.equal(pinnedUpdatesFrom("  updates@fleetlybots.com  "), "updates@fleetlybots.com");
    assert.throws(() => pinnedUpdatesFrom("Fleetly Updates <updates@fleetlybots.com>"), UpdatesFromError);
    assert.throws(() => pinnedUpdatesFrom("Updates <updates@fleetlybots.com>"), UpdatesFromError);
  });

  it("keeps the send-log migration additive", async () => {
    const file = readFileSync(new URL("../migrations/0001_update_send_parts.sql", import.meta.url), "utf8");
    const sql = file.replace(/--.*$/gm, "");
    assert.match(file, /CREATE TABLE IF NOT EXISTS update_send_parts/);
    assert.match(file, /CREATE INDEX IF NOT EXISTS update_send_parts_incomplete/);
    assert.match(sql, /'sending'/);
    assert.match(sql, /claimed_by/);
    assert.match(sql, /license_key_hash/);
    assert.match(sql, /first_attempt_at/);
    assert.match(sql, /'abandoned'/);
    assert.equal(/\bDROP\b/i.test(sql), false);
    assert.equal(/\bDELETE\b/i.test(sql), false);
    assert.equal(/\bALTER\b/i.test(sql), false);
    const contacts = readFileSync(new URL("../migrations/0002_update_license_contacts.sql", import.meta.url), "utf8");
    const contactSql = contacts.replace(/--.*$/gm, "");
    assert.match(contactSql, /CREATE TABLE IF NOT EXISTS update_licenses/);
    assert.match(contactSql, /CREATE TABLE IF NOT EXISTS update_purge_retries/);
    assert.equal(/\bDROP\b/i.test(contactSql), false);
    assert.equal(/\bDELETE\b/i.test(contactSql), false);
    assert.equal(/\bALTER\b/i.test(contactSql), false);
    const fresh = new DatabaseSync(":memory:");
    fresh.exec(contactSql);
    const created = fresh.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('update_licenses', 'update_purge_retries') ORDER BY name"
    ).all();
    assert.deepEqual(created.map(row => row.name), ["update_licenses", "update_purge_retries"]);
    const db = memoryD1();
    await ensureUpdateSendSchema(db);
    await ensureUpdateSendSchema(db);
    const tables = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'update_send_parts'"
    ).all();
    assert.equal(tables.results.length, 1);
  });
});

function parseSkillChanges(text) {
  const body = parseUpdateBody(text);
  if (!body || !Array.isArray(body.changes)) throw new Error("update JSON did not parse");
  if (body.count !== body.changes.length) throw new Error("count does not match changes");
  return body.changes.map(change => {
    if (typeof change.item !== "string" || !change.item) throw new Error("change is missing item");
    if (typeof change.content !== "string") throw new Error("change is missing content");
    if (change.action !== "replace" && change.action !== "add" && change.action !== "remove") {
      throw new Error("change action is not replace, add, or remove");
    }
    if (Object.prototype.hasOwnProperty.call(change, "trigger")) throw new Error("change still uses trigger");
    if (Object.prototype.hasOwnProperty.call(change, "instructions")) throw new Error("change still uses instructions");
    return { action: change.action, item: change.item, content: change.content };
  });
}

function mailHigher(version, than) {
  const parse = (value) => String(value).split(".").map(Number);
  const a = parse(version);
  const b = parse(than);
  while (b.length < 3) b.push(0);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

describe("endpoints", () => {
  it("registers a coordinator idempotently and rejects a bad license", async () => {
    const kv = memoryKv();
    await kv.put("license:" + KEY, JSON.stringify(license()));
    const env = testEnv(kv);
    const bad = await post(env, "/api/coordinator", { key: "FL-NOPE-XXXX", email: "c@example.com" });
    assert.equal(bad.status, 403);

    const first = await post(env, "/api/coordinator", { key: KEY, email: "coord@example.com" });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.deepEqual(body, { ok: true });
    assert.equal(JSON.stringify(body).includes(KEY), false);
    let stored = await kv.get("license:" + KEY, "json");
    assert.equal(stored.coordinator_email, "coord@example.com");
    assert.equal(stored.plan, "template");
    const token = stored.updates_unsub_token;
    assert.ok(token);
    assert.equal(token.includes(KEY), false);

    const second = await post(env, "/api/coordinator", { key: KEY, email: "new-coord@example.com" });
    assert.equal(second.status, 200);
    stored = await kv.get("license:" + KEY, "json");
    assert.equal(stored.coordinator_email, "new-coord@example.com");
    assert.equal(stored.updates_unsub_token, token);

    const refunded = await post(testEnv(kv), "/api/coordinator", {
      key: OTHER, email: "c@example.com",
    });
    await kv.put("license:" + OTHER, JSON.stringify(license({ status: "refunded" })));
    const denied = await post(env, "/api/coordinator", { key: OTHER, email: "c@example.com" });
    assert.equal(denied.status, 403);
    assert.equal(refunded.status, 403);
  });

  it("gates /api/skills from the registry Added date", async () => {
    const kv = memoryKv();
    await kv.put("license:" + KEY, JSON.stringify(license()));
    const env = testEnv(kv);
    const missing = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/my-tasks?key=" + encodeURIComponent(KEY)), env);
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error, "membership_required");

    await kv.put("skill-added:my-tasks", "2026-10-08");
    const allowed = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/my-tasks?key=" + encodeURIComponent(KEY)), env);
    assert.equal(allowed.status, 200);

    await kv.put("skill-added:my-tasks", "2027-04-09");
    const later = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/my-tasks?key=" + encodeURIComponent(KEY)), env);
    assert.equal(later.status, 403);

    await kv.put("license:" + KEY, JSON.stringify(license({ plan: "membership" })));
    const member = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/my-tasks?key=" + encodeURIComponent(KEY)), env);
    assert.equal(member.status, 200);

    await kv.put("license:" + KEY, JSON.stringify(license()));
    await kv.put("skill-added:clean", "");
    const blank = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/clean?key=" + encodeURIComponent(KEY)), env);
    assert.equal(blank.status, 403);
  });

  it("dry-run is the default and returns the rendered email without sending", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    await kv.put("updates-unsub:tok-1", KEY);
    let fetches = 0;
    const env = testEnv(kv, { fetch: async () => { fetches += 1; throw new Error("should not send"); } });
    await attachNamedAdmin(env, NAMED_ADMIN_KEY);
    const denied = await post(env, "/api/admin/send-updates", {});
    assert.equal(denied.status, 401);

    const preview = await post(env, "/api/admin/send-updates", { date: "2026-10-15" }, namedAdmin());
    assert.equal(preview.status, 200);
    const body = await preview.json();
    assert.equal(body.dry_run, true);
    assert.equal(body.update_id, "FU-20261015-01");
    assert.equal(body.sent, 0);
    assert.equal(fetches, 0);
    assert.equal(await kv.get("updates-seq:20261015"), null);
    assert.equal(await kv.get("updates-release-version"), "1.3.0");
    assert.equal(await kv.get("updates-sent:" + KEY), null);
    assert.equal(body.emails.length, 1);
    assert.equal(body.emails[0].to, "coord@example.com");
    assert.equal(body.fleetly_update, "1.3.1");
    assert.equal(body.emails[0].subject, "[Fleetly Update v1.3.1] FU-20261015-01");
    const blob = JSON.stringify(body);
    assert.equal(blob.includes(KEY), false);
    assert.equal(blob.includes("FL-HELLO"), false);
    assert.equal(body.emails[0].html, undefined);
    const parsed = parseUpdateBody(body.emails[0].text);
    assert.equal(parsed.license_last5, "-WXYZ");
    assert.equal(parsed.count, 2);
    assert.match(parsed.changes.find(item => item.item === "my tasks:").content, /open work/);
    assert.equal(body.emails[0].text.includes("my-tasks"), false);
    assert.equal(body.emails[0].text.includes("GATED_SECRET_INSTRUCTIONS"), false);
    assert.equal(parsed.changes.find(item => item.item === "clean:").membership_required, true);
    assert.match(body.emails[0].text, new RegExp(MEMBERSHIP_REQUIRED_NOTE));

    const asString = await post(env, "/api/admin/send-updates", { dry_run: "false", date: "2026-10-15" }, namedAdmin());
    assert.equal((await asString.json()).dry_run, true);
    assert.equal(fetches, 0);
  });

  it("sends from updates@ and records the version map", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    await kv.put("license:" + OTHER, JSON.stringify(license({
      coordinator_email: "other@example.com",
      updates_unsub_token: "tok-2",
    })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(init.body) });
        return new Response("{}", { status: 200 });
      },
    });
    const sent = await post(env, "/api/admin/send-updates", {
      dry_run: false,
      date: "2026-10-15",
      key: KEY,
    }, namedAdmin());
    const body = await sent.json();
    assert.equal(body.ok, true);
    assert.equal(body.dry_run, false);
    assert.equal(body.sent, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.resend.com/emails");
    assert.equal(calls[0].body.from, "updates@fleetlybots.com");
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0].body, "html"), false);
    assert.deepEqual(calls[0].body.to, ["coord@example.com"]);
    assert.equal(calls[0].body.subject, "[Fleetly Update v1.3.1] FU-20261015-01");
    const sentMail = parseUpdateBody(calls[0].body.text);
    assert.equal(sentMail.update_id, "FU-20261015-01");
    assert.equal(sentMail.count, sentMail.changes.length);
    assert.equal(sentMail.fleetly_update, "1.3.1");
    assert.equal(calls[0].body.text.includes(KEY), false);
    assert.match(calls[0].body.headers["List-Unsubscribe"], /token=tok-1/);
    const stored = JSON.parse(await kv.get("updates-sent:" + KEY));
    assert.equal(stored.update_id, "FU-20261015-01");
    assert.equal(stored.fleetly_update, "1.3.1");
    assert.equal(stored.versions["skill:my-tasks"], "1.3");
    assert.equal(stored.versions["skill:clean"], "gated:1.0");
    assert.equal(await kv.get("updates-release-version"), "1.3.1");
    assert.equal(await kv.get("updates-sent:" + OTHER), null);

    calls.length = 0;
    const again = await post(env, "/api/admin/send-updates", {
      dry_run: false,
      date: "2026-10-15",
      key: KEY,
    }, namedAdmin());
    const second = await again.json();
    assert.equal(second.sent, 0);
    assert.equal(calls.length, 0);
    assert.equal(second.skipped.some(row => row.reason === "no_changes" && row.license_ending === "WXYZ"), true);
    assert.equal(JSON.stringify(second).includes(KEY), false);
  });

  it("splits a send into sequential emails and puts apply update last", async () => {
    const kv = memoryKv();
    const filler = "Step. ".repeat(4000);
    const slugs = ["alpha", "beta", "apply-update"];
    await kv.put("skill-index", JSON.stringify(slugs));
    await kv.put("skill-record:alpha", JSON.stringify({
      slug: "alpha", match: "alpha:", version: "1.2", added: "2026-10-08",
      text: filler + " alpha", deprecated: false,
    }));
    await kv.put("skill-record:beta", JSON.stringify({
      slug: "beta", match: "beta:", version: "1.2", added: "2026-10-08",
      text: filler + " beta", deprecated: false,
    }));
    await kv.put("skill-record:apply-update", JSON.stringify({
      slug: "apply-update", match: "apply update", version: "1.4", added: "2026-10-08",
      text: "Apply the newest Fleetly update email.", deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });
    const sent = await post(env, "/api/admin/send-updates", {
      dry_run: false,
      date: "2026-12-15",
      key: KEY,
    }, namedAdmin());
    const body = await sent.json();
    assert.equal(body.ok, true);
    assert.equal(body.sent, calls.length);
    assert.ok(calls.length >= 2);
    assert.deepEqual(body.update_ids, calls.map((_, i) => "FU-20261215-" + String(i + 1).padStart(2, "0")));
    calls.forEach((payload, index) => {
      assert.equal(payload.from, "updates@fleetlybots.com");
      assert.equal(Object.prototype.hasOwnProperty.call(payload, "html"), false);
      assert.ok(payload.text.length <= UPDATE_EMAIL_MAX_CHARS);
      const parsed = parseUpdateBody(payload.text);
      const updateId = "FU-20261215-" + String(index + 1).padStart(2, "0");
      assert.equal(payload.subject, "[Fleetly Update v" + parsed.fleetly_update + "] " + updateId);
      assert.equal(parsed.update_id, updateId);
      assert.equal(parsed.count, parsed.changes.length);
      assert.equal(parsed.license_last5, "-WXYZ");
      assert.equal(parsed.fleetly_update, body.fleetly_update);
      assert.equal(parsed.part, index + 1);
      assert.equal(parsed.parts_total, calls.length);
      assert.match(payload.text, new RegExp("Part " + (index + 1) + " of " + calls.length));
      assert.equal(parsed.batch_id, parseUpdateBody(calls[0].text).batch_id);
      assert.equal(parsed.batch_hash, parseUpdateBody(calls[0].text).batch_hash);
      const applyAt = parsed.changes.findIndex(change => change.item === "apply update");
      if (index < calls.length - 1) assert.equal(applyAt, -1);
      else assert.equal(applyAt, parsed.changes.length - 1);
    });
    const stored = JSON.parse(await kv.get("updates-sent:" + KEY));
    assert.equal(stored.versions["skill:alpha"], "1.2");
    assert.equal(stored.versions["skill:apply-update"], "1.4");
    assert.equal(await kv.get("updates-seq:20261215"), String(calls.length));
  });

  it("refuses to send when one change is over the size cap", async () => {
    const kv = memoryKv();
    await kv.put("skill-index", JSON.stringify(["huge"]));
    await kv.put("skill-record:huge", JSON.stringify({
      slug: "huge",
      match: "huge:",
      version: "1.0",
      added: "2026-10-08",
      text: "z".repeat(UPDATE_EMAIL_MAX_CHARS),
      deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
    })));
    let fetches = 0;
    const env = testEnv(kv, { fetch: async () => { fetches += 1; return new Response("{}", { status: 200 }); } });
    const res = await post(env, "/api/admin/send-updates", {
      dry_run: false,
      date: "2026-12-15",
      key: KEY,
    }, namedAdmin());
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.ok, false);
    assert.equal(body.error, "change_too_large");
    assert.equal(body.trigger, "huge:");
    assert.equal(fetches, 0);
    assert.equal(await kv.get("updates-seq:20261215"), null);
    assert.equal(await kv.get("updates-sent:" + KEY), null);
    assert.equal(JSON.stringify(body).includes(KEY), false);
  });

  it("refuses send-updates without the named admin key", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
    })));
    let fetches = 0;
    const env = testEnv(kv, {
      fetch: async () => { fetches += 1; return new Response("{}", { status: 200 }); },
    });
    await attachNamedAdmin(env, NAMED_ADMIN_KEY);
    const missing = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-10-15",
    });
    assert.equal(missing.status, 401);
    const wrong = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-10-15",
    }, { "x-admin-secret": "not-the-named-key" });
    assert.equal(wrong.status, 401);
    const unset = testEnv(kv, {
      ADMIN_SECRET: "",
      fetch: async () => { fetches += 1; return new Response("{}", { status: 200 }); },
    });
    await attachNamedAdmin(unset, NAMED_ADMIN_KEY);
    const noNamedKey = await post(unset, "/api/admin/send-updates", {
      dry_run: false, date: "2026-10-15",
    }, { "x-admin-secret": "s3cret" });
    assert.equal(noNamedKey.status, 401);
    const secretOnly = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/send-updates", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-secret": "s3cret" },
      body: JSON.stringify({ dry_run: false, date: "2026-10-15" }),
    }), env);
    assert.equal(secretOnly.status, 401);
    assert.equal((await secretOnly.json()).error, "unauthorized");
    const audits = await env.__testShared.db.all(
      "SELECT action, result FROM admin_audit WHERE action = 'legacy.auth'"
    );
    assert.equal(audits.some(row => row.result === "unauthorized"), true);

    const secretAlone = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-10-15",
    }, { "x-admin-secret": "s3cret" });
    assert.equal(secretAlone.status, 401);
    assert.equal((await secretAlone.json()).error, "unauthorized");
    const allowed = await post(env, "/api/admin/send-updates", {
      dry_run: true, date: "2026-10-15",
    }, namedAdmin());
    assert.equal(allowed.status, 200);
    const written = await env.__testShared.db.all(
      "SELECT action, result, operator_name FROM admin_audit WHERE action = 'legacy.send-updates'"
    );
    assert.equal(written.some(row => row.result === "ok" && String(row.operator_name).startsWith("qa")), true);
    assert.equal(fetches, 0);
  });

  it("rate-limits send-updates on RL_ADMIN", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({ coordinator_email: "coord@example.com" })));
    let fetches = 0;
    const env = testEnv(kv, {
      RL_ADMIN: { async limit() { return { success: false }; } },
      fetch: async () => { fetches += 1; return new Response("{}", { status: 200 }); },
    });
    const res = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-10-15",
    }, { "x-admin-secret": "s3cret" });
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error, "rate_limited");
    assert.equal(fetches, 0);
  });

  it("fails closed when RL_ADMIN is missing", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    const env = testEnv(kv);
    const res = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/send-updates", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-key": NAMED_ADMIN_KEY },
      body: JSON.stringify({ dry_run: true, date: "2026-10-15" }),
    }), env);
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.error, "not_configured");
    assert.match(body.message, /RL_ADMIN/);
  });

  it("sends a 2-part batch once when two runs overlap", async () => {
    const kv = memoryKv();
    const filler = "Step. ".repeat(4000);
    await kv.put("skill-index", JSON.stringify(["alpha", "beta"]));
    await kv.put("skill-record:alpha", JSON.stringify({
      slug: "alpha", match: "alpha:", version: "1.2", added: "2026-10-08",
      text: filler + " alpha", deprecated: false,
    }));
    await kv.put("skill-record:beta", JSON.stringify({
      slug: "beta", match: "beta:", version: "1.2", added: "2026-10-08",
      text: filler + " beta", deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push({ body: JSON.parse(init.body), headers: init.headers });
        await new Promise(resolve => setTimeout(resolve, 40));
        return new Response(JSON.stringify({ id: "msg_" + calls.length }), { status: 200 });
      },
    });
    const headers = namedAdmin();
    const [first, second] = await Promise.all([
      post(env, "/api/admin/send-updates", { dry_run: false, date: "2026-12-15", key: KEY }, headers),
      post(env, "/api/admin/send-updates", { dry_run: false, date: "2026-12-15", key: KEY }, headers),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(calls.length, 2);
    const keys = calls.map(call => call.headers["Idempotency-Key"]).sort();
    assert.equal(new Set(keys).size, 2);
    assert.equal(keys.every(key => key.includes(":")), true);
    const rows = await env.DB.prepare(
      "SELECT status FROM update_send_parts"
    ).all();
    assert.equal(rows.results.length, 2);
    assert.equal(rows.results.every(row => row.status === "sent"), true);
  });

  it("refuses to send when updates-release-version is missing", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
    })));
    let fetches = 0;
    const env = testEnv(kv, {
      fetch: async () => { fetches += 1; return new Response("{}", { status: 200 }); },
    });
    await attachNamedAdmin(env, NAMED_ADMIN_KEY);
    const res = await worker.fetch(new Request("https://api.fleetlybots.com/api/admin/send-updates", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-key": NAMED_ADMIN_KEY },
      body: JSON.stringify({ dry_run: false, date: "2026-10-15" }),
    }), env);
    const body = await res.json();
    assert.equal(res.status, 409);
    assert.equal(body.error, "release_version_missing");
    assert.match(body.message, /updates-release-version/);
    assert.equal(fetches, 0);
    assert.equal(await kv.get("updates-sent:" + KEY), null);
  });

  it("rejects a display-name sender before any email goes out", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
    })));
    let fetches = 0;
    const env = testEnv(kv, {
      UPDATES_FROM: "Fleetly Updates <updates@fleetlybots.com>",
      fetch: async () => { fetches += 1; return new Response("{}", { status: 200 }); },
    });
    const res = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-10-15",
    }, namedAdmin());
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.error, "bad_sender");
    assert.equal(fetches, 0);
  });

  it("retries a failed part and reports the incomplete batch", async () => {
    const kv = memoryKv();
    const filler = "Step. ".repeat(4000);
    await kv.put("skill-index", JSON.stringify(["alpha", "beta"]));
    await kv.put("skill-record:alpha", JSON.stringify({
      slug: "alpha", match: "alpha:", version: "1.2", added: "2026-10-08",
      text: filler + " alpha", deprecated: false,
    }));
    await kv.put("skill-record:beta", JSON.stringify({
      slug: "beta", match: "beta:", version: "1.2", added: "2026-10-08",
      text: filler + " beta", deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push({ body: JSON.parse(init.body), headers: init.headers });
        if (calls.length === 2) return new Response("nope", { status: 500 });
        return new Response(JSON.stringify({ id: "msg_" + calls.length }), { status: 200 });
      },
    });
    const headers = namedAdmin();
    const first = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    const firstBody = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstBody.sent, 1);
    assert.equal(calls.length, 2);
    assert.equal(firstBody.incomplete.length, 1);
    const batch = firstBody.incomplete[0];
    assert.equal(batch.recipient, "coord@example.com");
    assert.equal(batch.parts.filter(part => part.status === "sent").length, 1);
    assert.equal(batch.parts.filter(part => part.status === "failed").length, 1);
    assert.equal(batch.parts.find(part => part.status === "sent").provider_message_id, "msg_1");
    assert.equal(batch.parts.find(part => part.status === "sent").attempts, 1);
    assert.equal(await kv.get("updates-sent:" + KEY), null);
    const failedId = batch.parts.find(part => part.status === "failed").update_id;

    const second = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(calls.length, 3);
    assert.equal(secondBody.sent, 1);
    assert.equal(secondBody.emails[0].update_id, failedId);
    assert.equal(secondBody.emails[0].retry, true);
    assert.equal(secondBody.incomplete.length, 0);
    assert.equal(calls[2].body.from, "updates@fleetlybots.com");
    const stored = JSON.parse(await kv.get("updates-sent:" + KEY));
    assert.equal(stored.versions["skill:alpha"], "1.2");
    assert.equal(stored.versions["skill:beta"], "1.2");
    const rows = await env.DB.prepare(
      "SELECT part, status, attempts, provider_message_id FROM update_send_parts ORDER BY part"
    ).all();
    assert.equal(rows.results.every(row => row.status === "sent"), true);
    assert.equal(rows.results.find(row => row.provider_message_id === "msg_3").attempts, 2);
    assert.equal(calls[2].headers["Idempotency-Key"], calls[1].headers["Idempotency-Key"]);
    assert.equal(JSON.stringify(secondBody).includes(KEY), false);
  });

  it("purges send-log rows when the license is revoked", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    const env = testEnv(kv, {
      fetch: async () => new Response(JSON.stringify({ id: "msg_purge" }), { status: 200 }),
    });
    const sent = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-10-15", key: KEY,
    }, namedAdmin());
    assert.equal((await sent.json()).sent, 1);
    const before = await env.DB.prepare("SELECT recipient FROM update_send_parts").all();
    assert.equal(before.results[0].recipient, "coord@example.com");
    const revoked = await post(env, "/api/admin/revoke", { key: KEY, reason: "deleted" }, namedAdmin());
    assert.equal(revoked.status, 200);
    const after = await env.DB.prepare("SELECT recipient FROM update_send_parts").all();
    assert.equal(after.results.length, 0);
  });

  it("keeps send-log rows for another active license that shares the coordinator email", async () => {
    const kv = memoryKv();
    const shared = "coord@example.com";
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: shared, status: "revoked",
    })));
    await kv.put("license:" + OTHER, JSON.stringify(license({
      coordinator_email: shared, status: "active",
    })));
    const env = testEnv(kv);
    await ensureUpdateSendSchema(env.DB);
    const hashA = await sha256Hex(KEY);
    const hashB = await sha256Hex(OTHER);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
         status, attempts, queued_at, updated_at
       ) VALUES ('batch-private', 'h', 1, 1, 'FU-1', 'only-a@example.com', ?, 'sent', 1, ?, ?)`
    ).bind(hashA, now, now).run();
    for (const [batch, hash] of [["batch-a", hashA], ["batch-b", hashB], ["batch-old", null]]) {
      await env.DB.prepare(
        `INSERT INTO update_send_parts (
           batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
           status, attempts, queued_at, updated_at
         ) VALUES (?, 'h', 1, 1, 'FU-1', ?, ?, 'sent', 1, ?, ?)`
      ).bind(batch, shared, hash, now, now).run();
    }
    await rememberUpdateLicense(env.DB, {
      license_key_hash: hashB, coordinator_email: shared, status: "active", now,
    });
    await purgeUpdateSendsForLicense(env.DB, {
      license_key_hash: hashA,
      emails: [shared, "only-a@example.com"],
      emailUsedByActiveLicense: (email) => coordinatorUsedByActiveLicense(env.DB, email, hashA),
    });
    const left = await env.DB.prepare(
      "SELECT batch_id FROM update_send_parts ORDER BY batch_id"
    ).all();
    assert.deepEqual(left.results.map(row => row.batch_id), ["batch-a", "batch-b", "batch-old"]);
    await forgetUpdateLicense(env.DB, hashB);
    await purgeUpdateSendsForLicense(env.DB, {
      license_key_hash: hashB,
      emails: [shared],
      emailUsedByActiveLicense: (email) => coordinatorUsedByActiveLicense(env.DB, email, hashB),
    });
    const gone = await env.DB.prepare("SELECT batch_id FROM update_send_parts").all();
    assert.equal(gone.results.length, 0);
  });

  it("does not send later parts until an in-flight part is confirmed sent", async () => {
    const kv = memoryKv();
    const filler = "Step. ".repeat(4000);
    await kv.put("skill-index", JSON.stringify(["alpha", "beta"]));
    await kv.put("skill-record:alpha", JSON.stringify({
      slug: "alpha", match: "alpha:", version: "1.0", added: "2026-10-08",
      text: filler + " alpha", deprecated: false,
    }));
    await kv.put("skill-record:beta", JSON.stringify({
      slug: "beta", match: "beta:", version: "1.0", added: "2026-10-08",
      text: filler + " beta", deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push(JSON.parse(init.body).subject);
        return new Response(JSON.stringify({ id: "msg_" + calls.length }), { status: 200 });
      },
    });
    const realPrepare = env.DB.prepare.bind(env.DB);
    let failWrites = 1;
    env.DB.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (failWrites > 0 && sql.includes("status = 'sent'")) {
        return {
          bind() {
            return {
              async run() {
                failWrites -= 1;
                throw new Error("sent write failed");
              },
            };
          },
        };
      }
      return stmt;
    };
    const headers = namedAdmin();
    const first = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    const firstBody = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstBody.skipped.some(row => row.reason === "part_in_flight" && row.retry === true), true);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /FU-20261215-01$/);

    const second = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondBody.skipped.some(row => row.reason === "part_in_flight"), true);
    assert.equal(calls.length, 1);

    await realPrepare(
      "UPDATE update_send_parts SET status = 'sent', claimed_by = NULL WHERE part = 1"
    ).run();
    const third = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    assert.equal(third.status, 200);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /FU-20261215-02$/);
  });

  it("flags a sending lease older than 24 hours and does not resend it", async () => {
    const kv = memoryKv();
    const filler = "Step. ".repeat(4000);
    await kv.put("skill-index", JSON.stringify(["alpha", "beta"]));
    await kv.put("skill-record:alpha", JSON.stringify({
      slug: "alpha", match: "alpha:", version: "1.0", added: "2026-10-08",
      text: filler + " alpha", deprecated: false,
    }));
    await kv.put("skill-record:beta", JSON.stringify({
      slug: "beta", match: "beta:", version: "1.0", added: "2026-10-08",
      text: filler + " beta", deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push(JSON.parse(init.body).subject);
        return new Response(JSON.stringify({ id: "msg_stuck" }), { status: 200 });
      },
    });
    const realPrepare = env.DB.prepare.bind(env.DB);
    let failWrites = 1;
    env.DB.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (failWrites > 0 && sql.includes("status = 'sent'")) {
        return { bind() { return { async run() { failWrites -= 1; throw new Error("sent write failed"); } }; } };
      }
      return stmt;
    };
    const headers = namedAdmin();
    const first = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    assert.equal((await first.json()).skipped.some(row => row.reason === "part_in_flight"), true);
    assert.equal(calls.length, 1);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const fresh = new Date().toISOString();
    await realPrepare(
      "UPDATE update_send_parts SET claimed_at = ?, first_attempt_at = ? WHERE part = 1"
    ).bind(fresh, old).run();
    const warnings = [];
    const orig = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(" "));
    let stuckBody;
    try {
      const stuck = await post(env, "/api/admin/send-updates", {
        dry_run: false, date: "2026-12-15", key: KEY,
      }, headers);
      stuckBody = await stuck.json();
      assert.equal(stuck.status, 200);
    } finally {
      console.warn = orig;
    }
    assert.equal(stuckBody.skipped.some(row => row.reason === "part_stuck" && row.retry === false), true);
    assert.equal(calls.length, 1);
    const row = await realPrepare("SELECT status FROM update_send_parts WHERE part = 1").all();
    assert.equal(row.results[0].status, "stuck");
    assert.equal(warnings.some(line => {
      try {
        const event = JSON.parse(line);
        return event.event === "update_part_stuck" && !JSON.stringify(event).includes("@");
      } catch (e) {
        return false;
      }
    }), true);
    const again = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    assert.equal((await again.json()).skipped.some(row => row.reason === "part_stuck"), true);
    assert.equal(calls.length, 1);
  });

  it("sends another license when one part is in flight or stuck", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({ coordinator_email: "a@example.com" })));
    await kv.put("license:" + OTHER, JSON.stringify(license({ coordinator_email: "b@example.com" })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body.to[0]);
        return new Response(JSON.stringify({ id: "msg_" + calls.length }), { status: 200 });
      },
    });
    const realPrepare = env.DB.prepare.bind(env.DB);
    let failA = true;
    env.DB.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (failA && sql.includes("status = 'sent'")) {
        return {
          bind(...params) {
            return {
              async run() {
                if (params[4] === "a@example.com") {
                  failA = false;
                  throw new Error("sent write failed");
                }
                return stmt.bind(...params).run();
              },
            };
          },
        };
      }
      return stmt;
    };
    const headers = namedAdmin();
    const first = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15",
    }, headers);
    const body = await first.json();
    assert.equal(first.status, 200);
    assert.equal(body.sent, 1);
    assert.equal(body.skipped.some(row => row.reason === "part_in_flight"), true);
    assert.equal(calls.filter(to => to === "b@example.com").length, 1);
    assert.equal(calls.filter(to => to === "a@example.com").length, 1);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await realPrepare(
      "UPDATE update_send_parts SET status = 'sending', claimed_at = ?, first_attempt_at = ? WHERE recipient = ?"
    ).bind(new Date().toISOString(), old, "a@example.com").run();
    const second = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15",
    }, headers);
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondBody.skipped.some(row => row.reason === "part_stuck"), true);
    assert.equal(calls.filter(to => to === "b@example.com").length, 1);
    assert.equal(calls.filter(to => to === "a@example.com").length, 1);
  });

  it("re-queues or abandons a stuck part and writes an audit row", async () => {
    const kv = memoryKv();
    const filler = "Step. ".repeat(4000);
    await kv.put("skill-index", JSON.stringify(["alpha", "beta"]));
    await kv.put("skill-record:alpha", JSON.stringify({
      slug: "alpha", match: "alpha:", version: "1.0", added: "2026-10-08",
      text: filler + " alpha", deprecated: false,
    }));
    await kv.put("skill-record:beta", JSON.stringify({
      slug: "beta", match: "beta:", version: "1.0", added: "2026-10-08",
      text: filler + " beta", deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push(JSON.parse(init.body).subject);
        return new Response(JSON.stringify({ id: "msg_" + calls.length }), { status: 200 });
      },
    });
    const realPrepare = env.DB.prepare.bind(env.DB);
    let failWrites = 1;
    env.DB.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (failWrites > 0 && sql.includes("status = 'sent'")) {
        return { bind() { return { async run() { failWrites -= 1; throw new Error("sent write failed"); } }; } };
      }
      return stmt;
    };
    const headers = namedAdmin();
    await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await realPrepare(
      "UPDATE update_send_parts SET claimed_at = ?, first_attempt_at = ? WHERE part = 1"
    ).bind(new Date().toISOString(), old).run();
    const stuck = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    assert.equal((await stuck.json()).skipped.some(row => row.reason === "part_stuck"), true);
    const part = await realPrepare(
      "SELECT batch_id, recipient, status FROM update_send_parts WHERE part = 1"
    ).all();
    assert.equal(part.results[0].status, "stuck");
    const requeued = await post(env, "/api/admin/update-part", {
      batch_id: part.results[0].batch_id,
      recipient: part.results[0].recipient,
      part: 1,
      action: "requeue",
    }, headers);
    const requeuedBody = await requeued.json();
    assert.equal(requeued.status, 200);
    assert.equal(requeuedBody.status, "queued");
    const reset = await realPrepare(
      "SELECT status, first_attempt_at FROM update_send_parts WHERE part = 1"
    ).all();
    assert.equal(reset.results[0].status, "queued");
    assert.equal(reset.results[0].first_attempt_at, null);
    const audit = await env.__testShared.db.all(
      "SELECT action, result, target_ref FROM admin_audit WHERE action = 'legacy.clear-update-part'"
    );
    assert.equal(audit.some(row => row.result === "ok" && row.target_ref === part.results[0].batch_id + ":1"), true);
    const abandoned = await post(env, "/api/admin/update-part", {
      batch_id: part.results[0].batch_id,
      recipient: part.results[0].recipient,
      part: 1,
      action: "abandon",
    }, headers);
    assert.equal((await abandoned.json()).status, "abandoned");
    const sent = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15", key: KEY,
    }, headers);
    const sentBody = await sent.json();
    assert.equal(sent.status, 200);
    assert.equal(sentBody.incomplete.length, 0);
    assert.equal(sentBody.abandoned.some(row => row.part === 1 && row.status === "abandoned"), true);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /FU-20261215-02$/);
    const finalRows = await realPrepare(
      "SELECT part, status FROM update_send_parts ORDER BY part"
    ).all();
    assert.equal(finalRows.results[0].status, "abandoned");
    assert.equal(finalRows.results[1].status, "sent");
  });

  it("refuses to requeue a part inside a live sending lease", async () => {
    const kv = memoryKv();
    const env = testEnv(kv);
    await ensureUpdateSendSchema(env.DB);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
         status, attempts, claimed_by, claimed_at, first_attempt_at, queued_at, updated_at
       ) VALUES ('batch-live', 'h', 1, 1, 'FU-1', 'coord@example.com', 'abc', 'sending', 1, 'runner', ?, ?, ?, ?)`
    ).bind(now, now, now, now).run();
    const headers = namedAdmin();
    const denied = await post(env, "/api/admin/update-part", {
      batch_id: "batch-live", recipient: "coord@example.com", part: 1, action: "requeue",
    }, headers);
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).error, "lease_active");
    const held = await env.DB.prepare("SELECT status FROM update_send_parts WHERE part = 1").all();
    assert.equal(held.results[0].status, "sending");
    await env.DB.prepare("UPDATE update_send_parts SET status = 'failed' WHERE part = 1").run();
    const allowed = await post(env, "/api/admin/update-part", {
      batch_id: "batch-live", recipient: "coord@example.com", part: 1, action: "requeue",
    }, headers);
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).status, "queued");
  });

  it("sends each license its own update when they share a coordinator", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    const shared = "shared-coord@example.com";
    await kv.put("license:" + KEY, JSON.stringify(license({ coordinator_email: shared, email: "a-buyer@example.com" })));
    await kv.put("license:" + OTHER, JSON.stringify(license({ coordinator_email: shared, email: "b-buyer@example.com" })));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body.subject);
        return new Response(JSON.stringify({ id: "msg_" + calls.length }), { status: 200 });
      },
    });
    const res = await post(env, "/api/admin/send-updates", {
      dry_run: false, date: "2026-12-15",
    }, namedAdmin());
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.sent, 2);
    assert.equal(calls.length, 2);
    const rows = await env.DB.prepare(
      "SELECT batch_id, license_key_hash, recipient FROM update_send_parts"
    ).all();
    assert.equal(rows.results.length, 2);
    assert.equal(new Set(rows.results.map(row => row.batch_id)).size, 2);
    assert.equal(new Set(rows.results.map(row => row.license_key_hash)).size, 2);
    assert.equal(rows.results.every(row => row.recipient === shared), true);
  });

  it("keeps revoke successful when the send-log purge fails and retries it later", async () => {
    const kv = memoryKv();
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      status: "active",
    })));
    const env = testEnv(kv);
    await ensureUpdateSendSchema(env.DB);
    const hash = await sha256Hex(KEY);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
         status, attempts, queued_at, updated_at
       ) VALUES ('batch-revoke', 'h', 1, 1, 'FU-1', 'coord@example.com', ?, 'sent', 1, ?, ?)`
    ).bind(hash, now, now).run();
    const realPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      if (/DELETE FROM update_send_parts/i.test(sql)) {
        return { bind() { return { async run() { throw new Error("d1 down"); } }; } };
      }
      return realPrepare(sql);
    };
    const warnings = [];
    const orig = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(" "));
    let revoked;
    try {
      revoked = await post(env, "/api/admin/revoke", { key: KEY, reason: "deleted" }, namedAdmin());
    } finally {
      console.warn = orig;
    }
    assert.equal(revoked.status, 200);
    assert.equal((await revoked.json()).status, "revoked");
    assert.match(await kv.get("license:" + KEY), /revoked/);
    assert.equal(warnings.some(line => line.includes("update_send_purge_failed")), true);
    assert.equal(warnings.some(line => line.includes(hash.slice(0, 8))), true);
    assert.equal(warnings.some(line => line.includes(hash)), false);
    assert.equal(warnings.some(line => line.includes("coord@example.com")), false);
    const still = await realPrepare("SELECT batch_id FROM update_send_parts").all();
    assert.equal(still.results.length, 1);
    const retry = await realPrepare("SELECT license_key_hash FROM update_purge_retries").all();
    assert.equal(retry.results[0].license_key_hash, hash);
    env.DB.prepare = realPrepare;
    await post(env, "/api/admin/send-updates", { dry_run: true }, namedAdmin());
    const gone = await realPrepare("SELECT batch_id FROM update_send_parts").all();
    assert.equal(gone.results.length, 0);
    const retries = await realPrepare("SELECT license_key_hash FROM update_purge_retries").all();
    assert.equal(retries.results.length, 0);
  });

  it("keeps a shared coordinator row using D1 and does not scan KV", async () => {
    const kv = memoryKv();
    const shared = "coord@example.com";
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: shared,
      status: "active",
    })));
    const env = testEnv(kv);
    const now = new Date().toISOString();
    const hashA = await sha256Hex(KEY);
    const hashB = await sha256Hex(OTHER);
    await rememberUpdateLicense(env.DB, {
      license_key_hash: hashB, coordinator_email: shared, status: "active", now,
    });
    await env.DB.prepare(
      `INSERT INTO update_send_parts (
         batch_id, batch_hash, part, parts_total, update_id, recipient, license_key_hash,
         status, attempts, queued_at, updated_at
       ) VALUES ('batch-shared', 'h', 1, 1, 'FU-1', ?, ?, 'sent', 1, ?, ?)`
    ).bind(shared, hashA, now, now).run();
    let listed = 0;
    const origList = env.LICENSES.list.bind(env.LICENSES);
    env.LICENSES.list = async (query) => {
      listed += 1;
      return origList(query);
    };
    const revoked = await post(env, "/api/admin/revoke", { key: KEY, reason: "deleted" }, namedAdmin());
    assert.equal(revoked.status, 200);
    assert.equal(listed, 0);
    const left = await env.DB.prepare("SELECT batch_id FROM update_send_parts").all();
    assert.deepEqual(left.results.map(row => row.batch_id), ["batch-shared"]);
  });

  it("skips opt-out and turns the flag on from the unsubscribe link", async () => {
    const kv = memoryKv();
    await seedCatalog(kv);
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
      updates_opt_out: true,
    })));
    let fetches = 0;
    const env = testEnv(kv, { fetch: async () => { fetches += 1; return new Response("{}", { status: 200 }); } });
    const skipped = await post(env, "/api/admin/send-updates", { dry_run: false, date: "2026-10-15" }, namedAdmin());
    const body = await skipped.json();
    assert.equal(body.sent, 0);
    assert.equal(body.skipped[0].reason, "opt_out");
    assert.equal(fetches, 0);

    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
      updates_unsub_token: "tok-1",
    })));
    await kv.put("updates-unsub:tok-1", KEY);
    const page = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/updates/unsubscribe?token=tok-1"), env);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /turned off/);
    assert.equal(html.includes(KEY), false);
    assert.equal((await kv.get("license:" + KEY, "json")).updates_opt_out, true);
  });

  it("blocks a preview that would contain the full key", async () => {
    const kv = memoryKv();
    await kv.put("skill-index", JSON.stringify(["my-tasks"]));
    await kv.put("skill-record:my-tasks", JSON.stringify({
      slug: "my-tasks",
      match: "my tasks:",
      version: "9",
      added: "2026-10-08",
      text: "Do not mail " + KEY,
      deprecated: false,
    }));
    await kv.put("license:" + KEY, JSON.stringify(license({
      coordinator_email: "coord@example.com",
    })));
    const env = testEnv(kv, { fetch: async () => { throw new Error("should not send"); } });
    const res = await post(env, "/api/admin/send-updates", { date: "2026-10-15" }, namedAdmin());
    const body = await res.json();
    assert.equal(body.emails.length, 0);
    assert.equal(body.skipped[0].reason, "render_blocked");
    assert.equal(JSON.stringify(body).includes(KEY), false);
  });

  it("queries the live registry id and drops draft rows", async () => {
    assert.notEqual(REGISTRY_QUERY_DB, REGISTRY_DB_MISMATCH);
    const kv = memoryKv();
    const urls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        const u = String(url);
        urls.push(u);
        if (u.includes(REGISTRY_DB_MISMATCH)) throw new Error("queried the unused registry id");
        const body = JSON.parse(init.body);
        if (!body.start_cursor) {
          return new Response(JSON.stringify({
            results: [{
              properties: {
                Skill: title("Draft helper"),
                Trigger: rich("draft helper:"),
                Instructions: rich("When the user says draft helper: this is not ready to ship."),
                Draft: { checkbox: true },
                Added: { date: { start: "2026-01-01" } },
              },
            }],
            has_more: true,
            next_cursor: "page-2",
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          results: [
            {
              properties: {
                Skill: title("My Tasks"),
                Trigger: rich("my tasks:"),
                Instructions: rich("When Mike says my tasks: list every open task for the user today."),
                Added: { date: { start: "2026-10-08" } },
                Version: rich("1.3"),
                "Applies to": rich("user"),
              },
            },
            {
              properties: {
                Skill: title("Clean"),
                Trigger: rich("clean:"),
                Instructions: rich("When the user says clean: remove the sample rows from the queue."),
                Version: rich("1.0"),
              },
            },
          ],
          has_more: false,
        }), { status: 200 });
      },
    });
    const res = await post(env, "/api/admin/sync-skills", {}, namedAdmin());
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.synced, 2);
    assert.ok(urls.every(url => url.includes(REGISTRY_QUERY_DB)));
    assert.equal(urls.some(url => url.includes(REGISTRY_DB_MISMATCH)), false);
    const index = JSON.parse(await kv.get("skill-index"));
    assert.deepEqual(index, ["my-tasks", "clean"]);
    assert.equal(await kv.get("skill-added:my-tasks"), "2026-10-08");
    assert.equal(await kv.get("skill-added:clean"), "");
    const record = JSON.parse(await kv.get("skill-record:my-tasks"));
    assert.equal(record.match, "my tasks:");
    assert.equal(record.version, "1.3");
    assert.equal(record.text.includes("Mike"), false);
    assert.equal(await kv.get("skill:draft-helper"), null);
  });

  it("syncs published KB rows and excludes drafts", async () => {
    const kv = memoryKv();
    const env = testEnv(kv, {
      fetch: async () => new Response(JSON.stringify({
        results: [
          page("11111111-1111-1111-1111-111111111111", {
            Title: title("Reset a license"),
            Body: rich("Published body for the license article."),
            Status: { select: { name: "Published" } },
            Draft: { checkbox: false },
            Version: rich("3"),
            Keywords: rich("license"),
          }),
          page("22222222-2222-2222-2222-222222222222", {
            Title: title("Still a draft"),
            Body: rich("Draft body that must stay out of search and mail."),
            Status: { select: { name: "Published" } },
            Draft: { checkbox: true },
          }),
          page("33333333-3333-3333-3333-333333333333", {
            Title: title("Unpublished"),
            Body: rich("Status is not published so this stays out."),
            Status: { select: { name: "Draft" } },
          }),
          page("44444444-4444-4444-4444-444444444444", {
            Title: title("Template article"),
            Body: rich("No Status property, Draft unchecked, so it ships."),
            Draft: { checkbox: false },
          }),
        ],
        has_more: false,
      }), { status: 200 }),
    });
    const res = await post(env, "/api/admin/sync-kb", {}, namedAdmin());
    const body = await res.json();
    assert.equal(body.synced, 2);
    const index = JSON.parse(await kv.get("kb:index"));
    assert.deepEqual(index.map(row => row.title), ["Reset a license", "Template article"]);
    assert.deepEqual(index.map(row => row.id), [
      "11111111111111111111111111111111",
      "44444444444444444444444444444444",
    ]);
    const article = JSON.parse(await kv.get("kb:11111111111111111111111111111111"));
    assert.equal(article.id, "11111111111111111111111111111111");
    assert.equal(article.version, "3");
    assert.equal(await kv.get("kb:11111111"), null);
    assert.equal(await kv.get("kb:22222222222222222222222222222222"), null);
    assert.equal(await kv.get("kb:33333333333333333333333333333333"), null);
    assert.equal(contentVersion("", "x").startsWith("h"), true);
  });

  it("stores both articles when their page ids share an 8-character prefix", async () => {
    const kv = memoryKv();
    let puts = 0;
    const orig = kv.put.bind(kv);
    kv.put = async (key, value) => { puts++; return orig(key, value); };
    const alphaId = "3f45be5f-1111-1111-1111-111111111111".replace(/-/g, "");
    const betaId = "3f45be5f-2222-2222-2222-222222222222".replace(/-/g, "");
    await orig("kb:3f45be5f", JSON.stringify({ id: "3f45be5f", title: "Collided", body: "one body" }));
    await orig("kb:index", JSON.stringify([{ id: "3f45be5f", title: "Collided", keywords: "collided" }]));
    await orig("kb-catalog", JSON.stringify(["3f45be5f"]));
    const env = testEnv(kv, {
      fetch: async () => new Response(JSON.stringify({
        results: [
          page("3f45be5f-1111-1111-1111-111111111111", {
            Title: title("Alpha article"),
            Body: rich("Alpha body stays distinct from the other article."),
            Status: { select: { name: "Published" } },
            Keywords: rich("alpha"),
          }),
          page("3f45be5f-2222-2222-2222-222222222222", {
            Title: title("Beta article"),
            Body: rich("Beta body stays distinct from the other article."),
            Status: { select: { name: "Published" } },
            Keywords: rich("beta"),
          }),
        ],
        has_more: false,
      }), { status: 200 }),
    });
    const first = await (await post(env, "/api/admin/sync-kb", {}, namedAdmin())).json();
    assert.equal(first.synced, 2);
    assert.equal(first.deleted, 1);
    const alpha = JSON.parse(await kv.get("kb:" + alphaId));
    const beta = JSON.parse(await kv.get("kb:" + betaId));
    assert.equal(alpha.title, "Alpha article");
    assert.equal(beta.title, "Beta article");
    assert.notEqual(alpha.body, beta.body);
    assert.equal(await kv.get("kb:3f45be5f"), null);
    assert.deepEqual(JSON.parse(await kv.get("kb:index")).map(row => row.id), [alphaId, betaId]);
    // The migration records the old id as deprecated, so the following sync
    // clears that list. The sync after that writes nothing.
    await post(env, "/api/admin/sync-kb", {}, namedAdmin());
    puts = 0;
    const settled = await (await post(env, "/api/admin/sync-kb", {}, namedAdmin())).json();
    assert.equal(settled.puts, 0);
    assert.equal(puts, 0);
    assert.equal((await kv.get("kb:" + alphaId, "json")).body, alpha.body);
    assert.equal((await kv.get("kb:" + betaId, "json")).body, beta.body);
  });

  it("keeps Added dates when a skill sync is unchanged or reshuffled", async () => {
    const kv = memoryKv();
    let puts = 0;
    const orig = kv.put.bind(kv);
    kv.put = async (key, value) => { puts++; return orig(key, value); };
    await orig("skill:my-tasks", "When the user says my tasks: this is the previous instruction text.");
    await orig("skill-version:my-tasks", "1.0");
    let flip = false;
    const rows = {
      "my-tasks": {
        properties: {
          Skill: title("My Tasks"),
          Trigger: rich("my tasks:"),
          Instructions: rich("When the user says my tasks: list every open task for the user today."),
          Added: { date: { start: "2026-10-08" } },
          Version: rich("1.3"),
          "Applies to": rich("user"),
        },
      },
      clean: {
        properties: {
          Skill: title("Clean"),
          Trigger: rich("clean:"),
          Instructions: rich("When the user says clean: remove the sample rows from the queue."),
          Version: rich("1.0"),
        },
      },
    };
    const env = testEnv(kv, {
      fetch: async () => {
        const order = flip ? [rows.clean, rows["my-tasks"]] : [rows["my-tasks"], rows.clean];
        return new Response(JSON.stringify({ results: order, has_more: false }), { status: 200 });
      },
    });
    const first = await (await post(env, "/api/admin/sync-skills", {}, namedAdmin())).json();
    assert.equal(first.synced, 2);
    assert.equal(await kv.get("skill-added:my-tasks"), "2026-10-08");
    assert.equal(await kv.get("skill-added:clean"), "");
    assert.deepEqual(JSON.parse(await kv.get("skill-index")), ["my-tasks", "clean"]);
    const history = [...kv.store.keys()].filter(key => key.startsWith("skill-history:my-tasks:"));
    assert.equal(history.length, 1);
    flip = true;
    puts = 0;
    const second = await (await post(env, "/api/admin/sync-skills", {}, namedAdmin())).json();
    assert.equal(second.puts, 0);
    assert.equal(puts, 0);
    assert.equal(await kv.get("skill-added:my-tasks"), "2026-10-08");
    assert.equal(await kv.get("skill-added:clean"), "");
    assert.deepEqual(JSON.parse(await kv.get("skill-index")), ["my-tasks", "clean"]);
    assert.equal(await kv.get(history[0]), "When the user says my tasks: this is the previous instruction text.");
    assert.equal(JSON.parse(await kv.get("skill-record:my-tasks")).added, "2026-10-08");
  });

  it("marks a removed skill deprecated and keeps its Added date", async () => {
    const kv = memoryKv();
    let dropClean = false;
    const rows = [
      {
        properties: {
          Skill: title("My Tasks"),
          Trigger: rich("my tasks:"),
          Instructions: rich("When the user says my tasks: list every open task for the user today."),
          Added: { date: { start: "2026-10-08" } },
          Version: rich("1.3"),
        },
      },
      {
        properties: {
          Skill: title("Clean"),
          Trigger: rich("clean:"),
          Instructions: rich("When the user says clean: remove the sample rows from the queue."),
          Added: { date: { start: "2026-11-01" } },
          Version: rich("1.0"),
        },
      },
    ];
    const env = testEnv(kv, {
      fetch: async () => new Response(JSON.stringify({
        results: dropClean ? [rows[0]] : rows,
        has_more: false,
      }), { status: 200 }),
    });
    await post(env, "/api/admin/sync-skills", {}, namedAdmin());
    dropClean = true;
    const body = await (await post(env, "/api/admin/sync-skills", {}, namedAdmin())).json();
    assert.equal(body.synced, 1);
    assert.equal(body.deprecated, 1);
    assert.deepEqual(JSON.parse(await kv.get("skill-index")), ["my-tasks"]);
    assert.deepEqual(JSON.parse(await kv.get("skill-deprecated")), ["clean"]);
    assert.equal(await kv.get("skill-added:clean"), "2026-11-01");
    assert.equal(JSON.parse(await kv.get("skill-record:clean")).deprecated, true);
    assert.ok(await kv.get("skill:clean"));
  });

  it("requires an active license for the coordinator and keeps test sends in the test namespace", async () => {
    const kv = memoryKv();
    const revokedKey = "FL-REVOK-ED99";
    const testKey = "FL-TESTK-EY99";
    await kv.put("license:" + revokedKey, JSON.stringify(license({
      status: "revoked",
      coordinator_email: "r@example.com",
    })));
    await kv.put("test:license:" + testKey, JSON.stringify(license({ test: true })));
    await kv.put("skill-index", JSON.stringify(["my-tasks"]));
    await kv.put("skill-record:my-tasks", JSON.stringify({
      slug: "my-tasks",
      match: "my tasks:",
      version: "1.0",
      added: "2026-10-08",
      text: "When the user says my tasks: list the open work.",
      deprecated: false,
    }));
    const calls = [];
    const env = testEnv(kv, {
      fetch: async (url, init) => {
        calls.push(JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      },
    });

    const revoked = await post(env, "/api/coordinator", { key: revokedKey, email: "r@example.com" });
    assert.equal(revoked.status, 403);

    const registered = await post(env, "/api/coordinator", { key: testKey, email: "t@example.com" });
    assert.equal(registered.status, 200);
    const registeredBody = await registered.json();
    assert.deepEqual(registeredBody, { ok: true, test: true });
    assert.equal(JSON.stringify(registeredBody).includes(testKey), false);
    const stored = await kv.get("test:license:" + testKey, "json");
    assert.equal(stored.coordinator_email, "t@example.com");
    assert.equal(await kv.get("license:" + testKey), null);
    assert.equal(await kv.get("test:updates-unsub:" + stored.updates_unsub_token), testKey);
    assert.equal(await kv.get("updates-unsub:" + stored.updates_unsub_token), null);

    const broadcast = await post(env, "/api/admin/send-updates", { dry_run: false, date: "2026-10-15" }, namedAdmin());
    const broadcastBody = await broadcast.json();
    assert.equal(broadcastBody.sent, 0);
    assert.equal(broadcastBody.skipped.some(row => row.license_ending === "ED99" && row.reason === "inactive"), true);
    assert.equal(calls.length, 0);

    const targeted = await post(env, "/api/admin/send-updates", {
      dry_run: false,
      date: "2026-10-15",
      key: testKey,
    }, namedAdmin());
    const targetedBody = await targeted.json();
    assert.equal(targetedBody.sent, 1);
    assert.equal(targetedBody.emails[0].to, "t@example.com");
    assert.equal(JSON.stringify(targetedBody).includes(testKey), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text.includes(testKey), false);
    assert.equal(await kv.get("updates-sent:" + testKey), null);
    assert.ok(await kv.get("test:updates-sent:" + testKey));
  });

  it("moves malformed skill keys, drops retired and leftover kb keys, and stays quiet", async () => {
    const kv = memoryKv();
    const archiveBody = "When the user says archive: file that numbered task away now.";
    const automaticBody = "When the user says automatic: keep every saved report in one layout.";
    const queueBody = "When the user says grok bot queue: this retired row must not be stored.";
    const routeBody = "When the user says route: this other retired row must not be stored.";
    const secondArchive = "When the user says archive: a second row must not replace the first.";
    await kv.put("skill:archive:-<numbers>", archiveBody);
    await kv.put("skill-added:archive:-<numbers>", "2026-10-01");
    await kv.put("skill-version:archive:-<numbers>", "1.0");
    await kv.put("skill-record:archive:-<numbers>", JSON.stringify({ slug: "archive:-<numbers>" }));
    await kv.put("skill:automatic-(logit:)", automaticBody);
    await kv.put("skill-added:automatic-(logit:)", "");
    await kv.put("skill:retired", queueBody);
    await kv.put("skill-added:retired", "2026-10-08");
    await kv.put("skill-index", JSON.stringify(["archive:-<numbers>", "automatic-(logit:)", "retired"]));
    await kv.put("kb:kb001", "stale");
    await kv.put("kb:kb002", "stale");
    await kv.put("kb:kb003", "stale");
    await kv.put("license:" + KEY, JSON.stringify(license()));
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    let puts = 0;
    const origPut = kv.put.bind(kv);
    kv.put = async (key, value) => { puts++; return origPut(key, value); };
    const rows = [
      {
        properties: {
          Skill: title("Archive"),
          Trigger: rich("archive: <numbers>"),
          Instructions: rich(archiveBody),
          Version: rich("1.4"),
        },
      },
      {
        properties: {
          Skill: title("Archive again"),
          Trigger: rich("archive: <number>"),
          Instructions: rich(secondArchive),
          Version: rich("9.9"),
        },
      },
      {
        properties: {
          Skill: title("Automatic"),
          Trigger: rich("automatic (logit:)"),
          Instructions: rich(automaticBody),
          Version: rich("1.1"),
        },
      },
      {
        properties: {
          Skill: title("Unarchive"),
          Trigger: rich("unarchive: <number>"),
          Instructions: rich("When the user says unarchive: restore that numbered task."),
          Version: rich("1.0"),
        },
      },
      {
        properties: {
          Skill: title("grok-bot-queue (retired)"),
          Trigger: rich("retired"),
          Instructions: rich(queueBody),
          Version: rich("retired"),
        },
      },
      {
        properties: {
          Skill: title("route (retired)"),
          Trigger: rich("route:"),
          Instructions: rich(routeBody),
          Version: { select: { name: "Retired" } },
        },
      },
    ];
    let flip = false;
    const env = testEnv(kv, {
      fetch: async () => new Response(JSON.stringify({
        results: flip ? rows.slice().reverse() : rows,
        has_more: false,
      }), { status: 200 }),
    });
    let first;
    try {
      first = await (await post(env, "/api/admin/sync-skills", {}, namedAdmin())).json();
    assert.equal(first.ok, true);
    assert.equal(first.synced, 3);
    assert.equal(first.collisions.length, 1);
    assert.equal(first.collisions[0].slug, "archive");
    assert.equal(first.collisions[0].kept, "Archive");
    assert.equal(first.collisions[0].skipped, "Archive again");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /skill slug collision: "archive"/);
    assert.deepEqual(first.migrations.map(row => row.from + " -> " + row.to).sort(), [
      "archive:-<numbers> -> archive",
      "automatic-(logit:) -> automatic",
    ]);
    assert.equal(await kv.get("skill:archive"), archiveBody);
    assert.equal(await kv.get("skill-added:archive"), "2026-10-01");
    assert.equal(await kv.get("skill-version:archive"), "1.4");
    assert.equal(await kv.get("skill:automatic"), automaticBody);
    assert.equal(await kv.get("skill-added:automatic"), PREEXISTING_SKILL_ADDED);
    assert.equal(await kv.get("skill-added:unarchive"), "");
    assert.equal(await kv.get("skill:archive:-<numbers>"), null);
    assert.equal(await kv.get("skill-added:archive:-<numbers>"), null);
    assert.equal(await kv.get("skill-version:archive:-<numbers>"), null);
    assert.equal(await kv.get("skill-record:archive:-<numbers>"), null);
    assert.equal(await kv.get("skill:automatic-(logit:)"), null);
    assert.equal(await kv.get("skill:retired"), null);
    assert.equal(await kv.get("skill-added:retired"), null);
    assert.equal(await kv.get("kb:kb001"), null);
    assert.equal(await kv.get("kb:kb002"), null);
    assert.equal(await kv.get("kb:kb003"), null);
    assert.equal(await kv.get("skill:unarchive"), "When the user says unarchive: restore that numbered task.");
    const index = JSON.parse(await kv.get("skill-index"));
    assert.deepEqual(index, ["archive", "automatic", "unarchive"]);
    assert.deepEqual(JSON.parse(await kv.get("skill-deprecated") || "[]"), []);
    assert.equal((await kv.get("skill:archive")).includes(secondArchive), false);

    const envLive = testEnv(kv);
    const archive = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/archive?key=" + encodeURIComponent(KEY)), envLive);
    assert.equal(archive.status, 200);
    const automatic = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/automatic?key=" + encodeURIComponent(KEY)), envLive);
    assert.equal(automatic.status, 200);
    const fresh = await worker.fetch(new Request(
      "https://api.fleetlybots.com/api/skills/unarchive?key=" + encodeURIComponent(KEY)), envLive);
    assert.equal(fresh.status, 403);
    assert.equal((await fresh.json()).error, "membership_required");

    puts = 0;
    warnings.length = 0;
    flip = true;
    const second = await (await post(env, "/api/admin/sync-skills", {}, namedAdmin())).json();
    assert.equal(second.puts, 0);
    assert.equal(second.deleted, 0);
    assert.equal(puts, 0);
    assert.equal(second.collisions.length, 1);
    assert.equal(warnings.length, 1);
    assert.equal(await kv.get("skill-added:archive"), "2026-10-01");
    assert.equal(await kv.get("skill-added:automatic"), PREEXISTING_SKILL_ADDED);
    assert.equal(await kv.get("skill:archive"), archiveBody);
    } finally {
      console.warn = origWarn;
    }
  });
});

function page(id, properties) {
  return { id, properties };
}

async function seedCatalog(kv) {
  await kv.put("skill-index", JSON.stringify(["my-tasks", "clean"]));
  await kv.put("skill-record:my-tasks", JSON.stringify({
    slug: "my-tasks",
    match: "my tasks:",
    version: "1.3",
    added: "2026-10-08",
    text: "When the user says my tasks: list the open work.",
    deprecated: false,
  }));
  await kv.put("skill-record:clean", JSON.stringify({
    slug: "clean",
    match: "clean:",
    version: "1.0",
    added: "2030-01-01",
    text: "GATED_SECRET_INSTRUCTIONS for the clean skill.",
    deprecated: false,
  }));
}
