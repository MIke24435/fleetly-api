import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../worker.js";
import { ADMIN_KEY, makeEnv } from "../v1/harness.js";
import { SERVER_INSTRUCTIONS, toolDefinitions } from "../v1/mcp.js";
import { formatToolText } from "../v1/version.js";
import {
  charLen,
  formatEt,
  plainReply,
  preservePlain,
  quotaLine,
  QUOTA_LEGEND,
  sanitizeInline,
  taskLegend,
  taskRowLine,
  wrapPlain,
} from "../v1/reply.js";

const KEY_A = "FL-REPLY-AAAA";
const KEY_B = "FL-REPLY-BBBB";

function licenseRecord(overrides) {
  return Object.assign({
    email: "buyer@example.com",
    name: "Buyer",
    status: "active",
    plan: "membership",
    purchased: "2026-10-08",
    created: "2026-10-08T00:00:00.000Z",
  }, overrides || {});
}

async function register(env, key) {
  await env.LICENSES.put("license:" + key, JSON.stringify(licenseRecord()));
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/api/v1/admin/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ key }),
  }), env);
  return res.json();
}

async function rpc(env, key, method, params) {
  const res = await worker.fetch(new Request("https://mcp.fleetlybots.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || {} }),
  }), env);
  const body = await res.json();
  const text = body.result && body.result.content ? body.result.content[0].text : "";
  return { status: res.status, body, text, isError: !!(body.result && body.result.isError) };
}

function mcp(env, key, name, args) {
  return rpc(env, key, "tools/call", { name, arguments: args || {} });
}

function assertPhone(text) {
  assert.match(text, /^\*\*Fleetly · [^*\n]+\*\*/);
  assert.equal(text.includes("|"), false, text);
  assert.equal(text.includes("`"), false, text);
  assert.equal(text.includes("Page:"), false, text);
  assert.equal(/\[[^\]]+\]\([^)]+\)/.test(text), false, text);
  assert.equal(/<\/?[a-z][^>\n]*>/i.test(text), false, text);
  assert.equal(/&(?:amp|lt|gt|quot|nbsp);/i.test(text), false, text);
  assert.equal(text.includes("Notion"), false, text);
  assert.equal(text.includes("AgentMail"), false, text);
  for (const line of text.split("\n")) {
    assert.equal(line.startsWith(" "), false, JSON.stringify(line));
    assert.equal(line.startsWith("#"), false, line);
    assert.equal(/^[-*] /.test(line), false, line);
    const bareUrl = /^https?:\/\/\S+$/.test(line);
    if (!bareUrl) assert.ok(charLen(line) <= 60, charLen(line) + " " + line);
  }
  assert.match(text, /Server \d+ ms · /);
  assert.match(text, /\n\nNext: /);
}

