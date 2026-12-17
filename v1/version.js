import { ensureBranded, insertTiming, timingLine } from "./reply.js";

export const STABLE_VERSION = "Fleetly 1.0";
export const BETA_VERSION = "Fleetly 1.1 beta";

export function versionFor(channel) {
  return channel === "beta" ? BETA_VERSION : STABLE_VERSION;
}

// The rendered reply is the summary plus one timing line. Version text and
// page links stay out of the phone view. `link` and `version` are accepted
// so older callers keep working.
export function formatToolText({ summary, elapsedMs, read, now }) {
  const branded = ensureBranded(summary);
  const timing = timingLine(elapsedMs, !!read, now || new Date().toISOString());
  return insertTiming(branded, timing);
}
