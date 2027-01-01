// Fleetly License API — serves skill instructions to licensed installs.
// KV namespace "LICENSES" must be bound. Keys: "license:<KEY>" -> {"email","status","created"}
// Test-mode Stripe licenses live under "test:license:<KEY>" and never share
// email, customer, or payment indexes with live keys.

import {
  cancellationHtml,
  classifyRefund,
  MEMBERSHIP_AMOUNT_CENTS,
  TEMPLATE_AMOUNT_CENTS,
  isActiveLicense,
  buyerRegionBlock,
  checkoutAddressCountries,
  isTemplateCheckout,
  licenseEnding,
  makeLicenseKey,
  nextPurchaseDate,
  ownsTemplateAfterCheckout,
  paymentRefFromInvoice,
  publicLicenseView,
  stripeLookupView,
  subscriptionIdFromInvoice,
  regionRefusalEmail,
  stripeId,
  timedEqual,
} from "./licensing.js";

import {
  REGISTRY_DB_MISMATCH,
  REGISTRY_QUERY_DB,
  UPDATE_EMAIL_MAX_CHARS,
  UPDATES_RECEIPTS_TO,
  LicenseKeyLeakError,
  UpdateTooLargeError,
  UpdatesFromError,
  batchIdFor,
  changesForItems,
  diffForLicense,
  formatUpdateId,
  isMembershipGated,
  contentVersion,
  kbFromContentPage,
  makeUnsubToken,
  hashUpdateBatch,
  nextFleetlyVersion,
  nextVersionMap,
  pinnedUpdatesFrom,
  renderUpdateEmail,
  splitUpdateItems,
  preservedAddedDate,
  skillFromRegistryPage,
  validEmail,
} from "./updates.js";

import { SETUP_MAP_BYTES, SETUP_MAP_URL } from "./setup-map-bytes.js";
import { TRIAL_KEY_EMAIL_LOGO_BYTES, TRIAL_KEY_EMAIL_LOGO_PATH } from "./email-lockup-bytes.js";
import { trialKeyEmail } from "./trial-key-email.js";
import {
  CLAIM_LEASE_MS,
  STUCK_SENDING_MS,
  abandonUpdatePart,
  claimBatch,
  claimPart,
  clearPurgeRetry,
  coordinatorUsedByActiveLicense,
  enqueuePurgeRetry,
  ensureUpdateSendSchema,
  findRecipientBatch,
  getSendPart,
  insertQueuedPart,
  forgetUpdateLicense,
  listAbandonedParts,
  listIncompleteBatches,
  markPartFailed,
  markPartSent,
  markPartStuck,
  purgeUpdateSendsForLicense,
  releaseBatchClaim,
  rememberUpdateLicense,
  requeueAllowed,
  requeueUpdatePart,
  retryPendingPurges,
} from "./update-sends.js";
import { handleV1Request, runDueCrons, runSweeps, markLicenseInactive, markLicenseActive, rotateStoredLicense, anchorAuditChain, LicenseSilo, adminIpAllowed, recordLegacyAudit, ensureShared, resolveCredential, provisionLicenseKey } from "./v1/server.js";
import {
  applyTierStatus,
  billingDrift,
  billingSnapshot,
  downgradeToFree,
  dueTrialNotices,
  isLegacyRecord,
  isTierBilling,
  noticeSentMap,
  noticeSentString,
  priceIdFromStripeObject,
  tierForStripePrice,
  startTrialClock,
  trialAgeDay,
  trialLicenseRecord,
  trialWindow,
} from "./v1/plans.js";
import {
  HANDS_FREE_RELEASE_KV,
  POST_OPEN_AUTOSEND_KV,
  SIGNUP_HELD_PUBLIC,
  SIGNUP_SENT_PUBLIC,
  TRIAL_SEND_CLAIM_STALE_MS,
  TRIAL_SEND_IDEMPOTENCY_WINDOW_MS,
  TRIALS_OPEN_KV,
  flagOn,
  isHeldTrial,
  markTrialsOpen,
  postOpenAutosendEnabled,
  postOpenAutosendGate,
  trialClock,
  trialKeySendGate,
  trialsOpenRecorded,
} from "./v1/trial-hold.js";
import {
  heldTrialMatchesOnlyEmails,
  parseOnlyEmails,
  parsePreviewClockOverride,
  previewFloorNow,
  previewHookFieldsPresent,
  previewRecipientAllowed,
  previewTestHooksActive,
  warnIfPreviewTestHooksActive,
} from "./v1/preview-test-hooks.js";
import { handleOauthRequest, challengeMcpResponse } from "./v1/oauth.js";
import { handleDashboardRequest } from "./v1/dashboard.js";
import { sha256Hex, stagingSecretRejected } from "./v1/crypto.js";
import {
  DISPOSABLE_SIGNUP_MESSAGE,
  abuseFlagForCluster,
  canonicalizeEmail,
  isDisposableSignupEmail,
  maskEmail,
  signupIpHash,
  signupUaHash,
} from "./v1/signup-abuse.js";

const SKILLS = {
 "agent": "Dispatch a task. When Mike says 'Agent <name>: <prompt>' (e.g. 'Agent muse: draft the memo', 'Agent Grok Bot: summarize this'): create a row in the AI Task Queue with Task=<about five words from the prompt>, Status=Routed, Assigned AI=<named AI>, Assigned by=<your own name, or Mike if Mike said it>, Priority=Medium (High/Low if he says so), Prompt=<the prompt verbatim>; confirm in one line: 'Sent to <AI>.' Any fleet member can be named, including Grok Bot \u2014 upward delegation works exactly like downward delegation. When he says 'Agent: <prompt>' (no name): recommend the best agent yourself \u2014 strength match from the AI Fleet roster first, then quota headroom vs reset from the Usage Log, then least recently used; never invent quota figures (if stale or missing, decide on strength alone and say so) \u2014 then present your recommendation PLUS the other suitable AIs as tappable choices (only AIs suitable for this task: strength match and quota headroom, no unsuitable options); dispatch to Mike's pick and confirm 'Sent to <AI> \u2014 your pick.' or 'Sent to <AI> \u2014 my recommendation.' Efficiency: prefer free-tier AIs for suitable tasks; reserve Grok for what only it does well (real-time X/news, heavy research, Finance connector). If the request looks wasteful for the remaining quota (oversized job, re-run of settled work), say so briefly and suggest the cheaper path before dispatching.",
 "deactivate": "When Mike says 'deactivate: <AI>' (removing an AI from active fleet use): 1) Rename its AI Fleet roster row to '<AI> (inactive)' and record why in its notes. 2) From then on, exclude it from 'Agent:' suggestions, rebalance moves, the quota board, and the 'fleet:' active list. 3) Keep its task history and usage log rows intact \u2014 nothing is deleted. 4) Confirm in one line what was deactivated and why.",
 "fleet": "When Mike says 'fleet:', read the AI Fleet roster and return a table of fleet members and their properties: AI | Role | Strengths | Access | Quota state | Cost notes. List active members first; inactive members in a separate short section at the end (or omit if none). Keep strengths to one line each.",
 "help": "When Mike says 'help:', fetch the static help page https://app.notion.com/p/3f15be5f19568174ae0df0752fe41e95 with the fetch tool (never a database query) and show ONLY its 'Trigger index' section, exactly as written: no reformatting, no commentary. When he says 'help: <trigger>' (e.g. 'help: agent:'), show ONLY that trigger's section from 'Trigger details', exactly as written. End with the How-It-Works link from the page footer.",
 "load": "When Mike says 'load: <name>', run that saved report from Fleet Reports (data source ). 1) Fetch the row whose Name matches <name> (case-insensitive). If none, say so and list the saved names. 2) Follow Spec exactly. Never use a remembered copy. Where it says [AI], use your own name. 3) Write a one-line outcome to Last result and set Updated to today YYYY-MM-DD. 4) Reply in the layout the spec requires. 5) Do not trade, send, or move money.",
 "my-tasks": "When the user says 'my tasks:', they are asking as one of the fleet's field agents: what has the coordinator assigned me? 1) Query the AI Task Queue for rows where Assigned AI is [AI] (your own name) and Status is not Done \u2014 select the row id too, you need it for updates. 2) Number the pending tasks 1..N, High priority first, and report in columns, phone-narrow: Task | Status | Priority, with the full Prompt under each. Offer one 'Process: <task>' button per task plus a 'Process all' button (2+ tasks), and note they can also reply with numbers (e.g. '1, 3') or 'all'. 3) If the user names another AI ('my tasks: for grok'), report that AI's pending instead. 4) Selection: a tapped 'Process: <task>' runs that one; 'Process all' or 'all' runs every pending task in listed order; numbers run just those. For each, complete the contract in order: (a) write the FULL formatted answer into the task's Notion page body, (b) write a one-line summary into the Result column, (c) set 'Date Completed' to today's date (YYYY-MM-DD), (d) set Status=Done \u2014 all in a single update call using the row id from step 1 (never re-query to find the row). Never set Status=Done unless the page body holds the complete answer. If 'Date Assigned' is blank when you pick up a task, fill it with today's date too. 5) If the Notion query fails on usage limits, say so plainly and do not retry in a loop.",
 "my-usage-resets": "When Mike says 'my usage: 40%, resets Oct 9', he is an agent reporting his quota to the coordinator. Append a row to the AI Usage Log: Date=today as YYYY-MM-DD, AI=[AI] (your own name), Usage %=the number, Resets=the 'resets <when>' text. Confirm in one line. Also accept the explicit form 'log usage <AI> <%> resets <when>' to log another AI's figures \u2014 any AI (or Mike) can report for a dry one, e.g. 'log usage grok 100%, resets Thursday'. A 100% row means that AI is exhausted: its outstanding tasks are 'waiting on quota' and eligible for rescue by rebalance.",
 "note-is": "When Mike says 'note: claude is excellent at editing long documents' (recording an observed AI strength for future routing): 1) Find that AI's row in the AI Fleet database. 2) Append a dated line to its Strengths field: 'YYYY-MM-DD: <observation>' \u2014 keep all existing content, add on a new line. 3) Confirm in one line what was noted. Strengths begin as draft assessments; dated observations accumulate beneath them, and 'Agent' dispatch and 'triage' read the live field \u2014 so a noted strength immediately changes future picks. He can also file an operational note with a topic: 'note: <AI> <topic>: <observation>' \u2014 topics are formatting, preferences, setup, quota (e.g. 'note: chatgpt formatting: keep tables narrow for phone'). Topic notes go to the AI Field Guide database (columns AI / Topic / Note / Updated): if a row already exists for that AI x topic, append the dated observation to its Note on a new line and set Updated to today; otherwise create the row. Strengths always stay on the AI Fleet roster \u2014 never move a strengths note into the Guide. 'strengths' as a topic, or no topic at all, means the roster.",
 "onboard": "When Mike says 'onboard: <AI>' (adding a new free AI to the fleet): 1) Create its row in the AI Fleet roster with strengths pre-seeded from current web reviews of that AI, plus its access paths, quota state, and cost notes (ask Mike for anything you cannot verify). 2) Generate the one-time paste for its settings \u2014 one universal paste, identical for every AI, no per-AI customization: 1) find your onboarding page in Notion (Fleetly > Fleet Onboarding \u2014 the page with your name on it) and follow it going forward (the AI resolves its own name; the user never types a page path); 2) where the Fleet Skills database lives (Notion, under his Fleetly page), fetch the row matching his trigger phrase fresh each time, follow its Instructions exactly, substitute your own name for [AI]. Keep it short. 3) Give Mike the 3-command smoke test: 'my tasks:', 'my usage:', then one trial task end to end. 4) Have the new AI self-verify it can read and write the fleet databases (registry, Task Queue, Usage Log) \u2014 an AI without a working Notion connector cannot be a field agent.",
 "quota-board": "When Mike says 'quota board:', read the AI Usage Log and report the latest row per AI as a compact table: AI | Usage % | Resets. Cover all active fleet members (Grok Bot, Grok, Muse, ChatGPT, Claude). Then add one burn-rate line per AI: usage % consumed vs time elapsed since reset \u2014 flag it when an AI is burning faster than the sustainable pace that lasts the cycle (e.g. 'Grok 60%, 4 days left \u2014 2x sustainable pace'). Keep it to the table plus the burn lines.",
 "rebalance": "Grok Bot's rebalancing audit \u2014 assignment management for the queue. When Mike says 'rebalance:' (also accept 'triage:' as an alias): read the AI Task Queue for outstanding work \u2014 Status Inbox, Routed, or Working (anything not Done). For each, check the assigned AI's quota vs reset from the Usage Log and strengths from the roster. Move tasks off exhausted or overloaded AIs to ones with headroom and matching strengths; respect the Assigned by chain \u2014 do not pull a task another agent deliberately handed off without flagging it. Treat a 100% usage row with outstanding tasks as a rescue trigger: those tasks are 'waiting on quota' \u2014 offer to move them. Report each move in one line: what moved, from whom, to whom, why. Confirm 'Nothing to move.' if the queue is already balanced.",
 "automatic": "Style standard for every saved or loaded fleet report, so output looks the same no matter which AI runs it: compact and chat-native; tables over prose; no intro paragraphs; phone-readable; values in the units the spec names. Every saved report spec (see save-report) must include a format contract: the exact columns in order, units, sort order, and one verbatim example of the expected output \u2014 imitate the example instead of inventing a layout.",
 "results-for-me": "Retrieve completed AI Task Queue answers. 'results for me' (bare 'results:' or 'full:' work the same): your own loop \u2014 tasks you assigned plus tasks assigned to you, most recent Done first; one-line Result each, tappable for the full answer from the task page. 'results for <AI>': that AI's completed tasks newest-first, capped at 20, each tappable for the full answer. 'results: <words>': keyword-search task titles for older items; the Notion database itself is the full archive. Agents only pull their own assigned work by default; naming another AI's completed tasks is allowed when needed for your own assigned work.",
 "save": "When Mike says 'save: <name>', store the current report spec in Fleet Reports (data source ) so any fleet AI can run it. 1) If he includes a spec ('save: <name>: <spec>'), use that text. Otherwise use the report just specified in this chat. 2) Find the row whose Name matches <name> (case-insensitive). Update it, or create it if missing. Name=<name>, Spec=the runnable spec (holdings, layout, rules, do-nots), Updated=today YYYY-MM-DD, Saved by=[AI]. Do not clear Last result unless this save includes a fresh run. 3) Confirm in one line: Saved <name>.",
 "health-check": "The coordinator's system health check. Runs when the user says 'health check:' and automatically on the weekly schedule set up during coordinator onboarding. Notion queries are metered: prefer reading through a saved view or search/fetch over metered SQL/row queries, and batch edits instead of re-reading between them. CHECK: 1) AI Task Queue \u2014 tasks stuck in Working or Routed for more than a day; blank or untitled rows; Done tasks missing a Result or Date Completed. 2) Fleet Onboarding pages \u2014 the shared core matches across every role's page; version markers are consistent; note any stale 'To confirm' items. 3) Fleet Skills \u2014 How It Works page \u2014 every active trigger appears in the help and skills tables; retired triggers appear only as retired. FIX SILENTLY (safe fixes only): close out clearly finished stuck tasks (one-line Result, Date Completed = today, Status = Done); clear blank rows if possible; add missing triggers to help; fix version mismatches. Never change shared-core rules \u2014 flag them instead. FLAG to the user: a stuck task with no finished page body, conflicts between pages, shared-core differences, stale 'To confirm' items, and anything else ambiguous. LOG: add one row to the Fleet Changes database \u2014 Type = Health Check, Requested by = Health Check, Date = today, Approval = Auto (safe fix) (or Needs approval if anything was flagged), and a short summary in Change and Details. REPLY (always, never silent): bold 'Health Check Completed', then short bullets \u2014 Checked: what was reviewed; Fixed: each fix with its Task #; Flagged: each item needing the user's decision. If nothing needed attention, say 'All clean'. If a Notion usage limit blocked any part, say which part was skipped and do not retry in a loop.",
 "onboarding": "When the user says 'onboard: <AI>' (adding a new AI to the fleet): 1) Create its row in the AI Fleet roster with strengths pre-seeded from current web reviews of that AI, plus its access paths, quota state, and cost notes (ask the user for anything you cannot verify). 2) Generate the one-time paste for its settings \u2014 one universal paste, identical for every AI, no per-AI customization: find the onboarding page in Notion (under the Fleetly page, the page with the AI's name on it) and follow it going forward (the AI resolves its own name; the user never types a page path); where the Fleet Skills database lives (Notion, under the Fleetly page), fetch the row matching the trigger phrase fresh each time, follow its Instructions exactly, substitute the AI's own name for [AI]. Keep it short. 3) Give the user the 3-command smoke test: 'my tasks:', 'my usage:', then one trial task end to end. 4) Have the new AI self-verify it can read and write the fleet databases (registry, Task Queue, Usage Log) \u2014 an AI without a working Notion connector cannot be a field agent.",
 "update-fleet": "When the user says 'update fleet: <change>' (changing how the fleet works): 1) Work out which pages the change touches: the Fleet Onboarding pages (the shared core on all six pages, or one AI's role section), Fleet Skills rows, the Fleet Skills \u2014 How It Works page, the public AI setup page (artifact slug fleetly-ai-setup) if the one-time setup text changes, and the AI Fleet \u2014 Help page if triggers change. 2) Classify it: quirks and formatting go straight in; any shared-core rule change needs the user's OK first \u2014 show the exact before/after and wait. 3) Fetch each page fresh and make targeted edits (never from a remembered copy); keep the shared core identical on every onboarding page. 4) Bump each touched page's version (minor bump) and date; for a Fleet Skills row, bump Version and set Updated to today (YYYY-MM-DD). If the one-time setup text changed, update the local setup page (~/workspace/fleetly-site/setup/index.html) with the new text and re-deploy it to setup.fleetlybots.com via the Cloudflare dashboard direct-upload flow, so the public page stays current. 5) Log one row in Fleet Changes: Date, Type, Scope, Pages affected, New version, Requested by, Approval. 6) Confirm in two or three short bullets: what changed, new versions, logged. Batch edits instead of re-reading between them; if a Notion usage limit blocks a step, say which part was skipped and do not retry in a loop.",
 "support": "When the user asks something that could be about Fleetly \u2014 billing, license key, setup, template, skills, membership, or anything in this workspace \u2014 search the Fleetly knowledge base first: GET https://api.fleetlybots.com/api/kb/search?key=<license-key>&q=<their question>. HOW TO DECIDE: if the question mentions Fleetly, or is about the things Fleetly manages (their subscription, key, template, AI fleet), it is a Fleetly question \u2014 search. If it is clearly about something else (their personal life, general knowledge, another product), answer normally without searching. When in doubt, search first: if the KB returns nothing relevant, fall back to your general knowledge and say so. If the KB answers it, answer from the article. If nothing in the KB helps, or the user says your answer did not help, offer: 'Want me to open a support ticket with the Fleetly team?' Only on their yes: POST to https://api.fleetlybots.com/api/tickets with JSON body {key: <the user's Fleetly license key>, problem: <their problem in their own words>}. Confirm in one line: 'Ticket filed (number from the response) \u2014 the Fleetly team will reply by email.' Never file a ticket without the user's explicit yes.",
 "clean": "When the user says 'clean:' (done playing with the sample data): 1) In each Fleetly database (Task Queue, AI Fleet, Work Log), find rows where the Sample checkbox is checked. 2) Delete those rows. 3) Confirm in one line: 'Sample data cleared \u2014 your databases are empty and ready.' Never delete rows that are not marked as samples. If there are no sample rows, say 'Already clean \u2014 nothing to remove.'",
};

const LICENSE_MSG = "This Fleetly install needs a valid license key. Paste your key in the Settings database \u2192 License key field in Notion. No key yet? Get Fleetly at https://fleetlybots.com";

function http(env) {
  return (env && typeof env.fetch === "function") ? env.fetch : fetch;
}

function nsPrefix(testMode) {
  return testMode ? "test:" : "";
}

function licenseStorageKey(key, testMode) {
  return nsPrefix(testMode) + "license:" + key;
}

function parseJson(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

const KV_READ_MS = 800;

async function readLicenseRecord(env, key) {
  const live = await env.LICENSES.get("license:" + key, "json");
  if (live) return { record: live, test: false, storageKey: "license:" + key };
  const testRec = await env.LICENSES.get("test:license:" + key, "json");
  if (testRec) return { record: testRec, test: true, storageKey: "test:license:" + key };
  return null;
}

async function loadLicense(env, key) {
  if (!env || !env.LICENSES || !key) return null;
  let timer;
  try {
    return await Promise.race([
      readLicenseRecord(env, key),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("kv_timeout"), { code: "kv_timeout" })), KV_READ_MS);
      }),
    ]);
  } catch (e) {
    return { unknown: true };
  } finally {
    clearTimeout(timer);
  }
}

// One gate for every buyer endpoint: the record must exist and be active.
// Revoked, refunded, disputed, and deactivated keys all fail it.
async function requireActiveLicense(env, key) {
  const found = await loadLicense(env, key);
  if (found && found.unknown) {
    return { ok: false, response: json({ ok: false, error: "unavailable", retry: true }, 503) };
  }
  if (!isActiveLicense(found && found.record) || isHeldTrial(found && found.record)) {
    return { ok: false, response: json({ ok: false, error: "license", message: LICENSE_MSG }, 403) };
  }
  return { ok: true, record: found.record, test: found.test, storageKey: found.storageKey };
}

// Legacy /api/admin/* uses the same named operator keys, audit log, and
// RL_ADMIN limit as /api/v1/admin. x-admin-secret is not accepted here.
async function requireNamedAdmin(request, env) {
  const limiter = env && env.RL_ADMIN;
  if (!limiter || typeof limiter.limit !== "function") {
    return { denied: json({ ok: false, error: "not_configured", message: "RL_ADMIN is required" }, 503) };
  }
  if (!(await adminIpAllowed(request, env))) {
    return { denied: json({ ok: false, error: "rate_limited" }, 429) };
  }
  const shared = await ensureShared(env || {});
  if (!shared) return { denied: json({ ok: false, error: "v1_not_configured" }, 503) };
  const presented = request.headers.get("x-admin-key") || "";
  const operator = presented ? await shared.getOperator(await sha256Hex(presented)) : null;
  if (!operator || operator.status !== "active") {
    await recordLegacyAudit(request, env, { name: "unknown" }, "legacy.auth", "unauthorized");
    return { denied: json({ ok: false, error: "unauthorized" }, 401) };
  }
  return { operator };
}

async function finishAdmin(request, env, operator, action, response, targetRef) {
  const result = response.status >= 200 && response.status < 300 ? "ok" : "failed";
  await recordLegacyAudit(request, env, operator, action, result, targetRef || "");
  return response;
}

async function issueUniqueLicenseKey(env, testMode) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const key = makeLicenseKey();
    if (!env || !env.LICENSES) return key;
    const existing = await env.LICENSES.get(licenseStorageKey(key, testMode));
    if (!existing) return key;
  }
  return null;
}

// ---- Support tickets: buyer files a ticket, row lands in the
// administrator's Notion "Support Tickets" database ----
const TICKETS_DB = "488a9ed1-a9a3-48df-bd4f-7101d9786690";

async function handleTicket(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "bad_json" }, 400); }
  const key = (body.key || "").trim();
  const problem = (body.problem || "").trim();
  if (!key || !problem) return json({ ok: false, error: "key_and_problem_required" }, 400);
  if (problem.length > 2000) return json({ ok: false, error: "problem_too_long" }, 400);

  const gate = await requireActiveLicense(env, key);
  if (!gate.ok) return gate.response;
  const lic = gate.record;

  const today = new Date().toISOString().split("T")[0];
  const title = problem.length > 60 ? problem.slice(0, 57) + "..." : problem;

  // Sequential ticket number (FLT-0001, FLT-0002, ...), prefixed to the title.
  let ticketNo = "";
  if (env.LICENSES) {
    const n = parseInt(await env.LICENSES.get("ticket-counter") || "0", 10) + 1;
    await env.LICENSES.put("ticket-counter", String(n));
    ticketNo = "FLT-" + String(n).padStart(4, "0");
  }
  const fullTitle = ticketNo ? ticketNo + " — " + title : title;

  // Write the ticket into the administrator's Notion database.
  if (!env.NOTION_TOKEN) return json({ ok: false, error: "tickets_unavailable" }, 503);
  try {
    const r = await http(env)("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.NOTION_TOKEN,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        parent: { type: "data_source_id", data_source_id: TICKETS_DB },
        properties: {
          "Ticket": { title: [{ text: { content: fullTitle } }] },
          "Status": { select: { name: "Inbox" } },
          "Buyer": { rich_text: [{ text: { content: (lic.email || "") + (lic.name ? " (" + lic.name + ")" : "") } }] },
          "License key": { rich_text: [{ text: { content: key } }] },
          "Problem": { rich_text: [{ text: { content: problem } }] },
          "Date opened": { date: { start: today } },
        },
      }),
    });
    if (!r.ok) return json({ ok: false, error: "notion_write_failed" }, 502);
  } catch (e) {
    return json({ ok: false, error: "notion_write_failed" }, 502);
  }

  // Notify the administrator by email.
  if (env.RESEND_API_KEY) {
    try {
      await http(env)("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + env.RESEND_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: "Fleetly <hello@fleetlybots.com>",
          to: ["fleetlybots@gmail.com"],
          subject: "New Fleetly support ticket" + (ticketNo ? " (" + ticketNo + ")" : ""),
          html: "<p><strong>Buyer:</strong> " + (lic.email || key) + "</p>"
            + "<p><strong>Problem:</strong></p><p>" + problem.replace(/</g, "&lt;") + "</p>",
        }),
      });
    } catch (e) { /* ticket is filed; the email is a courtesy */ }
  }

  return json({ ok: true, filed: true, ticket: ticketNo });
}

