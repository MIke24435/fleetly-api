import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import worker, { sendHeldTrialKeys, trialKeyEmail } from "../worker.js";
import { makeEnv } from "../v1/harness.js";
import {
  TRIAL_KEY_EMAIL_FROM,
  TRIAL_KEY_EMAIL_HTML_DRAFT,
  TRIAL_KEY_EMAIL_HTML_DRAFT_NOTE,
  TRIAL_KEY_EMAIL_LOGO_URL_DEFAULT,
  TRIAL_KEY_EMAIL_PLACEHOLDER_KEY,
  TRIAL_KEY_EMAIL_SUBJECT_DEFAULT,
  TRIAL_KEY_EMAIL_TEXT_DRAFT,
  escapeTrialKeyEmailHtml,
  trialKeyEmailFromDraftHtml,
  trialKeyEmailFromDraftText,
} from "../trial-key-email.js";
import { TRIAL_KEY_EMAIL_LOGO_PATH } from "../email-lockup-bytes.js";

const HTML_FIXTURE = readFileSync(new URL("./fixtures/trial-license-email.html", import.meta.url), "utf8");
const TEXT_FIXTURE = readFileSync(new URL("./fixtures/trial-license-email.txt", import.meta.url), "utf8");
const LOGO_PNG = readFileSync(new URL("../public/email/fleetlybots-lockup.png", import.meta.url));
const PLACEHOLDER_KEY = "FL-SNAP0-TEST1";

function expectedHtml(fixture, key, logoUrl) {
  return trialKeyEmailFromDraftHtml(fixture, key, logoUrl);
}

function expectedText(fixture, key) {
  return trialKeyEmailFromDraftText(fixture, key);
}

