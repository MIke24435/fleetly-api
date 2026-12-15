// Content-free metrics. The allow-list is the whole event. Task text, keys,
// emails, and account labels are not fields and must not be added.

export const METRIC_FIELDS = [
  "id",
  "source_id",
  "vendor",
  "plan",
  "task_category",
  "stage",
  "status",
  "usage_pct",
  "queue_ms",
  "work_ms",
  "tool_latency_ms",
  "version",
  "internal",
  "created_at",
];

const ALLOWED = new Set(METRIC_FIELDS);

export function buildMetric(input) {
  const event = {};
  for (const field of METRIC_FIELDS) {
    if (input[field] !== undefined) event[field] = input[field];
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED.has(key)) {
      throw new Error("metrics field not allowed");
    }
  }
  if (!event.source_id || !event.created_at) throw new Error("metrics incomplete");
  event.internal = event.internal ? 1 : 0;
  return event;
}

export function assertNoContent(event, needles) {
  const blob = JSON.stringify(event);
  for (const needle of needles || []) {
    if (needle && blob.includes(needle)) {
      throw new Error("metrics contained content");
    }
  }
  return true;
}
