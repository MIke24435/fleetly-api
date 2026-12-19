// Phone-first Fleetly replies. Connected AIs echo this text verbatim.
// Allowed marks: **bold** header and one summary, status dots, numbered
// lines, and the middle-dot separator. No tables, fences, or headings.

const CAP = 60;

const FOOTERS = {
  "Quota Board": "Next: say my tasks or help",
  "My Tasks": "Next: say claim #N or get #N",
  "Help": "Next: say quota board, my tasks, or help all",
  "Results": "Next: say results #N or get #N for the full report",
  "Roster": "Next: say onboard or my tasks",
  "Onboard": "Next: say roster or my tasks",
  "Queued": "Next: say my tasks or help",
  "Claimed": "Next: say my tasks or help",
  "Completed": "Next: say results or help",
  "Needs Attention": "Next: say help",
  "Deactivated": "Next: say roster or help",
  "Rotated": "Next: say roster or help",
  "Updated": "Next: say roster or help",
  "Notifications": "Next: say roster or help",
  "Logged": "Next: say quota board or help",
  "Saved": "Next: say help",
  "Report": "Next: say help",
  "Style": "Next: say help",
  "Setup": "Next: say help",
  "Health": "Next: say help",
  "Search": "Next: say help",
  "Rebalance": "Next: say my tasks or help",
  "Noted": "Next: say my tasks or help",
  "Archived": "Next: say my tasks or help",
  "Restored": "Next: say my tasks or help",
  "My Usage": "Next: say quota board or help",
};

const TASK_STATE = {
  inbox: { dot: "🔵", label: "inbox" },
  working: { dot: "🟡", label: "working" },
  needs_approval: { dot: "🔴", label: "approval" },
  done: { dot: "🟢", label: "done" },
  archived: { dot: "⚪", label: "archived" },
  scheduled: { dot: "🔵", label: "scheduled" },
  expired: { dot: "⚪", label: "expired" },
  blocked: { dot: "🔴", label: "blocked" },
};

export const QUOTA_LEGEND = "🟢 <70% · 🟡 70–89% · 🔴 90%+ · ⚪ stale";

export function charLen(text) {
  return Array.from(String(text || "")).length;
}

export function defaultFooter(view) {
  return FOOTERS[view] || "Next: say help";
}

export function formatEtDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

export function formatEt(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(date);
  let hour = "";
  let minute = "";
  let dayPeriod = "";
  for (const part of parts) {
    if (part.type === "hour") hour = part.value;
    else if (part.type === "minute") minute = part.value;
    else if (part.type === "dayPeriod") dayPeriod = part.value.replace(/\./g, "").toUpperCase();
  }
  if (!hour || !minute || !dayPeriod) return "";
  return hour + ":" + minute + " " + dayPeriod + " ET";
}

export function timingLine(elapsedMs, read, nowIso) {
  const n = Math.max(0, Math.round(Number(elapsedMs) || 0));
  const clock = formatEt(nowIso || new Date().toISOString());
  if (!clock) return "Server " + n + " ms";
  return read
    ? "Server " + n + " ms · Updated " + clock
    : "Server " + n + " ms · " + clock;
}

export function quotaDot(pct, stale) {
  if (stale || pct == null || Number.isNaN(Number(pct))) return "⚪";
  const n = Number(pct);
  if (n >= 90) return "🔴";
  if (n >= 70) return "🟡";
  return "🟢";
}

function formatPct(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return "0";
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 10) / 10);
}

export function quotaLine({ name, pct, asOf, stale }) {
  const missing = pct == null || Number.isNaN(Number(pct));
  if (missing) {
    const suffix = ": no reading yet ⚪";
    return clipTo(name || "AI", Math.max(4, CAP - charLen(suffix))) + suffix;
  }
  const when = asOf ? formatEt(asOf) : "";
  const dot = quotaDot(pct, !!stale);
  const suffix = when
    ? ": " + formatPct(pct) + "% used, updated " + when + " " + dot
    : ": " + formatPct(pct) + "% used " + dot;
  const room = Math.max(4, CAP - charLen(suffix));
  return clipTo(name || "AI", Math.min(24, room)) + suffix;
}

