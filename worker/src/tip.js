// Tips: a player can leave a Game Master (or Ash) a tip, paid once on Stripe's own secure form. The money lands on
// the platform's own balance, joining the same recipientOwed ledger their session earnings already use, and their
// share is worked out and sent on the same way (see stripeAccountKind in pay.js). A tip is only recorded as paid
// after the Worker has asked Stripe and seen that the payment really succeeded. Stripe-only -- a GM needs a ready
// Stripe payout account to take tips at all; there is no Whop fallback.

import { verifyUser, cfg, notify, notifyPlayer } from './pay.js';
import { cfgStripe, stripeFetch, gmStripeRecipientPayoutAccount, getStripeIntent } from './stripe.js';

const MIN_TIP = 1;
const MAX_TIP = 200;
// Ash Tabletop keeps this share of a tip left for another Game Master, carved out when their
// share is worked out (same as tipFee in pay.js). A tip for Ash herself goes to her in full.
const TIP_FEE_RATE = 0.05;
const DOLLAR = String.fromCharCode(36);
const money = (n) => DOLLAR + (Math.round(n * 100) % 100 === 0 ? String(Math.round(n)) : n.toFixed(2));

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
const clean = (v, max) => String(v == null ? '' : v).replace(/<[^>]*>/g, ' ').replace(/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max);

// Same check as stripeAccountKind in pay.js: ready to collect onto the platform's own balance,
// or null if this GM's payout account isn't ready yet.
async function accountFor(env, uid) {
  const recipient = await gmStripeRecipientPayoutAccount(env, uid);
  return { account: recipient, kind: recipient ? 'recipient' : null };
}

// Who is being tipped, and whether they are ready to take tips yet (account is null when they
// are not). Ash is not special-cased here -- like any other GM, her tips go to her own Stripe
// account once it is ready.
async function target(env, slug) {
  if (slug === 'ash') {
    const d = await env.DB.prepare('SELECT data FROM gm_profiles WHERE slug=?').bind('ash').first();
    let name = 'Ash';
    try { name = JSON.parse((d && d.data) || '{}').name || 'Ash'; } catch { name = 'Ash'; }
    return { slug: 'ash', uid: env.ADMIN_UID, name, ...(await accountFor(env, env.ADMIN_UID)), own: true };
  }
  if (!/^[a-z0-9-]{1,40}$/.test(slug)) return null;
  const row = await env.DB.prepare('SELECT uid, data FROM gm_profiles WHERE slug=?').bind(slug).first();
  if (!row) return null;
  let name = 'Game Master';
  try { name = JSON.parse(row.data).name || name; } catch { /* keep the default */ }
  return { slug, uid: row.uid, name, ...(await accountFor(env, row.uid)), own: false };
}

async function tellGm(env, sendEmail, mode, tip) {
  const title = 'Tip: ' + money(tip.amount) + ' from ' + tip.from_name;
  const text = tip.from_name + ' tipped you ' + money(tip.amount) + '.' + (tip.message ? ' They wrote: ' + tip.message : '');
  if (tip.gm_slug === 'ash') await notify(env, sendEmail, mode, 'tip', null, title, text);
  else await notifyPlayer(env, mode, tip.gm_uid, 'tip', null, title, text);
}

// Catches tips the browser never confirmed — usually because the payment needed an extra
// authentication step and the player closed the tab, so tip-ui.js's normal confirm call never
// ran. Runs on the same 5 minute timer as charges. A tip gets a couple of minutes' grace first, so this
// never races the player's own browser doing the same check right after paying.
export async function runPendingTips(env, sendEmail) {
  const mode = cfg(env).mode;
  const grace = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const giveUp = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(); // older than this, stop re-checking an abandoned attempt
  const rows = (await env.DB.prepare("SELECT * FROM tips WHERE mode=? AND status='pending' AND created_at < ? AND created_at > ?").bind(mode, grace, giveUp).all()).results;
  const report = { checked: rows.length, paid: 0 };
  for (const tip of rows) {
    const t = await target(env, tip.gm_slug);
    if (!t || !t.account || !tip.config_id) continue;
    const r = await getStripeIntent(env, undefined, tip.config_id);
    if (!r.ok || r.data.status !== 'paid') continue;
    const claim = await env.DB.prepare("UPDATE tips SET status='paid', payment_id=?, stripe_fee_cents=?, stripe_available_on=?, paid_at=? WHERE id=? AND status='pending'")
      .bind(r.data.id || tip.config_id, Number.isInteger(r.data.stripeFeeCents) ? r.data.stripeFeeCents : null, Number.isInteger(r.data.availableOn) ? r.data.availableOn : null, new Date().toISOString(), tip.id).run();
    if (claim.meta && claim.meta.changes === 1) {
      report.paid++;
      await tellGm(env, sendEmail, mode, tip);
    }
  }
  return report;
}

// Public: can this Game Master take tips right now?
export async function handleTipStatus(request, env, corsHeaders) {
  const slug = String(new URL(request.url).searchParams.get('slug') || '').toLowerCase();
  const t = await target(env, slug);
  return new Response(JSON.stringify({ ok: !!(t && t.account), name: t ? t.name : '', min: MIN_TIP, max: MAX_TIP, fee: t && !t.own ? TIP_FEE_RATE : 0 }), {
    status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30', ...corsHeaders },
  });
}