describe("phone-first replies", { concurrency: false }, () => {
  it("formats Eastern time and quota lines without a table", () => {
    assert.equal(formatEt("2026-12-14T00:00:00.000Z"), "7:00 PM ET");
    assert.equal(formatEt("2026-07-14T16:30:00.000Z"), "12:30 PM ET");
    assert.equal(quotaLine({ name: "Gemini", pct: null }), "Gemini: no reading yet ⚪");
    const live = quotaLine({
      name: "Claude",
      pct: 50,
      asOf: "2026-12-14T00:00:00.000Z",
      stale: false,
    });
    assert.equal(live, "Claude: 50% used, updated 7:00 PM ET 🟢");
    assert.equal(QUOTA_LEGEND, "🟢 <70% · 🟡 70–89% · 🔴 90%+ · ⚪ stale");
    const tasks = taskRowLine({ status: "inbox", taskNo: 4, title: "Draft the memo", who: "Claude" });
    assert.match(tasks, /^🔵 #4 Draft the memo · Claude · inbox$/);
    assert.equal(taskLegend(["inbox"]), "");
    assert.equal(taskLegend(["inbox", "working"]), "🔵 inbox · 🟡 working");
  });

  it("drops the version line and the page link, and stamps read versus action time", () => {
    const now = "2026-12-14T00:00:00.000Z";
    const read = formatToolText({
      summary: plainReply("Help", ["1. quota board · how full each AI is now"]),
      link: "https://mcp.fleetlybots.com/app/tasks",
      version: "Fleetly 1.0",
      elapsedMs: 12,
      read: true,
      now,
    });
    assertPhone(read);
    assert.match(read, /Server 12 ms · Updated 7:00 PM ET/);
    assert.equal(read.includes("Fleetly 1.0"), false);
    const action = formatToolText({
      summary: plainReply("Queued", ["Queued task 1 for Claude."]),
      link: "https://mcp.fleetlybots.com/app/t/1",
      version: "Fleetly 1.1 beta",
      elapsedMs: 4,
      read: false,
      now,
    });
    assertPhone(action);
    assert.match(action, /Server 4 ms · 7:00 PM ET/);
    assert.equal(action.includes("Updated"), false);
    assert.match(action, /^\*\*Fleetly · Queued\*\*/);
  });

  it("keeps tools/list and the echo rule byte-stable across calls and keys", async () => {
    const first = JSON.stringify(toolDefinitions());
    const second = JSON.stringify(toolDefinitions());
    assert.equal(first, second);
    assert.equal(first.includes("2026"), false);
    assert.ok(SERVER_INSTRUCTIONS.length <= 512);
    const head = SERVER_INSTRUCTIONS.slice(0, 512);
    assert.match(head, /verbatim and as-is/);
    assert.match(head, /Do not reformat it/);
    assert.match(head, /Do not add tables/);
    assert.match(head, /Do not add code blocks/);
    assert.match(head, /Do not add commentary or analysis/);

    const { env } = await makeEnv();
    await register(env, KEY_A);
    await register(env, KEY_B);
    const lists = [];
    const notes = [];
    for (const key of [KEY_A, KEY_A, KEY_B]) {
      const listed = await rpc(env, key, "tools/list");
      lists.push(JSON.stringify(listed.body.result.tools));
      const init = await rpc(env, key, "initialize");
      notes.push(init.body.result.instructions);
      assert.equal(init.body.result.instructions, SERVER_INSTRUCTIONS);
    }
    assert.equal(lists[0], lists[1]);
    assert.equal(lists[0], lists[2]);
    assert.equal(lists[0], first);
    assert.equal(notes[0], notes[1]);
    assert.equal(notes[0], notes[2]);
  });

  it("renders quota, tasks, help, roster, results, and confirmations for the phone", async () => {
    const { env } = await makeEnv();
    await register(env, KEY_A);
    const muse = await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Muse", plan: "free" });
    const claude = await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Claude", plan: "pro" });
    await mcp(env, KEY_A, "fleet", { action: "onboard", vendor: "Gemini", plan: "pro" });
    assertPhone(muse.text);
    assertPhone(claude.text);
    assert.match(claude.text, /^\*\*Fleetly · Onboard\*\*/);
    assert.match(claude.text, /Onboarded Claude/);
    assert.match(claude.text, /Key shown once/);
    const key = claude.text.match(/FC-[A-Z0-9]{5}-[A-Z0-9]{5}/)[0];

    const roster = await mcp(env, KEY_A, "fleet", { action: "roster" });
    assertPhone(roster.text);
    assert.match(roster.text, /^\*\*Fleetly · Roster\*\*/);
    assert.match(roster.text, /Claude · pro · active/);
    assert.match(roster.text, /Muse · free · active/);
    assert.ok(roster.text.indexOf("Claude") < roster.text.indexOf("Gemini"));
    assert.ok(roster.text.indexOf("Gemini") < roster.text.indexOf("Muse"));

    const help = await mcp(env, KEY_A, "help", {});
    assertPhone(help.text);
    assert.match(help.text, /^\*\*Fleetly · Help\*\*/);
    assert.match(help.text, /1\. quota board · how full each AI is now/);
    assert.match(help.text, /2\. my tasks · see what is open right now/);
    assert.match(help.text, /3\. onboard · add an AI to the fleet/);
    assert.match(help.text, /4\. roster · see which AIs are connected/);
    assert.match(help.text, /5\. help · show these commands again/);
    assert.equal(help.text.includes("connection_id"), false);
    assert.equal(help.text.includes("task_no"), false);
    assert.equal(help.text.includes("tasks.list"), false);

    const queued = await mcp(env, KEY_A, "tasks", {
      action: "queue",
      request: "Draft the memo",
      assigned_ai: "Claude",
    });
    assertPhone(queued.text);
    assert.match(queued.text, /^\*\*Fleetly · Queued\*\*/);
    assert.match(queued.text, /Queued task 1 for Claude/);
    assert.equal(queued.text.includes("Updated"), false);

    const mine = await mcp(env, key, "my tasks", {});
    assertPhone(mine.text);
    assert.match(mine.text, /^\*\*Fleetly · My Tasks\*\*/);
    assert.match(mine.text, /1 task for Claude/);
    assert.match(mine.text, /🔵 #1 Draft the memo · Claude · inbox/);

    const claimed = await mcp(env, key, "tasks", { action: "claim", task_no: 1 });
    assertPhone(claimed.text);
    assert.match(claimed.text, /^\*\*Fleetly · Claimed\*\*/);
    assert.match(claimed.text, /Claimed task 1/);

    const done = await mcp(env, key, "tasks", { action: "complete", task_no: 1, result_md: "Memo is ready" });
    assertPhone(done.text);
    assert.match(done.text, /^\*\*Fleetly · Completed\*\*/);
    assert.match(done.text, /Completed task 1/);

    const results = await mcp(env, KEY_A, "results", {});
    assertPhone(results.text);
    assert.match(results.text, /^\*\*Fleetly · Results\*\*/);
    assert.match(results.text, /Memo is ready/);
    assert.match(results.text, /🟢 #1 Memo is ready · Claude · done/);

    await mcp(env, KEY_A, "usage", { action: "log", vendor: "Muse", pct_used: 95 });
    await mcp(env, KEY_A, "usage", { action: "log", vendor: "Claude", pct_used: 50 });
    const board = await mcp(env, KEY_A, "quota board", {});
    assertPhone(board.text);
    assert.match(board.text, /^\*\*Fleetly · Quota Board\*\*/);
    assert.match(board.text, /Claude: 50% used, updated \d{1,2}:\d{2} [AP]M ET 🟢/);
    assert.match(board.text, /Gemini: no reading yet ⚪/);
    assert.match(board.text, /Muse: 95% used, updated \d{1,2}:\d{2} [AP]M ET 🔴/);
    assert.match(board.text, /🟢 <70% · 🟡 70–89% · 🔴 90%\+ · ⚪ stale/);
    const claudeAt = board.text.indexOf("Claude:");
    const geminiAt = board.text.indexOf("Gemini:");
    const museAt = board.text.indexOf("Muse:");
    assert.ok(claudeAt >= 0 && claudeAt < geminiAt && geminiAt < museAt);
  });
});

describe("linear reply cleaner", () => {
  it("keeps the same mark stripping on ordinary text", () => {
    assert.equal(sanitizeInline("See [docs](https://example.com) now"), "See docs https://example.com now");
    assert.equal(sanitizeInline("![alt](http://x) tail"), "tail");
    assert.equal(sanitizeInline("A <b>bold</b> word"), "A bold word");
    assert.equal(sanitizeInline("a|b||c"), "a · b · · c");
    assert.equal(sanitizeInline("## Title"), "Title");
    assert.equal(sanitizeInline("- item"), "item");
    assert.equal(sanitizeInline("> quote"), "quote");
    assert.equal(sanitizeInline("use `code` here"), "use code here");
    assert.equal(sanitizeInline("a&amp;b&#39;c"), "a b'c");
    assert.equal(sanitizeInline("a\u202eb\u007fc\u0001"), "abc");
  });

  it("cleans a 200k adversarial line in linear time", () => {
    const samples = [
      "[".repeat(200000),
      "![".repeat(100000),
      "<a".repeat(100000),
    ];
    for (const sample of samples) {
      const start = performance.now();
      const cleaned = sanitizeInline(sample);
      const preserved = preservePlain(sample);
      const wrapped = wrapPlain(sample);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 200, elapsed + "ms for " + sample.slice(0, 2));
      assert.equal(cleaned, sample);
      assert.equal(preserved.length, 1);
      assert.equal(preserved[0], sample);
      assert.ok(wrapped.length >= 1);
    }
  });
});
