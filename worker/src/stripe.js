// Getting a Game Master paid, the Stripe way: each GM has their own Stripe "connected account"
// under the Ash Tabletop platform. The GM verifies who they are and adds their bank details on
// Stripe's own pages (we never see them). Once Stripe approves, players' payments for that GM's
// games go straight to the GM's account (a "direct charge"), and the platform's 5% is taken
// automatically on each payment (the "application fee") -- same shape as the Whop side in
// connect.js/pay.js, just a second, parallel provider for brand-new campaigns only. Every
// existing campaign and already-booked player stays on Whop, untouched, forever.
//
// This file only handles: the GM's connect/onboarding side (mirrors connect.js), and the raw
// Stripe API calls a charge/refund/balance need (mirrors the Whop-specific pieces of pay.js).
// No npm `stripe` package -- plain fetch against Stripe's REST API, same hand-rolled convention
// the Whop integration already uses. Stripe's API is form-encoded, not JSON.

import { verifyUser, allRecipientsOwedCents, cfg } from './pay.js';
import { gmStatus } from './gm.js';

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
// Stripe wants application/x-www-form-urlencoded, including Stripe's own bracket syntax for
// nested fields (metadata[uid]=..., payment_method_types[0]=card) -- callers pass that shape
// directly as flat keys, this just URL-encodes it.
function form(obj) {
  const p = new URLSearchParams();
  Object.entries(obj || {}).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); });
  return p.toString();
}
const niceStripe = (data) => (data && data.error && (data.error.message || data.error.type)) || 'Stripe could not do that right now.';
// v2's bare error shape has no nested .error the way v1 does (message/code sit at the top level).
const niceStripeV2 = (data) => (data && (data.message || data.code)) || 'Stripe could not do that right now.';

export function cfgStripe(env) {
  const live = env.STRIPE_MODE === 'live';
  return {
    mode: live ? 'live' : 'test',
    key: live ? env.STRIPE_SECRET_KEY : env.STRIPE_TEST_SECRET_KEY,
    publishableKey: live ? env.STRIPE_PUBLISHABLE_KEY : env.STRIPE_TEST_PUBLISHABLE_KEY,
  };
}

