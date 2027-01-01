// Fail closed unless this Worker is the production environment.
// Preview version URLs can carry production bindings; FLEETLY_ENV is the
// only signal the runtime uses to tell those copies apart.

export function isProductionEnv(env) {
  return !!(env && env.FLEETLY_ENV === "production");
}

export function previewEmailSink(env) {
  if (!env || env.FLEETLY_EMAIL_SINK == null) return "";
  return String(env.FLEETLY_EMAIL_SINK).trim();
}

export function logPreviewEmailSuppressed() {
  console.log("preview: email suppressed");
}

function rewriteResendInit(init, sink) {
  const next = Object.assign({}, init || {});
  let payload = {};
  try {
    payload = init && init.body ? JSON.parse(String(init.body)) : {};
  } catch (e) {
    payload = {};
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};
  payload.to = [sink];
  delete payload.cc;
  delete payload.bcc;
  next.body = JSON.stringify(payload);
  return next;
}

export async function guardedResendFetch(env, doFetch, url, init) {
  if (isProductionEnv(env)) return doFetch(url, init);
  const sink = previewEmailSink(env);
  if (!sink) {
    logPreviewEmailSuppressed();
    return new Response("{}", { status: 503 });
  }
  return doFetch(url, rewriteResendInit(init, sink));
}

export function resendAwareFetch(env, doFetch) {
  return (url, init) => {
    if (String(url).indexOf("api.resend.com") !== -1) {
      return guardedResendFetch(env, doFetch, url, init);
    }
    return doFetch(url, init);
  };
}