export function taskRowLine({ status, taskNo, title, who, from }) {
  const meta = TASK_STATE[status] || { dot: "⚪", label: status || "open" };
  const head = meta.dot + " #" + String(taskNo) + " ";
  const whoText = clipTo(who || "inbox", 16);
  const fromText = from ? "from " + clipTo(from, 16) : "";
  const tail = fromText
    ? " · " + whoText + " · " + fromText + " · " + meta.label
    : " · " + whoText + " · " + meta.label;
  const room = CAP - charLen(head) - charLen(tail);
  const text = clipTo(title || "task", Math.min(32, Math.max(1, room)));
  return head + text + tail;
}

export function taskLegend(statuses) {
  const order = ["inbox", "working", "needs_approval", "blocked", "done", "archived", "scheduled", "expired"];
  const seen = new Set(statuses || []);
  const known = order.filter(state => seen.has(state));
  const extra = [];
  for (const state of seen) {
    if (!order.includes(state)) extra.push(state);
  }
  const all = known.concat(extra);
  if (all.length < 2) return "";
  const line = all.map(state => {
    const meta = TASK_STATE[state] || { dot: "⚪", label: state };
    return meta.dot + " " + meta.label;
  }).join(" · ");
  return charLen(line) <= CAP ? line : clipTo(line, CAP);
}

export function rosterLines({ vendor, plan, status, dispatch, wake, label }) {
  const parts = [clipTo(vendor || "AI", 24)];
  const role = String(plan || "").trim();
  if (role && role.toLowerCase() !== "unset") parts.push(clipTo(role, 16));
  if (status) parts.push(clipTo(String(status), 12));
  let mode = String(dispatch || "").trim().toLowerCase();
  if (!mode && (wake === "wake" || wake === true)) mode = "push";
  else if (!mode && wake && wake !== "poll" && wake !== true) mode = String(wake).trim().toLowerCase();
  if (mode === "wake") mode = "push";
  if (mode && mode !== "poll" && mode !== "unset") parts.push(clipTo(mode, 12));
  const lines = packDots(parts);
  const note = label ? clipTo(String(label), CAP) : "";
  if (note) lines.push(note);
  return lines;
}

export function plainReply(view, lines, options) {
  const opts = options || {};
  const list = Array.isArray(lines) ? lines : [lines];
  const footer = opts.footer == null || opts.footer === "" ? defaultFooter(view) : opts.footer;
  return renderReply({
    view,
    summary: opts.summary || "",
    lines: list,
    footer,
    preserve: !!opts.preserve,
    keepHeadings: !!opts.keepHeadings,
  });
}

export function renderReply({ view, summary, lines, footer, preserve, keepHeadings }) {
  const out = ["**Fleetly · " + cleanView(view) + "**"];
  const summaryText = summary ? clipTo(stripMarks(summary), CAP) : "";
  if (summaryText) {
    out.push("");
    out.push("**" + summaryText + "**");
  }
  const body = [];
  for (const line of lines || []) body.push(...(preserve ? preservePlain(line, { keepHeadings }) : wrapPlain(line)));
  if (body.length) {
    out.push("");
    out.push(...body);
  }
  const footLines = footer ? wrapPlain(footer) : [];
  if (footLines.length) {
    out.push("");
    out.push(footLines[0]);
  }
  return out.join("\n");
}

export function ensureBranded(summary) {
  const text = String(summary || "").replace(/\r\n/g, "\n").trim();
  if (text.startsWith("**Fleetly · ")) return text;
  return renderReply({
    view: "Needs Attention",
    lines: wrapPlain(text || "Something went wrong."),
    footer: defaultFooter("Needs Attention"),
  });
}

export function insertTiming(text, timing) {
  const lines = String(text || "").split("\n");
  let footerAt = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === "") continue;
    if (lines[i].startsWith("Next:")) footerAt = i;
    break;
  }
  const head = footerAt >= 0 ? lines.slice(0, footerAt) : lines.slice();
  while (head.length && head[head.length - 1].trim() === "") head.pop();
  const out = head;
  if (timing) {
    out.push("");
    out.push(timing);
  }
  if (footerAt >= 0) {
    out.push("");
    out.push(lines[footerAt]);
  }
  return out.join("\n");
}

// Full prompt and result text stays intact. Marks that would break the
// phone reply are still stripped, and nothing is clipped to an ellipsis.
export function preservePlain(text, options) {
  const keepHeadings = !!(options && options.keepHeadings);
  const lines = [];
  for (const raw of String(text == null ? "" : text).split("\n")) {
    const clean = keepHeadings ? sanitizeKeepHeadings(raw) : sanitizeInline(raw);
    if (clean) lines.push(clean);
  }
  return lines;
}