// The generic authenticated call, for everything EXCEPT the Account/AccountLink resource itself
// (PaymentIntents, Customers, SetupIntents, PaymentMethods, Refunds, Balance all stay on v1 --
// confirmed directly against Stripe's test API that a v2-created connected account's acct_... id
// works unchanged in the Stripe-Account header on these). Passing acctId scopes the call to a
// GM's connected account via that header -- this is what makes a charge a "direct charge" (the
// connected account is the merchant of record, not the platform).
export async function stripeFetch(env, path, init = {}, acctId, idemKey) {
  const c = cfgStripe(env);
  const headers = { Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (acctId) headers['Stripe-Account'] = acctId;
  // So a retried or doubled-up request (a flaky network, a timer re-run) can never create a
  // second real charge for the same thing -- Stripe itself refuses to run the same key twice.
  if (idemKey) headers['Idempotency-Key'] = idemKey;
  const res = await fetch('https://api.stripe.com/v1' + path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// Stripe's newer "Accounts v2" API (JSON, not form-encoded; a Stripe-Version header is required).
// The platform account this integration runs under has Accounts v1 creation disabled -- creating
// or reading the connected-account resource itself (not charging it) has to go through v2.
const STRIPE_V2_VERSION = '2026-11-18.preview';
async function stripeV2Fetch(env, path, init = {}) {
  const c = cfgStripe(env);
  const headers = { Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json', 'Stripe-Version': STRIPE_V2_VERSION };
  const res = await fetch('https://api.stripe.com' + path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// Where is this GM in the setup? Same vocabulary as Whop's stateFrom() in connect.js
// (verify -> review -> ready), so the admin.html state-card UI needs no new states. Accounts v2
// has no single charges_enabled/payouts_enabled/details_submitted boolean the way v1 did -- the
// readiness signal is each capability's own status ('active' | 'restricted' | 'pending').
export function stateFromStripe(account) {
  const caps = (account && account.configuration && account.configuration.merchant && account.configuration.merchant.capabilities) || {};
  const cardStatus = caps.card_payments && caps.card_payments.status;
  const payoutStatus = caps.stripe_balance && caps.stripe_balance.payouts && caps.stripe_balance.payouts.status;
  if (cardStatus === 'active' && payoutStatus === 'active') return 'ready';
  if (cardStatus === 'pending' || payoutStatus === 'pending') return 'review';
  const entries = (account && account.requirements && account.requirements.entries) || [];
  const pastDue = entries.some((e) => e.minimum_deadline && e.minimum_deadline.status === 'past_due');
  return pastDue ? 'review' : 'verify';
}

export async function handleConnectStripe(request, env, corsHeaders, origin, action, verify = verifyUser) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON body' }, 400, corsHeaders); }
  if (!body || !body.idToken) return json({ error: 'Please sign in again.' }, 401, corsHeaders);
  let user;
  try { user = await verify(env, body.idToken); } catch { return json({ error: 'Please sign in again.' }, 401, corsHeaders); }
  const st = await gmStatus(env, user.sub);
  if (!st.isGm) return json({ error: 'This is for Game Masters.' }, 403, corsHeaders);

  // Unlike Whop, Ash is NOT special-cased here -- on the Stripe side, her own future campaigns
  // route through her own connected account like any other GM (the platform account belongs to
  // the collaborator setting this up, not to her).
  const row = await env.DB.prepare('SELECT account_id FROM gm_stripe_accounts WHERE uid=?').bind(user.sub).first();

  if (action === 'balance') {
    if (!row) return json({ error: 'Set up your payouts first.' }, 400, corsHeaders);
    const b = await readStripeBalance(env, row.account_id);
    if (b.error) return json({ error: b.error }, b.status, corsHeaders);
    return json({ mode: 'live', ...b }, 200, corsHeaders);
  }

  if (action === 'status') {
    if (!row) return json({ state: 'none' }, 200, corsHeaders);
    const r = await stripeV2Fetch(env, `/v2/core/accounts/${encodeURIComponent(row.account_id)}?include[0]=configuration.merchant&include[1]=requirements`);
    if (!r.ok) return json({ state: 'unknown' }, 200, corsHeaders);
    const state = stateFromStripe(r.data);
    if (state === 'ready') forgetStripePayoutAccount(user.sub); // so booking opens right away, not a minute later
    return json({ state }, 200, corsHeaders);
  }

  if (action === 'start') {
    let accountId = row && row.account_id;
    if (!accountId) {
      const email = String(user.email || '').toLowerCase();
      const prof = await env.DB.prepare('SELECT data FROM gm_profiles WHERE uid=?').bind(user.sub).first();
      let name = '';
      try { name = prof ? JSON.parse(prof.data).name : ''; } catch { name = ''; }
      name = name || user.name || email.split('@')[0] || 'Game Master';
      // "Full" dashboard, not Express: the platform this runs under requires Stripe (not the
      // platform) to collect each connected account's processing fees and absorb its losses, and
      // that combination isn't offered with an Express dashboard (Stripe's own rule). The GM pays
      // Stripe's standard processing fee out of their own payments either way -- just via
      // fees_collector:'stripe' instead of being billed by the platform -- and Ash Tabletop's cut
      // still comes from application_fee_amount on each charge, unchanged.
      const r = await stripeV2Fetch(env, '/v2/core/accounts', {
        method: 'POST',
        body: JSON.stringify({
          contact_email: email,
          display_name: (name + ' (Ash Tabletop GM)').slice(0, 80),
          dashboard: 'full',
          identity: { country: 'us' },
          configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
          defaults: { responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' } },
          metadata: { uid: user.sub, role: 'gm' },
        }),
      });
      if (!r.ok || !r.data.id) return json({ error: niceStripeV2(r.data) }, 502, corsHeaders);
      accountId = r.data.id;
      await env.DB.prepare('INSERT INTO gm_stripe_accounts (uid, account_id, email, created_at) VALUES (?,?,?,?)').bind(user.sub, accountId, email, new Date().toISOString()).run();
    }
    const site = 'https://ashtabletop.com/admin.html#tab=gmfinance';
    const l = await stripeV2Fetch(env, '/v2/core/account_links', {
      method: 'POST',
      body: JSON.stringify({ account: accountId, use_case: { type: 'account_onboarding', account_onboarding: { collection_options: { fields: 'eventually_due' }, return_url: site, refresh_url: site } } }),
    });
    if (!l.ok || !l.data.url) return json({ error: niceStripeV2(l.data) }, 502, corsHeaders);
    return json({ url: l.data.url }, 200, corsHeaders);
  }

  if (action === 'portal') {
    // A "full" dashboard connected account (see 'start' above) is managed by signing in at
    // Stripe's own regular dashboard, not a generated one-click Express link (login_links only
    // exists for Express-dashboard accounts) -- the account owner's own Stripe login, set up
    // during onboarding, gets them there.
    if (!row) return json({ error: 'Set up your payouts first.' }, 400, corsHeaders);
    return json({ url: 'https://dashboard.stripe.com/' }, 200, corsHeaders);
  }

  return json({ error: 'Not found' }, 404, corsHeaders);
}

// Global Payouts: a second way for a GM to get paid on Stripe, for GMs whose own country isn't
// eligible for a "full" connected account above (that type requires card_payments, which Stripe
// only allows in a short list of countries). A "recipient" account never processes a charge or
// requests card_payments -- it only receives money the platform sends it -- so Stripe allows it
// in a much longer list of countries. Players for these GMs are charged on the platform's own
// Stripe balance instead; actually paying the GM their share is a separate, later step not built
// yet -- this covers identity + bank-detail onboarding only.
//
// Its own restricted API key (STRIPE_GP_KEY): Stripe requires a key scoped specifically to Money
// Management for this API family and refuses the main full-access STRIPE_SECRET_KEY outright.
const STRIPE_GP_VERSION = '2026-10-28.endive';
// Outbound Payments specifically are documented against a newer preview version than the rest of
// the Money Management family above -- Stripe's own API reference for this one resource uses
// 2026-11-18.endive, not 2026-10-28.endive.
const STRIPE_OBP_VERSION = '2026-11-18.endive';
async function stripeGPFetch(env, path, init = {}, acctId, version) {
  const headers = { Authorization: `Bearer ${env.STRIPE_GP_KEY}`, 'Content-Type': 'application/json', 'Stripe-Version': version || STRIPE_GP_VERSION };
  if (acctId) headers['Stripe-Context'] = acctId;
  const res = await fetch('https://api.stripe.com' + path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function stateFromRecipient(account) {
  const bank = account && account.configuration && account.configuration.recipient && account.configuration.recipient.capabilities
    && account.configuration.recipient.capabilities.bank_accounts && account.configuration.recipient.capabilities.bank_accounts.local;
  const status = bank && bank.status;
  if (status === 'active') return 'ready';
  // A freshly-requested capability sits at 'pending' from the moment it's requested, long before
  // Stripe actually has anything to review -- that only means something until every outstanding
  // requirement (name, address, bank details, ...) has actually been submitted through the hosted
  // form. So "review" (nothing to do, just wait) only applies once requirements is empty; any
  // entries still listed mean she needs to go finish the hosted form, same as a brand-new account.
  const entries = (account && account.requirements && account.requirements.entries) || [];
  if (entries.length === 0 && status === 'pending') return 'review';
  return 'verify';
}

// A 'recipient'-path charge is a plain PaymentIntent with no Stripe-Account header, so it settles
// into the platform's own CLASSIC balance, not the Money Management financial account -- nothing
// moves it from one to the other on its own. Per Stripe's own docs (docs.stripe.com/global-payouts/
// fund-balance), that bridge is a plain v1 Payout whose payout_method is the financial account's
// own id, not a bank/card id -- "Call the Payouts API ... Pass your financial account ID in the
// payout_method parameter". This has to land before the OutboundPayment below, which can only ever
// draw from a financial_account (Stripe rejects a direct "from: balance" outright).
async function topUpFinancialAccount(env, faId, cents) {
  const r = await stripeFetch(env, '/payouts', { method: 'POST', body: form({ amount: cents, currency: 'usd', payout_method: faId }) });
  if (!r.ok) console.error('topUpFinancialAccount: payout into financial account failed', faId, cents, r.status, JSON.stringify(r.data));
  return r;
}

// Sends cents to a recipient's own bank via Stripe's Outbound Payments. Used both by the admin's
// own "send it to me" button (platform fees, already sitting in the Money Management financial
// account) and by a GM's own withdraw (session earnings, which start out in the platform's classic
// balance instead -- see topUpFinancialAccount above). `source` picks whether that top-up runs
// first; getting this wrong is exactly why a GM's own, real earnings showed "insufficient funds"
// even though the money was genuinely sitting in Stripe, just in the classic balance, not yet
// moved into the financial account OutboundPayment actually draws from. Either way, Stripe's own
// "available" check still applies: a charge sits "pending" for a few days before its cents are
// actually spendable, same hold every new card charge gets -- and per Stripe's docs, the very
// first payout from a brand-new Stripe account can itself take 7-14 days before it goes instant.
export async function forwardToRecipient(env, recipientAccountId, cents, description, source = 'financial_account') {
  const fas = await stripeGPFetch(env, '/v2/money_management/financial_accounts');
  const fa = fas.ok && fas.data.data && fas.data.data[0];
  if (!fa) { console.error('forwardToRecipient: no platform financial account', fas.status, JSON.stringify(fas.data)); return { ok: false, error: niceStripeV2(fas.data) }; }

  if (source === 'balance') {
    const topUp = await topUpFinancialAccount(env, fa.id, cents);
    if (!topUp.ok) {
      // Moving money into the financial account is itself a "balance transfer" on Stripe's side,
      // and that object doesn't always carry the plain balance_insufficient/insufficient_funds
      // code our other checks key off -- it can come back as a bare invalid_request_error with no
      // code at all, just this message. Reading the message too is what makes this friendly
      // "still clearing" reply actually fire, instead of Stripe's raw sentence reaching the GM.
      const errObj = topUp.data && topUp.data.error;
      const code = errObj && errObj.code;
      const msg = (errObj && errObj.message) || '';
      const looksInsufficient = code === 'balance_insufficient' || code === 'insufficient_funds' || /insufficient funds/i.test(msg);
      if (!looksInsufficient) return { ok: false, error: niceStripe(topUp.data) };
      // The classic balance can come up empty for a reason that has nothing to do with the money
      // not being ready: Stripe's own daily automatic transfer (set up in the dashboard, outside
      // this code) may have already swept it into the financial account on its own. Re-reading the
      // financial account's own balance catches that -- if it already holds enough, the top-up
      // above was simply redundant, not a sign the money is unavailable, so this carries on to the
      // real payout below instead of stopping here.
      const recheck = await stripeGPFetch(env, `/v2/money_management/financial_accounts/${encodeURIComponent(fa.id)}`);
      const already = recheck.ok && recheck.data && recheck.data.balance && recheck.data.balance.available && recheck.data.balance.available.usd;
      if (!already || already.value < cents) {
        return { ok: false, error: 'Some of that is still clearing with Stripe -- new card charges take a few days to settle before they can be withdrawn. Try again in a couple of days.' };
      }
    }
  }

  const pmRes = await stripeGPFetch(env, '/v2/money_management/payout_methods', {}, recipientAccountId);
  const method = pmRes.ok && pmRes.data.data && pmRes.data.data[0];
  if (!method) { console.error('forwardToRecipient: no payout method', recipientAccountId, pmRes.status, JSON.stringify(pmRes.data)); return { ok: false, error: 'No payout method on file yet.' }; }
  const currency = (method.bank_account && method.bank_account.supported_currencies && method.bank_account.supported_currencies[0]) || 'usd';
  const obp = await stripeGPFetch(env, '/v2/money_management/outbound_payments', {
    method: 'POST',
    body: JSON.stringify({
      amount: { value: cents, currency: 'usd' },
      from: { financial_account: fa.id, currency: 'usd' },
      to: { recipient: recipientAccountId, payout_method: method.id, currency },
      description,
    }),
  }, undefined, STRIPE_OBP_VERSION);
  if (!obp.ok) {
    console.error('forwardToRecipient: outbound payment failed', source, recipientAccountId, currency, obp.status, JSON.stringify(obp.data));
    const code = (obp.data && (obp.data.code || (obp.data.error && obp.data.error.code))) || '';
    if (/insufficient_funds|balance_insufficient/.test(code)) {
      return { ok: false, error: 'Some of that is still clearing with Stripe -- new card charges take a few days to settle before they can be withdrawn. Try again in a couple of days.' };
    }
    return { ok: false, error: niceStripeV2(obp.data) };
  }
  return { ok: true, status: obp.data.status };
}

// The Global Payouts mirror of gmStripePayoutAccount below: a GM whose own recipient account is
// fully verified and ready to actually receive money, or null if not (same minute-long cache
// shape, so a busy charge run doesn't re-check Stripe once per player).
const recipientReadyCache = new Map();
export function forgetStripeRecipientPayoutAccount(uid) { recipientReadyCache.delete(uid); }
export async function gmStripeRecipientPayoutAccount(env, uid) {
  const hit = recipientReadyCache.get(uid);
  if (hit && Date.now() - hit.at < 60000) return hit.id;
  const row = await env.DB.prepare('SELECT account_id FROM gm_stripe_recipients WHERE uid=?').bind(uid).first();
  let id = null;
  if (row) {
    try {
      const r = await stripeGPFetch(env, `/v2/core/accounts/${encodeURIComponent(row.account_id)}?include[0]=configuration.recipient&include[1]=requirements`);
      if (r.ok && stateFromRecipient(r.data) === 'ready') id = row.account_id;
    } catch { id = null; }
  }
  recipientReadyCache.set(uid, { id, at: Date.now() });
  return id;
}

export async function handleConnectStripeRecipient(request, env, corsHeaders, origin, action, verify = verifyUser) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON body' }, 400, corsHeaders); }
  if (!body || !body.idToken) return json({ error: 'Please sign in again.' }, 401, corsHeaders);
  let user;
  try { user = await verify(env, body.idToken); } catch { return json({ error: 'Please sign in again.' }, 401, corsHeaders); }
  const st = await gmStatus(env, user.sub);
  if (!st.isGm) return json({ error: 'This is for Game Masters.' }, 403, corsHeaders);

  const row = await env.DB.prepare('SELECT account_id FROM gm_stripe_recipients WHERE uid=?').bind(user.sub).first();

  if (action === 'status') {
    if (!row) return json({ state: 'none' }, 200, corsHeaders);
    const r = await stripeGPFetch(env, `/v2/core/accounts/${encodeURIComponent(row.account_id)}?include[0]=configuration.recipient&include[1]=requirements`);
    if (!r.ok) return json({ state: 'unknown' }, 200, corsHeaders);
    const state = stateFromRecipient(r.data);
    if (state === 'ready') forgetStripeRecipientPayoutAccount(user.sub); // so booking opens right away, not a minute later
    return json({ state }, 200, corsHeaders);
  }

  // The platform's own collected fees (every other GM's 5%), sitting in the platform's Money
  // Management financial account -- same account the Balances page in the Stripe dashboard shows,
  // which is also where every recipient-kind GM's own not-yet-withdrawn earnings sit (Ash's own
  // games included). What's still owed to any of them is set aside first, so this only ever shows
  // the part that's genuinely free platform revenue -- the same figure platform-forward below
  // actually sends, never a bigger "looks like it's waiting" number that isn't really forwardable.
  // Admin-only: this is the platform's shared pool, not any individual GM's own earnings.
  if (action === 'platform-balance') {
    if (!st.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    const fas = await stripeGPFetch(env, '/v2/money_management/financial_accounts');
    const fa = fas.ok && fas.data.data && fas.data.data[0];
    if (!fa) return json({ error: niceStripeV2(fas.data) }, 502, corsHeaders);
    const usd = (fa.balance && fa.balance.available && fa.balance.available.usd) || { value: 0 };
    const owed = await allRecipientsOwedCents(env);
    return json({ cents: Math.max(0, (usd.value || 0) - owed) }, 200, corsHeaders);
  }

  // Diagnostic only: the full raw financial account object, plus whatever resources exist for
  // crediting it from the platform's own classic balance, so the right one can be found by name
  // instead of guessed.
  if (action === 'fa-debug') {
    if (!st.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    const fas = await stripeGPFetch(env, '/v2/money_management/financial_accounts');
    const fa = fas.ok && fas.data.data && fas.data.data[0];
    const addrs = fa ? await stripeGPFetch(env, `/v2/money_management/financial_addresses?financial_account=${encodeURIComponent(fa.id)}`) : null;
    const credits = await stripeGPFetch(env, '/v2/money_management/received_credits');
    return json({ fa: fas.data, addrs: addrs && { status: addrs.status, data: addrs.data }, credits: { status: credits.status, data: credits.data } }, 200, corsHeaders);
  }

  // Diagnostic only: the platform's own CLASSIC Stripe balance (where a 'recipient'-path charge's
  // money actually lands, since it's a plain PaymentIntent with no Stripe-Account header) -- this
  // is a different pot of money from the Money Management financial account above, which nothing
  // currently funds from it. Checking whether a withdraw's "insufficient funds" error is really
  // about this gap, not about the GM's own account.
  if (action === 'classic-balance') {
    if (!st.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    const r = await stripeFetch(env, '/balance');
    if (!r.ok) return json({ error: niceStripe(r.data) }, 502, corsHeaders);
    return json({ raw: r.data }, 200, corsHeaders);
  }

  // Diagnostic only: every individual charge's own real available_on from Stripe directly, oldest
  // first, so an "earlier charges should be free by now" question can be checked against Stripe's
  // actual per-transaction dates instead of whatever was last backfilled into D1.
  if (action === 'balance-transactions') {
    if (!st.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    const r = await stripeFetch(env, '/balance_transactions?type=charge&limit=100');
    if (!r.ok) return json({ error: niceStripe(r.data) }, 502, corsHeaders);
    const list = (r.data.data || []).map((t) => ({
      amount: t.amount, created: t.created, available_on: t.available_on, status: t.status, description: t.description,
    })).sort((a, b) => a.created - b.created);
    return json({ list }, 200, corsHeaders);
  }

  // Forward the platform's whole collected balance to the admin's own recipient account (an
  // OutboundPayment, Stripe's Money Management API) -- it then reaches her own bank the same way
  // her own session earnings already do. Admin-only, and only once her own payout account is
  // actually set up (status 'ready'), since that's where the money is headed.
  if (action === 'platform-forward') {
    if (!st.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    if (!row) return json({ error: 'Finish setting up your own payout account first.' }, 400, corsHeaders);
    const fas = await stripeGPFetch(env, '/v2/money_management/financial_accounts');
    const fa = fas.ok && fas.data.data && fas.data.data[0];
    if (!fa) return json({ error: niceStripeV2(fas.data) }, 502, corsHeaders);
    const raw = (fa.balance && fa.balance.available && fa.balance.available.usd && fa.balance.available.usd.value) || 0;
    // The shared Stripe balance this reads from is the same pot every recipient-kind GM's own
    // session earnings sit in (Ash's own games included) before each one is individually withdrawn
    // -- Stripe itself keeps no separate pocket for "platform fees" alone. Setting aside whatever is
    // still owed to any of them first is what keeps this button from ever sweeping up someone's own
    // not-yet-withdrawn earnings along with the platform's real 5% cut.
    const owed = await allRecipientsOwedCents(env);
    const cents = Math.max(0, raw - owed);
    if (cents <= 0) return json({ error: 'Nothing to forward yet -- every cent in there right now is still owed to a GM’s own withdraw.' }, 400, corsHeaders);
    const result = await forwardToRecipient(env, row.account_id, cents, 'Ash Tabletop platform fees');
    if (!result.ok) return json({ error: result.error }, 502, corsHeaders);
    await env.DB.prepare('INSERT INTO withdrawals (mode, uid, kind, cents, created_at) VALUES (?,?,?,?,?)')
      .bind(cfg(env).mode, user.sub, 'platform', cents, new Date().toISOString()).run();
    return json({ status: result.status, cents }, 200, corsHeaders);
  }

  if (action === 'start') {
    let accountId = row && row.account_id;
    const firstTime = !accountId;
    if (firstTime) {
      const country = String(body.country || '').trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(country)) return json({ error: 'Pick your country first.' }, 400, corsHeaders);
      const email = String(user.email || '').toLowerCase();
      const prof = await env.DB.prepare('SELECT data FROM gm_profiles WHERE uid=?').bind(user.sub).first();
      let name = '';
      try { name = prof ? JSON.parse(prof.data).name : ''; } catch { name = ''; }
      name = name || user.name || email.split('@')[0] || 'Game Master';
      const r = await stripeGPFetch(env, '/v2/core/accounts', {
        method: 'POST',
        body: JSON.stringify({
          contact_email: email,
          display_name: (name + ' (Ash Tabletop GM)').slice(0, 80),
          identity: { country, entity_type: 'individual' },
          configuration: { recipient: { capabilities: { bank_accounts: { local: { requested: true } } } } },
          metadata: { uid: user.sub, role: 'gm-recipient' },
        }),
      });
      if (!r.ok || !r.data.id) return json({ error: niceStripeV2(r.data) }, 502, corsHeaders);
      accountId = r.data.id;
      await env.DB.prepare('INSERT INTO gm_stripe_recipients (uid, account_id, country, email, created_at) VALUES (?,?,?,?,?)').bind(user.sub, accountId, country, email, new Date().toISOString()).run();
    }
    const site = 'https://ashtabletop.com/admin.html#tab=gmfinance';
    // Stripe refuses an "ONBOARDING" link outright once onboarding has already started or
    // finished for this account (confirmed directly against a real account: "You cannot create
    // an ONBOARDING account link... onboarding has already started or completed"), which is
    // exactly the case the very first time a GM comes back to this card at all, ready or not --
    // only a genuinely brand-new account (just created above, this same request) still wants
    // "ONBOARDING"; every later visit, including "my bank details were wrong", needs "UPDATE".
    const l = await stripeGPFetch(env, '/v2/core/account_links', {
      method: 'POST',
      body: JSON.stringify(firstTime
        ? { account: accountId, use_case: { type: 'account_onboarding', account_onboarding: { collection_options: { fields: 'currently_due' }, return_url: site, refresh_url: site } } }
        : { account: accountId, use_case: { type: 'account_update', account_update: { collection_options: { fields: 'currently_due' }, return_url: site, refresh_url: site } } }),
    });
    if (!l.ok || !l.data.url) return json({ error: niceStripeV2(l.data) }, 502, corsHeaders);
    return json({ url: l.data.url }, 200, corsHeaders);
  }

  return json({ error: 'Not found' }, 404, corsHeaders);
}

// The Stripe connected account a game master's players pay into, but only once Stripe says it is
// fully ready (details submitted, charges + payouts enabled). Until then this is null: nobody can
// book or be charged for that table yet. Checked at most once a minute, same cache shape as
// gmPayoutAccount in connect.js.
const readyCache = new Map();
export function forgetStripePayoutAccount(uid) { readyCache.delete(uid); }
export async function gmStripePayoutAccount(env, uid) {
  const hit = readyCache.get(uid);
  if (hit && Date.now() - hit.at < 60000) return hit.id;
  const row = await env.DB.prepare('SELECT account_id FROM gm_stripe_accounts WHERE uid=?').bind(uid).first();
  let id = null;
  if (row) {
    try {
      const r = await stripeV2Fetch(env, `/v2/core/accounts/${encodeURIComponent(row.account_id)}?include[0]=configuration.merchant&include[1]=requirements`);
      if (r.ok && stateFromStripe(r.data) === 'ready') id = row.account_id;
    } catch { id = null; }
  }
  readyCache.set(uid, { id, at: Date.now() });
  return id;
}

// Read-only: what Stripe says is sitting in a connected account right now. Actually withdrawing
// still happens on Stripe's own Express dashboard (the 'portal' action above).
export async function readStripeBalance(env, accountId) {
  const r = await stripeFetch(env, '/balance', {}, accountId);
  if (!r.ok) return { error: niceStripe(r.data), status: r.status };
  const sum = (arr) => (arr || []).reduce((n, x) => n + (x.amount || 0), 0) / 100;
  const available = sum(r.data.available);
  const pending = sum(r.data.pending);
  return { currency: 'usd', balance: available, pending, reserve: 0, withdrawable: available, total: available + pending };
}

// Translates Stripe's PaymentIntent status vocabulary into the exact {status, failure_message,
// id} shape classify()/settle() in pay.js already understand (from the Whop side), so neither of
// those functions has to know Stripe exists.
function normalizeIntent(r) {
  // A synchronous decline comes back as an error envelope whose own payment_intent field carries
  // the same object a successful call would -- either way, normalize to one shape.
  const pi = (r.data && r.data.payment_intent) || r.data || {};
  const id = pi.id || null;
  // Stripe's own real processing fee for this specific charge (what it actually took, not an
  // estimate) -- only present when the caller asked for it via expand, see chargeStripe below.
  const bt = pi.latest_charge && pi.latest_charge.balance_transaction;
  const stripeFeeCents = bt && typeof bt.fee === 'number' ? bt.fee : null;
  // When this specific charge's money stops being "pending" and becomes real, spendable balance
  // at Stripe -- a unix-seconds timestamp, same field Stripe's own Balance Transactions use.
  const availableOn = bt && typeof bt.available_on === 'number' ? bt.available_on : null;
  if (r.ok && pi.status === 'succeeded') return { ok: true, status: r.status, data: { status: 'paid', id, stripeFeeCents, availableOn } };
  if (r.ok && (pi.status === 'processing' || pi.status === 'requires_action')) return { ok: true, status: r.status, data: { status: 'pending', id } };
  const err = r.data.error || {};
  return { ok: true, status: r.status, data: { status: 'failed', id, failure_message: err.message || (pi.last_payment_error && pi.last_payment_error.message) || 'Card declined' } };
}

// A direct charge: the connected account is the merchant of record, the platform takes feeUsd as
// an application fee. For a 'recipient' GM (no connected account, feeUsd undefined), the charge
// lands on the platform's own balance in full -- expanding the balance transaction here captures
// Stripe's real fee on this exact charge, so the GM's share can be worked out from the real number
// instead of an estimate (see recipientOwed in pay.js).
export async function chargeStripe(env, account, customerId, pmId, amountUsd, feeUsd, metadata) {
  const body = {
    amount: Math.round(amountUsd * 100), currency: 'usd', customer: customerId, payment_method: pmId, off_session: 'true', confirm: 'true',
    'expand[0]': 'latest_charge.balance_transaction',
  };
  if (feeUsd) body['application_fee_amount'] = Math.round(feeUsd * 100);
  Object.entries(metadata || {}).forEach(([k, v]) => { body[`metadata[${k}]`] = v; });
  // charge_key is already unique per (mode, game, uid, session_ts) -- reusing it as Stripe's own
  // Idempotency-Key means a retried or doubled-up request for the same session can never create
  // a second real PaymentIntent, even if our own in-D1 claim were ever raced.
  const r = await stripeFetch(env, '/payment_intents', { method: 'POST', body: form(body) }, account, metadata && metadata.charge_key);
  return normalizeIntent(r);
}

// Re-checks a PaymentIntent that was left "pending" (e.g. the Worker stopped mid-way) --
// the Stripe-side mirror of reconcile()'s `whop(env, '/payments/${id}')` GET in pay.js.
export async function getStripeIntent(env, account, paymentIntentId) {
  const r = await stripeFetch(env, `/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[0]=latest_charge.balance_transaction`, {}, account);
  return normalizeIntent(r);
}

export async function refundStripe(env, account, paymentIntentId, amountCents) {
  const body = { payment_intent: paymentIntentId };
  if (amountCents) body.amount = amountCents;
  const r = await stripeFetch(env, '/refunds', { method: 'POST', body: form(body) }, account);
  return r;
}