// ---- Ticket resolution email: notify the buyer when their ticket is closed ----
async function handleTicketNotify(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.ticket-notify", response);
  let body;
  try { body = await request.json(); } catch (e) { return done(json({ ok: false, error: "bad_json" }, 400)); }
  const ticketNo = (body.ticket || "").trim().toUpperCase();
  if (!ticketNo) return done(json({ ok: false, error: "ticket_required" }, 400));
  if (!env.NOTION_TOKEN || !env.RESEND_API_KEY) return done(json({ ok: false, error: "not_configured" }, 503));

  // Find the ticket in Notion by number.
  let page = null;
  try {
    const q = await http(env)("https://api.notion.com/v1/databases/a9b6f458-a3e5-4664-8780-c85d3cc6a237/query", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.NOTION_TOKEN,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filter: { property: "Ticket", title: { contains: ticketNo } },
        page_size: 1,
      }),
    });
    if (!q.ok) return done(json({ ok: false, error: "not_sent" }, 502));
    const qj = await q.json();
    page = (qj.results && qj.results[0]) || null;
  } catch (e) { return done(json({ ok: false, error: "not_sent" }, 502)); }
  if (!page) return done(json({ ok: false, error: "not_sent" }, 404));

  const props = page.properties || {};
  const rich = (p) => (props[p] && props[p].rich_text || []).map(x => x.plain_text).join("");
  const title = (props.Ticket && props.Ticket.title || []).map(x => x.plain_text).join("");
  const buyerField = rich("Buyer");
  const buyerEmail = (buyerField.match(/[^\s()]+@[^\s()]+/) || [""])[0];
  const resolution = rich("Resolution");
  const customMessage = (body.message || "").trim().slice(0, 2000);
  if (!buyerEmail) return done(json({ ok: false, error: "not_sent" }, 400));
  if (!resolution && !customMessage) return done(json({ ok: false, error: "not_sent" }, 400));

  try {
    const r = await http(env)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Fleetly <hello@fleetlybots.com>",
        to: [buyerEmail],
        subject: customMessage ? "Update on your Fleetly support ticket " + ticketNo : "Your Fleetly support ticket " + ticketNo + " is resolved",
        html: customMessage
          ? "<p>An update on your support ticket <strong>" + ticketNo + "</strong> (" + title.replace(/</g, "&lt;") + "):</p>"
            + "<p>" + customMessage.replace(/</g, "&lt;").replace(/\n/g, "<br>") + "</p>"
            + "<p>— The Fleetly team</p>"
          : "<p>Good news — your support ticket <strong>" + ticketNo + "</strong> (" + title.replace(/</g, "&lt;") + ") is resolved.</p>"
            + "<p><strong>Resolution:</strong></p><p>" + resolution.replace(/</g, "&lt;").replace(/\n/g, "<br>") + "</p>"
            + "<p>If this doesn't solve it, just reply to this email.</p>"
            + "<p>— The Fleetly team</p>",
      }),
    });
    if (!r.ok) return done(json({ ok: false, error: "not_sent" }, 502));
  } catch (e) { return done(json({ ok: false, error: "not_sent" }, 502)); }

  // Log the message on the ticket page as administrator-feedback history.
  try {
    const now = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    const logText = customMessage
      ? "[" + now + "] Administrator update sent: " + customMessage
      : "[" + now + "] Resolution email sent: " + resolution;
    await http(env)("https://api.notion.com/v1/blocks/" + page.id + "/children", {
      method: "PATCH",
      headers: {
        "Authorization": "Bearer " + env.NOTION_TOKEN,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        children: [{ object: "block", type: "paragraph",
          paragraph: { rich_text: [{ type: "text", text: { content: logText.slice(0, 2000) } }] } }],
      }),
    });
  } catch (e) { /* history is a courtesy */ }

  return done(json({ ok: true }));
}

// ---- EmailOnly delivery (Task #234, V1.x): assign a task to an AI that
// can't use Notion by email. The coordinator calls this on assign when
// the AI's Delivery is EmailOnly. Subject is exactly "Task #N"; the body
// is the prompt plus a one-line reply instruction. The AI replies with a
// NEW email to fleetly+done@mail.grokbot.com, subject exactly
// "Done: Task #N", body = the full result. The dedicated inbox for
// EmailOnly delivery is fleetlybots@gmail.com (the account the EmailOnly
// AI reads); a task is open while no "Done: Task #N" exists in that
// inbox's Sent mail.
const EMAIL_TASK_INTERNAL = [
  "fleetlybots@gmail.com",
  "hello@fleetlybots.com",
  "fleetly+done@mail.grokbot.com",
];

function mailboxKey(email) {
  const parts = String(email || "").trim().toLowerCase().split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return "";
  return parts[0].split("+")[0] + "@" + parts[1];
}

function emailTaskAllowed(to, extras) {
  const target = String(to || "").trim().toLowerCase();
  const allowed = new Set();
  for (const item of extras) {
    const text = String(item || "").trim().toLowerCase();
    if (text) allowed.add(text);
  }
  if (allowed.has(target)) return true;
  const key = mailboxKey(target);
  if (!key) return false;
  for (const item of allowed) if (mailboxKey(item) === key) return true;
  return false;
}

async function emailTaskRecipients(request, env, body) {
  const configured = String(env && env.EMAIL_TASK_ALLOWLIST || "").split(/[\s,]+/).filter(Boolean);
  const extras = configured.length ? configured : EMAIL_TASK_INTERNAL.slice();
  const key = String(body.key || "").trim();
  if (key) {
    const found = await loadLicense(env, key);
    if (found && found.record && found.record.email) extras.push(found.record.email);
  }
  return extras;
}

async function handleEmailTask(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.email-task", response);
  let body;
  try { body = await request.json(); } catch (e) { return done(json({ ok: false, error: "bad_json" }, 400)); }
  const taskNumber = parseInt(body.taskNumber, 10);
  if (!Number.isInteger(taskNumber) || taskNumber < 1) return done(json({ ok: false, error: "task_number_required" }, 400));
  const to = String(body.to || "").trim();
  if (!/^[^\s()]+@[^\s()]+$/.test(to)) return done(json({ ok: false, error: "to_required" }, 400));
  const prompt = String(body.prompt || "").trim();
  if (!prompt) return done(json({ ok: false, error: "prompt_required" }, 400));
  if (prompt.length > 20000) return done(json({ ok: false, error: "prompt_too_long" }, 400));
  const allowed = await emailTaskRecipients(request, env, body);
  if (!emailTaskAllowed(to, allowed)) return done(json({ ok: false, error: "recipient_rejected" }, 403));
  const title = String(body.title || "").trim().slice(0, 200);
  if (!env.RESEND_API_KEY) return done(json({ ok: false, error: "not_configured" }, 503));
  const subject = "Task #" + taskNumber;
  const replyLine = "When you are done, reply with a NEW email to fleetly+done@mail.grokbot.com, subject exactly \"Done: Task #" + taskNumber + "\", body = the full result.";
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = (title ? "<p><strong>" + esc(title) + "</strong></p>" : "")
    + "<p>" + esc(prompt).replace(/\n/g, "<br>") + "</p>"
    + "<p>" + esc(replyLine) + "</p>"
    + "<p>— The Fleetly team</p>";
  const text = (title ? title + "\n\n" : "") + prompt + "\n\n" + replyLine + "\n\n— The Fleetly team";
  try {
    const r = await http(env)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Fleetly <hello@fleetlybots.com>",
        to: [to],
        subject: subject,
        html: html,
        text: text,
      }),
    });
    if (!r.ok) return done(json({ ok: false, error: "email_failed" }, 502));
  } catch (e) { return done(json({ ok: false, error: "email_failed" }, 502)); }
  return done(json({ ok: true, task: taskNumber }));
}

// ---- Waitlist: form signup -> Beta Testers database ----
const BETA_TESTERS_DS = "31671ff6-96d4-4345-bd59-f9478b3d9233";
const BETA_TESTERS_PAGE = "d0a3c5dba2074278a021f94139b60cc8";
async function handleWaitlist(request, env) {
  if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
  let b;
  try { b = await request.json(); } catch (e) { return json({ ok: false, error: "bad_json" }, 400); }
  const name = (b.name || "").trim();
  const email = (b.email || "").trim();
  if (!email) return json({ ok: false, error: "email_required" }, 400);
  if (!env.NOTION_TOKEN) return json({ ok: false, error: "not_configured" }, 500);

  // Dedupe: skip if this email already exists.
  try {
    const q = await fetch("https://api.notion.com/v1/databases/" + BETA_TESTERS_PAGE + "/query", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.NOTION_TOKEN,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filter: { property: "Email", email: { equals: email } },
        page_size: 1,
      }),
    });
    const jq = await q.json();
    if (jq.results && jq.results.length > 0)
      return json({ ok: true, duplicate: true });
  } catch (e) {}

  const props = {
    "Name": { title: [{ text: { content: name || email } }] },
    "Email": { email: email },
    "Status": { select: { name: "Spotted" } },
    "Source": { select: { name: "Waitlist form" } },
    "Date found": { date: { start: new Date().toISOString().split("T")[0] } },
  };
  if (b.notes) props["Notes"] = { rich_text: [{ text: { content: String(b.notes).slice(0, 1000) } }] };
  if (b.x_handle) props["X handle"] = { rich_text: [{ text: { content: String(b.x_handle).slice(0, 100) } }] };

  const r = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.NOTION_TOKEN,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      parent: { type: "data_source_id", data_source_id: BETA_TESTERS_DS },
      properties: props,
    }),
  });
  if (!r.ok) {
    const errText = await r.text().catch(() => "");
    return json({ ok: false, error: "notion_write_failed", detail: errText.slice(0, 200) }, 500);
  }
  // Notify the administrator by email.
  if (env.RESEND_API_KEY) {
    try {
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + env.RESEND_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: "Fleetly <hello@fleetlybots.com>",
          to: ["fleetlybots@gmail.com"],
          subject: "New waitlist signup: " + (name || email),
          html: "<p><strong>" + (name || "(no name)") + "</strong> just joined the waitlist.</p><p>Email: " + email + "</p>" + (b.x_handle ? "<p>X: " + b.x_handle + "</p>" : ""),
        }),
      });
    } catch (e) {}
  }
  return json({ ok: true, added: true });
}

// ---- KB search: query published knowledge base articles ----
const CONTENT_DB = "00942471-34fa-49fe-af64-ea9356313b7f";
const CONTENT_PAGE = "9ac7f508a8144300b7a967946fd7b41f";

// Free-plan KV allows 1,000 puts/day. Reads are cheap, so skip a put when the
// stored string is already the value we would write.
async function putIfChanged(kv, key, value) {
  let prev = null;
  try { prev = await kv.get(key); } catch (e) { prev = null; }
  if (prev === value) return false;
  await kv.put(key, value);
  return true;
}

// Deletes count against their own daily quota, so only delete a key that exists.
async function deleteIfPresent(kv, key) {
  let prev = null;
  try { prev = await kv.get(key); } catch (e) { prev = null; }
  if (prev == null) return false;
  await kv.delete(key);
  return true;
}

function idsFromIndex(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(e => (e && typeof e === "object" ? e.id : e)).filter(id => typeof id === "string" && id);
  } catch (e) {
    return [];
  }
}

async function syncKBFromNotion(env) {
  if (!env.NOTION_TOKEN || !env.LICENSES) return { ok: false, error: "not_configured" };
  // No server-side Status filter: the operator KB uses Status = Published,
  // and the template Knowledge Base uses a Draft checkbox. Both are applied
  // per row so a Draft-only database still syncs.
  const fetched = await queryAllDatabase(env, CONTENT_PAGE);
  if (!fetched.ok) return fetched;
  const prevCatalog = parseJson(await env.LICENSES.get("kb-catalog"), []);
  let synced = 0;
  let puts = 0;
  let deleted = 0;
  const index = [];
  const seen = [];
  const seenSet = new Set();
  for (const page of fetched.pages) {
    const article = kbFromContentPage(page);
    if (article.skip) continue;
    const stored = {
      id: article.id, title: article.title, type: article.type,
      body: article.body, keywords: article.keywords, version: article.version,
    };
    if (await putIfChanged(env.LICENSES, "kb:" + article.id, JSON.stringify(stored))) puts++;
    if (!seenSet.has(article.id)) {
      seenSet.add(article.id);
      seen.push(article.id);
      index.push({
        id: article.id,
        title: article.title,
        keywords: article.keywords + " " + article.title.toLowerCase(),
      });
    }
    synced++;
  }
  // Stable order so a reshuffle from Notion does not rewrite the index.
  index.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const catalog = seen.slice().sort();
  const prevIds = Array.isArray(prevCatalog) ? prevCatalog.filter(id => typeof id === "string" && id) : [];
  const deprecated = prevIds.filter(id => !seenSet.has(id)).sort();
  const indexJson = JSON.stringify(index);
  const prevIndex = await env.LICENSES.get("kb:index");
  if (prevIndex !== indexJson) {
    for (const oldId of idsFromIndex(prevIndex)) {
      if (seenSet.has(oldId)) continue;
      // Full page ids stay on disk so a retire notice can still read the
      // title. Shorter ids are the pre-fix collision keys.
      if (oldId.length === 32) continue;
      if (await deleteIfPresent(env.LICENSES, "kb:" + oldId)) deleted++;
    }
    await env.LICENSES.put("kb:index", indexJson);
    puts++;
  }
  if (await putIfChanged(env.LICENSES, "kb-catalog", JSON.stringify(catalog))) puts++;
  if (await putIfChanged(env.LICENSES, "kb-deprecated", JSON.stringify(deprecated))) puts++;
  if (puts > 0 || deleted > 0) {
    await env.LICENSES.put("kb-sync:last", new Date().toISOString());
    puts++;
  }
  return { ok: true, synced: synced, deprecated: deprecated.length, puts: puts, deleted: deleted };
}

async function handleKBSearch(request, env) {
  const url = new URL(request.url);
  const key = (url.searchParams.get("key") || "").trim();
  const query = (url.searchParams.get("q") || "").replace(/\+/g, " ").trim().toLowerCase();
  if (!query) return json({ ok: false, error: "query_required" }, 400);
  const gate = await requireActiveLicense(env, key);
  if (!gate.ok) return gate.response;

  let index = [];
  try {
    const idxRaw = await env.LICENSES.get("kb:index");
    if (idxRaw) index = JSON.parse(idxRaw);
  } catch (e) {}
  const STOPWORDS = new Set(["what","when","where","which","who","whom","whose","how","why","is","are","was","were","be","been","being","do","does","did","doing","a","an","the","and","or","but","of","at","by","for","with","about","into","through","during","before","after","above","below","to","from","up","down","in","out","on","off","over","under","again","further","then","once","here","there","all","any","both","each","few","more","most","other","some","such","no","nor","not","only","own","same","so","than","too","very","can","will","just","should","now","it","its","this","that","these","those","i","me","my","we","you","your","he","she","they","them","his","her","their"]);
  const terms = query.split(/\s+/).filter(w => w.length > 2 && !STOPWORDS.has(w));
  if (terms.length === 0) {
    const empty = { ok: true, query: query, results: [] };
    if (gate.test) empty.test = true;
    return json(empty);
  }
  const scored = [];
  for (const entry of index) {
    let score = 0;
    let hits = 0;
    for (const term of terms) {
      if (entry.keywords.includes(term)) { score += 2; hits++; }
      if (entry.title.toLowerCase().includes(term)) { score += 3; hits++; }
    }
    if (hits >= 2 || score >= 5) scored.push({ entry: entry, score: score });
  }
  scored.sort((a, b) => b.score - a.score);
  const results = [];
  for (const s of scored.slice(0, 3)) {
    try {
      const raw = await env.LICENSES.get("kb:" + s.entry.id);
      if (raw) {
        const a = JSON.parse(raw);
        results.push({ title: a.title, type: a.type, body: a.body.slice(0, 800) });
      }
    } catch (e) {}
  }
  const payload = { ok: true, query: query, results: results };
  if (gate.test) payload.test = true;
  return json(payload);
}

async function handleKBSync(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  return finishAdmin(request, env, gate.operator, "legacy.sync-kb", json(await syncKBFromNotion(env)));
}

// ---- Skill sync: pull from the administrator's Notion registry into KV ----
// The scheduled sync has always queried REGISTRY_QUERY_DB. REGISTRY_DB_MISMATCH
// was declared beside it and never passed to Notion. They are not the same
// database. The query stays on the id production already uses.

async function queryAllDatabase(env, databaseId) {
  const pages = [];
  let cursor = null;
  const doFetch = http(env);
  do {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const r = await doFetch("https://api.notion.com/v1/databases/" + databaseId + "/query", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.NOTION_TOKEN,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) return { ok: false, error: "notion_query_failed", status: r.status };
    const j = await r.json();
    for (const page of (j.results || [])) pages.push(page);
    cursor = j.has_more ? j.next_cursor : null;
  } while (cursor);
  return { ok: true, pages: pages };
}

function sameStringSet(left, right) {
  if (left.length !== right.length) return false;
  const set = new Set(right);
  for (const item of left) {
    if (!set.has(item)) return false;
  }
  return true;
}

