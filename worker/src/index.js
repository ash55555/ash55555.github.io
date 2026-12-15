// Sends game-announcement emails to everyone in Firebase's "subscribers"
// list. Lives outside Firebase entirely (see worker/README.md for why:
// Firebase Cloud Functions needs the paid Blaze plan, and Google's billing
// system would not let Ash's account onto it).
//
// admin.html is the only caller. It already knows the full subscriber list
// (it's allowed to read all of "subscribers" per the database rules) and
// Ash's own Firebase ID token, so this Worker never touches Firebase itself
// — it just verifies that ID token really belongs to Ash before sending
// anything, then hands each email to the email API.

import { createRemoteJWKSet, jwtVerify } from 'jose';
import { handlePay, handleSeats, handleRoster, runCharges, handleStripeRecipientPay, backfillStripeFees } from './pay.js';
import { handleProfile, handleAvatar } from './profile.js';
import { handleGm } from './gm.js';
import { handleHome } from './home.js';
import { handleTip, handleTipStatus, runPendingTips } from './tip.js';
import { handleMessages } from './messages.js';
import { handleDmAgreement, runAgreementReminders } from './dm-agreement.js';
import { handleConnect } from './connect.js';
import { handleConnectStripeRecipient, autoForwardPlatformFees } from './stripe.js';
import { runReminders } from './reminders.js';
import { handleReview, handleReviewsPublic, runReviewInvites } from './reviews.js';
import { noteAccount } from './accounts.js';
import { handleContentAdmin, handleContentPublic, handleContentPublicList, handleContentBanner } from './content.js';
import { handleFollow } from './follow.js';
import { handlePbp, handlePbpStatus, runPendingPbp } from './pbp.js';
import { handleApply } from './apply.js';
import { handleContact } from './contact.js';
import { handleSitePage, handleGmAvatar } from './share.js';

