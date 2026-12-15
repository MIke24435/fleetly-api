export const STABLE_VERSION = "Fleetly 1.0";
export const BETA_VERSION = "Fleetly 1.1 beta";

export function versionFor(channel) {
  return channel === "beta" ? BETA_VERSION : STABLE_VERSION;
}

export function formatToolText({ summary, link, version, elapsedMs }) {
  const lines = [summary];
  if (link) lines.push("Page: " + link);
  lines.push(version);
  lines.push(Math.max(0, Math.round(elapsedMs)) + " ms");
  return lines.join("\n");
}