function sanitizeKeepHeadings(text) {
  const value = String(text == null ? "" : text);
  if (/^#{1,6} /.test(value)) {
    const marks = value.match(/^#{1,6} /)[0];
    return marks + sanitizeInline(value.slice(marks.length));
  }
  return sanitizeInline(value);
}

export function wrapPlain(text) {
  const lines = [];
  for (const raw of String(text == null ? "" : text).split("\n")) {
    const clean = sanitizeInline(raw);
    if (!clean) continue;
    if (charLen(clean) <= CAP || isBareUrl(clean)) {
      lines.push(clean);
      continue;
    }
    for (const sentence of splitSentences(clean)) lines.push(...wrapOne(sentence));
  }
  return lines;
}

function splitSentences(line) {
  const chars = Array.from(line);
  const out = [];
  let start = 0;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== "." || chars[i + 1] !== " ") continue;
    const sentence = chars.slice(start, i + 1).join("");
    if (isNumberedDot(sentence)) continue;
    const trimmed = sentence.trim();
    if (trimmed) out.push(trimmed);
    start = i + 2;
    i += 1;
  }
  const rest = chars.slice(start).join("").trim();
  if (rest) out.push(rest);
  return out.length ? out : [line];
}

function isNumberedDot(sentence) {
  const text = sentence.trim();
  if (text.length < 2 || text.charCodeAt(text.length - 1) !== 46) return false;
  for (let i = 0; i < text.length - 1; i++) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

export function clipTo(text, max) {
  const chars = Array.from(sanitizeInline(text));
  const limit = Math.max(0, Number(max) || 0);
  if (chars.length <= limit) return chars.join("");
  if (limit <= 1) return "…";
  return chars.slice(0, limit - 1).join("") + "…";
}

// One forward pass per mark. Image, link, and tag shapes are the same as the
// old patterns, without nested quantifiers that re-scan a long unmatched run.
export function sanitizeInline(text) {
  let value = String(text == null ? "" : text);
  value = stripBackticks(value);
  value = stripMarkdownImages(value);
  value = replaceMarkdownLinks(value);
  value = stripHtmlTags(value);
  value = replaceEntities(value);
  value = replacePipes(value);
  value = stripControls(value);
  value = collapseWhitespace(value);
  value = stripHeading(value);
  value = stripList(value);
  value = stripQuote(value);
  value = collapseMiddleDots(value);
  return trimEdges(value);
}

function stripBackticks(s) {
  if (s.indexOf("`") < 0) return s;
  const parts = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) !== 96) continue;
    if (start < i) parts.push(s.slice(start, i));
    start = i + 1;
  }
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function buildNext(s, code) {
  const n = s.length;
  const next = new Int32Array(n + 1);
  let found = -1;
  next[n] = -1;
  for (let i = n - 1; i >= 0; i--) {
    next[i] = found;
    if (s.charCodeAt(i) === code) found = i;
  }
  return next;
}