const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export default {
  async fetch(request, env) {
    // The site itself (ashtabletop.com): only link previews for the shared campaign and Game Master pages, see share.js.
    const host = new URL(request.url).hostname;
    if (host === 'ashtabletop.com' || host === 'www.ashtabletop.com') return handleSitePage(request, env);

    const allowedOrigins = env.ALLOWED_ORIGIN.split(',').map((o) => o.trim());
    const requestOrigin = request.headers.get('Origin');
    const originOk = allowedOrigins.includes(requestOrigin);
    const corsHeaders = {
      'Access-Control-Allow-Origin': originOk ? requestOrigin : allowedOrigins[0],
      'Vary': 'Origin',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    if (url.pathname === '/verify-recaptcha') {
      return handleVerifyRecaptcha(request, env, corsHeaders, originOk);
    }
    if (url.pathname === '/welcome-email') {
      return handleWelcomeEmail(request, env, corsHeaders, originOk);
    }
    if (url.pathname.startsWith('/profile/avatar/') && request.method === 'GET') {
      return handleAvatar(request, env, corsHeaders, url.pathname.slice('/profile/avatar/'.length));
    }
    if (url.pathname.startsWith('/profile/')) {
      return handleProfile(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/profile/'.length), sendEmail);
    }
    if (url.pathname.startsWith('/connect-stripe-recipient/')) {
      return handleConnectStripeRecipient(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/connect-stripe-recipient/'.length));
    }
    if (url.pathname.startsWith('/stripe-recipient-pay/')) {
      return handleStripeRecipientPay(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/stripe-recipient-pay/'.length));
    }
    if (url.pathname.startsWith('/connect/')) {
      return handleConnect(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/connect/'.length));
    }
    if (url.pathname.startsWith('/dmagree/')) {
      return handleDmAgreement(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/dmagree/'.length), sendEmail);
    }
    if (url.pathname.startsWith('/msg/')) {
      return handleMessages(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/msg/'.length), sendEmail);
    }
    if (url.pathname.startsWith('/apply/')) {
      return handleApply(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/apply/'.length), sendEmail);
    }
    if (url.pathname === '/contact/send') {
      return handleContact(request, env, corsHeaders, originOk ? requestOrigin : null, sendEmail);
    }
    if (url.pathname.startsWith('/follow/')) {
      return handleFollow(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/follow/'.length));
    }
    if (url.pathname === '/tip/status' && request.method === 'GET') {
      return handleTipStatus(request, env, corsHeaders);
    }
    if (url.pathname.startsWith('/tip/')) {
      return handleTip(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/tip/'.length), sendEmail);
    }
    if (url.pathname === '/pbp/status' && request.method === 'GET') {
      return handlePbpStatus(request, env, corsHeaders);
    }
    if (url.pathname.startsWith('/pbp/')) {
      return handlePbp(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/pbp/'.length), sendEmail);
    }
    if (url.pathname === '/home/public' && request.method === 'GET') {
      return handleHome(request, env, corsHeaders);
    }
    if (url.pathname.startsWith('/gm/avatar/') && (request.method === 'GET' || request.method === 'HEAD')) {
      return handleGmAvatar(env, url.pathname.slice('/gm/avatar/'.length));
    }
    if (url.pathname.startsWith('/gm/')) {
      return handleGm(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/gm/'.length));
    }
    if (url.pathname === '/review/public' && request.method === 'GET') {
      return handleReviewsPublic(request, env, corsHeaders);
    }
    if (url.pathname.startsWith('/review/')) {
      return handleReview(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/review/'.length), sendEmail);
    }
    if (url.pathname.startsWith('/content/banner/') && (request.method === 'GET' || request.method === 'HEAD')) {
      return handleContentBanner(request, env, corsHeaders, url.pathname.slice('/content/banner/'.length));
    }
    if (url.pathname === '/content/public-list' && request.method === 'GET') {
      return handleContentPublicList(request, env, corsHeaders);
    }
    if (url.pathname === '/content/public' && request.method === 'GET') {
      return handleContentPublic(request, env, corsHeaders);
    }
    if (url.pathname.startsWith('/content/admin/')) {
      return handleContentAdmin(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice('/content/admin/'.length));
    }
    if (url.pathname === '/pay/roster' && request.method === 'GET') {
      return handleRoster(request, env, corsHeaders);
    }
    if (url.pathname === '/pay/seats' && request.method === 'GET') {
      return handleSeats(request, env, corsHeaders);
    }
    if (url.pathname.startsWith('/pay/')) {
      return handlePay(request, env, corsHeaders, originOk ? requestOrigin : null, url.pathname.slice(5), sendEmail);
    }

    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405, corsHeaders);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Invalid JSON body' }, 400, corsHeaders);
    }

    const { idToken, subject, html, emails } = body || {};
    if (!idToken || !subject || !html || !Array.isArray(emails) || emails.length === 0) {
      return json({ error: 'Missing idToken, subject, html, or emails' }, 400, corsHeaders);
    }

    try {
      const jwks = createRemoteJWKSet(new URL(FIREBASE_JWKS_URL));
      const { payload } = await jwtVerify(idToken, jwks, {
        issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
        audience: env.FIREBASE_PROJECT_ID,
      });

      if (payload.sub !== env.ADMIN_UID) {
        return json({ error: 'Not authorized' }, 403, corsHeaders);
      }
    } catch {
      return json({ error: 'Invalid or expired sign-in. Log out and back into admin.html, then try again.' }, 401, corsHeaders);
    }

    const uniqueEmails = Array.from(
      new Set(emails.filter((e) => typeof e === 'string' && e.includes('@')))
    );
    if (uniqueEmails.length === 0) {
      return json({ error: 'No valid recipient emails' }, 400, corsHeaders);
    }

    const results = await Promise.allSettled(
      uniqueEmails.map((to) => sendEmail(env, to, subject, html))
    );
    const sent = results.filter((r) => r.status === 'fulfilled').length;
    // Surfaced back to admin.html so a failure shows *why*, not just a count
    // — otherwise every failure looks identical and there's no way to tell
    // "bad address" from "sandbox domain restriction" from "API key expired".
    const errors = results
      .map((r, i) => (r.status === 'rejected' ? `${uniqueEmails[i]}: ${r.reason.message}` : null))
      .filter(Boolean);

    return json({ sent, failed: results.length - sent, total: uniqueEmails.length, errors }, 200, corsHeaders);
  },

  // Runs every 5 minutes (see wrangler.toml). Charges players for sessions that
  // have just started. CHARGING_MODE is the kill switch.
  async scheduled(event, env, ctx) {
    // The review invite check reads every past charge, so it runs only on the first run of each hour.
    // Every 5 minutes it was most of the database's daily reading allowance on its own.
    const firstRunOfHour = new Date((event && event.scheduledTime) || Date.now()).getUTCMinutes() < 5;
    ctx.waitUntil(
      runCharges(env, sendEmail)
        .then((r) => console.log('charge run', JSON.stringify(r)))
        .catch((err) => console.error('charge run failed', err && err.message))
        .then(() => runReminders(env, sendEmail))
        .then((r) => console.log('reminder run', JSON.stringify(r)))
        .catch((err) => console.error('reminder run failed', err && err.message))
        .then(() => (firstRunOfHour ? runReviewInvites(env, sendEmail) : { skipped: 'checked once an hour' }))
        .then((r) => console.log('review invite run', JSON.stringify(r)))
        .catch((err) => console.error('review invite run failed', err && err.message))
        .then(() => runAgreementReminders(env, sendEmail))
        .then((r) => console.log('agreement reminder run', JSON.stringify(r)))
        .catch((err) => console.error('agreement reminder run failed', err && err.message))
        .then(() => runPendingTips(env, sendEmail))
        .then((r) => console.log('pending tips run', JSON.stringify(r)))
        .catch((err) => console.error('pending tips run failed', err && err.message))
        .then(() => runPendingPbp(env, sendEmail))
        .then((r) => console.log('pending pbp run', JSON.stringify(r)))
        .catch((err) => console.error('pending pbp run failed', err && err.message))
        .then(() => backfillStripeFees(env))
        .then((r) => console.log('stripe fee backfill run', JSON.stringify(r)))
        .catch((err) => console.error('stripe fee backfill run failed', err && err.message))
        .then(() => autoForwardPlatformFees(env))
        .then((r) => console.log('platform fee sweep', JSON.stringify(r)))
        .catch((err) => console.error('platform fee sweep failed', err && err.message))
    );
  },
};

// Checks a reCAPTCHA v2 ("I'm not a robot") response token against Google.
// RECAPTCHA_SECRET_KEY must never reach the browser, so this check has to
// happen here rather than client-side — same reasoning as the ID token
// verification above.
async function handleVerifyRecaptcha(request, env, corsHeaders, originOk) {
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, corsHeaders);
  }
  if (!originOk) {
    return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400, corsHeaders);
  }

  const token = body && body.token;
  if (!token) {
    return json({ error: 'Missing token' }, 400, corsHeaders);
  }

  const verifyResponse = await fetch('https://www.google.com/recaptcha/api/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `secret=${encodeURIComponent(env.RECAPTCHA_SECRET_KEY)}&response=${encodeURIComponent(token)}`,
  });
  const result = await verifyResponse.json();

  return json({ success: !!result.success }, 200, corsHeaders);
}

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

// Resend (https://resend.com). EMAIL_API_KEY is set via
// `wrangler secret put EMAIL_API_KEY`, never stored in this file.
//
const FROM_ADDRESS = 'Ash Tabletop <announcements@mail.ashtabletop.com>';

// ---------------------------------------------------------------- email look
// Every email goes through brandEmail() right before it is sent, so they all
// share one look: dark page, purple header with the Ash token, gold buttons.
// It also rewrites colors into the form Gmail keeps (bgcolor attributes and
// background-color), because Gmail throws away "background:" shorthand and
// gradients, which made some emails show up plain white.
const BRAND_LOGO = 'https://ashtabletop.com/medie/ash-token.png';

function gmailSafeColors(html) {
  // Gradients: keep the first color as a solid fill.
  html = html.replace(/background(?:-image)?:\s*linear-gradient\([^;"]*?(#[0-9a-fA-F]{3,6})[^;"]*?\)\s*;?/g, 'background-color:$1;');
  // background:#abc -> background-color:#abc
  html = html.replace(/background:\s*(#[0-9a-fA-F]{3,6})/g, 'background-color:$1');
  // Copy the color onto a bgcolor attribute for tables, cells and body.
  html = html.replace(/<(table|td|body)\b([^>]*?)style="([^"]*?)background-color:\s*(#[0-9a-fA-F]{3,6})([^"]*)"([^>]*)>/g,
    (all, tag, before, s1, col, s2, after) => /\bbgcolor=/.test(before + after) ? all
      : `<${tag} bgcolor="${col}"${before}style="${s1}background-color:${col}${s2}"${after}>`);
  return html;
}

function brandHeader(label) {
  return `<tr><td bgcolor="#6b46c1" style="background-color:#6b46c1;padding:22px 28px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td valign="middle" width="52"><img src="${BRAND_LOGO}" width="42" height="42" alt="Ash Tabletop" style="display:block;border-radius:50%;border:2px solid #f2b84f;"></td>
      <td valign="middle" style="font-family:Poppins,'Segoe UI',Arial,sans-serif;font-size:19px;font-weight:700;color:#ffffff;">Ash Tabletop</td>
      ${label ? `<td valign="middle" align="right" style="font-family:'Segoe UI',Arial,sans-serif;font-size:13px;color:#ece4ff;">${label}</td>` : ''}
    </tr></table></td></tr>`;
}

const BRAND_FOOTER = `<tr><td bgcolor="#120b1c" align="center" style="background-color:#120b1c;padding:24px 28px 26px;font-family:'Segoe UI',Arial,sans-serif;">
    <a href="https://ashtabletop.com" style="color:#f2b84f;font-size:13px;font-weight:700;text-decoration:none;margin:0 9px;">Find a Table</a>
    <a href="https://ashtabletop.com/player.html" style="color:#f2b84f;font-size:13px;font-weight:700;text-decoration:none;margin:0 9px;">My Games</a>
    <a href="https://ashtabletop.com/ash.html#tip" style="color:#f2b84f;font-size:13px;font-weight:700;text-decoration:none;margin:0 9px;">Tip Your DM</a>
    <div style="font-size:12px;color:#7d6f9c;margin-top:12px;">Ash Tabletop · ashtabletop.com</div>
  </td></tr>`;

function brandEmail(html) {
  if (!html || /data-ash-brand/.test(html)) return html;
  if (!/<html[\s>]/i.test(html)) {
    // A plain snippet (admin notices, messages, notes): put it on a white card
    // inside the branded frame so its dark text stays easy to read.
    html = `<!doctype html><html><body bgcolor="#120b1c" style="margin:0;padding:0;background-color:#120b1c;" data-ash-brand="1">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#120b1c" style="background-color:#120b1c;"><tr><td align="center" bgcolor="#120b1c" style="background-color:#120b1c;padding:24px 12px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#1c1230" style="width:600px;max-width:100%;background-color:#1c1230;border-radius:18px;overflow:hidden;border:1px solid #2e2348;">
    ${brandHeader('')}
    <tr><td bgcolor="#1c1230" style="background-color:#1c1230;padding:22px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background-color:#ffffff;border-radius:14px;"><tr><td bgcolor="#ffffff" style="background-color:#ffffff;padding:24px 26px;font-family:'Segoe UI',Arial,sans-serif;color:#241a3d;font-size:15px;line-height:1.55;">${html}</td></tr></table>
    </td></tr>
    ${BRAND_FOOTER}
  </table>
</td></tr></table></body></html>`;
  } else {
    // A full designed email: swap the small "Ash Tabletop" text header for the
    // logo header and add the shared footer before the card closes.
    html = html.replace(/<tr><td style="padding:28px 32px 10px;background[^"]*">\s*<p style="margin:0;font-size:12px;letter-spacing:\.14em;text-transform:uppercase;color:#f2b84f;font-weight:700">Ash Tabletop<\/p>/,
      `${brandHeader('')}<tr><td style="padding:26px 32px 4px;background-color:#1c1230">`);
    html = html.replace(/(<\/td><\/tr>\s*)(<\/table>\s*<\/td><\/tr><\/table>\s*<\/body>)/, `$1${BRAND_FOOTER}$2`);
    html = html.replace(/<body\b/i, '<body data-ash-brand="1"');
    // Gmail ignores the body color, so paint the outer table too.
    html = html.replace(/<table(?![^>]*bgcolor)([^>]*)>\s*<tr><td/, '<table bgcolor="#120b1c" style="background-color:#120b1c;"$1><tr><td bgcolor="#120b1c"');
  }
  return gmailSafeColors(html);
}

async function sendEmail(env, to, subject, html, extra) {
  html = brandEmail(html);
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.EMAIL_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: FROM_ADDRESS,
      to: [to],
      subject,
      html,
      text,
      ...(extra || {}), // for example { attachments: [...] }
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Resend send failed (${response.status}): ${detail}`);
  }
}

// Sends a one-time welcome email right after someone signs up, so they get
// proof it worked. Only ever sends to the email address baked into the
// caller's own verified Firebase ID token (payload.email) — never an
// address passed in the request body — so this can't be abused to spam
// arbitrary addresses. Any signed-in user can call this for themselves,
// unlike the announcement endpoint above which is admin-only.
async function handleWelcomeEmail(request, env, corsHeaders, originOk) {
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, corsHeaders);
  }
  if (!originOk) {
    return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400, corsHeaders);
  }

  const { idToken } = body || {};
  if (!idToken) {
    return json({ error: 'Missing idToken' }, 400, corsHeaders);
  }

  let email;
  let claims;
  try {
    const jwks = createRemoteJWKSet(new URL(FIREBASE_JWKS_URL));
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID,
    });
    email = payload.email;
    claims = payload;
  } catch {
    return json({ error: 'Invalid or expired sign-in' }, 401, corsHeaders);
  }

  if (!email) {
    return json({ error: 'No email on this account' }, 400, corsHeaders);
  }

  // A sign-up from the home page lands here first, so tell Ash right away.
  await noteAccount(env, sendEmail, { sub: claims.sub, email, name: claims.name }, idToken);

  try {
    await sendEmail(
      env,
      email,
      "You're on the list!",
      `<h2>Welcome to Ash Tabletop 🎲</h2><p>You're officially signed up for game alerts. You'll get an email the moment Ash opens a new campaign or session.</p><p>See you at the table!</p>`
    );
  } catch (err) {
    return json({ sent: false, error: err.message }, 200, corsHeaders);
  }

  return json({ sent: true }, 200, corsHeaders);
}

