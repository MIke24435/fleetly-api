// Trial license key email. HTML and text drafts are the approved copy.
// Render applies only the allowed substitutions: drop review notes, insert
// the escaped license key, and point the logo at the hosted URL.

export const TRIAL_KEY_EMAIL_FROM = "FleetlyBots <hello@fleetlybots.com>";
export const TRIAL_KEY_EMAIL_SUBJECT_DEFAULT = "Your FleetlyBots 30-day free Premium trial key";
export const TRIAL_KEY_EMAIL_LOGO_URL_DEFAULT = "https://mcp.fleetlybots.com/assets/email/fleetlybots-lockup.png";
export const TRIAL_KEY_EMAIL_PLACEHOLDER_KEY = "FL-XXXXX-XXXXX";
export const TRIAL_KEY_EMAIL_DRAFT_LOGO_SRC = "fleetlybots-lockup-email.png";
export const TRIAL_KEY_EMAIL_HTML_DRAFT_NOTE = "<div style=\"background:#FFF4E5;color:#7A4B00;text-align:center;font:700 14px Inter,Arial,sans-serif;padding:10px 16px;border-bottom:1px solid #F0D7B0\">Production draft, Dec 28, 2026. Trial path. For review only. Not sent.</div>\n";

export const TRIAL_KEY_EMAIL_HTML_DRAFT = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your FleetlyBots 30-day free Premium trial key</title>
</head>
<body style="margin:0; padding:0; background-color:#f7f8f3;">
<div style="background:#FFF4E5;color:#7A4B00;text-align:center;font:700 14px Inter,Arial,sans-serif;padding:10px 16px;border-bottom:1px solid #F0D7B0">Production draft, Dec 28, 2026. Trial path. For review only. Not sent.</div>
<div style="display:none; max-height:0; overflow:hidden; mso-hide:all;">Your FleetlyBots license key is ready. Open the FleetlyBots setup guide to connect your AIs.</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#f7f8f3;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="560" style="width:560px; max-width:560px; background-color:#ffffff; border:1px solid #c9cec3; border-radius:12px;"><tr><td style="padding:36px 36px 32px 36px; font-family:Inter, Arial, Helvetica, sans-serif; color:#11130f;">
<p style="margin:0 0 16px 0;"><img src="fleetlybots-lockup-email.png" alt="FleetlyBots" width="174" height="46" style="display:block; height:46px; width:auto; border:0;"></p>
<h1 style="margin:0 0 20px 0; font-size:24px; line-height:1.3; font-weight:800; color:#11130f;">Welcome to <span style="font-family:Inter, Arial, Helvetica, sans-serif;"><span style="color:#16181D;">Fleetly</span><span style="color:#2F7A52;">Bots</span></span></h1>
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;"><span style="font-family:Inter, Arial, Helvetica, sans-serif;"><span style="color:#16181D;">Fleetly</span><span style="color:#2F7A52;">Bots</span></span> connects your AIs through one server, so they can share tasks, watch each other's limits, and hand work back and forth.</p>
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;">Your <span style="font-family:Inter, Arial, Helvetica, sans-serif;"><span style="color:#16181D;">Fleetly</span><span style="color:#2F7A52;">Bots</span></span> license key is below. Your 30-day free Premium trial starts when this key is sent. No card is required. On day 31 the account moves to the Free plan unless you subscribe.</p>
<p style="margin:0 0 14px 0; font-size:16px; line-height:1.6; color:#11130f;">Free, $0: any 2 AIs, 30 tasks a month, 30-day history, basic quota board.</p>
<p style="margin:0 0 24px 0; font-size:16px; line-height:1.6; color:#11130f;">Premium, $11/month or $108/year: any 4 AIs, 300 tasks a month, full history and exports, quota board with usage history, <span style="font-family:Inter, Arial, Helvetica, sans-serif;"><span style="color:#16181D;">Fleetly</span><span style="color:#2F7A52;">Labs</span></span> live Limit Report, email support.</p>
<p style="margin:0 0 8px 0; font-size:12px; letter-spacing:0.12em; text-transform:uppercase; color:#555d54; font-weight:700;">Your FleetlyBots license key</p>
<p style="margin:0 0 16px 0; font-family:'DM Mono', 'Courier New', Courier, monospace; font-size:22px; line-height:1.4; font-weight:700; letter-spacing:2px; color:#11130f;">FL-XXXXX-XXXXX</p>
<p style="margin:0 0 28px 0; font-size:16px; line-height:1.6; color:#11130f;">Next, open the <span style="font-family:Inter, Arial, Helvetica, sans-serif;"><span style="color:#16181D;">Fleetly</span><span style="color:#2F7A52;">Bots</span></span> setup guide. It walks you through connecting your AIs.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#ef654c" style="border-radius:8px;"><a href="https://fleetlybots.com/setup" target="_blank" style="display:inline-block; padding:14px 28px; font-family:Inter, Arial, Helvetica, sans-serif; font-size:16px; font-weight:700; color:#ffffff; text-decoration:none;">Open the setup guide</a></td></tr></table>
<p style="margin:16px 0 0 0; font-size:13px; line-height:1.5; color:#555d54;">Or paste this link into your browser:<br><a href="https://fleetlybots.com/setup" target="_blank" style="color:#3f79dc; text-decoration:underline;">https://fleetlybots.com/setup</a></p>
<p style="margin:28px 0 0 0; font-size:15px; line-height:1.6; color:#11130f;">Questions? Reply to this email.</p>
<p style="margin:12px 0 0 0; font-size:15px; line-height:1.6; color:#11130f;">— The <span style="font-family:Inter, Arial, Helvetica, sans-serif;"><span style="color:#16181D;">Fleetly</span><span style="color:#2F7A52;">Bots</span></span> team</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`;

export const TRIAL_KEY_EMAIL_TEXT_DRAFT = `Proposed sender (not approved): FleetlyBots <hello@fleetlybots.com>
Proposed subject (not approved): Your FleetlyBots 30-day free Premium trial key