function stripMarkdownImages(s) {
  if (s.indexOf("![") < 0) return s;
  const nextBracket = buildNext(s, 93);
  const nextParen = buildNext(s, 41);
  const parts = [];
  let i = 0;
  let start = 0;
  let changed = false;
  while (i < s.length) {
    if (s.charCodeAt(i) === 33 && s.charCodeAt(i + 1) === 91) {
      const end = imageEnd(s, i, nextBracket, nextParen);
      if (end > i) {
        if (start < i) parts.push(s.slice(start, i));
        i = end;
        start = i;
        changed = true;
        continue;
      }
    }
    i += 1;
  }
  if (!changed) return s;
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function imageEnd(s, i, nextBracket, nextParen) {
  const bracket = nextBracket[i + 1];
  if (bracket < 0 || s.charCodeAt(bracket + 1) !== 40) return -1;
  const paren = nextParen[bracket + 1];
  if (paren < 0) return -1;
  return paren + 1;
}

function replaceMarkdownLinks(s) {
  if (s.indexOf("[") < 0) return s;
  const nextBracket = buildNext(s, 93);
  const nextParen = buildNext(s, 41);
  const parts = [];
  let i = 0;
  let start = 0;
  let changed = false;
  while (i < s.length) {
    if (s.charCodeAt(i) === 91) {
      const found = linkEnd(s, i, nextBracket, nextParen);
      if (found) {
        if (start < i) parts.push(s.slice(start, i));
        parts.push(linkText(s.slice(i + 1, found.bracket), s.slice(found.bracket + 2, found.paren)));
        i = found.paren + 1;
        start = i;
        changed = true;
        continue;
      }
    }
    i += 1;
  }
  if (!changed) return s;
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function linkEnd(s, i, nextBracket, nextParen) {
  const bracket = nextBracket[i];
  if (bracket < i + 2 || s.charCodeAt(bracket + 1) !== 40) return null;
  const paren = nextParen[bracket + 1];
  if (paren < bracket + 3) return null;
  return { bracket, paren };
}

function linkText(label, url) {
  const left = label.trim();
  const right = url.trim();
  if (!left) return right;
  if (!right || left === right) return left;
  return left + " " + right;
}

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function stripHtmlTags(s) {
  if (s.indexOf("<") < 0) return s;
  const nextGt = buildNext(s, 62);
  const nextNl = buildNext(s, 10);
  const parts = [];
  let i = 0;
  let start = 0;
  let changed = false;
  while (i < s.length) {
    if (s.charCodeAt(i) === 60) {
      const end = htmlTagEnd(s, i, nextGt, nextNl);
      if (end > i) {
        if (start < i) parts.push(s.slice(start, i));
        i = end;
        start = i;
        changed = true;
        continue;
      }
    }
    i += 1;
  }
  if (!changed) return s;
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function htmlTagEnd(s, i, nextGt, nextNl) {
  let j = i + 1;
  if (s.charCodeAt(j) === 47) j += 1;
  if (!isAsciiLetter(s.charCodeAt(j))) return -1;
  const gt = nextGt[i];
  if (gt < 0) return -1;
  const nl = nextNl[i];
  if (nl >= 0 && nl < gt) return -1;
  return gt + 1;
}

const NAMED_ENTITIES = [
  ["nbsp;", " "],
  ["amp;", " "],
  ["lt;", " "],
  ["gt;", " "],
  ["quot;", "\""],
  ["#39;", "'"],
  ["apos;", "'"],
];

function replaceEntities(s) {
  if (s.indexOf("&") < 0) return s;
  const parts = [];
  let start = 0;
  let changed = false;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) !== 38) continue;
    const found = matchEntity(s, i);
    if (!found) continue;
    if (start < i) parts.push(s.slice(start, i));
    if (found.repl) parts.push(found.repl);
    i = found.end - 1;
    start = found.end;
    changed = true;
  }
  if (!changed) return s;
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function lowerCode(s, i) {
  const code = s.charCodeAt(i);
  if (code >= 65 && code <= 90) return code + 32;
  return code;
}

function matchEntity(s, i) {
  for (const [word, repl] of NAMED_ENTITIES) {
    let ok = i + 1 + word.length <= s.length;
    for (let k = 0; ok && k < word.length; k++) {
      if (lowerCode(s, i + 1 + k) !== word.charCodeAt(k)) ok = false;
    }
    if (ok) return { end: i + 1 + word.length, repl };
  }
  if (lowerCode(s, i + 1) !== 35) return null;
  let j = i + 2;
  if (lowerCode(s, j) === 120) j += 1;
  const hexStart = j;
  while (j < s.length && isHex(s.charCodeAt(j))) j += 1;
  if (j === hexStart || s.charCodeAt(j) !== 59) return null;
  return { end: j + 1, repl: "" };
}

function isHex(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function replacePipes(s) {
  if (s.indexOf("|") < 0) return s;
  const parts = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) !== 124) continue;
    if (start < i) parts.push(s.slice(start, i));
    parts.push(" · ");
    start = i + 1;
  }
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function isStrippedControl(code) {
  if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) return true;
  if (code === 0x61c || code === 0x200e || code === 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  return false;
}