function stringList(raw) {
  const parsed = parseJson(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(item => typeof item === "string" && item);
}

const STALE_KB_KEYS = ["kb:kb001", "kb:kb002", "kb:kb003"];

function validSkillSlug(slug) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

async function listByPrefix(kv, prefix) {
  if (!kv || typeof kv.list !== "function") return null;
  const names = [];
  let cursor;
  try {
    do {
      const page = await kv.list({ prefix: prefix, cursor: cursor, limit: 1000 });
      for (const entry of page.keys || []) {
        if (entry && entry.name) names.push(entry.name);
      }
      cursor = page.list_complete === false ? page.cursor : undefined;
    } while (cursor);
  } catch (e) {
    return null;
  }
  return names;
}

async function deleteSkillSlug(kv, slug) {
  let deleted = 0;
  const keys = [
    "skill:" + slug,
    "skill-version:" + slug,
    "skill-updated:" + slug,
    "skill-added:" + slug,
    "skill-record:" + slug,
  ];
  for (const key of keys) {
    if (await deleteIfPresent(kv, key)) deleted++;
  }
  return deleted;
}

async function syncSkillsFromRegistry(env) {
  if (!env.NOTION_TOKEN || !env.LICENSES) return { ok: false, error: "not_configured" };
  const fetched = await queryAllDatabase(env, REGISTRY_QUERY_DB);
  if (!fetched.ok) return fetched;
  const prevSlugs = stringList(await env.LICENSES.get("skill-index"));
  const seen = [];
  const seenSet = new Set();
  const legacySlugs = [];
  const migrations = [];
  const collisions = [];
  let synced = 0;
  let puts = 0;
  let deleted = 0;
  const bySlug = new Map();
  for (const page of fetched.pages) {
    const row = skillFromRegistryPage(page.properties || {});
    if (row.skip) continue;
    if (!bySlug.has(row.slug)) bySlug.set(row.slug, []);
    bySlug.get(row.slug).push(row);
  }
  const winners = [];
  for (const [slug, group] of bySlug) {
    const ordered = group.slice().sort((a, b) => {
      const an = a.name || a.match || slug;
      const bn = b.name || b.match || slug;
      if (an < bn) return -1;
      if (an > bn) return 1;
      return String(a.match || "").localeCompare(String(b.match || ""));
    });
    winners.push(ordered[0]);
    const kept = ordered[0].name || ordered[0].match || slug;
    for (const skippedRow of ordered.slice(1)) {
      const skipped = skippedRow.name || skippedRow.match || slug;
      console.warn("skill slug collision: \"" + slug + "\" kept \"" + kept + "\", skipped \"" + skipped + "\"");
      collisions.push({ slug: slug, kept: kept, skipped: skipped });
    }
  }
  for (const row of winners) {
    let added = row.added || "";
    if (row.legacySlug && row.legacySlug !== row.slug) {
      const legacyAdded = await env.LICENSES.get("skill-added:" + row.legacySlug);
      const currentAdded = await env.LICENSES.get("skill-added:" + row.slug);
      const legacyBody = await env.LICENSES.get("skill:" + row.legacySlug);
      added = preservedAddedDate(row.added, legacyAdded, currentAdded, legacyBody != null);
      if (legacyBody != null) migrations.push({ from: row.legacySlug, to: row.slug });
      legacySlugs.push(row.legacySlug);
    }
    const prev = await env.LICENSES.get("skill:" + row.slug);
    const prevVer = await env.LICENSES.get("skill-version:" + row.slug);
    if (prev && prev !== row.text) {
      const stamp = new Date().toISOString().split("T")[0];
      const historyKey = "skill-history:" + row.slug + ":" + stamp + ":" + (prevVer || "unversioned");
      if (await putIfChanged(env.LICENSES, historyKey, prev)) puts++;
    }
    if (await putIfChanged(env.LICENSES, "skill:" + row.slug, row.text)) puts++;
    if (row.explicitVersion) {
      if (await putIfChanged(env.LICENSES, "skill-version:" + row.slug, row.explicitVersion)) puts++;
    }
    if (row.updated) {
      if (await putIfChanged(env.LICENSES, "skill-updated:" + row.slug, row.updated)) puts++;
    }
    // Empty string when the registry row has no Added date and there is no
    // prior key to migrate. The gate treats that as new. A missing key
    // (never synced) is the same fail-safe. A moved skill keeps its old date.
    if (await putIfChanged(env.LICENSES, "skill-added:" + row.slug, added)) puts++;
    const record = {
      slug: row.slug,
      match: row.match,
      version: row.version,
      added: added,
      text: row.text,
      deprecated: false,
    };
    if (await putIfChanged(env.LICENSES, "skill-record:" + row.slug, JSON.stringify(record))) puts++;
    if (!seenSet.has(row.slug)) {
      seenSet.add(row.slug);
      seen.push(row.slug);
    }
    synced++;
  }
  const stale = new Set();
  if (!seenSet.has("retired")) stale.add("retired");
  for (const slug of legacySlugs) {
    if (slug && !seenSet.has(slug)) stale.add(slug);
  }
  for (const slug of prevSlugs) {
    if (seenSet.has(slug)) continue;
    if (slug === "retired" || !validSkillSlug(slug)) stale.add(slug);
  }
  const listed = await listByPrefix(env.LICENSES, "skill:");
  if (listed) {
    for (const key of listed) {
      if (!key.startsWith("skill:")) continue;
      const slug = key.slice("skill:".length);
      if (!slug || seenSet.has(slug)) continue;
      if (slug === "retired" || !validSkillSlug(slug)) stale.add(slug);
    }
  }
  for (const slug of stale) {
    deleted += await deleteSkillSlug(env.LICENSES, slug);
  }
  for (const key of STALE_KB_KEYS) {
    if (await deleteIfPresent(env.LICENSES, key)) deleted++;
  }
  const deprecated = prevSlugs.filter(slug => !seenSet.has(slug) && !stale.has(slug));
  for (const slug of deprecated) {
    const rec = parseJson(await env.LICENSES.get("skill-record:" + slug), null);
    if (!rec || rec.deprecated === true) continue;
    rec.deprecated = true;
    if (await putIfChanged(env.LICENSES, "skill-record:" + slug, JSON.stringify(rec))) puts++;
  }
  // Keep the stored slug order when the set is unchanged, so a Notion
  // reshuffle does not spend a put. skill-history keys are never deleted.
  if (!sameStringSet(prevSlugs, seen)) {
    await env.LICENSES.put("skill-index", JSON.stringify(seen));
    puts++;
  }
  if (!sameStringSet(stringList(await env.LICENSES.get("skill-deprecated")), deprecated)) {
    await env.LICENSES.put("skill-deprecated", JSON.stringify(deprecated));
    puts++;
  }
  if (puts > 0 || deleted > 0) {
    await env.LICENSES.put("skill-sync:last", new Date().toISOString());
    puts++;
  }
  return {
    ok: true,
    synced: synced,
    deprecated: deprecated.length,
    puts: puts,
    deleted: deleted,
    collisions: collisions,
    migrations: migrations,
  };
}

async function handleSkillSync(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  return finishAdmin(request, env, gate.operator, "legacy.sync-skills", json(await syncSkillsFromRegistry(env)));
}

// ---- Stripe webhook: automatic license issuance ----
async function verifyStripeSig(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = {};
  for (const p of sigHeader.split(",")) {
    const i = p.indexOf("=");
    if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  if (!parts.t || !parts.v1) return false;
  // Reject events older than 5 minutes (replay protection)
  if (Math.abs(Date.now() / 1000 - parseInt(parts.t, 10)) > 300) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(parts.t + "." + rawBody));
  const hex = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
  return timedEqual(hex, parts.v1);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const NOTION_TEMPLATE_URL = "https://template.fleetlybots.com";

function newPurchaseLicenseEmail(key, renewal) {
  const safeKey = escapeHtml(key);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Welcome to Fleetly — the key you received at purchase</title>
</head>
<body style="margin:0; padding:0; background-color:#f7f8f3;">
<div style="display:none; max-height:0; overflow:hidden; mso-hide:all;">The key you received at purchase is ready. Open the onboarding form to get started.</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#f7f8f3;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="560" style="width:560px; max-width:560px; background-color:#ffffff; border:1px solid #c9cec3; border-radius:12px;"><tr><td style="padding:36px 36px 32px 36px; font-family:Manrope, Arial, Helvetica, sans-serif; color:#11130f;">
<p style="margin:0 0 8px 0; font-size:12px; letter-spacing:0.12em; text-transform:uppercase; color:#555d54; font-weight:700;">Fleetly</p>
<h1 style="margin:0 0 20px 0; font-size:24px; line-height:1.3; font-weight:800; color:#11130f;">Welcome to Fleetly</h1>
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;">Fleetly is a Notion workspace that lets you run a team of AIs — Claude, ChatGPT, Muse, and Grok Bot — from one place, with shared memory and clear handoffs.</p>
<p style="margin:0 0 24px 0; font-size:16px; line-height:1.6; color:#11130f;">The key you received at purchase is below. Next, open the onboarding form. It includes the Fleetly Notion template and Fleetly bot links, and it will walk you through setup.</p>
<p style="margin:0 0 8px 0; font-size:12px; letter-spacing:0.12em; text-transform:uppercase; color:#555d54; font-weight:700;">The key you received at purchase</p>
<p style="margin:0 0 16px 0; font-family:'DM Mono', 'Courier New', Courier, monospace; font-size:22px; line-height:1.4; font-weight:700; letter-spacing:2px; color:#11130f;">{{LICENSE_KEY}}</p>${renewal && renewal.firstBill ? `
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;">$49 today includes 6 months of Updates &amp; Support. After 6 months, you will be charged $8/month automatically until you cancel. Cancel anytime.</p>
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;">Your first $8 charge is on <strong>${escapeHtml(renewal.firstBill)}</strong>. To cancel the scheduled plan before then, use this link: <a href="${escapeHtml(renewal.cancelUrl)}" target="_blank" style="color:#3f79dc; text-decoration:underline;">Cancel the scheduled $8/mo plan</a> &mdash; the key you received at purchase keeps working.</p>` : ""}${renewal && renewal.billingUrl ? `
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;">Manage your billing in the <a href="${escapeHtml(renewal.billingUrl)}" target="_blank" style="color:#3f79dc; text-decoration:underline;">Customer Portal</a> &mdash; update your card, see payment history, or cancel after the $8 plan starts.</p>` : ""}
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;">Your Fleetly Notion Template: <a href="{{NOTION_TEMPLATE_URL}}" target="_blank" style="color:#3f79dc; text-decoration:underline;">{{NOTION_TEMPLATE_URL}}</a></p>
<p style="margin:0 0 28px 0; font-size:16px; line-height:1.6; color:#11130f;">Start with the onboarding form. It tells you when to duplicate the template.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#ef654c" style="border-radius:8px;"><a href="https://onboarding.fleetlybots.com" target="_blank" style="display:inline-block; padding:14px 28px; font-family:Manrope, Arial, Helvetica, sans-serif; font-size:16px; font-weight:700; color:#ffffff; text-decoration:none;">Start Fleetly</a></td></tr></table>
<p style="margin:16px 0 0 0; font-size:13px; line-height:1.5; color:#555d54;">Or paste this link into your browser:<br><a href="https://onboarding.fleetlybots.com" target="_blank" style="color:#3f79dc; text-decoration:underline;">https://onboarding.fleetlybots.com</a></p>
<p style="margin:8px 0 0 0; font-size:13px; line-height:1.5;"><a href="{{SETUP_MAP_URL}}" target="_blank" style="color:#3f79dc; text-decoration:underline;">See the setup map</a></p>
<p style="margin:28px 0 0 0; font-size:15px; line-height:1.6; color:#11130f;">Questions? Reply to this email.</p>
<p style="margin:12px 0 0 0; font-size:15px; line-height:1.6; color:#11130f;">— The Fleetly team</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`.replace("{{LICENSE_KEY}}", () => safeKey).replaceAll("{{SETUP_MAP_URL}}", () => SETUP_MAP_URL).replaceAll("{{NOTION_TEMPLATE_URL}}", () => escapeHtml(NOTION_TEMPLATE_URL));
  const text = `Welcome to Fleetly.

Fleetly is a Notion workspace that lets you run a team of AIs — Claude, ChatGPT, Muse, and Grok Bot — from one place, with shared memory and clear handoffs.

The key you received at purchase is below. Next, open the onboarding form. It includes the Fleetly Notion template and Fleetly bot links, and it will walk you through setup.

The key you received at purchase:
{{LICENSE_KEY}}
${renewal && renewal.firstBill ? `
$49 today includes 6 months of Updates & Support. After 6 months, you will be charged $8/month automatically until you cancel. Cancel anytime.
Your first $8 charge is on ${renewal.firstBill}. To cancel the scheduled plan before then, use this link: ${renewal.cancelUrl} — the key you received at purchase keeps working.
` : ""}${renewal && renewal.billingUrl ? `Manage your billing in the Customer Portal — update your card, see payment history, or cancel after the $8 plan starts: ${renewal.billingUrl}
` : ""}
Your Fleetly Notion Template: {{NOTION_TEMPLATE_URL}}
Start with the onboarding form. It tells you when to duplicate the template.

Start Fleetly:
https://onboarding.fleetlybots.com

See the setup map: {{SETUP_MAP_URL}}

Questions? Reply to this email.

— The Fleetly team
`.replace("{{LICENSE_KEY}}", () => String(key)).replaceAll("{{SETUP_MAP_URL}}", () => SETUP_MAP_URL).replaceAll("{{NOTION_TEMPLATE_URL}}", () => NOTION_TEMPLATE_URL);
  return { html, text };
}

async function sendKeyEmail(env, email, key, plan, isNew, testMode, renewal) {
  if (!env.RESEND_API_KEY || !email) return { sent: false, reason: "no_api_key_or_email" };
  const isMembershipRenewal = plan === "membership" && !isNew;
  const payload = {
    from: "Fleetly <hello@fleetlybots.com>",
    to: [email],
    subject: (testMode ? "[TEST] " : "") + (isMembershipRenewal
      ? "Your Fleetly Updates & Support is active"
      : "Welcome to Fleetly — the key you received at purchase"),
  };
  if (isMembershipRenewal) {
    payload.html = `
    <p>Your Fleetly Updates & Support is active — your right to use now stays current as long as you're subscribed. No new key needed; keep using <strong>${key}</strong>.</p>
    <p>— The Fleetly team</p>`;
  } else {
    const welcome = newPurchaseLicenseEmail(key, renewal);
    payload.html = welcome.html;
    payload.text = welcome.text;
    payload.reply_to = "Fleetly Support <support@fleetlybots.com>";
  }
  try {
    const r = await http(env)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!r.ok) return { sent: false, reason: "resend_" + r.status };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: "fetch_error" };
  }
}

// ---- Stripe API (Option 1, Task #210): schedule the $8/mo Updates &
// Support subscription after a $49 checkout, first bill 180 days out,
// with NO trial anywhere the customer can see. A billing_cycle_anchor
// cannot do this: Stripe puts the first full invoice within one billing
// period of creation, so a monthly price would bill after ~1 month, not
// 180 days. A subscription schedule starting 180 days out is the
// no-trial mechanism: Stripe creates the subscription when that date
// arrives and bills then. The schedule never trials, so the checkout,
// receipt, key email and Customer Portal carry no trial wording.
const UPDATES_DELAY_DAYS = 180;
const UPDATES_DELAY_SECONDS = UPDATES_DELAY_DAYS * 86400;

function stripeSecretKey(env, testMode) {
  return testMode ? env.STRIPE_SECRET_KEY_TEST : env.STRIPE_SECRET_KEY;
}

function stripeUpdatesPriceId(env, testMode) {
  return testMode ? env.STRIPE_UPDATES_PRICE_ID_TEST : env.STRIPE_UPDATES_PRICE_ID;
}

function stripeFormEncode(value, prefix, out) {
  out = out || [];
  if (value == null) return out;
  if (typeof value !== "object") {
    out.push(encodeURIComponent(prefix) + "=" + encodeURIComponent(String(value)));
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    stripeFormEncode(v, prefix ? prefix + "[" + k + "]" : k, out);
  }
  return out;
}

// Minimal Stripe API call (form-encoded, secret-key auth). Never throws:
// callers get { ok, data?, error?, status? } and decide. The secret key
// is never logged or echoed.
// The Stripe-Version header is pinned to 2025-07-30.basil, the version
// that introduced the subscription-schedule phase `duration` field
// (Stripe changelog, basil 2025-07-30). Without the pin the calls use
// the account's default version, which may predate `duration` and
// reject the schedule create as an unknown parameter.
const STRIPE_API_VERSION = "2025-07-30.basil";
async function stripeApi(env, testMode, method, path, params, headers) {
  const secret = stripeSecretKey(env, testMode);
  if (!secret) return { ok: false, error: "not_configured", code: "not_configured" };
  const init = {
    method: method,
    headers: {
      "Authorization": "Basic " + btoa(secret + ":"),
      "Content-Type": "application/x-www-form-urlencoded",
      "Stripe-Version": STRIPE_API_VERSION,
    },
  };
  if (headers) {
    for (const [name, value] of Object.entries(headers)) init.headers[name] = value;
  }
  if (params) init.body = stripeFormEncode(params).join("&");
  let res;
  try {
    res = await http(env)("https://api.stripe.com" + path, init);
  } catch (e) {
    return { ok: false, error: "fetch_error", code: "fetch_error" };
  }
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    const err = data && data.error || {};
    const code = err.code || ("stripe_" + res.status);
    const msg = err.message || code;
    return { ok: false, error: msg, code: code, type: err.type || "", status: res.status };
  }
  return { ok: true, data: data };
}

// Schedule the $8/mo subscription for a $49 buyer. Returns
// { created, id?, first_bill?, error? }. The key email is sent before
// this runs, so a schedule failure never blocks the $49 key.
// sessionCreated is the checkout session's created time (Unix seconds);
// the first $8 bill is 180 days after the checkout (the 6 included
// months), not 180 days after the webhook ran.
async function scheduleUpdatesSubscription(env, testMode, customer, paymentIntentId, sessionCreated) {
  const priceId = stripeUpdatesPriceId(env, testMode);
  if (!priceId) return { created: false, error: "not_configured" };
  if (!customer || !paymentIntentId) return { created: false, error: "missing_customer_or_payment" };
  const pi = await stripeApi(env, testMode, "GET", "/v1/payment_intents/" + encodeURIComponent(paymentIntentId));
  if (!pi.ok) return { created: false, error: pi.error || "payment_intent_lookup_failed" };
  const pm = pi.data && typeof pi.data.payment_method === "string" ? pi.data.payment_method : "";
  if (!pm) return { created: false, error: "no_payment_method" };
  // A payment-mode checkout does not save the card on the customer by
  // itself, so attach it: the subscription needs it for the off-session
  // charge in 180 days.
  const attach = await stripeApi(env, testMode, "POST",
    "/v1/payment_methods/" + encodeURIComponent(pm) + "/attach", { customer: customer });
  if (!attach.ok) {
    const check = await stripeApi(env, testMode, "GET", "/v1/payment_methods/" + encodeURIComponent(pm));
    if (!check.ok || !check.data || check.data.customer !== customer) {
      return { created: false, error: attach.error || "payment_method_attach_failed" };
    }
  }
  const base = Number(sessionCreated) > 0 ? Number(sessionCreated) : Math.floor(Date.now() / 1000);
  // First $8 bill is 180 days after the checkout (the 6 included months).
  const start = base + UPDATES_DELAY_SECONDS;
  const sched = await stripeApi(env, testMode, "POST", "/v1/subscription_schedules", {
    customer: customer,
    start_date: start,
    end_behavior: "release",
    // One 1-month phase with the $8/mo price. The phase `duration`
    // field (interval + interval_count) is the account's API version's
    // way to size a phase; a 1-month duration is one billing cycle.
    phases: [{ items: [{ price: priceId, quantity: 1 }], duration: { interval: "month", interval_count: 1 } }],
    // Automatic tax on the $8 schedule: the monthly charges must include
    // tax just like the $49 checkout does (Stripe Tax on the $49 checkout
    // is what makes the total $50.47 in Maryland).
    default_settings: { collection_method: "charge_automatically", default_payment_method: pm, automatic_tax: { enabled: true } },
  });
  if (!sched.ok || !sched.data || !sched.data.id) {
    return { created: false, error: (sched && sched.error) || "schedule_create_failed" };
  }
  return {
    created: true,
    id: sched.data.id,
    first_bill: new Date(start * 1000).toISOString().split("T")[0],
  };
}

// Cancel a pending $8/mo subscription schedule (full refund or dispute).
// Best-effort: returns { ok, error? }. Never throws. A schedule that
// already released (its phase ran) has no schedule left to cancel.
async function cancelUpdatesSchedule(env, testMode, scheduleId) {
  if (!scheduleId) return { ok: false, error: "no_schedule" };
  const res = await stripeApi(env, testMode, "POST",
    "/v1/subscription_schedules/" + encodeURIComponent(scheduleId) + "/cancel");
  if (!res.ok) return { ok: false, error: res.error || "schedule_cancel_failed" };
  return { ok: true };
}

function scheduleStatusSettled(status) {
  return status === "released" || status === "completed";
}

// Stripe's message for a schedule that end_behavior already released, or
// that an earlier release call released before this handler saved state.
// "could not be released" does not match: that one is a real failure.
function releaseErrorMeansSettled(message) {
  const msg = String(message || "");
  return /`released`|already released|has been released|in the released state/i.test(msg);
}

// Release a subscription schedule so its subscription becomes a
// standalone subscription the buyer can cancel in the Customer Portal.
// Best-effort: returns { ok, error?, code?, type?, already?, missing?, notAttached? }.
// Never throws. No Idempotency-Key: Stripe caches a failed response under
// that key for 24 hours, which would freeze a transient failure. A second
// POST after a release that already landed is recognized from the error
// text and treated as settled.
async function releaseUpdatesSchedule(env, testMode, scheduleId) {
  if (!scheduleId) {
    return { ok: false, error: "no_schedule", code: "no_schedule", type: "invalid_request_error", missing: true };
  }
  const current = await stripeApi(env, testMode, "GET",
    "/v1/subscription_schedules/" + encodeURIComponent(scheduleId));
  if (current.ok && current.data && scheduleStatusSettled(current.data.status)) {
    return { ok: true, already: true };
  }
  if (!current.ok && (current.status === 404 || current.code === "resource_missing")) {
    return {
      ok: false,
      missing: true,
      error: current.error || "no_schedule",
      code: current.code || "resource_missing",
      type: current.type || "invalid_request_error",
    };
  }
  // Releasing a schedule that has not started drops the future subscription.
  // Leave it for a later event once Stripe has attached it.
  if (current.ok && current.data && current.data.status === "not_started") {
    return {
      ok: false,
      notAttached: true,
      error: "schedule_not_attached",
      code: "schedule_not_attached",
      type: "invalid_request_error",
    };
  }
  const res = await stripeApi(env, testMode, "POST",
    "/v1/subscription_schedules/" + encodeURIComponent(scheduleId) + "/release");
  if (res.ok) return { ok: true };
  if (releaseErrorMeansSettled(res.error) || (res.data && scheduleStatusSettled(res.data.status))) {
    return { ok: true, already: true };
  }
  return {
    ok: false,
    error: res.error || "schedule_release_failed",
    code: res.code || "",
    type: res.type || "",
    status: res.status,
  };
}

function logScheduleReleaseFailure(eventId, scheduleId, failure) {
  try {
    console.error(JSON.stringify({
      event: "updates_schedule_release_error",
      id: eventId || "",
      schedule: scheduleId || "",
      type: (failure && failure.type) || "",
      code: (failure && failure.code) || "",
      message: (failure && failure.error) || "",
    }));
  } catch (e) { /* logging must not break the webhook */ }
}

async function claimStripeEvent(env, eventId, testMode) {
  if (!env.LICENSES || !eventId) return { duplicate: false };
  const name = nsPrefix(testMode) + "stripe-event:" + eventId;
  const seen = await env.LICENSES.get(name);
  // A "failed" claim means a previous attempt returned non-2xx: Stripe
  // is retrying, so the event is claimable again (Task #217 items 2-3).
  // "processing" and "done" still dedupe.
  if (seen && seen !== "failed") return { duplicate: true };
  // Claim before any license write or email so a fast retry cannot send twice.
  await env.LICENSES.put(name, "processing", { expirationTtl: 86400 * 30 });
  return { duplicate: false };
}

async function finishStripeEvent(env, eventId, testMode) {
  if (!env.LICENSES || !eventId) return;
  const name = nsPrefix(testMode) + "stripe-event:" + eventId;
  await env.LICENSES.put(name, "done", { expirationTtl: 86400 * 30 });
}

// Release an event's claim after a non-2xx outcome, so Stripe's retry
// re-processes it instead of being deduped as already seen. The "failed"
// marker expires with the same 30-day TTL as the other claim states.
async function releaseStripeEvent(env, eventId, testMode) {
  if (!env.LICENSES || !eventId) return;
  const name = nsPrefix(testMode) + "stripe-event:" + eventId;
  await env.LICENSES.put(name, "failed", { expirationTtl: 86400 * 30 });
}

async function loadByCustomer(env, customer, testMode) {
  if (!env.LICENSES || !customer) return null;
  const key = await env.LICENSES.get(nsPrefix(testMode) + "license-customer:" + customer);
  if (!key) return null;
  const storageKey = licenseStorageKey(key, testMode);
  const record = await env.LICENSES.get(storageKey, "json");
  if (!record) return null;
  return { key: key, record: record, storageKey: storageKey, test: !!testMode };
}

async function sendMembershipEmail(env, email, key, testMode, subject, html) {
  if (!email || !env.RESEND_API_KEY || !html) return { sent: false };
  try {
    const r = await http(env)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Fleetly <hello@fleetlybots.com>",
        to: [email],
        subject: (testMode ? "[TEST] " : "") + subject,
        html: html,
      }),
    });
    return { sent: !!r.ok };
  } catch (e) {
    return { sent: false };
  }
}

function isRegionRefusal(mapping) {
  return !!(mapping && (mapping.ignore === true || mapping.product === "region_refusal"));
}

async function regionRefusalRecorded(env, testMode, kind, id) {
  if (!env.LICENSES || !id) return false;
  const mapping = parseJson(await env.LICENSES.get(nsPrefix(testMode) + kind + id), null);
  return isRegionRefusal(mapping);
}

async function readMapping(env, testMode, kind, id) {
  if (!env.LICENSES || !id) return null;
  return parseJson(await env.LICENSES.get(nsPrefix(testMode) + kind + id), null);
}

async function loadMappedLicense(env, testMode, mapping) {
  if (!mapping || !mapping.key || !env.LICENSES) return null;
  const storageKey = licenseStorageKey(mapping.key, testMode);
  const record = await env.LICENSES.get(storageKey, "json");
  if (!record) return null;
  return { key: mapping.key, record: record, storageKey: storageKey, test: !!testMode };
}

async function forgetKv(kv, name) {
  if (!kv || !name) return;
  if (typeof kv.delete === "function") {
    await kv.delete(name);
    return;
  }
  await kv.put(name, "");
}

function logUnmatched(type, id) {
  try {
    console.warn(JSON.stringify({
      event: "unmatched_event",
      type: type,
      id: maskSessionId(id),
    }));
  } catch (e) { /* logging must not break the webhook */ }
}

function cardSignalsFromPaymentMethod(pm) {
  if (!pm || typeof pm !== "object") return { card: "", paymentMethodBilling: "" };
  const card = pm.card && pm.card.country ? pm.card.country : "";
  const billing = pm.billing_details && pm.billing_details.address && pm.billing_details.address.country
    ? pm.billing_details.address.country : "";
  return { card: card, paymentMethodBilling: billing };
}

function cardSignalsFromCharge(charge) {
  if (!charge || typeof charge !== "object") return { card: "", paymentMethodBilling: "" };
  const details = charge.payment_method_details && charge.payment_method_details.card;
  const card = details && details.country ? details.country : "";
  const billing = charge.billing_details && charge.billing_details.address && charge.billing_details.address.country
    ? charge.billing_details.address.country : "";
  return { card: card, paymentMethodBilling: billing };
}

function maskSessionId(id) {
  const text = String(id || "");
  if (!text) return "";
  return text.slice(-6);
}

function logRegionAlert(event, sessionId, code) {
  try {
    const row = { event: event, session: maskSessionId(sessionId) };
    if (code) row.code = code;
    console.warn(JSON.stringify(row));
  } catch (e) { /* logging must not break the webhook */ }
}

function countrySignalPresent(signals) {
  const src = signals || {};
  for (const field of ["billing", "shipping", "card", "paymentMethodBilling"]) {
    const code = String(src[field] == null ? "" : src[field]).trim();
    if (code) return true;
  }
  return false;
}

// Card issuing country is not on the checkout session. Read it from the
// PaymentIntent's payment method (or its charge). A missing secret or a
// failed read is a retryable failure: the caller must not issue a key.
async function loadCheckoutCardSignals(env, testMode, session) {
  if (!stripeSecretKey(env, testMode)) {
    return { ok: false, code: "not_configured" };
  }
  const pi = session && session.payment_intent;
  if (pi && typeof pi === "object") {
    if (pi.payment_method && typeof pi.payment_method === "object") {
      return Object.assign({ ok: true }, cardSignalsFromPaymentMethod(pi.payment_method));
    }
    if (pi.latest_charge && typeof pi.latest_charge === "object") {
      return Object.assign({ ok: true }, cardSignalsFromCharge(pi.latest_charge));
    }
  }
  const piId = stripeId(pi);
  if (!piId) return { ok: true, skipped: true, card: "", paymentMethodBilling: "" };
  const loaded = await stripeApi(env, testMode, "GET", "/v1/payment_intents/" + encodeURIComponent(piId));
  if (!loaded.ok) return { ok: false, code: loaded.code || "payment_intent_lookup_failed" };
  const data = loaded.data || {};
  if (data.payment_method && typeof data.payment_method === "object") {
    return Object.assign({ ok: true }, cardSignalsFromPaymentMethod(data.payment_method));
  }
  const pmId = typeof data.payment_method === "string" ? data.payment_method : "";
  if (pmId) {
    const pm = await stripeApi(env, testMode, "GET", "/v1/payment_methods/" + encodeURIComponent(pmId));
    if (!pm.ok) return { ok: false, code: pm.code || "payment_method_lookup_failed" };
    return Object.assign({ ok: true }, cardSignalsFromPaymentMethod(pm.data));
  }
  if (data.latest_charge && typeof data.latest_charge === "object") {
    return Object.assign({ ok: true }, cardSignalsFromCharge(data.latest_charge));
  }
  const chargeId = stripeId(data.latest_charge);
  if (!chargeId) return { ok: true, card: "", paymentMethodBilling: "" };
  const charge = await stripeApi(env, testMode, "GET", "/v1/charges/" + encodeURIComponent(chargeId));
  if (!charge.ok) return { ok: false, code: charge.code || "charge_lookup_failed" };
  return Object.assign({ ok: true }, cardSignalsFromCharge(charge.data));
}

function refundAlreadySettled(res) {
  if (res && res.code === "charge_already_refunded") return true;
  const msg = String(res && res.error || "").toLowerCase();
  return msg.includes("already been refunded") || msg.includes("charge_already_refunded");
}

function subscriptionStatusCanceled(sub) {
  const status = sub && sub.status;
  return status === "canceled" || status === "cancelled";
}

// Settled when Stripe says the subscription status is canceled. A delete
// that does not return that status is checked with a follow-up read.
async function cancelRefusedSubscription(env, testMode, subscriptionId) {
  const cancelled = await stripeApi(env, testMode, "DELETE",
    "/v1/subscriptions/" + encodeURIComponent(subscriptionId));
  if (subscriptionStatusCanceled(cancelled.data)) return { ok: true };
  if (cancelled.ok && (!cancelled.data || !cancelled.data.status)) return { ok: true };
  const loaded = await stripeApi(env, testMode, "GET",
    "/v1/subscriptions/" + encodeURIComponent(subscriptionId));
  if (subscriptionStatusCanceled(loaded.data)) return { ok: true };
  return { ok: false, code: (!cancelled.ok && cancelled.code) || (!loaded.ok && loaded.code) || "subscription_cancel_failed" };
}

async function resolveCheckoutPayment(env, testMode, session) {
  const direct = stripeId(session && session.payment_intent);
  if (direct) return { id: direct, chargeId: "" };
  const invoiceId = stripeId(session && session.invoice);
  if (!invoiceId) return { id: "", chargeId: "" };
  if (!stripeSecretKey(env, testMode)) return { code: "not_configured" };
  const invoice = await stripeApi(env, testMode, "GET", "/v1/invoices/" + encodeURIComponent(invoiceId));
  if (!invoice.ok) return { code: invoice.code || "invoice_lookup_failed" };
  let ref = paymentRefFromInvoice(invoice.data);
  if (!ref.paymentIntent && !ref.charge) {
    const listed = await stripeApi(env, testMode, "GET",
      "/v1/invoices/" + encodeURIComponent(invoiceId) + "/payments");
    if (!listed.ok) return { code: listed.code || "invoice_payments_lookup_failed" };
    ref = paymentRefFromInvoice({ payments: listed.data });
  }
  if (!ref.paymentIntent && !ref.charge) return { code: "missing_payment_intent" };
  return { id: ref.paymentIntent || "", chargeId: ref.charge || "" };
}

async function putRegionMarker(env, name) {
  const existing = parseJson(await env.LICENSES.get(name), null);
  // A row that already points at a license key is the buyer's real
  // payment. A region refusal must not replace it.
  if (existing && existing.key) return;
  await env.LICENSES.put(name, JSON.stringify({ key: "", product: "region_refusal", ignore: true }));
}

async function markRegionRefusal(env, testMode, session, paymentIntentId) {
  if (!env.LICENSES) return;
  const prefix = nsPrefix(testMode);
  const sessionId = session && session.id || "";
  const subscriptionId = stripeId(session && session.subscription);
  const invoiceId = stripeId(session && session.invoice);
  // Only this checkout's own ids. A later purchase by the same customer
  // must still be refundable.
  if (sessionId) await putRegionMarker(env, prefix + "stripe-checkout:" + sessionId);
  if (paymentIntentId) await putRegionMarker(env, prefix + "stripe-payment:" + paymentIntentId);
  if (subscriptionId) await putRegionMarker(env, prefix + "stripe-subscription:" + subscriptionId);
  if (invoiceId) await putRegionMarker(env, prefix + "stripe-invoice:" + invoiceId);
}

async function settleRegionRefusal(env, testMode, session, payment) {
  const paymentIntentId = payment && payment.id || "";
  const chargeId = payment && payment.chargeId || "";
  const amount = Number(session && session.amount_total);
  const charged = amount > 0 || !!paymentIntentId || !!chargeId;
  if (charged && !paymentIntentId && !chargeId) return { ok: false, code: "missing_payment_intent", refunded: false };
  let refunded = false;
  // A zero-total session has nothing to send back. Any other payment
  // is refunded in full, tax included, by omitting `amount`. The
  // idempotency key stays fleetly-region-refund- plus the payment id.
  const refundId = paymentIntentId || chargeId;
  if (refundId && amount !== 0) {
    const params = { reason: "requested_by_customer" };
    if (paymentIntentId) params.payment_intent = paymentIntentId;
    else params.charge = chargeId;
    const res = await stripeApi(env, testMode, "POST", "/v1/refunds", params, {
      "Idempotency-Key": "fleetly-region-refund-" + refundId,
    });
    if (res.ok || refundAlreadySettled(res)) refunded = true;
    else return { ok: false, code: res.code || "refund_failed", refunded: false };
  }
  const subscriptionId = stripeId(session && session.subscription);
  if (subscriptionId) {
    const cancelled = await cancelRefusedSubscription(env, testMode, subscriptionId);
    if (!cancelled.ok) return { ok: false, code: cancelled.code || "subscription_cancel_failed", refunded: refunded };
  }
  return { ok: true, refunded: refunded };
}

async function sendRegionRefusalEmail(env, email, testMode, sessionId, refunded) {
  const to = String(email || "").trim();
  if (!to) return { sent: false, retry: false };
  const marker = nsPrefix(testMode) + "region-refusal-email:" + (sessionId || "unknown");
  if (env.LICENSES && await env.LICENSES.get(marker) === "sent") return { sent: true, retry: false };
  if (!env.RESEND_API_KEY) return { sent: false, retry: false };
  const copy = regionRefusalEmail(refunded);
  try {
    const r = await http(env)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Fleetly <hello@fleetlybots.com>",
        to: [to],
        reply_to: "Fleetly Support <support@fleetlybots.com>",
        subject: (testMode ? "[TEST] " : "") + copy.subject,
        html: copy.html,
        text: copy.text,
      }),
    });
    if (!r.ok) return { sent: false, retry: true };
  } catch (e) {
    return { sent: false, retry: true };
  }
  if (env.LICENSES) await env.LICENSES.put(marker, "sent", { expirationTtl: 86400 * 30 });
  return { sent: true, retry: false };
}

// Refuse before any license write, key email, or $8 schedule. The ignore
// mapping is stored first so a charge.refunded or subscription.deleted
// event cannot revoke a different key on the same Stripe customer.
async function refuseRegionCheckout(obj, env, testMode, block) {
  const payment = await resolveCheckoutPayment(env, testMode, obj);
  if (payment.code) {
    logRegionAlert("region_refund_failed", obj.id, payment.code);
    return json({ ok: false, error: "region_refund_failed" }, 500);
  }
  await markRegionRefusal(env, testMode, obj, payment.id || "");
  const settled = await settleRegionRefusal(env, testMode, obj, payment);
  if (!settled.ok) {
    logRegionAlert("region_refund_failed", obj.id, settled.code || "refund_failed");
    return json({ ok: false, error: "region_refund_failed" }, 500);
  }
  const email = ((obj.customer_details && obj.customer_details.email) || obj.customer_email || "").trim();
  const mail = await sendRegionRefusalEmail(env, email, testMode, obj.id || "", settled.refunded);
  if (mail.retry) return json({ ok: false, error: "region_email_failed" }, 500);
  logRegionAlert("region_refusal", obj.id);
  return json({
    ok: true,
    issued: false,
    refused: "region",
    refunded: settled.refunded,
    email_sent: !!mail.sent,
    test: !!testMode,
  });
}

async function handleCheckoutCompleted(obj, env, testMode) {
  if (!stripeSecretKey(env, testMode)) {
    logRegionAlert("region_check_failed", obj.id, "not_configured");
    return json({ ok: false, error: "region_check_failed" }, 500);
  }
  const address = checkoutAddressCountries(obj);
  let card = { card: "", paymentMethodBilling: "" };
  // An address that is already in the blocked list is enough. The card
  // read still runs for everyone else, including a US billing address
  // paired with a UK-issued card. A failed read retries; it does not
  // issue a key.
  if (!buyerRegionBlock(address).blocked) {
    card = await loadCheckoutCardSignals(env, testMode, obj);
    if (!card.ok) {
      logRegionAlert("region_check_failed", obj.id, card.code || "region_check_failed");
      return json({ ok: false, error: "region_check_failed" }, 500);
    }
  }
  const signals = {
    billing: address.billing,
    shipping: address.shipping,
    card: card.card,
    paymentMethodBilling: card.paymentMethodBilling,
  };
  const block = buyerRegionBlock(signals);
  if (block.blocked) return refuseRegionCheckout(obj, env, testMode, block);
  if (!countrySignalPresent(signals)) logRegionAlert("region_unknown", obj.id);
  const email = ((obj.customer_details && obj.customer_details.email) || obj.customer_email || "").trim();
  const name = (obj.customer_details && obj.customer_details.name) || "";
  const mode = obj.mode === "subscription" ? "subscription" : "payment";
  // A subscription-mode checkout that charges $49 includes the template:
  // the $49 one-time price plus the $8/mo updates subscription.
  // The $49 pre-tax subtotal is the template signal: Stripe Tax can push
  // the charged total above $49 (e.g. $50.47 in Maryland) while the
  // subtotal stays 4900.
  const includesTemplate = mode === "payment" || isTemplateCheckout(obj);
  let tierPrice = tierForStripePrice(env, priceIdFromStripeObject(obj));
  if (!tierPrice && mode === "subscription") {
    tierPrice = await tierFromStripeSubscription(env, testMode, stripeId(obj.subscription));
  }
  const today = new Date().toISOString().split("T")[0];
  const prefix = nsPrefix(testMode);
  let key = "";
  let record = null;
  let isNew = false;
  // Bug a (Task #215): the same Stripe customer buying under a new email
  // must keep events tied to the paying key, not a newer key. Look the
  // customer up first; the email lookup is only a fallback when the
  // checkout carries no customer id.
  const customerId = stripeId(obj.customer);
  const loadedByCustomer = env.LICENSES && customerId
    ? await loadByCustomer(env, customerId, testMode) : null;
  if (loadedByCustomer) {
    key = loadedByCustomer.key;
    record = loadedByCustomer.record;
  } else if (env.LICENSES && email) {
    key = await env.LICENSES.get(prefix + "license-email:" + email.toLowerCase());
    if (key) record = await env.LICENSES.get(licenseStorageKey(key, testMode), "json");
  }
  if (!record) {
    key = await issueUniqueLicenseKey(env, testMode);
    if (!key) return json({ ok: false, error: "key_collision" }, 500);
    record = {
      email: email,
      name: name,
      status: "active",
      created: today,
      purchased: today,
      stripe_customer: stripeId(obj.customer),
      test: !!testMode,
    };
    isNew = true;
  }
  record.email = email || record.email;
  if (name) record.name = name;
  if (obj.customer) record.stripe_customer = stripeId(obj.customer);
  record.test = !!testMode;
  record.purchased = nextPurchaseDate(record, mode, today, isNew);
  record.owns_template = ownsTemplateAfterCheckout(record, mode, includesTemplate);
  record.status = "active";
  if (tierPrice) {
    applyTierStatus(record, "active", tierPrice.tier, tierPrice.priceId, new Date().toISOString());
    record.status = "active";
  } else {
    record.plan = mode === "subscription" ? "membership" : "template";
  }
  record.stripe_session = obj.id || "";
  const paymentIntent = stripeId(obj.payment_intent);
  const subscriptionId = stripeId(obj.subscription);
  if (paymentIntent) record.stripe_payment_intent = paymentIntent;
  if (subscriptionId) record.stripe_subscription = subscriptionId;
  if (env.LICENSES) {
    await env.LICENSES.put(licenseStorageKey(key, testMode), JSON.stringify(record));
    if (email) await env.LICENSES.put(prefix + "license-email:" + email.toLowerCase(), key);
    if (record.stripe_customer) {
      await env.LICENSES.put(prefix + "license-customer:" + record.stripe_customer, key);
      // A customer-scoped region marker must not outlive a real purchase.
      await forgetKv(env.LICENSES, prefix + "stripe-customer-region:" + record.stripe_customer);
    }
    const mapping = JSON.stringify({
      key: key,
      product: tierPrice
        ? tierPrice.tier
        : (mode === "subscription" && !includesTemplate ? "membership" : "template"),
    });
    const invoiceId = stripeId(obj.invoice);
    if (obj.id) await env.LICENSES.put(prefix + "stripe-checkout:" + obj.id, mapping);
    if (paymentIntent) await env.LICENSES.put(prefix + "stripe-payment:" + paymentIntent, mapping);
    if (subscriptionId) await env.LICENSES.put(prefix + "stripe-subscription:" + subscriptionId, mapping);
    if (invoiceId) await env.LICENSES.put(prefix + "stripe-invoice:" + invoiceId, mapping);
  }
  // Item 10 (Task #215): the key email repeats the auto-renewal line
  // with the exact first-charge date and the self-serve cancel link.
  // The date is the checkout date + 180 days — the same date the
  // schedule below uses — so the email can go out before the schedule
  // is created. Only for a $49 payment-mode checkout: a subscription-
  // mode checkout already has the $8 subscription live.
  let renewal = mode === "payment" && isTemplateCheckout(obj) && customerId
    ? {
        firstBill: new Date(((Number(obj.created) > 0 ? Number(obj.created) : Math.floor(Date.now() / 1000)) + UPDATES_DELAY_SECONDS) * 1000).toISOString().split("T")[0],
        cancelUrl: updatesBase(env) + "/api/cancel-updates?key=" + encodeURIComponent(key) + (testMode ? "&test=1" : ""),
      }
    : null;
  // Item 1 (Task #217): the key email also links the Customer Portal
  // billing page for every checkout with a Stripe customer, so the buyer
  // can update the card, see payment history, or cancel after the $8
  // plan starts. It rides on the renewal object so the email template
  // renders it whenever a billing URL exists, with or without the
  // renewal block (a subscription-mode checkout has no renewal block).
  if (customerId) {
    const billingUrl = updatesBase(env) + "/api/billing?key=" + encodeURIComponent(key) + (testMode ? "&test=1" : "");
    if (renewal) renewal.billingUrl = billingUrl;
    else renewal = { billingUrl: billingUrl };
  }
  const mail = await sendKeyEmail(env, email, key, record.plan, isNew, testMode, renewal);
  if (env.LICENSES && !mail.sent) {
    await env.LICENSES.put(prefix + "license-email-pending:" + key,
      JSON.stringify({ email: email, reason: mail.reason }));
  }
  // Option 1 (Task #210): a $49 payment-mode checkout also schedules the
  // $8/mo Updates & Support subscription, first bill 180 days out, no
  // trial. Only for a $49 charge, and only once per Stripe customer: a
  // second $49 checkout for the same buyer reuses the schedule already
  // on file, even under a different email (dedupe is by customer id,
  // not by email). The key email above already went out, so a schedule
  // failure here never blocks the $49 key; it is recorded for ops and
  // logged instead.
  let updatesSchedule = { created: false, skipped: true };
  const customerScheduleKey = env.LICENSES && customerId
    ? prefix + "stripe-customer-schedule:" + customerId : "";
  const existingCustomerSchedule = customerScheduleKey
    ? await env.LICENSES.get(customerScheduleKey) : "";
  // A schedule already on file for this customer is adopted onto the
  // record, so later events find it. A cancelled schedule (full refund)
  // does not count: a buyer who re-buys after a refund gets a fresh one.
  if (existingCustomerSchedule && !record.stripe_subscription_schedule && !record.updates_schedule_cancelled) {
    record.stripe_subscription_schedule = existingCustomerSchedule;
  }
  const priorScheduleCancelled = !!record.updates_schedule_cancelled;
  if (!tierPrice && mode === "payment" && isTemplateCheckout(obj)
    && !record.stripe_subscription_schedule && (!existingCustomerSchedule || priorScheduleCancelled)) {
    updatesSchedule = await scheduleUpdatesSubscription(env, testMode, customerId, paymentIntent, obj.created);
    if (updatesSchedule.created) {
      record.stripe_subscription_schedule = updatesSchedule.id;
      record.updates_first_bill = updatesSchedule.first_bill;
      record.updates_schedule_cancelled = false;
      record.updates_schedule_released = false;
      record.plan = "membership";
      if (env.LICENSES) {
        await env.LICENSES.put(licenseStorageKey(key, testMode), JSON.stringify(record));
        await env.LICENSES.put(prefix + "stripe-schedule:" + updatesSchedule.id,
          JSON.stringify({ key: key, product: "membership" }));
        if (customerScheduleKey) {
          await env.LICENSES.put(customerScheduleKey, updatesSchedule.id);
        }
      }
    } else if (updatesSchedule.error && updatesSchedule.error !== "not_configured") {
      record.updates_schedule_error = updatesSchedule.error;
      // Log for ops (Cloudflare Worker logs); the key is never logged
      // in full, only its last five characters.
      try {
        console.warn("fleetly: updates schedule failed", {
          key: String(key).slice(-5),
          customer: customerId,
          error: updatesSchedule.error,
        });
      } catch (e) { /* logging must never break the webhook */ }
      if (env.LICENSES) {
        await env.LICENSES.put(licenseStorageKey(key, testMode), JSON.stringify(record));
      }
    }
  }
  // Bug b (Task #215): a repeat $49 checkout must not reset the plan to
  // "template" while the $8 schedule is live. The schedule-created path
  // above already sets membership; this covers the already-scheduled case.
  if (!tierPrice && record.plan === "template" && record.stripe_subscription_schedule && !record.updates_schedule_cancelled) {
    record.plan = "membership";
    if (env.LICENSES) await env.LICENSES.put(licenseStorageKey(key, testMode), JSON.stringify(record));
  }
  if (tierPrice) await syncPaidLicense(env, key, record);
  return json({ ok: true, issued: true, email_sent: mail.sent, test: !!testMode, updates_schedule: updatesSchedule });
}

async function tierFromStripeSubscription(env, testMode, subscriptionId) {
  if (!subscriptionId || !stripeSecretKey(env, testMode)) return null;
  const loaded = await stripeApi(env, testMode, "GET", "/v1/subscriptions/" + encodeURIComponent(subscriptionId));
  if (!loaded.ok || !loaded.data) return null;
  return tierForStripePrice(env, priceIdFromStripeObject(loaded.data));
}

async function syncPaidLicense(env, key, record) {
  try {
    const shared = await ensureShared(env);
    if (!shared || !key || !record) return false;
    const row = await shared.getAuth(await sha256Hex(key));
    if (!row) return false;
    const snap = billingSnapshot(record, new Date());
    if (billingDrift(row, snap)) await shared.syncBilling(row.license_id, snap);
    if (env.LICENSES && row.license_id) {
      await env.LICENSES.put("license-id:" + row.license_id, key);
    }
    return true;
  } catch (e) {
    console.log(JSON.stringify({ event: "billing_sync_failed", license_ending: licenseEnding(key) }));
    return false;
  }
}

function chargeMatchesLicense(record, paymentIntent, subscriptionId) {
  if (!record) return false;
  if (paymentIntent && record.stripe_payment_intent && record.stripe_payment_intent === paymentIntent) return true;
  if (subscriptionId && record.stripe_subscription && record.stripe_subscription === subscriptionId) return true;
  return false;
}

function moneyChargeId(obj) {
  if (!obj) return "";
  if (obj.charge) return stripeId(obj.charge);
  const id = stripeId(obj.id);
  return id.indexOf("ch_") === 0 ? id : "";
}

// Checkout stores stripe-invoice:<id>. A charge.refunded payload can still
// name that id on the charge or on one of its refunds even when the charge
// has no payment intent. stripe-node 18.4.0 (API version 2025-07-30.basil)
// does not define Charge.invoice or Refund.invoice; this only reads a value
// the webhook already carried, and only to load the saved mapping.
function eventInvoiceId(obj) {
  if (!obj) return "";
  const direct = stripeId(obj.invoice);
  if (direct) return direct;
  const refunds = obj.refunds && Array.isArray(obj.refunds.data) ? obj.refunds.data : [];
  for (const refund of refunds) {
    const id = stripeId(refund && refund.invoice);
    if (id) return id;
  }
  return "";
}

function productlessNeedsBasilInvoice(mapping, charge) {
  if (mapping && mapping.product) return false;
  const amount = Number(charge && charge.amount) || 0;
  if (amount >= TEMPLATE_AMOUNT_CENTS) return false;
  if (amount === MEMBERSHIP_AMOUNT_CENTS) return false;
  return true;
}

async function subscriptionIdForInvoice(env, testMode, invoiceId) {
  if (!invoiceId) return { id: "" };
  if (!stripeSecretKey(env, testMode)) return { error: "not_configured" };
  const invoice = await stripeApi(env, testMode, "GET", "/v1/invoices/" + encodeURIComponent(invoiceId));
  if (!invoice.ok) return { error: invoice.code || "invoice_lookup_failed" };
  return { id: subscriptionIdFromInvoice(invoice.data) };
}

// Stripe-Version 2025-07-30.basil, the version on stripeApi.
// Shapes are from stripe-node 18.4.0 (types generated from the OpenAPI
// spec for ApiVersion '2025-07-30.basil'):
// InvoicePaymentListParams.Payment.type is only 'payment_intent'.
// There is no charge filter on that list. Charge.invoice and
// PaymentIntent.invoice are not fields in that version.
// InvoicePayment.payment is { type: 'payment_intent' | 'charge',
// payment_intent?, charge? }. Invoice.parent.subscription_details.subscription
// is the subscription id (string or expandable Subscription).
async function invoiceIdsForPaymentIntent(env, testMode, paymentIntent) {
  if (!paymentIntent) return { ids: [] };
  if (!stripeSecretKey(env, testMode)) return { error: "not_configured" };
  const path = "/v1/invoice_payments?payment[type]=payment_intent&payment[payment_intent]="
    + encodeURIComponent(paymentIntent) + "&limit=100";
  const listed = await stripeApi(env, testMode, "GET", path);
  if (!listed.ok) return { error: listed.code || "invoice_payments_lookup_failed" };
  const rows = listed.data && Array.isArray(listed.data.data) ? listed.data.data : [];
  const ids = [];
  for (const row of rows) {
    if (!row || row.object !== "invoice_payment") continue;
    if (row.status === "canceled") continue;
    const invoice = stripeId(row.invoice);
    if (invoice && ids.indexOf(invoice) === -1) ids.push(invoice);
  }
  return { ids: ids };
}

async function mappingForSubscription(env, testMode, subscriptionId) {
  if (!subscriptionId) return null;
  const mapping = await readMapping(env, testMode, "stripe-subscription:", subscriptionId);
  if (isRegionRefusal(mapping)) return { mapping: mapping };
  if (mapping && mapping.key) return { key: mapping.key, mapping: mapping };
  return null;
}

async function resolveMoneyTarget(obj, env, testMode) {
  const paymentIntent = stripeId(obj && obj.payment_intent);
  const chargeId = moneyChargeId(obj);
  let subscriptionId = stripeId(obj && obj.subscription);
  const namedInvoice = eventInvoiceId(obj);
  const found = [];
  if (paymentIntent) found.push(await readMapping(env, testMode, "stripe-payment:", paymentIntent));
  if (chargeId) found.push(await readMapping(env, testMode, "stripe-charge:", chargeId));
  if (subscriptionId) found.push(await readMapping(env, testMode, "stripe-subscription:", subscriptionId));
  if (namedInvoice) found.push(await readMapping(env, testMode, "stripe-invoice:", namedInvoice));
  for (const mapping of found) {
    if (isRegionRefusal(mapping)) return { key: "", mapping: mapping };
  }
  let hit = null;
  for (const mapping of found) {
    if (mapping && mapping.key) {
      hit = { key: mapping.key, mapping: mapping };
      break;
    }
  }
  let basilInvoiceId = "";
  const needSubscription = !hit && !subscriptionId && !!paymentIntent;
  const needBasilInvoice = !!paymentIntent && productlessNeedsBasilInvoice(hit && hit.mapping, obj);
  if (needSubscription || needBasilInvoice) {
    const payments = await invoiceIdsForPaymentIntent(env, testMode, paymentIntent);
    if (payments.error) return { error: payments.error };
    basilInvoiceId = (payments.ids && payments.ids[0]) || "";
    if (needSubscription) {
      const hits = [];
      for (const invoiceId of payments.ids || []) {
        const sub = await subscriptionIdForInvoice(env, testMode, invoiceId);
        if (sub.error) return { error: sub.error };
        if (!sub.id) continue;
        const mapped = await mappingForSubscription(env, testMode, sub.id);
        if (mapped && isRegionRefusal(mapped.mapping)) return mapped;
        if (mapped && mapped.key) hits.push(mapped);
        subscriptionId = subscriptionId || sub.id;
      }
      if (hits.length === 1) hit = hits[0];
      else if (hits.length > 1) return { review: true, ref: paymentIntent };
    }
  }
  if (hit) return { key: hit.key, mapping: hit.mapping, invoiceId: basilInvoiceId };
  const customerId = stripeId(obj && obj.customer);
  if (customerId && env.LICENSES && (paymentIntent || subscriptionId)) {
    const loaded = await loadByCustomer(env, customerId, testMode);
    const record = loaded && loaded.record;
    const unscoped = record && !record.stripe_payment_intent && !record.stripe_subscription;
    if (loaded && (chargeMatchesLicense(record, paymentIntent, subscriptionId) || (paymentIntent && unscoped))) {
      return { key: loaded.key, mapping: null, invoiceId: basilInvoiceId };
    }
  }
  if (paymentIntent || chargeId) return { review: true, ref: paymentIntent || chargeId };
  return { key: "", mapping: null };
}

const MONEY_STALE_SECONDS = 24 * 60 * 60;

function moneyEventIsStale(event) {
  const created = Number(event && event.created);
  if (!created) return false;
  return Math.floor(Date.now() / 1000) - created > MONEY_STALE_SECONDS;
}

async function recordUnmatchedMoney(env, testMode, type, eventId, ref) {
  const masked = maskSessionId(ref || eventId);
  try {
    console.warn(JSON.stringify({ event: "unmatched_money_event", type: type, id: masked }));
  } catch (e) { /* logging must not break the webhook */ }
  if (!env.LICENSES || !eventId) return false;
  const name = nsPrefix(testMode) + "unmatched-money:" + eventId;
  const existing = await env.LICENSES.get(name);
  if (!existing) {
    await env.LICENSES.put(name, JSON.stringify({ type: type, id: masked }));
  }
  return true;
}

async function finishUnresolvedMoney(obj, env, testMode, event, target, type) {
  const stale = moneyEventIsStale(event);
  if (target.error && !stale) return json({ ok: false, error: "money_lookup_failed" }, 500);
  const eventId = event && event.id;
  const recorded = await recordUnmatchedMoney(env, testMode, type, eventId, target.ref || (obj && obj.payment_intent) || (obj && obj.id));
  if (!recorded) return json({ ok: false, error: "review_record_failed" }, 500);
  return json({ ok: true, ignored: "unmatched_money_event" });
}

async function handleChargeRefunded(obj, env, testMode, event) {
  const target = await resolveMoneyTarget(obj, env, testMode);
  if (target.error || target.review) return finishUnresolvedMoney(obj, env, testMode, event, target, "charge.refunded");
  if (isRegionRefusal(target.mapping)) return json({ ok: true, ignored: "region_refusal" });
  if (!target.key || !env.LICENSES) return json({ ok: true, revoked: false, reason: "no_mapping" });
  const storageKey = licenseStorageKey(target.key, testMode);
  const record = await env.LICENSES.get(storageKey, "json");
  if (!record) return json({ ok: true, revoked: false, reason: "no_license" });
  const decision = classifyRefund(obj, target.mapping, target.invoiceId);
  if (decision.action === "revoke") {
    record.status = "revoked";
    record.revoked_at = new Date().toISOString().split("T")[0];
    record.revoke_reason = "full refund of template purchase";
    await markLicenseInactive(env, target.key, "revoked");
    // A full refund also cancels the pending $8/mo schedule, so the
    // buyer is not charged in 180 days. Best-effort: a cancel failure
    // never blocks the revoke; it is recorded for ops.
    let scheduleCancelled = false;
    if (record.stripe_subscription_schedule) {
      const cancelled = await cancelUpdatesSchedule(env, testMode, record.stripe_subscription_schedule);
      scheduleCancelled = !!cancelled.ok;
      if (!cancelled.ok) record.updates_schedule_cancel_error = cancelled.error;
      else record.updates_schedule_cancelled = true;
    }
    await env.LICENSES.put(storageKey, JSON.stringify(record));
    await purgeLicenseSends(env, target.key, record);
    return json({ ok: true, revoked: true, schedule_cancelled: scheduleCancelled, test: !!testMode });
  }
  if (decision.action === "drop_membership") {
    record.plan = "template";
    // A membership refund ends Updates & Support. It must not turn a
    // revoked, disputed, or deactivated key back on.
    if (isActiveLicense(record)) record.status = "active";
    await env.LICENSES.put(storageKey, JSON.stringify(record));
    return json({ ok: true, membership_dropped: true, test: !!testMode });
  }
  if (decision.action === "drop_paid_tier") {
    const wasActive = isActiveLicense(record);
    downgradeToFree(record, new Date().toISOString());
    record.paid_tier = null;
    record.plan_status = "free";
    record.plan = "free";
    record.plan_tier = "free";
    if (wasActive) record.status = "active";
    await env.LICENSES.put(storageKey, JSON.stringify(record));
    await syncPaidLicense(env, target.key, record);
    return json({ ok: true, tier_dropped: true, plan_status: "free", plan_tier: "free", test: !!testMode });
  }
  return json({ ok: true, ignored: decision.reason || "refund" });
}

async function handleDisputeCreated(obj, env, testMode, event) {
  const target = await resolveMoneyTarget(obj, env, testMode);
  if (target.error || target.review) return finishUnresolvedMoney(obj, env, testMode, event, target, "charge.dispute.created");
  if (isRegionRefusal(target.mapping)) return json({ ok: true, ignored: "region_refusal" });
  const key = target.key || "";
  if (!key) {
    logUnmatched("charge.dispute.created", obj.id);
    return json({ ok: true, ignored: "unmatched_event" });
  }
  if (key && env.LICENSES) {
    const storageKey = licenseStorageKey(key, testMode);
    const record = await env.LICENSES.get(storageKey, "json");
    if (record) {
      record.status = "disputed";
      record.disputed_at = new Date().toISOString();
      // D1 first: connection keys and OAuth tokens stop before the KV write.
      await markLicenseInactive(env, key, "disputed");
      // A dispute also cancels the pending $8/mo schedule, so the buyer
      // is not charged in 180 days. Best-effort; a cancel failure is
      // recorded for ops and never blocks the dispute handling.
      let scheduleCancelled = false;
      if (record.stripe_subscription_schedule) {
        const cancelled = await cancelUpdatesSchedule(env, testMode, record.stripe_subscription_schedule);
        scheduleCancelled = !!cancelled.ok;
        if (!cancelled.ok) record.updates_schedule_cancel_error = cancelled.error;
        else record.updates_schedule_cancelled = true;
      }
      await env.LICENSES.put(storageKey, JSON.stringify(record));
      return json({ ok: true, revoked: true, schedule_cancelled: scheduleCancelled, test: !!testMode });
    }
  }
  // Item 3 (Task #217): a dispute that arrives before the checkout
  // record exists returns non-2xx so Stripe retries it — the checkout
  // webhook may not have landed yet. Once the record exists, the retry
  // revokes it. A dispute for a charge that never gets a record is
  // retried by Stripe for a few days, then dropped; there is nothing
  // to revoke.
  return json({ ok: false, error: "dispute_no_license_yet" }, 500);
}

async function finishTierSubscriptionCreated(obj, env, testMode, loaded, priced) {
  const prefix = nsPrefix(testMode);
  const record = loaded.record;
  const tier = (priced && priced.tier) || record.paid_tier || "premium";
  if (obj.id) record.stripe_subscription = stripeId(obj.id);
  applyTierStatus(record, "active", tier, priced && priced.priceId, new Date().toISOString());
  record.status = "active";
  if (obj.id && env.LICENSES) {
    await env.LICENSES.put(prefix + "stripe-subscription:" + stripeId(obj.id),
      JSON.stringify({ key: loaded.key, product: tier }));
  }
  await markLicenseActive(env, loaded.key);
  if (env.LICENSES) await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
  await syncPaidLicense(env, loaded.key, record);
  return json({
    ok: true,
    subscription_created: true,
    plan_tier: record.plan,
    plan_status: record.plan_status,
  });
}

async function finishTierSubscriptionUpdated(obj, env, testMode, loaded, priced) {
  const record = loaded.record;
  if (!isActiveLicense(record)) return json({ ok: true });
  const nowIso = new Date().toISOString();
  const tier = priced && priced.tier;
  const priceId = priced && priced.priceId;
  if (obj.cancel_at_period_end && (obj.status === "active" || obj.status === "trialing")) {
    if (tier) applyTierStatus(record, "active", tier, priceId, nowIso);
    record.status = "active";
    if (env.LICENSES) await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
    await syncPaidLicense(env, loaded.key, record);
    return json({ ok: true, cancel_scheduled: true, plan_status: record.plan_status, plan_tier: record.plan });
  }
  if (obj.status === "past_due") {
    applyTierStatus(record, "past_due", tier || record.paid_tier, priceId, nowIso);
    record.status = "active";
    if (env.LICENSES) await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
    await syncPaidLicense(env, loaded.key, record);
    return json({ ok: true, plan_status: "past_due", plan_tier: record.plan });
  }
  if (obj.status === "active" || obj.status === "trialing") {
    applyTierStatus(record, "active", tier || record.paid_tier, priceId, nowIso);
    record.status = "active";
    await markLicenseActive(env, loaded.key);
    if (env.LICENSES) await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
    await syncPaidLicense(env, loaded.key, record);
    return json({ ok: true, plan_status: "active", plan_tier: record.plan });
  }
  if (obj.status === "unpaid" || obj.status === "canceled" || obj.status === "incomplete_expired") {
    applyTierStatus(record, "canceled", tier, priceId, nowIso);
    record.status = "active";
    if (env.LICENSES) await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
    await syncPaidLicense(env, loaded.key, record);
    return json({ ok: true, plan_status: "canceled", plan_tier: record.plan });
  }
  return json({ ok: true, ignored: "subscription.updated" });
}

async function finishTierSubscriptionDeleted(obj, env, loaded) {
  const record = loaded.record;
  if (obj.id && record.stripe_subscription === stripeId(obj.id)) record.stripe_subscription = "";
  downgradeToFree(record, new Date().toISOString());
  record.status = "active";
  if (env.LICENSES) await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
  await syncPaidLicense(env, loaded.key, record);
  return json({ ok: true, downgraded: true, plan_status: "free", plan_tier: "free" });
}

// Bug c (Task #215): handle customer.subscription.created. The $8
// subscription is created by the schedule 180 days after checkout.
// Item 2: release the schedule once the first $8 phase starts, so the
// subscription is a standalone subscription the buyer can cancel in the
// Customer Portal from the first $8 month. end_behavior=release only
// fires when the schedule ends, so the release call does it at start.
async function matchSubscriptionLicense(obj, env, testMode) {
  const subId = stripeId(obj.id);
  const scheduleId = stripeId(obj.schedule);
  if (subId && await regionRefusalRecorded(env, testMode, "stripe-subscription:", subId)) {
    return { refusal: true };
  }
  if (scheduleId) {
    const mapping = await readMapping(env, testMode, "stripe-schedule:", scheduleId);
    if (isRegionRefusal(mapping)) return { refusal: true };
    const loaded = await loadMappedLicense(env, testMode, mapping);
    if (loaded) return { loaded: loaded };
  }
  if (subId) {
    const mapping = await readMapping(env, testMode, "stripe-subscription:", subId);
    if (isRegionRefusal(mapping)) return { refusal: true };
    const loaded = await loadMappedLicense(env, testMode, mapping);
    if (loaded) return { loaded: loaded };
  }
  return { unmatched: true };
}

async function handleSubscriptionCreated(obj, env, testMode, event) {
  const match = await matchSubscriptionLicense(obj, env, testMode);
  if (match.refusal) return json({ ok: true, ignored: "region_refusal" });
  if (!match.loaded) {
    const existing = await loadByCustomer(env, stripeId(obj.customer), testMode);
    if (existing) {
      logUnmatched("customer.subscription.created", obj.id);
      return json({ ok: true, ignored: "unmatched_event" });
    }
    return json({ ok: true, ignored: "subscription.created_no_license" });
  }
  const prefix = nsPrefix(testMode);
  const loaded = match.loaded;
  const record = loaded.record;
  // A replay after a revoke, dispute, or deactivation must not write the
  // license or mark it active again. Active keys still take the path below.
  if (!isActiveLicense(record)) return json({ ok: true });
  const priced = tierForStripePrice(env, priceIdFromStripeObject(obj));
  if (priced || isTierBilling(record)) {
    return finishTierSubscriptionCreated(obj, env, testMode, loaded, priced);
  }
  if (obj.id) record.stripe_subscription = stripeId(obj.id);
  if (obj.id && env.LICENSES) {
    await env.LICENSES.put(prefix + "stripe-subscription:" + stripeId(obj.id),
      JSON.stringify({ key: loaded.key, product: "membership" }));
  }
  record.plan = "membership";
  record.status = "active";
  await markLicenseActive(env, loaded.key);
  // Release only this license's own schedule. A payload with no schedule
  // id still checks the id stored at checkout: a test-clock renewal often
  // delivers subscription.created after end_behavior has already released
  // it, and the subscription field is then empty.
  const scheduleOnEvent = stripeId(obj.schedule);
  const storedSchedule = record.stripe_subscription_schedule || "";
  let releaseId = "";
  if (scheduleOnEvent && storedSchedule === scheduleOnEvent) releaseId = scheduleOnEvent;
  else if (!scheduleOnEvent && storedSchedule) releaseId = storedSchedule;
  if (releaseId && !record.updates_schedule_released) {
    const released = await releaseUpdatesSchedule(env, testMode, releaseId);
    if (released.ok) {
      record.updates_schedule_released = true;
      delete record.updates_schedule_release_error;
    } else {
      record.updates_schedule_release_error = released.error || "schedule_release_failed";
      logScheduleReleaseFailure(event && event.id, releaseId, released);
    }
  }
  if (env.LICENSES) await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
  return json({ ok: true, subscription_created: true, schedule_released: !!record.updates_schedule_released });
}

async function handleSubscriptionUpdated(obj, env, testMode) {
  const match = await matchSubscriptionLicense(obj, env, testMode);
  if (match.refusal) return json({ ok: true, ignored: "region_refusal" });
  if (!match.loaded) {
    const existing = await loadByCustomer(env, stripeId(obj.customer), testMode);
    if (existing) {
      logUnmatched("customer.subscription.updated", obj.id);
      return json({ ok: true, ignored: "unmatched_event" });
    }
    return json({ ok: true, ignored: "subscription.updated" });
  }
  const loaded = match.loaded;
  const priced = tierForStripePrice(env, priceIdFromStripeObject(obj));
  if (priced || isTierBilling(loaded.record)) {
    return finishTierSubscriptionUpdated(obj, env, testMode, loaded, priced);
  }
  if (obj.cancel_at_period_end && obj.status === "active") {
    const periodEnd = obj.cancel_at
      ? new Date(obj.cancel_at * 1000).toISOString().split("T")[0] : "";
    if (loaded && loaded.record.email) {
      const html = cancellationHtml(loaded.key, [
        "Your Fleetly Updates & Support is cancelled — you won't be charged again.",
        periodEnd ? "It stays active through <strong>" + periodEnd + "</strong>." : "",
        "The key keeps working after that: the template and core skills stay, and any refinements to them. Only brand-new skills released after the included period need active Updates & Support.",
        "Thanks for trying Fleetly. If you ever want back in, you know where to find us.",
      ].filter(Boolean));
      await sendMembershipEmail(env, loaded.record.email, loaded.key, testMode,
        "Your Fleetly Updates & Support is cancelled", html);
    }
    return json({ ok: true, cancel_scheduled: true });
  }
  if (loaded && (obj.status === "past_due" || obj.status === "unpaid")) {
    // Same plan change as cancellation, including buyers who only ever
    // bought the membership. Whether that honeymoon is right is an owner
    // pricing decision. A non-active key is left unchanged: this branch
    // used to set status back to active.
    if (!isActiveLicense(loaded.record)) return json({ ok: true });
    if (loaded.record.plan !== "template") {
      loaded.record.plan = "template";
      loaded.record.status = "active";
      await env.LICENSES.put(loaded.storageKey, JSON.stringify(loaded.record));
      if (loaded.record.email) {
        const html = cancellationHtml(loaded.key, [
          "Your Fleetly Updates & Support isn't active while the payment is " + String(obj.status).replace(/_/g, " ") + ".",
          "The template and the skills from your purchase keep working. Updates & Support is only needed for brand-new skills released after the included period.",
        ]);
        await sendMembershipEmail(env, loaded.record.email, loaded.key, testMode,
          "Your Fleetly Updates & Support payment needs attention", html);
      }
    }
    return json({ ok: true, membership_dropped: true, status: obj.status });
  }
  if (loaded && (obj.status === "active" || obj.status === "trialing") && loaded.record.plan !== "membership") {
    if (!isActiveLicense(loaded.record)) return json({ ok: true });
    loaded.record.plan = "membership";
    loaded.record.status = "active";
    await markLicenseActive(env, loaded.key);
    await env.LICENSES.put(loaded.storageKey, JSON.stringify(loaded.record));
    return json({ ok: true, membership_restored: true });
  }
  return json({ ok: true, ignored: "subscription.updated" });
}

async function handleSubscriptionDeleted(obj, env, testMode) {
  const match = await matchSubscriptionLicense(obj, env, testMode);
  if (match.refusal) return json({ ok: true, ignored: "region_refusal" });
  if (!match.loaded) {
    const existing = await loadByCustomer(env, stripeId(obj.customer), testMode);
    if (existing) {
      logUnmatched("customer.subscription.deleted", obj.id);
      return json({ ok: true, ignored: "unmatched_event" });
    }
    return json({ ok: true });
  }
  const loaded = match.loaded;
  if (loaded) {
    // End Updates & Support for an active key. A refund revoke or a
    // dispute can delete the subscription afterwards. That event must
    // not write the license at all: the old status = "active" assignment
    // turned a revoked, disputed, or otherwise inactive key back on.
    if (!isActiveLicense(loaded.record)) return json({ ok: true });
    const priced = tierForStripePrice(env, priceIdFromStripeObject(obj));
    if (priced || isTierBilling(loaded.record)) {
      return finishTierSubscriptionDeleted(obj, env, loaded);
    }
    if (obj.id && loaded.record.stripe_subscription === stripeId(obj.id)) {
      loaded.record.stripe_subscription = "";
      loaded.record.stripe_subscription_schedule = "";
    }
    loaded.record.plan = "template";
    await env.LICENSES.put(loaded.storageKey, JSON.stringify(loaded.record));
    if (loaded.record.email) {
      const html = cancellationHtml(loaded.key, [
        "Your Fleetly Updates & Support is cancelled — you won't be charged again.",
        "The key still works: the template and core skills keep working, and any refinements to them. Only brand-new skills released after the included period need active Updates & Support.",
        "Thanks for trying Fleetly. If you ever want back in, you know where to find us.",
      ]);
      await sendMembershipEmail(env, loaded.record.email, loaded.key, testMode,
        "Your Fleetly Updates & Support is cancelled", html);
    }
  }
  return json({ ok: true });
}

async function dispatchStripeEvent(event, env, testMode) {
  const type = event.type;
  const obj = event.data && event.data.object ? event.data.object : {};
  if (type === "checkout.session.completed") return handleCheckoutCompleted(obj, env, testMode);
  if (type === "charge.refunded") return handleChargeRefunded(obj, env, testMode, event);
  if (type === "charge.dispute.created") return handleDisputeCreated(obj, env, testMode, event);
  if (type === "customer.subscription.created") return handleSubscriptionCreated(obj, env, testMode, event);
  if (type === "customer.subscription.updated") return handleSubscriptionUpdated(obj, env, testMode);
  if (type === "customer.subscription.deleted") return handleSubscriptionDeleted(obj, env, testMode);
  if (type === "invoice.paid") return handleInvoicePaid(obj, env, testMode);
  return json({ ok: true, ignored: type });
}

async function handleInvoicePaid(obj, env, testMode) {
  const priced = tierForStripePrice(env, priceIdFromStripeObject(obj));
  if (!priced) return json({ ok: true, ignored: "invoice.paid" });
  const parent = obj.parent && obj.parent.subscription_details;
  const subId = stripeId(obj.subscription) || stripeId(parent && parent.subscription);
  let loaded = null;
  if (subId) {
    const mapping = await readMapping(env, testMode, "stripe-subscription:", subId);
    loaded = await loadMappedLicense(env, testMode, mapping);
  }
  if (!loaded) loaded = await loadByCustomer(env, stripeId(obj.customer), testMode);
  if (!loaded || !loaded.record) return json({ ok: true, ignored: "invoice.paid_no_license" });
  const record = loaded.record;
  if (!isActiveLicense(record)) return json({ ok: true });
  if (isLegacyRecord(record)) return json({ ok: true, ignored: "invoice.paid" });
  const status = String(record.plan_status || "");
  if (status === "active" && record.paid_tier === priced.tier) {
    return json({ ok: true, plan_status: "active", plan_tier: record.plan });
  }
  if (status !== "trialing" && status !== "free" && status !== "canceled" && status !== "past_due") {
    return json({ ok: true, ignored: "invoice.paid" });
  }
  applyTierStatus(record, "active", priced.tier, priced.priceId, new Date().toISOString());
  record.status = "active";
  if (subId) record.stripe_subscription = subId;
  if (env.LICENSES) {
    await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
    if (subId) {
      await env.LICENSES.put(nsPrefix(testMode) + "stripe-subscription:" + subId,
        JSON.stringify({ key: loaded.key, product: priced.tier }));
    }
  }
  await syncPaidLicense(env, loaded.key, record);
  return json({ ok: true, plan_status: "active", plan_tier: record.plan, paid_tier: priced.tier });
}

async function handleStripeWebhook(request, env) {
  const sig = request.headers.get("stripe-signature");
  const rawBody = await request.text();
  let event;
  try { event = JSON.parse(rawBody); } catch (e) { return json({ ok: false, error: "bad_json" }, 400); }
  const testMode = event.livemode === false;
  const secret = testMode ? env.STRIPE_WEBHOOK_SECRET_TEST : env.STRIPE_WEBHOOK_SECRET;
  if (testMode && !secret) return json({ ok: false, error: "test_mode_not_configured" }, 400);
  if (!await verifyStripeSig(rawBody, sig, secret)) {
    return json({ ok: false, error: "bad_signature" }, 400);
  }
  if (!event.id) return json({ ok: false, error: "missing_event_id" }, 400);
  const claim = await claimStripeEvent(env, event.id, testMode);
  if (claim.duplicate) return json({ ok: true, deduped: true });
  let res;
  try {
    res = await dispatchStripeEvent(event, env, testMode);
  } catch (e) {
    // A handler throw is a retryable failure, not a completed event.
    await releaseStripeEvent(env, event.id, testMode);
    return json({ ok: false, error: "handler_error" }, 500);
  }
  // Only a 2xx outcome marks the event done. A non-2xx outcome (the
  // retryable failures from Task #217 items 2-3) releases the claim, so
  // Stripe's retry is processed instead of being deduped. Without this,
  // the old finally-block marked failed events done and every retry came
  // back { deduped: true } — the retry never ran.
  if (res.status >= 200 && res.status < 300) {
    await finishStripeEvent(env, event.id, testMode);
  } else {
    await releaseStripeEvent(env, event.id, testMode);
  }
  return res;
}

async function handleCreateKey(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.create-key", response);
  if (!env.LICENSES) return done(json({ ok: false, error: "not_configured" }, 503));
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const testMode = body.test === true;
  const email = String(body.email || "manual@fleetlybots.com").trim();
  const plan = body.plan === "membership" ? "membership" : "template";
  const key = await issueUniqueLicenseKey(env, testMode);
  if (!key) return done(json({ ok: false, error: "key_collision" }, 500));
  const today = new Date().toISOString().split("T")[0];
  const rec = {
    email: email,
    name: body.name ? String(body.name).slice(0, 200) : "",
    status: "active",
    plan: plan,
    purchased: today,
    created: new Date().toISOString(),
    note: body.note ? String(body.note).slice(0, 500) : "manual",
    owns_template: plan === "template",
    test: testMode,
  };
  await env.LICENSES.put(licenseStorageKey(key, testMode), JSON.stringify(rec));
  if (email) {
    await env.LICENSES.put(nsPrefix(testMode) + "license-email:" + email.toLowerCase(), key);
  }
  return done(json({ ok: true, key: key, test: testMode }));
}

async function listStoredLicenseKeys(env, testMode) {
  if (!env.LICENSES || typeof env.LICENSES.list !== "function") return [];
  const prefix = nsPrefix(testMode) + "license:";
  const keys = [];
  let cursor;
  do {
    const page = await env.LICENSES.list({ prefix: prefix, cursor: cursor });
    const rows = page && page.keys ? page.keys : [];
    for (const row of rows) {
      const name = row && row.name ? row.name : "";
      if (name.indexOf(prefix) === 0) keys.push(name.slice(prefix.length));
    }
    cursor = page && page.list_complete === false ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

// Safety net for licenses created before a subscription id was stored.
// Idempotent: a mapping that already points at this license is left as-is,
// and a region-refusal row is not overwritten. dry_run lists the writes.
async function handleBackfillSubscriptionMappings(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.backfill-subscription-mappings", response);
  if (request.method !== "POST") return done(json({ ok: false, error: "method" }, 405));
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const dryRun = body.dry_run !== false;
  const testMode = body.test === true;
  const prefix = nsPrefix(testMode);
  const requested = Array.isArray(body.keys) ? body.keys.map(key => String(key || "").trim()).filter(Boolean) : null;
  const keys = requested || await listStoredLicenseKeys(env, testMode);
  const changes = [];
  for (const key of keys) {
    const record = await env.LICENSES.get(licenseStorageKey(key, testMode), "json");
    const ending = licenseEnding(key);
    if (!record || !record.stripe_customer) {
      changes.push({ license_ending: ending, action: "skip", reason: "no_customer" });
      continue;
    }
    const listed = await stripeApi(env, testMode, "GET",
      "/v1/subscriptions?customer=" + encodeURIComponent(record.stripe_customer) + "&status=all&limit=100");
    if (!listed.ok) return done(json({ ok: false, error: "stripe_lookup_failed", code: listed.code || "stripe_error" }, 502));
    const subs = listed.data && Array.isArray(listed.data.data) ? listed.data.data : [];
    const matches = subscriptionsForLicense(subs, record, stripeUpdatesPriceId(env, testMode));
    if (matches.ambiguous) {
      changes.push({
        license_ending: ending,
        action: "skip",
        reason: "ambiguous",
        subscriptions: matches.ids,
      });
      continue;
    }
    for (const sub of matches.subs) {
      const subId = stripeId(sub && sub.id);
      if (!subId) continue;
      const name = prefix + "stripe-subscription:" + subId;
      const existing = parseJson(await env.LICENSES.get(name), null);
      const product = productForCheckout(record);
      const item = { license_ending: ending, subscription: subId, product: product };
      if (isRegionRefusal(existing)) {
        changes.push(Object.assign({ action: "skip", reason: "region_refusal" }, item));
        continue;
      }
      if (existing && existing.key === key) {
        changes.push(Object.assign({ action: "unchanged" }, item));
        continue;
      }
      if (existing && existing.key) {
        changes.push(Object.assign({ action: "skip", reason: "other_license" }, item));
        continue;
      }
      changes.push(Object.assign({ action: dryRun ? "would_write" : "write" }, item));
      if (!dryRun) {
        await env.LICENSES.put(name, JSON.stringify({ key: key, product: product }));
      }
    }
  }
  return done(json({ ok: true, dry_run: dryRun, changes: changes }));
}

// Same product checkout.session.completed stores: a $49 purchase stays
// "template" after the $8 schedule flips plan to membership, so a full
// refund of that purchase still revokes the key.
function productForCheckout(record) {
  if (record && (record.owns_template === true || record.plan === "template")) return "template";
  return "membership";
}

function subscriptionPriceIds(sub) {
  const items = sub && sub.items && Array.isArray(sub.items.data) ? sub.items.data : [];
  const ids = [];
  for (const item of items) {
    const price = item && item.price;
    const id = typeof price === "string" ? price : stripeId(price && price.id);
    if (id) ids.push(id);
  }
  return ids;
}

function subscriptionsForLicense(subs, record, updatesPriceId) {
  const matched = [];
  for (const sub of subs || []) {
    const subId = stripeId(sub && sub.id);
    if (!subId) continue;
    const scheduleId = stripeId(sub && sub.schedule);
    const known = subId === record.stripe_subscription
      || (scheduleId && scheduleId === record.stripe_subscription_schedule);
    const priced = !!(updatesPriceId && subscriptionPriceIds(sub).indexOf(updatesPriceId) !== -1);
    if (known || priced) matched.push(sub);
  }
  if (matched.length > 1) {
    return { ambiguous: true, ids: matched.map(sub => sub.id), subs: [] };
  }
  return { ambiguous: false, ids: [], subs: matched };
}

async function handleListUnmatchedMoney(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.unmatched-money", response);
  if (request.method !== "GET") return done(json({ ok: false, error: "method" }, 405));
  const testMode = new URL(request.url).searchParams.get("test") === "1";
  const prefix = nsPrefix(testMode) + "unmatched-money:";
  if (!env.LICENSES || typeof env.LICENSES.list !== "function") {
    return done(json({ ok: true, entries: [] }));
  }
  const page = await env.LICENSES.list({ prefix: prefix });
  const rows = page && page.keys ? page.keys : [];
  const entries = [];
  for (const row of rows) {
    const name = row && row.name ? row.name : "";
    const value = parseJson(await env.LICENSES.get(name), null);
    entries.push(value || { key: name });
  }
  return done(json({ ok: true, entries: entries }));
}

async function handleLookup(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.lookup", response);
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const key = String(body.key || "").trim();
  if (!key) return done(json({ ok: false, error: "key_required" }, 400));
  const found = await loadLicense(env, key);
  if (found && found.unknown) return done(json({ ok: false, error: "unavailable", retry: true }, 503));
  if (!found || !found.record) return done(json({ ok: false, error: "not_found", license_ending: licenseEnding(key) }, 404));
  try {
    return done(json(publicLicenseView(found.record, key, found.test)));
  } catch (e) {
    return done(json({ ok: false, error: "redaction_failed", license_ending: licenseEnding(key) }, 500));
  }
}

// Read-only. Live namespace first, then test, unless test=1 or test=0
// pins one. A region-refusal checkout has no license.
async function findLicenseByStripeRef(env, ref) {
  const modes = ref.modes;
  let refusal = null;
  for (const testMode of modes) {
    if (ref.session) {
      const mapping = await readMapping(env, testMode, "stripe-checkout:", ref.session);
      if (mapping && mapping.key) {
        const loaded = await loadMappedLicense(env, testMode, mapping);
        if (loaded) return { loaded: loaded };
      } else if (isRegionRefusal(mapping) && !refusal) {
        refusal = { test: testMode };
      }
    } else if (ref.customer) {
      const loaded = await loadByCustomer(env, ref.customer, testMode);
      if (loaded) return { loaded: loaded };
    }
  }
  if (refusal) return { refusal: refusal };
  return null;
}

function stripeLookupQuery(url) {
  const customer = String(url.searchParams.get("customer") || "").trim();
  const session = String(url.searchParams.get("session") || "").trim();
  const checkoutSession = String(url.searchParams.get("checkout_session") || "").trim();
  if (session && checkoutSession && session !== checkoutSession) {
    return { error: "conflicting_session" };
  }
  const sessionId = session || checkoutSession;
  if (customer && sessionId) return { error: "one_ref" };
  if (!customer && !sessionId) return { error: "ref_required" };
  const testParam = url.searchParams.get("test");
  let modes = [false, true];
  if (testParam === "1") modes = [true];
  else if (testParam === "0") modes = [false];
  else if (testParam != null && testParam !== "") return { error: "bad_test" };
  return { customer: customer, session: sessionId, modes: modes };
}

async function handleStripeLookup(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const query = stripeLookupQuery(new URL(request.url));
  const targetRef = query.error ? "" : (query.customer
    ? "customer:" + maskSessionId(query.customer)
    : "session:" + maskSessionId(query.session));
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.stripe-lookup", response, targetRef);
  if (query.error) return done(json({ ok: false, error: query.error }, 400));
  if (!env.LICENSES) return done(json({ ok: false, error: "not_configured" }, 503));
  const found = await findLicenseByStripeRef(env, query);
  if (found && found.refusal) {
    return done(json({ ok: false, error: "not_found", region_refusal: true }, 404));
  }
  if (!found || !found.loaded || !found.loaded.record) {
    return done(json({ ok: false, error: "not_found" }, 404));
  }
  const loaded = found.loaded;
  try {
    return done(json(stripeLookupView(loaded.record, loaded.key, loaded.test)));
  } catch (e) {
    return done(json({ ok: false, error: "redaction_failed", license_ending: licenseEnding(loaded.key) }, 500));
  }
}

async function handleRevoke(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.revoke", response);
  let body;
  try { body = await request.json(); } catch (e) { return done(json({ ok: false, error: "bad_json" }, 400)); }
  const key = String(body.key || "").trim();
  const reason = String(body.reason || "").trim().slice(0, 500);
  if (!key) return done(json({ ok: false, error: "key_required" }, 400));
  const found = await loadLicense(env, key);
  if (found && found.unknown) return done(json({ ok: false, error: "unavailable", retry: true }, 503));
  if (!found || !found.record) return done(json({ ok: false, error: "not_found", license_ending: licenseEnding(key) }, 404));
  if (!reason && found.record.status !== "revoked") {
    return done(json({ ok: false, error: "reason_required" }, 400));
  }
  const today = new Date().toISOString().split("T")[0];
  const steps = {};
  const started = performance.now();
  if (found.record.status !== "revoked") {
    found.record.status = "revoked";
    found.record.revoked_at = today;
    found.record.revoke_reason = reason;
    const d1Started = performance.now();
    await markLicenseInactive(env, key, "revoked");
    steps.d1 = Math.round(performance.now() - d1Started);
    const kvStarted = performance.now();
    await env.LICENSES.put(found.storageKey, JSON.stringify(found.record));
    steps.kv = Math.round(performance.now() - kvStarted);
    await purgeLicenseSends(env, key, found.record);
  }
  steps.total = Math.round(performance.now() - started);
  const payload = {
    ok: true,
    license_ending: licenseEnding(key),
    status: "revoked",
    revoked_at: found.record.revoked_at || "",
    revoke_reason: found.record.revoke_reason || "",
    test: found.test,
  };
  if (key.length > 4 && JSON.stringify(payload).includes(key)) {
    return done(json({ ok: false, error: "redaction_failed" }, 500));
  }
  return done(json(payload, 200, {
    "X-Fleetly-Timing": Object.keys(steps).map(name => name + "=" + steps[name] + "ms").join(", "),
  }));
}

async function handleRotate(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.rotate-key", response);
  if (!env.LICENSES) return done(json({ ok: false, error: "not_configured" }, 503));
  let body;
  try { body = await request.json(); } catch (e) { return done(json({ ok: false, error: "bad_json" }, 400)); }
  const oldKey = String(body.key || "").trim();
  if (!oldKey) return done(json({ ok: false, error: "key_required" }, 400));
  const found = await loadLicense(env, oldKey);
  if (found && found.unknown) return done(json({ ok: false, error: "unavailable", retry: true }, 503));
  if (!found || !found.record) return done(json({ ok: false, error: "not_found", license_ending: licenseEnding(oldKey) }, 404));
  if (found.record.status === "revoked") {
    return done(json({ ok: false, error: "revoked", license_ending: licenseEnding(oldKey) }, 409));
  }
  const testMode = found.test;
  const newKey = await issueUniqueLicenseKey(env, testMode);
  if (!newKey) return done(json({ ok: false, error: "key_collision" }, 500));
  // D1 first: retire the old key, its connection keys, and its OAuth tokens,
  // and point the new key at the same license so the silo is not orphaned.
  await rotateStoredLicense(env, oldKey, newKey);
  const today = new Date().toISOString().split("T")[0];
  const fresh = {
    email: found.record.email || "",
    name: found.record.name || "",
    status: "active",
    plan: found.record.plan || "template",
    purchased: found.record.purchased || today,
    created: today,
    stripe_customer: found.record.stripe_customer || "",
    stripe_subscription: found.record.stripe_subscription || "",
    stripe_payment_intent: found.record.stripe_payment_intent || "",
    stripe_session: found.record.stripe_session || "",
    owns_template: found.record.owns_template === true,
    note: found.record.note || "",
    test: testMode,
    rotated_from_ending: licenseEnding(oldKey),
  };
  found.record.status = "deactivated";
  found.record.deactivated_at = today;
  found.record.deactivate_reason = "rotated";
  found.record.rotated_to_ending = licenseEnding(newKey);
  const prefix = nsPrefix(testMode);
  await env.LICENSES.put(licenseStorageKey(newKey, testMode), JSON.stringify(fresh));
  await env.LICENSES.put(found.storageKey, JSON.stringify(found.record));
  if (fresh.email) await env.LICENSES.put(prefix + "license-email:" + fresh.email.toLowerCase(), newKey);
  if (fresh.stripe_customer) await env.LICENSES.put(prefix + "license-customer:" + fresh.stripe_customer, newKey);
  const product = fresh.owns_template ? "template" : "membership";
  if (fresh.stripe_payment_intent) {
    await env.LICENSES.put(prefix + "stripe-payment:" + fresh.stripe_payment_intent,
      JSON.stringify({ key: newKey, product: product }));
  }
  if (fresh.stripe_session) {
    await env.LICENSES.put(prefix + "stripe-checkout:" + fresh.stripe_session,
      JSON.stringify({ key: newKey, product: product }));
  }
  if (fresh.stripe_subscription) {
    await env.LICENSES.put(prefix + "stripe-subscription:" + fresh.stripe_subscription,
      JSON.stringify({ key: newKey, product: "membership" }));
  }
  const mail = await sendKeyEmail(env, fresh.email, newKey, fresh.plan, true, testMode);
  return done(json({
    ok: true,
    key: newKey,
    license_ending: licenseEnding(newKey),
    previous_ending: licenseEnding(oldKey),
    email_sent: mail.sent,
    test: testMode,
  }));
}

// ---- OTA skill/KB update emails ----
// Buyers register a Coordinator inbox. An admin run (dry-run by default)
// emails that inbox the rows that changed since the license's last send.
// The scheduled sync does not send mail.

function updatesFrom(env) {
  return pinnedUpdatesFrom(env && env.UPDATES_FROM);
}

function updatesBase(env) {
  return ((env && env.UPDATES_PUBLIC_BASE) || "https://api.fleetlybots.com").replace(/\/$/, "");
}

// Broadcast walks live licenses only. A test key is included when the
// admin names it, and loadLicense keeps that record in the test namespace.
async function listLicenseKeys(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.LICENSES.list({ prefix: "license:", cursor: cursor, limit: 1000 });
    for (const entry of (page.keys || [])) {
      const name = entry.name.startsWith("license:") ? entry.name.slice("license:".length) : "";
      if (name) keys.push(name);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

async function loadUpdateCatalog(env) {
  const items = [];
  const skillIndex = parseJson(await env.LICENSES.get("skill-index"), []);
  const skillDeprecated = parseJson(await env.LICENSES.get("skill-deprecated"), []);
  for (const slug of skillIndex) {
    const rec = parseJson(await env.LICENSES.get("skill-record:" + slug), null);
    if (!rec || rec.deprecated) continue;
    items.push({
      storageKey: "skill:" + slug,
      type: "skill",
      match: rec.match,
      version: rec.version || contentVersion("", rec.text),
      added: rec.added || "",
      text: rec.text,
      deprecated: false,
    });
  }
  for (const slug of skillDeprecated) {
    if (skillIndex.includes(slug)) continue;
    const rec = parseJson(await env.LICENSES.get("skill-record:" + slug), null);
    if (!rec) continue;
    items.push({
      storageKey: "skill:" + slug,
      type: "skill",
      match: rec.match,
      version: rec.version || contentVersion("", rec.text),
      added: rec.added || "",
      text: rec.text,
      deprecated: true,
    });
  }
  const kbCatalog = parseJson(await env.LICENSES.get("kb-catalog"), []);
  const kbDeprecated = parseJson(await env.LICENSES.get("kb-deprecated"), []);
  for (const id of kbCatalog) {
    const article = parseJson(await env.LICENSES.get("kb:" + id), null);
    if (!article) continue;
    items.push({
      storageKey: "kb:" + id,
      type: "kb",
      match: article.title,
      version: article.version || contentVersion("", article.body),
      added: "",
      text: article.body,
      deprecated: false,
    });
  }
  for (const id of kbDeprecated) {
    if (kbCatalog.includes(id)) continue;
    const article = parseJson(await env.LICENSES.get("kb:" + id), null);
    if (!article) continue;
    items.push({
      storageKey: "kb:" + id,
      type: "kb",
      match: article.title,
      version: article.version || contentVersion("", article.body),
      added: "",
      text: article.body,
      deprecated: true,
    });
  }
  return items;
}

async function peekUpdateIds(env, date, count) {
  const ymd = date.replace(/-/g, "");
  const start = parseInt(await env.LICENSES.get("updates-seq:" + ymd) || "0", 10);
  const ids = [];
  for (let i = 1; i <= count; i++) ids.push(formatUpdateId(date, start + i));
  return ids;
}

async function reserveUpdateIds(env, date, count) {
  const ids = await peekUpdateIds(env, date, count);
  if (!count) return ids;
  const ymd = date.replace(/-/g, "");
  const start = parseInt(await env.LICENSES.get("updates-seq:" + ymd) || "0", 10);
  await env.LICENSES.put("updates-seq:" + ymd, String(start + count));
  return ids;
}

async function ensureUnsubToken(env, key, lic, testMode) {
  if (lic.updates_unsub_token) return lic.updates_unsub_token;
  const token = makeUnsubToken();
  lic.updates_unsub_token = token;
  const prefix = nsPrefix(!!testMode);
  await env.LICENSES.put(prefix + "license:" + key, JSON.stringify(lic));
  await env.LICENSES.put(prefix + "updates-unsub:" + token, key);
  return token;
}

async function purgeLicenseSends(env, licenseKey, record) {
  if (!env || !env.DB || !licenseKey) return;
  let hash = "";
  try {
    hash = await sha256Hex(licenseKey);
  } catch (e) {
    console.warn(JSON.stringify({ event: "update_send_purge_failed" }));
    return;
  }
  const status = (record && record.status) || "revoked";
  const coordinator = (record && record.coordinator_email) || null;
  const buyer = (record && record.email) || null;
  try {
    await retryPendingPurges(env.DB);
    await forgetUpdateLicense(env.DB, hash);
    await purgeUpdateSendsForLicense(env.DB, {
      license_key_hash: hash,
      emails: [buyer, coordinator].filter(Boolean),
      emailUsedByActiveLicense: (email) => coordinatorUsedByActiveLicense(env.DB, email, hash),
    });
    await clearPurgeRetry(env.DB, hash);
  } catch (e) {
    console.warn(JSON.stringify({
      event: "update_send_purge_failed",
      license_key_prefix: String(hash).slice(0, 8),
    }));
    try {
      await enqueuePurgeRetry(env.DB, {
        license_key_hash: hash,
        coordinator_email: coordinator,
        email: buyer,
        status: status,
        now: new Date().toISOString(),
      });
    } catch (e2) {
      console.warn(JSON.stringify({ event: "update_send_purge_retry_failed" }));
    }
  }
}

async function flagStuckSending(db, row, stuckBefore, now) {
  if (!row || row.status !== "sending") return false;
  const started = row.first_attempt_at;
  if (!started || started >= stuckBefore) return false;
  await markPartStuck(db, {
    now: now,
    batch_id: row.batch_id,
    recipient: row.recipient,
    part: row.part,
  });
  const stuckEvent = {
    event: "update_part_stuck",
    batch_id: row.batch_id,
    part: row.part,
    update_id: row.update_id,
  };
  if (row.license_key_hash) stuckEvent.license_key_prefix = String(row.license_key_hash).slice(0, 8);
  console.warn(JSON.stringify(stuckEvent));
  return true;
}

async function sendUpdateEmail(env, to, rendered, unsubscribeUrl, idempotencyKey) {
  const doFetch = http(env);
  const payload = {
    from: updatesFrom(env),
    to: [to],
    subject: rendered.subject,
    text: rendered.text,
  };
  if (unsubscribeUrl) {
    payload.headers = { "List-Unsubscribe": "<" + unsubscribeUrl + ">" };
  }
  const headers = {
    "Authorization": "Bearer " + env.RESEND_API_KEY,
    "Content-Type": "application/json",
  };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const r = await doFetch("https://api.resend.com/emails", {
    method: "POST",
    headers: headers,
    body: JSON.stringify(payload),
  });
  let providerMessageId = null;
  try {
    const data = await r.json();
    if (data && data.id) providerMessageId = String(data.id);
  } catch (e) { providerMessageId = null; }
  return { sent: r.ok, status: r.status, provider_message_id: providerMessageId };
}

async function handleCoordinator(request, env) {
  if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "bad_json" }, 400); }
  const key = (body.key || "").trim();
  const email = (body.email || "").trim();
  if (!key || !email) return json({ ok: false, error: "key_and_email_required" }, 400);
  if (!validEmail(email)) return json({ ok: false, error: "bad_email" }, 400);
  if (!env.LICENSES) return json({ ok: false, error: "not_configured" }, 503);
  const gate = await requireActiveLicense(env, key);
  if (!gate.ok) return gate.response;
  const lic = gate.record;
  lic.coordinator_email = email;
  await ensureUnsubToken(env, key, lic, gate.test);
  await env.LICENSES.put(gate.storageKey, JSON.stringify(lic));
  const resp = { ok: true };
  if (gate.test) resp.test = true;
  return json(resp);
}

// Item 8 (Task #215): self-serve cancel of the scheduled $8/mo plan
// before it starts. GET shows a confirm page; POST cancels the schedule.
// The key keeps working either way — only the schedule is cancelled.
// After the $8 plan has started, the Customer Portal handles it.
function cancelUpdatesPage(title, body) {
  return new Response(
    "<!doctype html><meta charset=\"utf-8\"><title>" + escapeHtml(title) + "</title>"
    + "<body style=\"font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#11130f;\">"
    + "<h1 style=\"font-size:22px;\">" + escapeHtml(title) + "</h1>" + body
    + "</body>",
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function loadRecordByKey(env, key, testMode) {
  if (!env.LICENSES) return null;
  const order = testMode ? [true, false] : [false, true];
  for (const mode of order) {
    const storageKey = licenseStorageKey(key, mode);
    const record = await env.LICENSES.get(storageKey, "json");
    if (record) return { key: key, record: record, storageKey: storageKey, test: mode };
  }
  return null;
}

// Item 1 (Task #217): Customer Portal billing link. GET /api/billing?key=...
// creates a Stripe Billing Portal session for the key's customer and
// redirects the buyer to billing.stripe.com, where they can update the
// card, see payment history, or cancel after the $8 plan starts. The
// portal sends them back to the cancel page for this key.
async function handleBilling(request, env) {
  if (request.method !== "GET") return json({ ok: false, error: "method" }, 405);
  const url = new URL(request.url);
  const key = (url.searchParams.get("key") || "").trim();
  const testMode = url.searchParams.get("test") === "1";
  if (!key || !/^FL-[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/.test(key)) {
    return cancelUpdatesPage("Manage billing",
      "<p>That billing link doesn't look right. Use the link from your Fleetly welcome email.</p>");
  }
  if (!env.LICENSES) return json({ ok: false, error: "not_configured" }, 503);
  const loaded = await loadRecordByKey(env, key, testMode);
  if (!loaded) {
    return cancelUpdatesPage("Manage billing",
      "<p>No Fleetly purchase was found for this key.</p>");
  }
  const record = loaded.record;
  if (!record.stripe_customer) {
    return cancelUpdatesPage("Manage billing",
      "<p>There's no billing record on this key yet. Reply to your welcome email and the Fleetly team will help.</p>");
  }
  const session = await stripeApi(env, loaded.test, "POST", "/v1/billing_portal/sessions", {
    customer: record.stripe_customer,
    return_url: updatesBase(env) + "/api/cancel-updates?key=" + encodeURIComponent(key) + (loaded.test ? "&test=1" : ""),
  });
  if (!session.ok || !session.data || !session.data.url) {
    return cancelUpdatesPage("Manage billing",
      "<p>The billing portal isn't available right now" + (session.error ? " (" + escapeHtml(session.error) + ")" : "") + ". Reply to your welcome email and the Fleetly team will help.</p>");
  }
  return Response.redirect(session.data.url, 302);
}

async function handleCancelUpdates(request, env) {
  if (request.method !== "GET" && request.method !== "POST") {
    return json({ ok: false, error: "method" }, 405);
  }
  const url = new URL(request.url);
  const key = (url.searchParams.get("key") || "").trim();
  const testMode = url.searchParams.get("test") === "1";
  if (!key || !/^FL-[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/.test(key)) {
    return cancelUpdatesPage("Cancel Updates & Support",
      "<p>That cancel link doesn't look right. Use the link from your Fleetly welcome email.</p>");
  }
  if (!env.LICENSES) return json({ ok: false, error: "not_configured" }, 503);
  const loaded = await loadRecordByKey(env, key, testMode);
  if (!loaded) {
    return cancelUpdatesPage("Cancel Updates & Support",
      "<p>No Fleetly purchase was found for this key.</p>");
  }
  const record = loaded.record;
  const firstBill = record.updates_first_bill || "";
  if (!record.stripe_subscription_schedule || record.updates_schedule_cancelled) {
    return cancelUpdatesPage("Cancel Updates & Support",
      "<p>There's no scheduled $8/mo plan on this key, so nothing to cancel. The key you received at purchase keeps working.</p>");
  }
  if (record.stripe_subscription || record.updates_schedule_released) {
    const billingUrl = updatesBase(env) + "/api/billing?key=" + encodeURIComponent(key) + (testMode ? "&test=1" : "");
    return cancelUpdatesPage("Cancel Updates & Support",
      "<p>Your $8/mo Updates & Support has already started. Manage it in the <a href=\"" + escapeHtml(billingUrl) + "\">Customer Portal</a> — update your card, see payment history, or cancel.</p>");
  }
  if (request.method === "GET") {
    const when = firstBill
      ? " Your first $8 charge would be on <strong>" + escapeHtml(firstBill) + "</strong>."
      : "";
    const billingUrl = updatesBase(env) + "/api/billing?key=" + encodeURIComponent(key) + (testMode ? "&test=1" : "");
    return cancelUpdatesPage("Cancel Updates & Support",
      "<p>Cancel your scheduled $8/mo Updates &amp; Support?" + when
      + " The key you received at purchase keeps working — the template and core skills stay.</p>"
      + "<form method=\"post\" action=\"" + escapeHtml(url.pathname + url.search) + "\">"
      + "<button type=\"submit\" style=\"padding:12px 24px;font-size:16px;background:#ef654c;color:#fff;border:0;border-radius:8px;cursor:pointer;\">Cancel the scheduled $8/mo plan</button></form>"
      + "<p>You can also <a href=\"" + escapeHtml(billingUrl) + "\">manage your billing in the Customer Portal</a> — update the card that will be charged.</p>");
  }
  const cancelled = await cancelUpdatesSchedule(env, loaded.test, record.stripe_subscription_schedule);
  if (!cancelled.ok) {
    record.updates_schedule_cancel_error = cancelled.error;
    await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
    return cancelUpdatesPage("Cancel Updates & Support",
      "<p>That didn't go through (" + escapeHtml(cancelled.error) + "). Reply to your welcome email and the Fleetly team will cancel it for you.</p>");
  }
  record.updates_schedule_cancelled = true;
  // No future Updates & Support: the buyer keeps the template (the
  // included 6 months still apply through the purchased-date gate).
  record.plan = "template";
  await env.LICENSES.put(loaded.storageKey, JSON.stringify(record));
  return cancelUpdatesPage("Updates & Support cancelled",
    "<p>Done — you won't be charged the $8/mo. The key you received at purchase keeps working.</p>");
}

async function handleUnsubscribe(request, env) {
  if (request.method !== "GET" && request.method !== "POST") {
    return json({ ok: false, error: "method" }, 405);
  }
  const url = new URL(request.url);
  let token = (url.searchParams.get("token") || "").trim();
  if (!token && request.method === "POST") {
    try {
      const body = await request.json();
      token = (body.token || "").trim();
    } catch (e) { token = ""; }
  }
  if (!token) return json({ ok: false, error: "token_required" }, 400);
  if (!env.LICENSES) return json({ ok: false, error: "not_configured" }, 503);
  let key = await env.LICENSES.get("updates-unsub:" + token);
  let testMode = false;
  if (!key) {
    key = await env.LICENSES.get("test:updates-unsub:" + token);
    testMode = !!key;
  }
  if (!key) return json({ ok: false, error: "not_found" }, 404);
  const storageKey = licenseStorageKey(key, testMode);
  const lic = await env.LICENSES.get(storageKey, "json");
  if (!lic) return json({ ok: false, error: "not_found" }, 404);
  lic.updates_opt_out = true;
  await env.LICENSES.put(storageKey, JSON.stringify(lic));
  if (request.method === "GET") {
    return new Response(
      "<!doctype html><meta charset=\"utf-8\"><title>Fleetly updates</title>"
      + "<p>Fleetly update emails are turned off for this license. You can keep using Fleetly.</p>",
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  return json({ ok: true, updates_opt_out: true });
}

async function runUpdates(env, options) {
  if (env && env.DB) {
    try {
      await retryPendingPurges(env.DB);
    } catch (e) {
      console.warn(JSON.stringify({ event: "update_send_purge_retry_failed" }));
    }
  }
  const dryRun = options.dryRun !== false;
  const date = options.date || new Date().toISOString().slice(0, 10);
  const catalog = await loadUpdateCatalog(env);
  const keys = options.onlyKey ? [options.onlyKey] : await listLicenseKeys(env);
  const pending = [];
  const skipped = [];

  for (const key of keys) {
    const ending = licenseEnding(key);
    const found = await loadLicense(env, key);
    if (found && found.unknown) {
      skipped.push({ license_ending: ending, reason: "unavailable" });
      continue;
    }
    if (env.DB && found && found.record) {
      try {
        const hash = await sha256Hex(key);
        if (isActiveLicense(found.record)) {
          await rememberUpdateLicense(env.DB, {
            license_key_hash: hash,
            coordinator_email: found.record.coordinator_email || null,
            email: found.record.email || null,
            status: "active",
            now: new Date().toISOString(),
          });
        } else {
          await forgetUpdateLicense(env.DB, hash);
        }
      } catch (e) {
        console.warn(JSON.stringify({ event: "update_license_remember_failed" }));
      }
    }
    if (!isActiveLicense(found && found.record)) {
      skipped.push({ license_ending: ending, reason: "inactive" });
      continue;
    }
    const lic = found.record;
    if (lic.updates_opt_out) {
      skipped.push({ license_ending: ending, reason: "opt_out" });
      continue;
    }
    const to = (lic.coordinator_email || "").trim();
    if (!to) {
      skipped.push({ license_ending: ending, reason: "no_coordinator" });
      continue;
    }
    const sentKey = nsPrefix(found.test) + "updates-sent:" + key;
    const sent = parseJson(await env.LICENSES.get(sentKey), {});
    const items = diffForLicense(catalog, sent.versions || {}, lic);
    if (items.length === 0) {
      skipped.push({ license_ending: ending, reason: "no_changes" });
      continue;
    }
    pending.push({ key: key, lic: lic, to: to, sent: sent, items: items, test: found.test, sentKey: sentKey });
  }

  let fromAddress;
  try {
    fromAddress = updatesFrom(env);
  } catch (e) {
    if (e instanceof UpdatesFromError || (e && e.code === "bad_sender")) {
      return { ok: false, error: "bad_sender", message: e.message, dry_run: dryRun, status: 400 };
    }
    throw e;
  }

  if (!dryRun && pending.length && !env.RESEND_API_KEY) {
    return { ok: false, error: "not_configured", dry_run: false, status: 503 };
  }
  if (!dryRun && pending.length && !env.DB) {
    return { ok: false, error: "not_configured", message: "DB binding is required", dry_run: false, status: 503 };
  }

  let fleetlyUpdate = null;
  if (pending.length) {
    const storedVersion = await env.LICENSES.get("updates-release-version") || "";
    if (!storedVersion) {
      return {
        ok: false,
        error: "release_version_missing",
        message: "updates-release-version is not set. Refusing to guess a Fleetly version.",
        dry_run: dryRun,
        status: 409,
      };
    }
    fleetlyUpdate = nextFleetlyVersion(catalog.map(row => row.version).concat([storedVersion]));
  }
  const receiptsTo = (env && env.UPDATES_RECEIPTS_TO) || UPDATES_RECEIPTS_TO;

  const planned = [];
  for (const row of pending) {
    const ending = licenseEnding(row.key);
    let groups;
    try {
      groups = await splitUpdateItems(row.items, {
        licenseKey: row.key,
        fleetlyUpdate: fleetlyUpdate,
        receiptsTo: receiptsTo,
      });
    } catch (e) {
      if (e instanceof UpdateTooLargeError || (e && e.code === "change_too_large")) {
        return {
          ok: false,
          error: "change_too_large",
          message: e.message,
          trigger: e.trigger,
          length: e.length,
          dry_run: dryRun,
          status: 400,
        };
      }
      if (e instanceof LicenseKeyLeakError || (e && e.code === "license_key_leak")) {
        skipped.push({ license_ending: ending, reason: "render_blocked" });
        continue;
      }
      throw e;
    }
    planned.push({ row: row, groups: groups });
  }

  if (env.DB) await ensureUpdateSendSchema(env.DB);

  const emails = [];
  const updateIds = [];
  let peeked = 0;
  let anyComplete = false;

  async function allocateIds(count) {
    if (!count) return [];
    if (dryRun) {
      const ids = await peekUpdateIds(env, date, peeked + count);
      const slice = ids.slice(peeked);
      peeked += count;
      return slice;
    }
    return reserveUpdateIds(env, date, count);
  }

  for (const plan of planned) {
    const row = plan.row;
    const groups = plan.groups;
    const ending = licenseEnding(row.key);
    const batchChanges = changesForItems(groups.flat());
    const batchHash = await hashUpdateBatch(batchChanges);
    const licenseKeyHash = await sha256Hex(row.key);
    const batchId = await batchIdFor(row.to, batchHash, licenseKeyHash);
    let stored = [];
    if (env.DB) stored = await findRecipientBatch(env.DB, row.to, batchHash, licenseKeyHash);
    if (stored.length && stored.length !== groups.length) {
      return {
        ok: false,
        error: "batch_shape_changed",
        message: "an incomplete batch for this recipient no longer matches the split",
        dry_run: dryRun,
        status: 409,
      };
    }

    const reusing = stored.length > 0;
    let partIds = reusing ? stored.map(entry => entry.update_id) : null;
    if (!reusing) {
      const freshIds = await allocateIds(groups.length);
      if (!dryRun) {
        const now = new Date().toISOString();
        for (let i = 0; i < groups.length; i++) {
          await insertQueuedPart(env.DB, {
            batch_id: batchId,
            batch_hash: batchHash,
            part: i + 1,
            parts_total: groups.length,
            update_id: freshIds[i],
            recipient: row.to,
            license_key_hash: licenseKeyHash,
            now: now,
          });
        }
        stored = await findRecipientBatch(env.DB, row.to, batchHash, licenseKeyHash);
        partIds = stored.map(entry => entry.update_id);
      } else {
        partIds = freshIds;
      }
    }
    for (const id of partIds) updateIds.push(id);
    const runner = crypto.randomUUID();
    const stale = new Date(Date.now() - CLAIM_LEASE_MS).toISOString();
    const stuckBefore = new Date(Date.now() - STUCK_SENDING_MS).toISOString();
    let halt = null;
    let held = !!dryRun;
    if (!dryRun) {
      const now = new Date().toISOString();
      for (let i = 0; i < stored.length; i++) {
        const partRow = stored[i];
        if (partRow.status === "sent" || partRow.status === "abandoned") continue;
        if (partRow.status === "stuck" || await flagStuckSending(env.DB, partRow, stuckBefore, now)) {
          halt = { error: "part_stuck", retry: false, part: partRow.part, updateId: partRow.update_id };
          break;
        }
      }
      if (!halt) {
        const claimed = await claimBatch(env.DB, {
          runner: runner,
          now: new Date().toISOString(),
          stale: stale,
          batch_id: batchId,
          recipient: row.to,
        });
        held = claimed > 0;
        if (!held) {
          skipped.push({ license_ending: ending, reason: "batch_claimed", batch_id: batchId });
          continue;
        }
      }
    }

    let token = row.lic.updates_unsub_token || "";
    if (!token && !dryRun) token = await ensureUnsubToken(env, row.key, row.lic, row.test);
    const unsubscribeUrl = token
      ? updatesBase(env) + "/api/updates/unsubscribe?token=" + encodeURIComponent(token)
      : "";

    let renderFailed = false;
    let blocked = false;
    try {
    if (!halt) for (let i = 0; i < groups.length; i++) {
      const prior = stored[i];
      if (prior && (prior.status === "sent" || prior.status === "abandoned")) continue;
      if (blocked) continue;
      let rendered;
      try {
        rendered = await renderUpdateEmail({
          updateId: partIds[i],
          licenseKey: row.key,
          fleetlyUpdate: fleetlyUpdate,
          receiptsTo: receiptsTo,
          recipient: row.to,
          items: groups[i],
          part: i + 1,
          partsTotal: groups.length,
          batchId: batchId,
          batchHash: batchHash,
          batchChanges: batchChanges,
        });
      } catch (e) {
        if (e instanceof LicenseKeyLeakError || (e && e.code === "license_key_leak")) {
          skipped.push({ license_ending: ending, reason: "render_blocked" });
          renderFailed = true;
          break;
        }
        throw e;
      }
      if (rendered.text.length > UPDATE_EMAIL_MAX_CHARS) {
        return {
          ok: false,
          error: "change_too_large",
          message: "rendered update email exceeds " + UPDATE_EMAIL_MAX_CHARS + " characters",
          length: rendered.text.length,
          dry_run: dryRun,
          status: 400,
        };
      }
      if (dryRun) {
        emails.push({
          to: row.to,
          subject: rendered.subject,
          text: rendered.text,
          license_ending: rendered.license_ending,
          update_id: partIds[i],
          batch_id: batchId,
          part: i + 1,
          parts_total: groups.length,
          changes: groups[i].length,
          membership_required: groups[i].filter(item => item.membership_required).length,
          dry_run: true,
          retry: reusing,
        });
        continue;
      }

      const now = new Date().toISOString();
      const current = await getSendPart(env.DB, batchId, row.to, i + 1);
      if (current && (current.status === "sent" || current.status === "abandoned")) continue;
      if (current && current.status === "stuck") {
        halt = { error: "part_stuck", retry: false, part: i + 1, updateId: partIds[i] };
        break;
      }
      const stuck = await flagStuckSending(env.DB, current, stuckBefore, now);
      if (stuck) {
        halt = { error: "part_stuck", retry: false, part: i + 1, updateId: partIds[i] };
        break;
      }
      const won = await claimPart(env.DB, {
        runner: runner,
        now: now,
        stale: stale,
        batch_id: batchId,
        recipient: row.to,
        part: i + 1,
      });
      if (won !== 1) {
        const afterClaim = await getSendPart(env.DB, batchId, row.to, i + 1);
        if (afterClaim && (afterClaim.status === "sent" || afterClaim.status === "abandoned")) continue;
        if (afterClaim && afterClaim.status === "stuck") {
          halt = { error: "part_stuck", retry: false, part: i + 1, updateId: partIds[i] };
          break;
        }
        const stuckAfter = await flagStuckSending(env.DB, afterClaim, stuckBefore, now);
        if (stuckAfter) {
          halt = { error: "part_stuck", retry: false, part: i + 1, updateId: partIds[i] };
          break;
        }
        halt = { error: "part_in_flight", retry: true, part: i + 1, updateId: partIds[i] };
        break;
      }
      let result;
      try {
        result = await sendUpdateEmail(env, row.to, rendered, unsubscribeUrl, batchId + ":" + (i + 1));
      } catch (e) {
        result = { sent: false, status: 0, provider_message_id: null };
      }
      if (!result.sent) {
        await markPartFailed(env.DB, {
          now: now,
          batch_id: batchId,
          recipient: row.to,
          part: i + 1,
        });
        skipped.push({
          license_ending: ending,
          reason: "send_failed",
          status: result.status,
          update_id: partIds[i],
          batch_id: batchId,
          part: i + 1,
        });
        blocked = true;
        continue;
      }
      try {
        await markPartSent(env.DB, {
          now: now,
          provider_message_id: result.provider_message_id,
          batch_id: batchId,
          recipient: row.to,
          part: i + 1,
        });
      } catch (e) {
        console.warn(JSON.stringify({
          event: "update_part_sent_write_failed",
          batch_id: batchId,
          part: i + 1,
          update_id: partIds[i],
        }));
        halt = { error: "part_in_flight", retry: true, part: i + 1, updateId: partIds[i] };
        break;
      }
      emails.push({
        to: row.to,
        subject: rendered.subject,
        text: rendered.text,
        license_ending: rendered.license_ending,
        update_id: partIds[i],
        batch_id: batchId,
        part: i + 1,
        parts_total: groups.length,
        changes: groups[i].length,
        membership_required: groups[i].filter(item => item.membership_required).length,
        provider_message_id: result.provider_message_id,
        dry_run: false,
        sent: true,
        retry: reusing,
      });
    }
    } finally {
      if (!dryRun && held) {
        await releaseBatchClaim(env.DB, {
          now: new Date().toISOString(),
          batch_id: batchId,
          recipient: row.to,
          runner: runner,
        });
      }
    }
    if (halt) {
      skipped.push({
        license_ending: ending,
        reason: halt.error,
        retry: halt.retry,
        batch_id: batchId,
        part: halt.part,
        update_id: halt.updateId,
      });
      continue;
    }
    if (renderFailed || dryRun) continue;

    const after = await findRecipientBatch(env.DB, row.to, batchHash, licenseKeyHash);
    const terminal = after.length && after.every(entry => entry.status === "sent" || entry.status === "abandoned");
    if (terminal) {
      anyComplete = true;
      await env.LICENSES.put(row.sentKey, JSON.stringify({
        update_id: partIds[partIds.length - 1],
        update_ids: partIds,
        batch_id: batchId,
        batch_hash: batchHash,
        sent_at: new Date().toISOString(),
        fleetly_update: fleetlyUpdate,
        versions: nextVersionMap(row.sent.versions || {}, row.items),
      }));
    }
  }

  if (anyComplete) await env.LICENSES.put("updates-release-version", fleetlyUpdate);

  const incomplete = env.DB ? await listIncompleteBatches(env.DB) : [];
  const abandoned = env.DB ? await listAbandonedParts(env.DB) : [];

  return {
    ok: true,
    dry_run: dryRun,
    update_id: updateIds[0] || null,
    update_ids: updateIds,
    fleetly_update: planned.length ? fleetlyUpdate : null,
    from: fromAddress,
    date: date,
    sent: emails.filter(email => email.sent).length,
    emails: emails,
    skipped: skipped,
    incomplete: incomplete,
    abandoned: abandoned,
    catalog_empty: catalog.length === 0,
  };
}

async function handleClearUpdatePart(request, env) {
  if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  if (!env.DB) return finishAdmin(request, env, gate.operator, "legacy.clear-update-part", json({ ok: false, error: "not_configured" }, 503));
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const batchId = String(body.batch_id || "").trim();
  const recipient = String(body.recipient || "").trim();
  const part = Number(body.part);
  const action = body.action === "abandon" ? "abandon" : (body.action === "requeue" ? "requeue" : "");
  const targetRef = batchId && Number.isInteger(part) && part > 0 ? batchId + ":" + part : "";
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.clear-update-part", response, targetRef);
  if (!batchId || !recipient || !Number.isInteger(part) || part < 1 || !action) {
    return done(json({ ok: false, error: "invalid" }, 400));
  }
  await ensureUpdateSendSchema(env.DB);
  const current = await getSendPart(env.DB, batchId, recipient, part);
  if (!current) return done(json({ ok: false, error: "not_found" }, 404));
  if (current.status === "sent") return done(json({ ok: false, error: "already_sent" }, 409));
  const now = new Date().toISOString();
  if (action === "requeue" && !requeueAllowed(current, Date.parse(now))) {
    return done(json({ ok: false, error: "lease_active" }, 409));
  }
  const changed = action === "requeue"
    ? await requeueUpdatePart(env.DB, { now, batch_id: batchId, recipient, part })
    : await abandonUpdatePart(env.DB, { now, batch_id: batchId, recipient, part });
  if (!changed) return done(json({ ok: false, error: "not_found" }, 404));
  const after = await getSendPart(env.DB, batchId, recipient, part);
  return done(json({
    ok: true,
    action,
    batch_id: batchId,
    part,
    status: after ? after.status : action === "requeue" ? "queued" : "abandoned",
  }));
}

async function handleSendUpdates(request, env) {
  if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.send-updates", response);
  if (!env.LICENSES) return done(json({ ok: false, error: "not_configured" }, 503));
  let body = {};
  if (request.headers.get("content-length") !== "0") {
    try { body = await request.json(); } catch (e) { body = {}; }
  }
  if (!body || typeof body !== "object") body = {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : "";
  const result = await runUpdates(env, {
    dryRun: body.dry_run !== false,
    date: date || undefined,
    onlyKey: (body.key || "").trim() || undefined,
  });
  const status = result.status || (result.ok ? 200 : 503);
  const payload = Object.assign({}, result);
  delete payload.status;
  return done(json(payload, status));
}

const PUBLIC_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};

function json(data, status, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      "Content-Type": "application/json",
    }, PUBLIC_CORS, extraHeaders || {}),
  });
}

function emptyCors(status) {
  return new Response(null, {
    status: status || 204,
    headers: PUBLIC_CORS,
  });
}

function signupJson(data, status) {
  return json(data, status, PUBLIC_CORS);
}

function isV1Path(path) {
  return path === "/mcp" || path.startsWith("/api/v1") || path.startsWith("/app/");
}

// Preview version uploads cannot bind a Durable Object class that production
// has not provisioned. The class is declared in wrangler exports and reached
// here. Tests inject env.LICENSE_SILO and skip this path.
function withLicenseSilo(env, ctx) {
  if (!env || env.LICENSE_SILO) return env || {};
  const exported = ctx && ctx.exports && ctx.exports.LicenseSilo;
  if (!exported) return env;
  return Object.assign({}, env, { LICENSE_SILO: exported });
}

let digestWarned = false;

function warnIfAuditDigestUnset(env) {
  if (digestWarned) return;
  if (!env || String(env.FLEETLY_ENV || "") !== "production") return;
  if (env.AUDIT_DIGEST_TO) return;
  digestWarned = true;
  console.log(JSON.stringify({
    event: "audit_digest_unset",
    level: "warn",
    message: "AUDIT_DIGEST_TO is unset",
  }));
}

const SIGNUP_EMAIL_PER_HOUR = 5;
const SIGNUP_IP_PER_HOUR = 8;

function normalizeSignupEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (email.length < 6 || email.length > 254) return "";
  if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(email)) return "";
  return email;
}

function signupClientIp(request) {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf.trim();
  const fwd = request.headers.get("x-forwarded-for") || "";
  return fwd.split(",")[0].trim();
}

async function signupRateLimited(env, ip, email) {
  const hour = new Date().toISOString().slice(0, 13);
  const ipKey = "signup-rl:ip:" + await sha256Hex(ip || "unknown") + ":" + hour;
  const emailKey = "signup-rl:email:" + await sha256Hex(email) + ":" + hour;
  const ipHits = Number(await env.LICENSES.get(ipKey) || 0) + 1;
  const emailHits = Number(await env.LICENSES.get(emailKey) || 0) + 1;
  await env.LICENSES.put(ipKey, String(ipHits));
  await env.LICENSES.put(emailKey, String(emailHits));
  return ipHits > SIGNUP_IP_PER_HOUR || emailHits > SIGNUP_EMAIL_PER_HOUR;
}

const SIGNUP_PUBLIC = SIGNUP_HELD_PUBLIC;
const SIGNUP_SENT = SIGNUP_SENT_PUBLIC;
const SIGNUP_SILENT_STATUS = new Set(["revoked", "refunded", "disputed", "deactivated"]);

async function readSignupBody(request) {
  const type = String(request.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
    const form = await request.formData();
    return {
      email: form.get("email"),
      name: form.get("name"),
    };
  }
  return await request.json();
}

function trialKeyIdempotencyKey(licenseId, version, series) {
  const id = String(licenseId || "").trim();
  const issued = Number(version);
  const sendSeries = Number(series);
  if (!id || !Number.isFinite(issued) || issued < 1) return "";
  const n = Number.isFinite(sendSeries) && sendSeries >= 1 ? Math.floor(sendSeries) : 1;
  return "trial-key-" + id + "-v" + String(Math.floor(issued)) + "-s" + String(n);
}

async function trialKeySendIdentity(shared, key) {
  if (!shared || typeof shared.getAuth !== "function" || !key) return null;
  const row = await shared.getAuth(await sha256Hex(key));
  if (!row || !row.license_id) return null;
  let version = 1;
  if (typeof shared.countLicenseKeys === "function") {
    const counted = await shared.countLicenseKeys(row.license_id);
    if (counted > 0) version = counted;
  }
  return { license_id: row.license_id, version };
}

export function buildTrialKeyEmail(env, email, key, record, created, idempotencyKey) {
  void record;
  void created;
  const mail = trialKeyEmail(key, env);
  return {
    from: mail.from,
    to: [email],
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    idempotency_key: idempotencyKey ? String(idempotencyKey) : "",
  };
}

async function sendTrialEmail(env, email, key, record, created, idempotencyKey) {
  if (!env || !env.RESEND_API_KEY || !email) return { sent: false, reason: "no_api_key_or_email", rejected: true };
  const payload = buildTrialKeyEmail(env, email, key, record, created, idempotencyKey);
  try {
    const headers = {
      "Authorization": "Bearer " + env.RESEND_API_KEY,
      "Content-Type": "application/json",
    };
    if (idempotencyKey) headers["Idempotency-Key"] = String(idempotencyKey);
    const res = await http(env)("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: payload.from,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      }),
    });
    if (!res || typeof res.status !== "number") {
      return { sent: false, reason: "ambiguous_response", ambiguous: true };
    }
    if (res.ok) return { sent: true };
    if (res.status === 409) {
      return { sent: false, reason: "resend_409", ambiguous: true };
    }
    if (res.status === 429) {
      return { sent: false, reason: "resend_429", ambiguous: true, retryable: true };
    }
    if (res.status >= 400 && res.status < 500) {
      return { sent: false, reason: "resend_" + res.status, rejected: true };
    }
    return { sent: false, reason: "resend_" + res.status, ambiguous: true };
  } catch (e) {
    return { sent: false, reason: "fetch_error", ambiguous: true };
  }
}

async function backfillSignupCanonicalIndex(env, shared) {
  if (!env || !env.LICENSES || typeof env.LICENSES.list !== "function") return;
  if (await env.LICENSES.get("signup-canonical-backfill:v7")) return;
  let cursor;
  do {
    const listed = await env.LICENSES.list({ prefix: "license-email:", cursor: cursor, limit: 1000 });
    for (const entry of listed.keys || []) {
      const storedEmail = String(entry.name || "").slice("license-email:".length);
      if (!storedEmail) continue;
      const licenseKey = await env.LICENSES.get(entry.name);
      if (!licenseKey) continue;
      const canonical = canonicalizeEmail(storedEmail);
      const canonKey = "license-canonical:" + canonical;
      const already = await env.LICENSES.get(canonKey);
      if (!already) await env.LICENSES.put(canonKey, licenseKey);
      const record = await env.LICENSES.get(licenseStorageKey(licenseKey, false), "json");
      const trial = record && typeof record === "object" && record.source === "no_card_trial";
      if (trial && !record.canonical_email) {
        record.canonical_email = canonical;
        await env.LICENSES.put(licenseStorageKey(licenseKey, false), JSON.stringify(record));
      }
      if (trial && shared && typeof shared.stampSignupIdentity === "function") {
        try {
          const row = await shared.getAuth(await sha256Hex(licenseKey));
          if (row) {
            await shared.stampSignupIdentity(row.license_id, {
              email: (record && record.email) || storedEmail,
              canonical_email: canonical,
            });
          }
        } catch (e) { /* lookup still uses KV */ }
      }
      if (shared && typeof shared.claimSignupEmail === "function") {
        try {
          await shared.claimSignupEmail(canonical, new Date().toISOString());
          const row = await shared.getAuth(await sha256Hex(licenseKey));
          if (row) await shared.attachSignupClaim(canonical, row.license_id);
        } catch (e) { /* unique claim already held */ }
      }
    }
    cursor = listed && listed.list_complete === false ? listed.cursor : undefined;
  } while (cursor);
  await env.LICENSES.put("signup-canonical-backfill:v7", "1");
}

async function findExistingSignupLicense(env, shared, email, canonical) {
  const candidates = [];
  const direct = await env.LICENSES.get("license-email:" + email);
  if (direct) candidates.push(direct);
  if (canonical && canonical !== email) {
    const asEmail = await env.LICENSES.get("license-email:" + canonical);
    if (asEmail) candidates.push(asEmail);
  }
  const byCanon = canonical ? await env.LICENSES.get("license-canonical:" + canonical) : null;
  if (byCanon) candidates.push(byCanon);
  for (const licenseKey of candidates) {
    const record = await env.LICENSES.get(licenseStorageKey(licenseKey, false), "json");
    if (record) return { key: licenseKey, record };
  }
  if (shared && typeof shared.findLicenseBySignupEmail === "function") {
    const row = await shared.findLicenseBySignupEmail(email, canonical);
    if (row) return { key: "", record: null, d1: row };
  }
  return null;
}

async function applySignupAbuseFlags(shared, licenseId, ipHash, nowMs) {
  if (!shared || !licenseId || !ipHash) return null;
  const siblings = await shared.listLicensesByIpHash(ipHash);
  const others = siblings.filter(row => row.id !== licenseId);
  const rotation = abuseFlagForCluster(others, nowMs) === "trial_rotation_ip";
  const flag = rotation
    ? "trial_rotation_ip"
    : (siblings.length >= 3 ? "multi_signup_ip" : null);
  if (!flag) return null;
  await shared.setAbuseFlag(licenseId, flag);
  if (siblings.length >= 3) {
    for (const row of others) {
      if (!row.abuse_flag) await shared.setAbuseFlag(row.id, "multi_signup_ip");
    }
  }
  return flag;
}

async function handleNoCardSignup(request, env) {
  if (!env || !env.LICENSES) return signupJson({ ok: false, error: "not_configured" }, 503);
  let body = {};
  try { body = await readSignupBody(request); } catch (e) {
    return signupJson({ ok: false, error: "bad_json" }, 400);
  }
  const email = normalizeSignupEmail(body && body.email);
  if (!email) return signupJson({ ok: false, error: "email_invalid" }, 400);
  if (isDisposableSignupEmail(email)) {
    return signupJson({ ok: false, error: "email_disposable", message: DISPOSABLE_SIGNUP_MESSAGE }, 400);
  }
  const canonical = canonicalizeEmail(email);
  if (await signupRateLimited(env, signupClientIp(request), canonical || email)) {
    return signupJson({
      ok: false,
      error: "rate_limited",
      message: "Too many signup attempts. Try again in an hour.",
    }, 429);
  }
  const name = body && body.name ? String(body.name).trim().slice(0, 200) : "";
  let shared = null;
  try { shared = await ensureShared(env); } catch (e) { shared = null; }
  try { await backfillSignupCanonicalIndex(env, shared); } catch (e) { /* lookup still uses live indexes */ }
  const existingHit = await findExistingSignupLicense(env, shared, email, canonical);
  if (existingHit && existingHit.record) {
    // Repeat signup stores nothing new and never emails a license key.
    return signupJson(SIGNUP_PUBLIC);
  }
  if (existingHit && existingHit.d1) {
    // D1 knows this inbox already. Do not mint a second trial, and do not
    // leak whether the row is silent or still active.
    return signupJson(SIGNUP_PUBLIC);
  }
  let claimed = false;
  if (shared && canonical && typeof shared.claimSignupEmail === "function") {
    claimed = await shared.claimSignupEmail(canonical, new Date().toISOString());
    if (!claimed) {
      // Another concurrent request already holds this inbox. Do not mint a
      // second license or send a second email.
      return signupJson(SIGNUP_PUBLIC);
    }
  }
  const key = await issueUniqueLicenseKey(env, false);
  if (!key) {
    if (claimed && shared && typeof shared.releaseSignupClaim === "function") {
      try { await shared.releaseSignupClaim(canonical); } catch (e) { /* keep the 500 */ }
    }
    return signupJson({ ok: false, error: "key_collision" }, 500);
  }
  const signedUpAt = trialClock(env);
  const record = trialLicenseRecord({ email, name, now: signedUpAt, held: true });
  record.canonical_email = canonical;
  record.signup_ip_hash = await signupIpHash(env, request);
  record.signup_ua_hash = await signupUaHash(env, request);
  record.signed_up_at = signedUpAt.toISOString();
  const indexKey = "license-email:" + email;
  const canonIndex = "license-canonical:" + canonical;
  await env.LICENSES.put(licenseStorageKey(key, false), JSON.stringify(record));
  await env.LICENSES.put(indexKey, key);
  await env.LICENSES.put(canonIndex, key);
  await env.LICENSES.put("trial-signup:" + canonical, JSON.stringify({
    email,
    name,
    canonical_email: canonical,
    signed_up_at: record.signed_up_at,
    key_held: true,
  }));
  try {
    if (!shared) shared = await ensureShared(env);
    if (shared) {
      const provisioned = await provisionLicenseKey(shared, env, key, { record }, {});
      const licenseId = provisioned && provisioned.row && provisioned.row.license_id;
      if (licenseId) {
        if (typeof shared.attachSignupClaim === "function") {
          await shared.attachSignupClaim(canonical, licenseId);
        }
        const flag = await applySignupAbuseFlags(shared, licenseId, record.signup_ip_hash, Date.now());
        if (flag) {
          record.abuse_flag = flag;
          await env.LICENSES.put(licenseStorageKey(key, false), JSON.stringify(record));
        }
      }
    }
  } catch (e) {
    try { await env.LICENSES.delete(licenseStorageKey(key, false)); } catch (err) { /* keep the 503 */ }
    try { await env.LICENSES.delete(indexKey); } catch (err) { /* keep the 503 */ }
    try { await env.LICENSES.delete(canonIndex); } catch (err) { /* keep the 503 */ }
    try { await env.LICENSES.delete("trial-signup:" + canonical); } catch (err) { /* keep the 503 */ }
    const raced = await findExistingSignupLicense(env, shared, email, canonical);
    if (raced && (raced.record || raced.d1) && (!raced.key || raced.key !== key)) {
      return signupJson(SIGNUP_PUBLIC);
    }
    if (claimed && shared && typeof shared.releaseSignupClaim === "function") {
      try { await shared.releaseSignupClaim(canonical); } catch (err) { /* keep the 503 */ }
    }
    console.log(JSON.stringify({ event: "trial_signup_failed", license_ending: licenseEnding(key) }));
    return signupJson({ ok: false, error: "unavailable", retry: true }, 503);
  }
  const auto = await maybeAutoSendNewTrial(env, {
    key,
    email,
    canonical,
    now: signedUpAt,
  });
  if (auto && auto.sent) {
    console.log(JSON.stringify({
      event: "trial_signup_sent",
      license_ending: licenseEnding(key),
      signed_up_at: record.signed_up_at,
      plan_status: "trialing",
    }));
    return signupJson(SIGNUP_SENT);
  }
  console.log(JSON.stringify({
    event: "trial_signup_held",
    license_ending: licenseEnding(key),
    signed_up_at: record.signed_up_at,
    plan_status: record.plan_status,
  }));
  return signupJson(SIGNUP_PUBLIC);
}

async function trialSendStore(env) {
  try {
    const shared = await ensureShared(env);
    if (!shared || typeof shared.claimTrialKeySend !== "function") return null;
    return shared;
  } catch (e) {
    return null;
  }
}

async function markHeldTrialSendPending(env, key, email, reason) {
  try {
    await env.LICENSES.put("license-email-pending:" + key, JSON.stringify({
      email: email || "",
      reason: reason || "not_sent",
    }));
  } catch (e) { /* held record is enough for the admin batch */ }
}

async function trialKeyAlreadySent(env, shared, key, record) {
  if (record && record.key_sent_at) return { sent: true, sent_at: record.key_sent_at };
  const email = record && record.email ? String(record.email).trim().toLowerCase() : "";
  const canonical = (record && record.canonical_email) || (email ? canonicalizeEmail(email) : "");
  if (canonical) {
    try {
      const pending = await env.LICENSES.get("trial-signup:" + canonical, "json");
      if (pending && pending.key_sent_at) return { sent: true, sent_at: pending.key_sent_at };
    } catch (e) { /* D1 marker still decides */ }
  }
  if (shared && typeof shared.getTrialKeySendClaim === "function") {
    try {
      const claim = await shared.getTrialKeySendClaim(await sha256Hex(key));
      if (claim && claim.sent_at) return { sent: true, sent_at: claim.sent_at };
    } catch (e) {
      return { sent: false, unavailable: true };
    }
  }
  return { sent: false };
}

async function finishAlreadySentTrial(env, shared, key, record, sentAt) {
  await markHeldTrialSendClaim(shared, key, sentAt || new Date());
  if (record && isHeldTrial(record)) {
    const when = sentAt ? new Date(sentAt) : new Date();
    startTrialClock(record, Number.isNaN(when.getTime()) ? new Date() : when);
    try {
      await env.LICENSES.put(licenseStorageKey(key, false), JSON.stringify(record));
      const email = String(record.email || "").trim().toLowerCase();
      const canonical = record.canonical_email || canonicalizeEmail(email);
      if (canonical) {
        await env.LICENSES.put("trial-signup:" + canonical, JSON.stringify({
          email,
          name: record.name || "",
          canonical_email: canonical,
          signed_up_at: record.signed_up_at || record.created,
          key_held: false,
          key_sent_at: record.key_sent_at,
        }));
      }
      try { await env.LICENSES.delete("license-email-pending:" + key); } catch (e) { /* already gone */ }
      await syncTrialToD1(env, key, record);
    } catch (e) {
      console.log(JSON.stringify({
        event: "trial_send_record_repair_failed",
        license_ending: licenseEnding(key),
      }));
    }
  }
}

async function claimHeldTrialSend(shared, key, now) {
  if (!shared || typeof shared.claimTrialKeySend !== "function") {
    return { ok: false, reason: "d1_unavailable" };
  }
  const hash = await sha256Hex(key);
  const claimedAt = (now instanceof Date ? now : new Date()).toISOString();
  const staleBefore = new Date(Date.parse(claimedAt) - TRIAL_SEND_CLAIM_STALE_MS).toISOString();
  try {
    const claimed = await shared.claimTrialKeySend(hash, claimedAt, staleBefore);
    return { ok: !!claimed, reason: claimed ? "" : "send_in_flight" };
  } catch (e) {
    return { ok: false, reason: "claim_failed" };
  }
}

async function markHeldTrialSendClaim(shared, key, now) {
  if (!shared || typeof shared.markTrialKeySendClaimed !== "function") return false;
  const sentAt = (now instanceof Date ? now : new Date(now || Date.now())).toISOString();
  try {
    await shared.markTrialKeySendClaimed(await sha256Hex(key), sentAt);
    return true;
  } catch (e) {
    console.log(JSON.stringify({
      event: "trial_send_claim_mark_failed",
      license_ending: licenseEnding(key),
    }));
    return false;
  }
}

async function releaseHeldTrialSendClaim(shared, key) {
  if (!shared || typeof shared.releaseTrialKeySendClaim !== "function") return;
  try { await shared.releaseTrialKeySendClaim(await sha256Hex(key)); } catch (e) { /* retry can reclaim a stale row */ }
}

async function sendOneHeldTrialKey(env, item, now) {
  const stored = await env.LICENSES.get(licenseStorageKey(item.key, false), "json");
  const shared = await trialSendStore(env);
  if (!shared) {
    await markHeldTrialSendPending(env, item.key, stored && stored.email, "d1_unavailable");
    return { sent: false, skipped: false, reason: "d1_unavailable" };
  }
  const already = await trialKeyAlreadySent(env, shared, item.key, stored);
  if (already.unavailable) {
    await markHeldTrialSendPending(env, item.key, stored && stored.email, "d1_unavailable");
    return { sent: false, skipped: false, reason: "d1_unavailable" };
  }
  if (already.sent) {
    await finishAlreadySentTrial(env, shared, item.key, stored, already.sent_at);
    return { sent: false, skipped: true, reason: "already_sent" };
  }
  if (!isHeldTrial(stored)) {
    return { sent: false, skipped: true, reason: "not_held" };
  }
  const claimed = await claimHeldTrialSend(shared, item.key, now);
  if (!claimed.ok) {
    const again = await env.LICENSES.get(licenseStorageKey(item.key, false), "json");
    const raced = await trialKeyAlreadySent(env, shared, item.key, again);
    if (raced.sent) {
      await finishAlreadySentTrial(env, shared, item.key, again, raced.sent_at);
      return { sent: false, skipped: true, reason: "already_sent" };
    }
    if (claimed.reason === "d1_unavailable" || claimed.reason === "claim_failed") {
      await markHeldTrialSendPending(env, item.key, stored && stored.email, claimed.reason);
      return { sent: false, skipped: false, reason: claimed.reason };
    }
    return { sent: false, skipped: true, reason: claimed.reason || "send_in_flight" };
  }
  const afterClaim = await env.LICENSES.get(licenseStorageKey(item.key, false), "json");
  const recheck = await trialKeyAlreadySent(env, shared, item.key, afterClaim);
  if (recheck.unavailable) {
    await releaseHeldTrialSendClaim(shared, item.key);
    await markHeldTrialSendPending(env, item.key, stored && stored.email, "d1_unavailable");
    return { sent: false, skipped: false, reason: "d1_unavailable" };
  }
  if (recheck.sent || !isHeldTrial(afterClaim)) {
    await finishAlreadySentTrial(env, shared, item.key, afterClaim || stored, recheck.sent_at);
    return { sent: false, skipped: true, reason: "already_sent" };
  }
  const email = String(afterClaim.email || "").trim().toLowerCase();
  if (previewTestHooksActive(env) && !previewRecipientAllowed(env, email)) {
    await releaseHeldTrialSendClaim(shared, item.key);
    await markHeldTrialSendPending(env, item.key, email, "preview_recipient_blocked");
    return { sent: false, skipped: false, reason: "preview_recipient_blocked" };
  }
  let identity = null;
  try { identity = await trialKeySendIdentity(shared, item.key); } catch (e) { identity = null; }
  if (!identity) {
    await releaseHeldTrialSendClaim(shared, item.key);
    await markHeldTrialSendPending(env, item.key, email, "license_identity_missing");
    return { sent: false, skipped: false, reason: "license_identity_missing" };
  }
  const window = trialWindow(now);
  let frozen = null;
  try {
    frozen = await shared.freezeTrialKeySendPayload(
      await sha256Hex(item.key),
      window.trial_started_at,
      window.trial_ends_at,
      window.trial_started_at,
      TRIAL_SEND_IDEMPOTENCY_WINDOW_MS,
    );
  } catch (e) {
    frozen = null;
  }
  if (!frozen || !frozen.trial_started_at || !frozen.trial_ends_at) {
    await markHeldTrialSendPending(env, item.key, email, "payload_freeze_failed");
    return { sent: false, skipped: false, reason: "payload_freeze_failed" };
  }
  const idempotencyKey = trialKeyIdempotencyKey(identity.license_id, identity.version, frozen.series);
  if (!idempotencyKey) {
    await releaseHeldTrialSendClaim(shared, item.key);
    await markHeldTrialSendPending(env, item.key, email, "license_identity_missing");
    return { sent: false, skipped: false, reason: "license_identity_missing" };
  }
  const preview = Object.assign({}, afterClaim);
  preview.plan_status = "trialing";
  preview.trial_started_at = frozen.trial_started_at;
  preview.trial_ends_at = frozen.trial_ends_at;
  preview.key_sent_at = frozen.trial_started_at;
  let mail;
  if (previewTestHooksActive(env)) {
    mail = await writePreviewTrialOutbox(env, shared, {
      email,
      key: item.key,
      record: preview,
      licenseId: identity.license_id,
      idempotencyKey,
      now,
    });
  } else {
    mail = await sendTrialEmail(env, email, item.key, preview, true, idempotencyKey);
  }
  if (!mail.sent) {
    if (mail.reason === "resend_409") {
      console.log(JSON.stringify({
        event: "trial_send_idempotency_conflict",
        license_ending: licenseEnding(item.key),
      }));
    }
    if (mail.reason === "resend_429") {
      console.log(JSON.stringify({
        event: "trial_send_rate_limited",
        license_ending: licenseEnding(item.key),
      }));
    }
    if (!mail.ambiguous || mail.retryable) await releaseHeldTrialSendClaim(shared, item.key);
    await markHeldTrialSendPending(env, item.key, email, mail.reason || "not_sent");
    return { sent: false, skipped: false, reason: mail.reason || "not_sent" };
  }
  await markHeldTrialSendClaim(shared, item.key, now);
  startTrialClock(afterClaim, now);
  try {
    await env.LICENSES.put(licenseStorageKey(item.key, false), JSON.stringify(afterClaim));
    const canonical = afterClaim.canonical_email || canonicalizeEmail(email);
    if (canonical) {
      await env.LICENSES.put("trial-signup:" + canonical, JSON.stringify({
        email,
        name: afterClaim.name || "",
        canonical_email: canonical,
        signed_up_at: afterClaim.signed_up_at || afterClaim.created,
        key_held: false,
        key_sent_at: afterClaim.key_sent_at,
      }));
    }
    try { await env.LICENSES.delete("license-email-pending:" + item.key); } catch (e) { /* already gone */ }
  } catch (e) {
    console.log(JSON.stringify({
      event: "trial_send_record_failed",
      license_ending: licenseEnding(item.key),
    }));
  }
  let synced = false;
  for (let attempt = 0; attempt < 3 && !synced; attempt++) {
    synced = await syncTrialToD1(env, item.key, afterClaim);
  }
  if (!synced) {
    console.log(JSON.stringify({
      event: "trial_sync_failed",
      license_ending: licenseEnding(item.key),
    }));
  }
  console.log(JSON.stringify({
    event: "trial_started",
    license_ending: licenseEnding(item.key),
    trial_started_at: afterClaim.trial_started_at,
    trial_ends_at: afterClaim.trial_ends_at,
    plan_status: afterClaim.plan_status,
  }));
  return { sent: true, skipped: false, record: afterClaim };
}

async function writePreviewTrialOutbox(env, shared, options) {
  if (!previewTestHooksActive(env)) {
    return { sent: false, reason: "preview_test_hooks_inactive" };
  }
  if (!shared || typeof shared.insertPreviewEmailOutbox !== "function") {
    return { sent: false, reason: "preview_outbox_unavailable" };
  }
  const email = options && options.email;
  const key = options && options.key;
  const record = options && options.record;
  const payload = buildTrialKeyEmail(env, email, key, record, true, options && options.idempotencyKey);
  const createdAt = (options && options.now instanceof Date ? options.now : new Date()).toISOString();
  try {
    const wrote = await shared.insertPreviewEmailOutbox({
      id: crypto.randomUUID(),
      created_at: createdAt,
      to_email: email,
      from_email: payload.from,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      idempotency_key: payload.idempotency_key,
      license_id: options && options.licenseId || "",
      license_key: key,
    });
    if (!wrote) return { sent: false, reason: "preview_outbox_failed" };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: "preview_outbox_failed" };
  }
}

async function maybeAutoSendNewTrial(env, options) {
  const now = options && options.now instanceof Date ? options.now : trialClock(env);
  const gate = await postOpenAutosendGate(env, previewFloorNow(env, now));
  if (!gate.ok) return { sent: false, reason: gate.reason };
  const key = options && options.key;
  if (!key) return { sent: false, reason: "missing_key" };
  return sendOneHeldTrialKey(env, { key }, now);
}

async function listHeldTrialKeys(env) {
  const keys = await listStoredLicenseKeys(env, false);
  const held = [];
  for (const key of keys) {
    const record = await env.LICENSES.get(licenseStorageKey(key, false), "json");
    if (isHeldTrial(record) && !SIGNUP_SILENT_STATUS.has(String(record.status || ""))) {
      held.push({ key, record });
    }
  }
  return held;
}

async function sendHeldTrialKeys(env, options) {
  const now = options && options.now instanceof Date ? options.now : new Date(options && options.now || Date.now());
  const dryRun = !options || options.dryRun !== false;
  const floorNow = previewFloorNow(env, now, options && options.clockOverride);
  const gate = await trialKeySendGate(env, floorNow);
  let held = env && env.LICENSES ? await listHeldTrialKeys(env) : [];
  const onlyCanonical = options && Array.isArray(options.onlyCanonical) ? options.onlyCanonical : null;
  if (onlyCanonical && onlyCanonical.length) {
    held = held.filter(item => heldTrialMatchesOnlyEmails(item.record, onlyCanonical));
  }
  if (!gate.ok) {
    return {
      ok: false,
      blocked: true,
      dry_run: dryRun,
      reason: gate.reason,
      date_reached: gate.date_reached,
      hands_free_polling: gate.hands_free_polling,
      send_not_before: gate.send_not_before,
      timezone: gate.timezone,
      held: held.length,
      sent: 0,
    };
  }
  if (dryRun) {
    return {
      ok: true,
      blocked: false,
      dry_run: true,
      held: held.length,
      sent: 0,
      date_reached: true,
      hands_free_polling: true,
      trials_open: await trialsOpenRecorded(env),
    };
  }
  const shared = await trialSendStore(env);
  if (!shared) {
    return {
      ok: false,
      blocked: true,
      dry_run: false,
      reason: "d1_unavailable",
      held: held.length,
      sent: 0,
      trials_open: await trialsOpenRecorded(env),
    };
  }
  let sent = 0;
  let failed = 0;
  for (const item of held) {
    const result = await sendOneHeldTrialKey(env, item, now);
    if (result.sent) sent += 1;
    else if (!result.skipped) failed += 1;
  }
  let trialsOpen = await trialsOpenRecorded(env);
  if (sent >= 1) {
    try {
      await markTrialsOpen(env);
      trialsOpen = true;
    } catch (e) {
      console.log(JSON.stringify({ event: "trials_open_mark_failed" }));
    }
  }
  return {
    ok: failed === 0,
    blocked: false,
    dry_run: false,
    held: held.length,
    sent,
    failed,
    trials_open: trialsOpen,
  };
}

async function handleSendTrialKeys(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.send-trial-keys", response);
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const dryRun = body.dry_run !== false;
  if (!previewTestHooksActive(env) && previewHookFieldsPresent(body)) {
    return done(json({ ok: false, error: "preview_test_hooks_inactive" }, 400));
  }
  const sendOptions = { dryRun, now: trialClock(env) };
  if (previewTestHooksActive(env)) {
    if (previewHookFieldsPresent(body) && Object.prototype.hasOwnProperty.call(body, "preview_clock_override")) {
      if (!parsePreviewClockOverride(body.preview_clock_override)) {
        return done(json({ ok: false, error: "preview_clock_override_invalid" }, 400));
      }
      sendOptions.clockOverride = body.preview_clock_override;
    }
    const parsedOnly = parseOnlyEmails(body);
    if (!parsedOnly.ok) {
      return done(json({ ok: false, error: parsedOnly.error }, 400));
    }
    if (parsedOnly.emails) sendOptions.onlyCanonical = parsedOnly.emails;
  }
  const result = await sendHeldTrialKeys(env, sendOptions);
  const blob = JSON.stringify(result);
  if (/\bFL-[A-Z0-9]{5}-[A-Z0-9]{5}\b/.test(blob)) {
    return done(json({ ok: false, error: "redaction_failed" }, 500));
  }
  return done(json(result, result.blocked ? 409 : 200));
}

async function handlePreviewOutbox(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.preview-outbox", response);
  if (!previewTestHooksActive(env)) return done(json({ ok: false, error: "not_found" }, 404));
  const shared = await trialSendStore(env);
  if (!shared || typeof shared.listPreviewEmailOutbox !== "function") {
    return done(json({ ok: false, error: "unavailable", retry: true }, 503));
  }
  const url = new URL(request.url);
  const requested = String(url.searchParams.get("email") || "").trim().toLowerCase();
  const requestedCanonical = requested ? canonicalizeEmail(requested) : "";
  const rows = await shared.listPreviewEmailOutbox();
  const records = [];
  for (const row of rows) {
    const to = String(row.to_email || "").trim().toLowerCase();
    if (requested) {
      const toCanonical = canonicalizeEmail(to);
      if (to !== requested && toCanonical !== requestedCanonical) continue;
    }
    records.push({
      id: row.id,
      created_at: row.created_at,
      to: row.to_email,
      from: row.from_email,
      subject: row.subject,
      html: row.html,
      text: row.text,
      idempotency_key: row.idempotency_key,
      license_id: row.license_id,
      license_key: row.license_key,
    });
  }
  return done(json({ ok: true, records }));
}

async function handleTrialRelease(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.trial-release", response);
  if (!env || !env.LICENSES) return done(json({ ok: false, error: "not_configured" }, 503));
  if (request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch (e) {
      return done(json({ ok: false, error: "bad_json" }, 400));
    }
    if (typeof body.hands_free_polling !== "boolean") {
      return done(json({ ok: false, error: "hands_free_polling_required" }, 400));
    }
    await env.LICENSES.put(HANDS_FREE_RELEASE_KV, body.hands_free_polling ? "on" : "off");
    if (typeof body.post_open_autosend === "boolean") {
      await env.LICENSES.put(POST_OPEN_AUTOSEND_KV, body.post_open_autosend ? "on" : "off");
    }
    if (typeof body.trials_open === "boolean") {
      const previous = await trialsOpenRecorded(env);
      const next = body.trials_open;
      await env.LICENSES.put(TRIALS_OPEN_KV, next ? "on" : "off");
      const changedAt = trialClock(env).toISOString();
      const operatorName = gate.operator && gate.operator.name ? gate.operator.name : "unknown";
      console.log(JSON.stringify({
        event: "trials_open_admin_set",
        operator: operatorName,
        at: changedAt,
        old: previous ? "on" : "off",
        new: next ? "on" : "off",
      }));
      await recordLegacyAudit(
        request,
        env,
        gate.operator,
        "legacy.trial-release.trials-open",
        "ok",
        (previous ? "on" : "off") + "->" + (next ? "on" : "off"),
      );
    }
  } else if (request.method !== "GET") {
    return done(json({ ok: false, error: "method" }, 405));
  }
  const now = trialClock(env);
  const floorNow = previewFloorNow(env, now);
  const snapshot = await trialKeySendGate(env, floorNow);
  const autosend = await postOpenAutosendGate(env, floorNow);
  return done(json({
    ok: true,
    hands_free_polling: snapshot.hands_free_polling,
    date_reached: snapshot.date_reached,
    send_not_before: snapshot.send_not_before,
    timezone: snapshot.timezone,
    send_allowed: snapshot.ok,
    env_flag: flagOn(env.TRIAL_HANDS_FREE_POLLING),
    post_open_autosend: await postOpenAutosendEnabled(env),
    post_open_autosend_env: flagOn(env.TRIAL_POST_OPEN_AUTOSEND),
    trials_open: await trialsOpenRecorded(env),
    autosend_allowed: autosend.ok,
  }));
}

async function handleAbuseFlags(request, env) {
  const gate = await requireNamedAdmin(request, env);
  if (gate.denied) return gate.denied;
  const done = (response) => finishAdmin(request, env, gate.operator, "legacy.abuse-flags", response);
  let shared = null;
  try { shared = await ensureShared(env); } catch (e) { shared = null; }
  if (!shared) return done(json({ ok: false, error: "unavailable", retry: true }, 503));
  try { await backfillSignupCanonicalIndex(env, shared); } catch (e) { /* list what D1 already has */ }
  const url = new URL(request.url);
  const requested = url.searchParams.get("limit");
  let limit = 100;
  if (requested != null && requested !== "") {
    const parsed = Number(requested);
    if (!Number.isFinite(parsed) || parsed < 1) {
      return done(json({ ok: false, error: "bad_limit" }, 400));
    }
    limit = Math.min(500, Math.floor(parsed));
  }
  const rows = await shared.listAbuseFlags(limit);
  const flags = [];
  const clusters = new Map();
  const clusterCounts = new Map();
  for (const row of rows) {
    const hash = String(row.signup_ip_hash || "");
    if (hash && !clusterCounts.has(hash)) {
      clusterCounts.set(hash, await shared.countLicensesByIpHash(hash));
    }
    const clusterCount = hash ? clusterCounts.get(hash) : 1;
    const item = {
      email: maskEmail(row.email || row.canonical_email || ""),
      abuse_flag: row.abuse_flag,
      plan_status: row.plan_status || "",
      created_at: row.created_at || "",
      cluster_count: clusterCount,
    };
    flags.push(item);
    const clusterKey = hash || ("row:" + String(row.id || flags.length));
    if (!clusters.has(clusterKey)) {
      clusters.set(clusterKey, {
        abuse_flag: row.abuse_flag,
        cluster_count: clusterCount,
        licenses: [],
      });
    }
    clusters.get(clusterKey).licenses.push({
      email: item.email,
      plan_status: item.plan_status,
      created_at: item.created_at,
    });
  }
  const payload = {
    ok: true,
    flags,
    clusters: [...clusters.values()],
  };
  const blob = JSON.stringify(payload);
  if (/\bFL-[A-Z0-9]{5}-[A-Z0-9]{5}\b/.test(blob)) {
    return done(json({ ok: false, error: "redaction_failed" }, 500));
  }
  return done(json(payload));
}

function trialNoticeCopy(day, record) {
  const ends = record && record.trial_ends_at ? String(record.trial_ends_at).slice(0, 10) : "";
  if (day === 1) {
    return {
      subject: "Your Fleetly Premium trial is on",
      text: "Day 1 of your 30-day Premium trial. No card on file. It ends " + ends + ". On day 31 the account becomes Free and your tasks stay.",
    };
  }
  if (day === 7) {
    return {
      subject: "Fleetly trial: one week in",
      text: "Day 7 of your Premium trial. It ends " + ends + ". Premium is $11/mo or $108/yr. Ultra is $18/mo or $180/yr.",
    };
  }
  if (day === 27) {
    return {
      subject: "Your Fleetly Premium trial ends in 3 days",
      text: "Day 27. The Premium trial ends " + ends + ". After that the key stays and the account becomes Free: 2 AI slots and 30 tasks a month.",
    };
  }
  return {
    subject: "Your Fleetly Premium trial ends today",
    text: "Day 30. The Premium trial ends " + ends + ". Tomorrow the account becomes Free unless you subscribe. Nothing already saved is deleted.",
  };
}

async function emitTrialNotice(env, record, key, day) {
  const copy = trialNoticeCopy(day, record);
  console.log(JSON.stringify({
    event: "trial_notice",
    day,
    license_ending: licenseEnding(key),
    plan_status: record.plan_status || "",
    trial_ends_at: record.trial_ends_at || "",
    subject: copy.subject,
  }));
  if (!env.RESEND_API_KEY || !record.email) return { ok: true, emailed: false };
  try {
    const res = await http(env)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Fleetly <hello@fleetlybots.com>",
        to: [record.email],
        subject: copy.subject,
        text: copy.text,
      }),
    });
    if (!res.ok) return { ok: false, emailed: false };
    return { ok: true, emailed: true };
  } catch (e) {
    return { ok: false, emailed: false };
  }
}

async function syncTrialToD1(env, key, record) {
  try {
    const shared = await ensureShared(env);
    if (!shared) return false;
    const row = await shared.getAuth(await sha256Hex(key));
    if (!row) {
      await provisionLicenseKey(shared, env, key, { record }, {});
      return true;
    }
    await shared.syncBilling(row.license_id, billingSnapshot(record, new Date()));
    return true;
  } catch (e) {
    console.log(JSON.stringify({ event: "trial_sync_failed", license_ending: licenseEnding(key) }));
    return false;
  }
}

async function runTrialMaintenance(env, now = new Date()) {
  if (!env || !env.LICENSES || typeof env.LICENSES.list !== "function") {
    return { ok: true, scanned: 0, downgraded: 0, notices: 0 };
  }
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  let scanned = 0;
  let downgraded = 0;
  let notices = 0;
  for (const testMode of [false, true]) {
    const keys = await listStoredLicenseKeys(env, testMode);
    for (const key of keys) {
      const storageKey = licenseStorageKey(key, testMode);
      const record = await env.LICENSES.get(storageKey, "json");
      if (!record || typeof record !== "object") continue;
      if (isLegacyRecord(record)) continue;
      if (String(record.plan_status || "") !== "trialing") continue;
      scanned += 1;
      let changed = false;
      const due = dueTrialNotices(record.trial_notice_sent, trialAgeDay(record.trial_started_at, now));
      const sent = noticeSentMap(record.trial_notice_sent);
      for (const day of due) {
        const result = await emitTrialNotice(env, record, key, day);
        if (result.ok) {
          sent[String(day)] = nowIso;
          notices += 1;
          changed = true;
        }
      }
      if (changed) record.trial_notice_sent = noticeSentString(sent);
      const ends = Date.parse(record.trial_ends_at || "");
      if (Number.isFinite(ends) && nowMs >= ends) {
        downgradeToFree(record, nowIso);
        downgraded += 1;
        changed = true;
      }
      if (changed) await env.LICENSES.put(storageKey, JSON.stringify(record));
      // Keep D1 aligned even when KV did not change. A send that updated KV
      // and then failed the billing sync leaves D1 held until this repair.
      await syncTrialToD1(env, key, record);
    }
  }
  return { ok: true, scanned, downgraded, notices };
}

export default {
  async fetch(request, env, ctx) {
    env = withLicenseSilo(env, ctx);
    warnIfAuditDigestUnset(env);
    warnIfPreviewTestHooksActive(env);
    if (stagingSecretRejected(env)) {
      return json({ ok: false, error: "qa_secret_rejected" }, 503);
    }
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const oauthResponse = await handleOauthRequest(request, env, {
      loadLicense: (key) => loadLicense(env, key),
      ensureShared,
      resolveCredential,
    });
    if (oauthResponse) return oauthResponse;
    const dashboardResponse = await handleDashboardRequest(request, env, {
      loadLicense: (key) => loadLicense(env, key),
      ensureShared,
      resolveCredential,
    });
    if (dashboardResponse) return dashboardResponse;
    if (request.method === "OPTIONS") {
      if (isV1Path(path)) return handleV1Request(request, env, { loadLicense: (key) => loadLicense(env, key), ctx });
      return emptyCors(204);
    }

    if (request.method === "GET" && path === new URL(SETUP_MAP_URL).pathname) {
      return new Response(SETUP_MAP_BYTES, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    if (request.method === "GET" && path === TRIAL_KEY_EMAIL_LOGO_PATH) {
      return new Response(TRIAL_KEY_EMAIL_LOGO_BYTES, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    if (path === "/api/health" || path === "/") {
      return json({ ok: true, service: "fleetly-api" });
    }

    if (path === "/api/tickets") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleTicket(request, env);
    }

    if (path === "/api/waitlist") {
      return handleWaitlist(request, env);
    }

    if (path === "/api/signup") {
      if (request.method !== "POST") return signupJson({ ok: false, error: "method" }, 405);
      return handleNoCardSignup(request, env);
    }

    if (path === "/api/admin/send-trial-keys") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleSendTrialKeys(request, env);
    }

    if (path === "/api/admin/preview-outbox") {
      if (!previewTestHooksActive(env)) return json({ ok: false, error: "not_found" }, 404);
      if (request.method !== "GET") return json({ ok: false, error: "method" }, 405);
      return handlePreviewOutbox(request, env);
    }

    if (path === "/api/admin/trial-release") {
      return handleTrialRelease(request, env);
    }

    if (path === "/api/admin/abuse-flags") {
      if (request.method !== "GET") return json({ ok: false, error: "method" }, 405);
      return handleAbuseFlags(request, env);
    }

    if (path === "/api/kb/search") {
      return handleKBSearch(request, env);
    }

    if (path === "/api/admin/sync-kb") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleKBSync(request, env);
    }

    if (path === "/api/admin/create-key") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleCreateKey(request, env);
    }

    if (path === "/api/admin/lookup") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleLookup(request, env);
    }

    if (path === "/api/admin/stripe-lookup") {
      if (request.method !== "GET") return json({ ok: false, error: "method" }, 405);
      return handleStripeLookup(request, env);
    }

    if (path === "/api/admin/backfill-subscription-mappings") {
      return handleBackfillSubscriptionMappings(request, env);
    }

    if (path === "/api/admin/unmatched-money") {
      return handleListUnmatchedMoney(request, env);
    }

    if (path === "/api/admin/revoke") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleRevoke(request, env);
    }

    if (path === "/api/admin/rotate-key") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleRotate(request, env);
    }

    if (path === "/api/admin/sync-skills") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleSkillSync(request, env);
    }

    if (path === "/api/coordinator") {
      return handleCoordinator(request, env);
    }

    if (path === "/api/updates/unsubscribe") {
      return handleUnsubscribe(request, env);
    }

    if (path === "/api/cancel-updates") {
      return handleCancelUpdates(request, env);
    }

    if (path === "/api/billing") {
      return handleBilling(request, env);
    }

    if (path === "/api/admin/update-part") {
      return handleClearUpdatePart(request, env);
    }

    if (path === "/api/admin/send-updates") {
      return handleSendUpdates(request, env);
    }

    if (path === "/api/tickets/notify") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleTicketNotify(request, env);
    }

    if (path === "/api/email-task") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleEmailTask(request, env);
    }

    if (path === "/api/stripe-webhook") {
      if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
      return handleStripeWebhook(request, env);
    }

    const m = path.match(/^\/api\/skills\/([a-z0-9-]+)$/);
    if (m) {
      const key = (url.searchParams.get("key") || "").trim();
      const gate = await requireActiveLicense(env, key);
      if (!gate.ok) return gate.response;
      const lic = gate.record;
      // New-skill gate: skills added after purchase + 182 days need an
      // active membership. The Added date comes from the operator registry.
      // A skill with no Added date is treated as new (gated), not old.
      const trigger = m[1];
      let added = "";
      if (env.LICENSES) {
        try { added = (await env.LICENSES.get("skill-added:" + trigger)) || ""; } catch (e) { added = ""; }
      }
      if (isMembershipGated({
        type: "skill",
        action: "add",
        added: added,
        plan: lic.plan,
        previouslyDelivered: false,
        purchased: lic.purchased,
        created: lic.created,
      })) {
        return json({ ok: false, error: "membership_required",
          message: "This skill was added after your included update period. Add Fleetly Updates & Support at https://fleetlybots.com/#pricing to unlock it." }, 403);
      }
      // KV-synced skills take priority; hardcoded SKILLS is the fallback.
      let skill = null;
      if (env.LICENSES) {
        try { skill = await env.LICENSES.get("skill:" + trigger); } catch (e) {}
      }
      if (!skill) skill = SKILLS[trigger];
      if (!skill) return json({ ok: false, error: "not_found" }, 404);
      let version = null;
      if (env.LICENSES) {
        try { version = await env.LICENSES.get("skill-version:" + trigger); } catch (e) {}
      }
      const resp = { ok: true, trigger: trigger, instructions: skill };
      if (version) resp.version = version;
      if (gate.test) resp.test = true;
      return json(resp);
    }

    if (isV1Path(path)) {
      return challengeMcpResponse(request, path, await handleV1Request(request, env, {
        loadLicense: (key) => loadLicense(env, key),
        ctx,
      }));
    }

    return json({ ok: false, error: "not_found" }, 404);
  },

  async scheduled(event, env, ctx) {
    env = withLicenseSilo(env, ctx);
    warnIfAuditDigestUnset(env);
    warnIfPreviewTestHooksActive(env);
    if (stagingSecretRejected(env)) {
      console.log(JSON.stringify({ event: "qa_secret_rejected" }));
      return;
    }
    const cron = event && event.cron;
    // Due tasks and stuck claims run every minute. Retention runs nightly.
    // The 6-hour job still refreshes skills and the knowledge base.
    if (cron === "* * * * *") {
      ctx.waitUntil(runDueCrons(env).catch(() => {
        console.log(JSON.stringify({ event: "cron_failed" }));
      }));
      ctx.waitUntil(runSweeps(env, { stuck: true, retention: false }).catch(() => {
        console.log(JSON.stringify({ event: "sweep_failed" }));
      }));
      return;
    }
    if (cron === "0 3 * * *") {
      ctx.waitUntil(runSweeps(env, { stuck: false, retention: true }).catch(() => {
        console.log(JSON.stringify({ event: "retention_failed" }));
      }));
      ctx.waitUntil(runTrialMaintenance(env).catch(() => {
        console.log(JSON.stringify({ event: "trial_maintenance_failed" }));
      }));
      return;
    }
    if (cron === "0 * * * *") {
      ctx.waitUntil(anchorAuditChain(env).catch(() => {
        console.log(JSON.stringify({ event: "audit_chain_broken", error: "anchor_failed" }));
      }));
      return;
    }
    ctx.waitUntil(syncSkillsFromRegistry(env));
    ctx.waitUntil(syncKBFromNotion(env));
  },
};

export { LicenseSilo };

// Only a function may be a named export: workerd (wrangler 4.169) rejects
// a worker whose entrypoint exports a non-function value at startup
// ("Incorrect type for map entry ... not of type 'function or
// ExportedHandler'"). The string constants the tests need live in their
// source modules (updates.js, setup-map-bytes.js) instead.
export { newPurchaseLicenseEmail, runTrialMaintenance, sendHeldTrialKeys, trialKeyEmail };