export async function handleTip(request, env, corsHeaders, origin, action, sendEmail, verify = verifyUser) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON body' }, 400, corsHeaders); }
  if (!body || !body.idToken) return json({ error: 'Please sign in again.' }, 401, corsHeaders);
  let user;
  try { user = await verify(env, body.idToken); } catch { return json({ error: 'Please sign in again.' }, 401, corsHeaders); }
  const c = cfg(env);

  // A Game Master (or Ash) sees the tips they received.
  if (action === 'mine') {
    const rows = (await env.DB.prepare("SELECT from_name, amount, message, paid_at FROM tips WHERE mode=? AND gm_uid=? AND status='paid' ORDER BY paid_at DESC LIMIT 60").bind(c.mode, user.sub).all()).results;
    const total = rows.reduce((n, r) => n + r.amount, 0);
    return json({ tips: rows.map((r) => ({ from: r.from_name, amount: r.amount, message: r.message || '', at: r.paid_at })), total: Math.round(total * 100) / 100 }, 200, corsHeaders);
  }

  if (action === 'start') {
    const t = await target(env, String(body.slug || '').toLowerCase());
    if (!t) return json({ error: 'That Game Master was not found.' }, 404, corsHeaders);
    if (t.uid === user.sub) return json({ error: 'You cannot tip yourself.' }, 400, corsHeaders);
    if (!t.account) return json({ error: t.name + ' cannot take tips yet.' }, 409, corsHeaders);
    const amount = Math.round(Number(body.amount) * 100) / 100;
    if (!(amount >= MIN_TIP && amount <= MAX_TIP)) return json({ error: 'A tip can be from ' + money(MIN_TIP) + ' to ' + money(MAX_TIP) + '.' }, 400, corsHeaders);
    // a handful of unfinished tips an hour is plenty for one person
    const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM tips WHERE mode=? AND from_uid=? AND created_at > ?').bind(c.mode, user.sub, new Date(Date.now() - 3600000).toISOString()).first();
    if (recent && recent.n >= 10) return json({ error: 'Please wait a little before starting another tip.' }, 429, corsHeaders);
    const prof = await env.DB.prepare('SELECT name FROM profiles WHERE uid=?').bind(user.sub).first();
    const fromName = clean((prof && prof.name) || user.name || (user.email || '').split('@')[0] || 'A player', 40);
    const message = clean(body.message, 200);
    const id = 'tip_' + Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, '0')).join('');
    const cs = cfgStripe(env);
    // No connected account to charge at all -- the plain PaymentIntent below (no Stripe-Account
    // header) settles onto the platform's own balance instead, and the GM's share is worked out
    // and sent on later, the same way their session earnings already are (see recipientOwed in
    // pay.js). Card details are collected live in tip-ui.js's Stripe Elements form, confirmed
    // client-side, never seen here.
    const pi = await stripeFetch(env, '/payment_intents', {
      method: 'POST',
      body: new URLSearchParams({
        amount: String(Math.round(amount * 100)), currency: 'usd',
        'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never',
        'metadata[kind]': 'tip', 'metadata[tip_id]': id, 'metadata[from_uid]': user.sub, 'metadata[gm_slug]': t.slug,
      }).toString(),
    });
    if (!pi.ok || !pi.data.id || !pi.data.client_secret) return json({ error: 'Could not start the payment form. Please try again.', detail: pi.data }, 502, corsHeaders);
    await env.DB.prepare("INSERT INTO tips (id, mode, gm_slug, gm_uid, from_uid, from_name, amount, message, status, config_id, provider, stripe_kind, created_at) VALUES (?,?,?,?,?,?,?,?, 'pending', ?, 'stripe', ?, ?)")
      .bind(id, c.mode, t.slug, t.uid, user.sub, fromName, amount, message, pi.data.id, t.kind, new Date().toISOString()).run();
    return json({ tipId: id, clientSecret: pi.data.client_secret, connectedAccountId: undefined, publishableKey: cs.publishableKey, amount, name: t.name, email: (user.email || '').toLowerCase() }, 200, corsHeaders);
  }

  if (action === 'confirm') {
    const tip = await env.DB.prepare('SELECT * FROM tips WHERE id=? AND from_uid=?').bind(String(body.tipId || ''), user.sub).first();
    if (!tip) return json({ error: 'Tip not found.' }, 404, corsHeaders);
    if (tip.status === 'paid') return json({ ok: true, status: 'paid', amount: tip.amount }, 200, corsHeaders);
    const t = await target(env, tip.gm_slug);
    if (!t || !t.account || !tip.config_id) return json({ ok: false, status: 'pending' }, 200, corsHeaders);
    const r = await getStripeIntent(env, tip.stripe_kind === 'merchant' ? t.account : undefined, tip.config_id);
    if (!r.ok || r.data.status !== 'paid') return json({ ok: false, status: 'pending' }, 200, corsHeaders);
    // Only the first request to see the paid payment records it (and tells the Game Master).
    const claim = await env.DB.prepare("UPDATE tips SET status='paid', payment_id=?, stripe_fee_cents=?, stripe_available_on=?, paid_at=? WHERE id=? AND status='pending'")
      .bind(r.data.id || tip.config_id, Number.isInteger(r.data.stripeFeeCents) ? r.data.stripeFeeCents : null, Number.isInteger(r.data.availableOn) ? r.data.availableOn : null, new Date().toISOString(), tip.id).run();
    if (claim.meta && claim.meta.changes === 1) await tellGm(env, sendEmail, c.mode, tip);
    return json({ ok: true, status: 'paid', amount: tip.amount }, 200, corsHeaders);
  }

  return json({ error: 'Not found' }, 404, corsHeaders);
}