function stripControls(s) {
  let dirty = false;
  for (let i = 0; i < s.length; i++) {
    if (isStrippedControl(s.charCodeAt(i))) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return s;
  const parts = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (!isStrippedControl(s.charCodeAt(i))) continue;
    if (start < i) parts.push(s.slice(start, i));
    start = i + 1;
  }
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function isWhitespace(s, i) {
  const code = s.charCodeAt(i);
  if (code === 32 || code === 9 || code === 10 || code === 13) return true;
  if (code < 128) return code === 11 || code === 12;
  return /\s/.test(s.charAt(i));
}

function collapseWhitespace(s) {
  let saw = false;
  for (let i = 0; i < s.length; i++) {
    if (isWhitespace(s, i)) {
      saw = true;
      break;
    }
  }
  if (!saw) return s;
  const parts = [];
  let start = -1;
  let pending = false;
  for (let i = 0; i < s.length; i++) {
    if (isWhitespace(s, i)) {
      if (start >= 0) {
        parts.push(s.slice(start, i));
        start = -1;
        pending = true;
      }
      continue;
    }
    if (pending) parts.push(" ");
    pending = false;
    if (start < 0) start = i;
  }
  if (start >= 0) parts.push(s.slice(start));
  return parts.join("");
}

function stripHeading(value) {
  let i = 0;
  while (i < 6 && value.charCodeAt(i) === 35) i += 1;
  if (i === 0 || value.charCodeAt(i) !== 32) return value;
  return value.slice(i + 1);
}

function stripList(value) {
  let i = 0;
  while (i < value.length) {
    const code = value.charCodeAt(i);
    if ((code !== 45 && code !== 42) || value.charCodeAt(i + 1) !== 32) break;
    i += 2;
  }
  return i === 0 ? value : value.slice(i);
}

function stripQuote(value) {
  if (value.charCodeAt(0) !== 62) return value;
  if (value.charCodeAt(1) === 32) return value.slice(2);
  return value.slice(1);
}

function collapseMiddleDots(s) {
  const needle = " · ";
  if (s.indexOf(needle + needle) < 0) return s;
  const parts = [];
  let i = 0;
  let start = 0;
  while (i < s.length) {
    if (s.startsWith(needle, i) && s.startsWith(needle, i + needle.length)) {
      if (start < i) parts.push(s.slice(start, i));
      parts.push(needle);
      i += needle.length;
      while (s.startsWith(needle, i)) i += needle.length;
      start = i;
      continue;
    }
    i += 1;
  }
  if (start < s.length) parts.push(s.slice(start));
  return parts.join("");
}

function trimEdges(s) {
  let start = 0;
  let end = s.length;
  while (start < end && isWhitespace(s, start)) start += 1;
  while (end > start && isWhitespace(s, end - 1)) end -= 1;
  if (start === 0 && end === s.length) return s;
  return s.slice(start, end);
}

function cleanView(view) {
  const text = stripMarks(view || "Fleetly");
  return text || "Fleetly";
}

function stripMarks(text) {
  return sanitizeInline(text).replace(/\*/g, "");
}

function isBareUrl(token) {
  return /^https?:\/\/\S+$/i.test(token);
}

function atomize(line) {
  const raw = String(line || "").split(" ").filter(Boolean);
  const out = [];
  for (const token of raw) {
    if (out.length && /^\(/.test(token)) out[out.length - 1] += " " + token;
    else out.push(token);
  }
  return out;
}

function wrapOne(line) {
  if (charLen(line) <= CAP) return [line];
  if (isBareUrl(line)) return [line];
  const lines = [];
  let current = "";
  for (const atom of atomize(line)) {
    if (isBareUrl(atom)) {
      if (current) lines.push(current);
      lines.push(atom);
      current = "";
      continue;
    }
    const next = current ? current + " " + atom : atom;
    if (charLen(next) <= CAP) {
      current = next;
    } else if (!current) {
      lines.push(charLen(atom) <= CAP || isBareUrl(atom) ? atom : clipTo(atom, CAP));
    } else {
      lines.push(current);
      current = charLen(atom) <= CAP || isBareUrl(atom) ? atom : clipTo(atom, CAP);
    }
  }
  if (current) lines.push(current);
  return lines;
}

function packDots(parts) {
  const lines = [];
  let current = "";
  for (const part of parts) {
    const piece = String(part || "");
    if (!piece) continue;
    const next = current ? current + " · " + piece : piece;
    if (charLen(next) <= CAP) current = next;
    else {
      if (current) lines.push(current);
      current = charLen(piece) <= CAP ? piece : clipTo(piece, CAP);
    }
  }
  if (current) lines.push(current);
  return lines;
}