describe("trial key email copy", () => {
  it("keeps the committed fixtures identical to the approved drafts", () => {
    assert.equal(HTML_FIXTURE, TRIAL_KEY_EMAIL_HTML_DRAFT);
    assert.equal(TEXT_FIXTURE, TRIAL_KEY_EMAIL_TEXT_DRAFT);
    assert.equal(HTML_FIXTURE.includes(TRIAL_KEY_EMAIL_HTML_DRAFT_NOTE.trim()), true);
    assert.equal(TEXT_FIXTURE.startsWith("Proposed sender (not approved):"), true);
    assert.equal(TEXT_FIXTURE.includes("Proposed subject (not approved):"), true);
  });

  it("renders HTML and text from the fixtures after only the allowed substitutions", () => {
    const mail = trialKeyEmail(PLACEHOLDER_KEY);
    assert.equal(mail.html, expectedHtml(HTML_FIXTURE, PLACEHOLDER_KEY, TRIAL_KEY_EMAIL_LOGO_URL_DEFAULT));
    assert.equal(mail.text, expectedText(TEXT_FIXTURE, PLACEHOLDER_KEY));
    assert.equal(mail.html.includes("Production draft"), false);
    assert.equal(mail.html.includes("For review only"), false);
    assert.equal(mail.html.includes("Not sent."), false);
    assert.equal(mail.text.startsWith("Welcome to FleetlyBots."), true);
    assert.equal(mail.text.includes("Proposed sender"), false);
    assert.equal(mail.text.includes("Proposed subject"), false);
    assert.equal(mail.html.includes(TRIAL_KEY_EMAIL_PLACEHOLDER_KEY), false);
    assert.equal(mail.text.includes(TRIAL_KEY_EMAIL_PLACEHOLDER_KEY), false);
    assert.equal(mail.html.includes(PLACEHOLDER_KEY), true);
    assert.equal(mail.text.includes(PLACEHOLDER_KEY), true);
    assert.equal(mail.html.includes('src="' + TRIAL_KEY_EMAIL_LOGO_URL_DEFAULT + '"'), true);
    assert.equal(mail.html.includes("fleetlybots-lockup-email.png"), false);
    assert.equal(mail.html.includes("[GAP"), false);
    assert.equal(mail.text.includes("[GAP"), false);
    assert.equal(mail.html.includes("Authorization: Bearer"), false);
    assert.equal(mail.text.includes("Authorization: Bearer"), false);
    assert.equal(mail.html.includes("https://fleetlybots.com/setup"), true);
    assert.equal(mail.text.includes("https://fleetlybots.com/setup"), true);
    assert.equal(mail.html.includes("Free, $0: any 2 AIs, 30 tasks a month, 30-day history, basic quota board."), true);
    assert.equal(mail.text.includes("Free, $0: any 2 AIs, 30 tasks a month, 30-day history, basic quota board."), true);
    assert.equal(mail.html.includes("Premium, $11/month or $108/year:"), true);
    assert.equal(mail.text.includes("Premium, $11/month or $108/year:"), true);
    assert.equal(mail.from, TRIAL_KEY_EMAIL_FROM);
    assert.equal(mail.subject, TRIAL_KEY_EMAIL_SUBJECT_DEFAULT);
    assert.equal(mail.text.length > 0, true);
  });

  it("escapes every interpolated HTML value", () => {
    const key = `FL-A&B<"'>`;
    const logo = `https://mcp.fleetlybots.com/assets/email/fleetlybots-lockup.png?x="&y='`;
    const mail = trialKeyEmail(key, { TRIAL_KEY_EMAIL_LOGO_URL: logo });
    assert.equal(mail.html.includes(key), false);
    assert.equal(mail.html.includes(escapeTrialKeyEmailHtml(key)), true);
    assert.equal(mail.html.includes('src="' + logo + '"'), false);
    assert.equal(mail.html.includes('src="' + escapeTrialKeyEmailHtml(logo) + '"'), true);
    assert.equal(mail.text.includes(key), true);
  });

  it("uses subject and logo URL config when set", () => {
    const mail = trialKeyEmail(PLACEHOLDER_KEY, {
      TRIAL_KEY_EMAIL_SUBJECT: "Custom trial subject",
      TRIAL_KEY_EMAIL_LOGO_URL: "https://cdn.example.com/lockup.png",
    });
    assert.equal(mail.subject, "Custom trial subject");
    assert.equal(mail.html.includes('src="https://cdn.example.com/lockup.png"'), true);
    assert.equal(mail.html, expectedHtml(HTML_FIXTURE, PLACEHOLDER_KEY, "https://cdn.example.com/lockup.png"));
  });

  it("serves the bundled logo PNG with long cache headers", async () => {
    const res = await worker.fetch(new Request("https://mcp.fleetlybots.com" + TRIAL_KEY_EMAIL_LOGO_PATH));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.equals(LOGO_PNG), true);
    assert.equal(body.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  });

  it("sends the approved sender, subject, HTML, and text with no Reply-To", async () => {
    const { env } = await makeEnv();
    const sent = [];
    env.RESEND_API_KEY = "re_test";
    env.fetch = async (url, init) => {
      sent.push({ url: String(url), body: init && init.body ? String(init.body) : "" });
      return new Response("{}", { status: 200 });
    };
    await worker.fetch(new Request("https://mcp.fleetlybots.com/api/signup", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.70" },
      body: JSON.stringify({ email: "copy-send@example.com", name: "Copy User" }),
    }), env);
    await env.LICENSES.put("trial-release:hands-free-polling", "on");
    const result = await sendHeldTrialKeys(env, { now: new Date("2027-01-02T17:00:00.000Z"), dryRun: false });
    assert.equal(result.sent, 1);
    assert.equal(sent.length, 1);
    const payload = JSON.parse(sent[0].body);
    const key = await env.LICENSES.get("license-email:copy-send@example.com");
    const expected = trialKeyEmail(key, env);
    assert.equal(payload.from, "FleetlyBots <hello@fleetlybots.com>");
    assert.equal(payload.subject, "Your FleetlyBots 30-day free Premium trial key");
    assert.equal(payload.html, expected.html);
    assert.equal(payload.text, expected.text);
    assert.equal(payload.html, expectedHtml(HTML_FIXTURE, key, TRIAL_KEY_EMAIL_LOGO_URL_DEFAULT));
    assert.equal(payload.text, expectedText(TEXT_FIXTURE, key));
    assert.equal(Object.prototype.hasOwnProperty.call(payload, "reply_to"), false);
    assert.equal(payload.html.includes("Authorization: Bearer"), false);
    assert.equal(payload.text.includes("Authorization: Bearer"), false);
    assert.equal(payload.html.includes("[GAP"), false);
    assert.equal(payload.text.includes("[GAP"), false);
  });
});