Welcome to FleetlyBots.

FleetlyBots connects your AIs through one server, so they can share tasks, watch each other's limits, and hand work back and forth.

Your FleetlyBots license key is below. Your 30-day free Premium trial starts when this key is sent. No card is required. On day 31 the account moves to the Free plan unless you subscribe.

Free, $0: any 2 AIs, 30 tasks a month, 30-day history, basic quota board.
Premium, $11/month or $108/year: any 4 AIs, 300 tasks a month, full history and exports, quota board with usage history, FleetlyLabs live Limit Report, email support.

Your FleetlyBots license key:
FL-XXXXX-XXXXX

Next, open the FleetlyBots setup guide. It walks you through connecting your AIs.

Open the setup guide:
https://fleetlybots.com/setup

Questions? Reply to this email.

— The FleetlyBots team
`;

export function escapeTrialKeyEmailHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function trialKeyEmailSubject(env) {
  const raw = env && env.TRIAL_KEY_EMAIL_SUBJECT;
  const subject = String(raw == null ? "" : raw).trim();
  return subject || TRIAL_KEY_EMAIL_SUBJECT_DEFAULT;
}

export function trialKeyEmailLogoUrl(env) {
  const raw = env && env.TRIAL_KEY_EMAIL_LOGO_URL;
  const url = String(raw == null ? "" : raw).trim();
  return url || TRIAL_KEY_EMAIL_LOGO_URL_DEFAULT;
}

export function trialKeyEmailFromDraftHtml(draft, key, logoUrl) {
  let html = String(draft || "");
  if (html.startsWith("<!DOCTYPE html>") && html.includes(TRIAL_KEY_EMAIL_HTML_DRAFT_NOTE)) {
    html = html.replace(TRIAL_KEY_EMAIL_HTML_DRAFT_NOTE, "");
  }
  html = html.replace(
    'src="' + TRIAL_KEY_EMAIL_DRAFT_LOGO_SRC + '"',
    'src="' + escapeTrialKeyEmailHtml(logoUrl) + '"',
  );
  html = html.replaceAll(TRIAL_KEY_EMAIL_PLACEHOLDER_KEY, () => escapeTrialKeyEmailHtml(key));
  return html;
}

export function trialKeyEmailFromDraftText(draft, key) {
  let text = String(draft || "");
  const header = "Proposed sender (not approved): FleetlyBots <hello@fleetlybots.com>\nProposed subject (not approved): Your FleetlyBots 30-day free Premium trial key\n";
  if (text.startsWith(header)) text = text.slice(header.length);
  if (text.startsWith("\n")) text = text.slice(1);
  return text.replaceAll(TRIAL_KEY_EMAIL_PLACEHOLDER_KEY, () => String(key));
}

export function trialKeyEmail(key, env) {
  const logoUrl = trialKeyEmailLogoUrl(env);
  return {
    from: TRIAL_KEY_EMAIL_FROM,
    subject: trialKeyEmailSubject(env),
    html: trialKeyEmailFromDraftHtml(TRIAL_KEY_EMAIL_HTML_DRAFT, key, logoUrl),
    text: trialKeyEmailFromDraftText(TRIAL_KEY_EMAIL_TEXT_DRAFT, key),
  };
}
