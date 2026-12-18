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
};

export const QUOTA_LEGEND = "🟢 <70% · 🟡 70–89% · 🔴 90%+ · ⚪ stale";

export function charLen(text) {
  return Array.from(String(text || "")).length;
}

export function defaultFooter(view) {
  return FOOTERS[view] || "Next: say help";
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
  const order = ["inbox", "working", "needs_approval", "done", "archived", "scheduled", "expired"];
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
  });
}

export function renderReply({ view, summary, lines, footer, preserve }) {
  const out = ["**Fleetly · " + cleanView(view) + "**"];
  const summaryText = summary ? clipTo(stripMarks(summary), CAP) : "";
  if (summaryText) {
    out.push("");
    out.push("**" + summaryText + "**");
  }
  const body = [];
  for (const line of lines || []) body.push(...(preserve ? preservePlain(line) : wrapPlain(line)));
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
export function preservePlain(text) {
  const lines = [];
  for (const raw of String(text == null ? "" : text).split("\n")) {
    const clean = sanitizeInline(raw);
    if (clean) lines.push(clean);
  }
  return lines;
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
  const out = [];
  let buf = "";
  const chars = Array.from(line);
  for (let i = 0; i < chars.length; i++) {
    buf += chars[i];
    if (chars[i] !== "." || chars[i + 1] !== " ") continue;
    if (/^\d+\.$/.test(buf.trim())) continue;
    out.push(buf.trim());
    buf = "";
    i += 1;
  }
  if (buf.trim()) out.push(buf.trim());
  return out.length ? out : [line];
}

export function clipTo(text, max) {
  const chars = Array.from(sanitizeInline(text));
  const limit = Math.max(0, Number(max) || 0);
  if (chars.length <= limit) return chars.join("");
  if (limit <= 1) return "…";
  return chars.slice(0, limit - 1).join("") + "…";
}

export function sanitizeInline(text) {
  let value = String(text == null ? "" : text);
  value = value.replace(/```/g, "");
  value = value.replace(/`/g, "");
  value = value.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  value = value.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label, url) => {
    const left = String(label || "").trim();
    const right = String(url || "").trim();
    if (!left) return right;
    if (!right || left === right) return left;
    return left + " " + right;
  });
  value = value.replace(/<\/?[a-z][^>\n]*>/gi, "");
  value = value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, " ")
    .replace(/&lt;/gi, " ")
    .replace(/&gt;/gi, " ")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x?[0-9a-f]+;/gi, "");
  value = value.replace(/\|/g, " · ");
  value = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  value = value.replace(/\s+/g, " ").trim();
  value = value.replace(/^(?:#{1,6}\s+)/, "");
  value = value.replace(/^(?:[-*]\s+)+/, "");
  value = value.replace(/^>\s?/, "");
  value = value.replace(/(?: · ){2,}/g, " · ");
  return value.trim();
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
