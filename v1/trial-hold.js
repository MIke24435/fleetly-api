// Held no-card Premium trials. Signup stores the request. The license key
// is emailed only after 1 January 2027 America/New_York and after the
// hands-free polling release is turned on. The 30-day clock starts then.
// After the first successful admin batch, a separate default-off flag can
// auto-send keys for new signups. Time alone never opens trials.

export const TRIAL_KEY_SEND_DATE = "2027-01-01";
export const TRIAL_KEY_SEND_TZ = "America/New_York";
export const HANDS_FREE_RELEASE_KV = "trial-release:hands-free-polling";
export const POST_OPEN_AUTOSEND_KV = "trial-release:post-open-autosend";
export const TRIALS_OPEN_KV = "trial-release:trials-open";
export const HELD_PLAN_STATUS = "held";
export const TRIAL_SEND_CLAIM_STALE_MS = 15 * 60 * 1000;
export const TRIAL_SEND_IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;

export const SIGNUP_HELD_PUBLIC = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We'll email your license key when trials open. The 30 days start when the key is sent.",
};

export const SIGNUP_SENT_PUBLIC = {
  ok: true,
  message: "You're signed up for the FleetlyBots Premium trial. We emailed your license key. The 30 days start when the key is sent.",
};

function asDate(now) {
  if (now instanceof Date) return now;
  const parsed = new Date(now);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

export function flagOn(value) {
  return /^(1|true|on|yes)$/i.test(String(value == null ? "" : value).trim());
}

export function newYorkCalendarDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TRIAL_KEY_SEND_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(asDate(now));
}

export function trialKeySendDateReached(now = new Date()) {
  return newYorkCalendarDate(now) >= TRIAL_KEY_SEND_DATE;
}

export async function handsFreePollingReleased(env) {
  if (flagOn(env && env.TRIAL_HANDS_FREE_POLLING)) return true;
  if (!env || !env.LICENSES || typeof env.LICENSES.get !== "function") return false;
  try {
    return flagOn(await env.LICENSES.get(HANDS_FREE_RELEASE_KV));
  } catch (e) {
    return false;
  }
}

export async function postOpenAutosendEnabled(env) {
  if (flagOn(env && env.TRIAL_POST_OPEN_AUTOSEND)) return true;
  if (!env || !env.LICENSES || typeof env.LICENSES.get !== "function") return false;
  try {
    return flagOn(await env.LICENSES.get(POST_OPEN_AUTOSEND_KV));
  } catch (e) {
    return false;
  }
}

export async function trialsOpenRecorded(env) {
  if (!env || !env.LICENSES || typeof env.LICENSES.get !== "function") return false;
  try {
    return flagOn(await env.LICENSES.get(TRIALS_OPEN_KV));
  } catch (e) {
    return false;
  }
}

export async function markTrialsOpen(env) {
  if (!env || !env.LICENSES || typeof env.LICENSES.put !== "function") return false;
  await env.LICENSES.put(TRIALS_OPEN_KV, "on");
  return true;
}

export function trialClock(env, fallback) {
  if (env && env.__testShared && env.__trialNow != null) {
    const parsed = env.__trialNow instanceof Date ? env.__trialNow : new Date(env.__trialNow);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (env && env.__trialNow != null && !env.FLEETLY_ENV) {
    const parsed = env.__trialNow instanceof Date ? env.__trialNow : new Date(env.__trialNow);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (fallback instanceof Date && !Number.isNaN(fallback.getTime())) return fallback;
  return new Date();
}

export async function trialKeySendGate(env, now = new Date()) {
  const dateReached = trialKeySendDateReached(now);
  const handsFree = await handsFreePollingReleased(env);
  if (!dateReached) {
    return {
      ok: false,
      reason: "before_send_date",
      date_reached: false,
      hands_free_polling: handsFree,
      send_not_before: TRIAL_KEY_SEND_DATE,
      timezone: TRIAL_KEY_SEND_TZ,
    };
  }
  if (!handsFree) {
    return {
      ok: false,
      reason: "hands_free_polling_held",
      date_reached: true,
      hands_free_polling: false,
      send_not_before: TRIAL_KEY_SEND_DATE,
      timezone: TRIAL_KEY_SEND_TZ,
    };
  }
  return {
    ok: true,
    reason: "",
    date_reached: true,
    hands_free_polling: true,
    send_not_before: TRIAL_KEY_SEND_DATE,
    timezone: TRIAL_KEY_SEND_TZ,
  };
}

export async function postOpenAutosendGate(env, now = new Date()) {
  const enabled = await postOpenAutosendEnabled(env);
  const sendGate = await trialKeySendGate(env, now);
  const trialsOpen = await trialsOpenRecorded(env);
  if (!enabled) {
    return {
      ok: false,
      reason: "autosend_off",
      autosend: false,
      trials_open: trialsOpen,
      date_reached: sendGate.date_reached,
      hands_free_polling: sendGate.hands_free_polling,
      send_not_before: TRIAL_KEY_SEND_DATE,
      timezone: TRIAL_KEY_SEND_TZ,
    };
  }
  if (!sendGate.date_reached) {
    return {
      ok: false,
      reason: "before_send_date",
      autosend: true,
      trials_open: trialsOpen,
      date_reached: false,
      hands_free_polling: sendGate.hands_free_polling,
      send_not_before: TRIAL_KEY_SEND_DATE,
      timezone: TRIAL_KEY_SEND_TZ,
    };
  }
  if (!trialsOpen) {
    return {
      ok: false,
      reason: "trials_not_open",
      autosend: true,
      trials_open: false,
      date_reached: true,
      hands_free_polling: sendGate.hands_free_polling,
      send_not_before: TRIAL_KEY_SEND_DATE,
      timezone: TRIAL_KEY_SEND_TZ,
    };
  }
  if (!sendGate.ok) {
    return {
      ok: false,
      reason: sendGate.reason,
      autosend: true,
      trials_open: true,
      date_reached: sendGate.date_reached,
      hands_free_polling: sendGate.hands_free_polling,
      send_not_before: TRIAL_KEY_SEND_DATE,
      timezone: TRIAL_KEY_SEND_TZ,
    };
  }
  return {
    ok: true,
    reason: "",
    autosend: true,
    trials_open: true,
    date_reached: true,
    hands_free_polling: true,
    send_not_before: TRIAL_KEY_SEND_DATE,
    timezone: TRIAL_KEY_SEND_TZ,
  };
}

export function isHeldTrial(record) {
  if (!record || typeof record !== "object") return false;
  if (record.source !== "no_card_trial") return false;
  return String(record.plan_status || "").toLowerCase() === HELD_PLAN_STATUS;
}
