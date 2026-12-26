// Card-on-file payments for game groups.
//
// How it works, in plain words:
//   1. A player saves a card once (Whop's secure form, no charge, no trial).
//   2. This Worker remembers who is in which game (Cloudflare D1 database).
//   3. Every 5 minutes a timer looks for sessions that have just started and
//      charges each player who is in that game and did not skip it. One charge
//      per player per session, ever (the database enforces that).
//   4. Skips are just rows in the database, so any future session can be skipped.
//
// PAY_MODE (sandbox|live) picks pretend money or real money.
// CHARGING_MODE (off|dry|on) is the kill switch for the timer.

import { createRemoteJWKSet, jwtVerify } from 'jose';
import { actorFor, loadOwners, inScope, slotToUtc, slugOfKey } from './owner.js';
import { gmPayoutAccount } from './connect.js';
import { gmStatus } from './gm.js';
import { gmStripeRecipientPayoutAccount, forwardToRecipient, chargeStripe, refundStripe, stripeFetch, cfgStripe, getStripeIntent, platformLiquidCents } from './stripe.js';

const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SKIP_CUTOFF_MS = 1 * HOUR_MS; // players can skip or undo a skip up to one hour before a session
const MAX_ATTEMPTS = 3;
const RETRY_GAP_MS = 6 * HOUR_MS;
const CATCH_UP_MS = 3 * DAY_MS; // the timer looks back this far for uncharged sessions
const CHARGE_DELAY_MS = HOUR_MS; // a session is charged this long after it starts
// A game's day/hour/minute/offset is read fresh from Firebase/D1 every run, not stored per
// session. So editing a game's time (fixing a typo, changing it for daylight saving, moving
// it to a different day, etc.) a few days after a session already happened recomputes that
// same real session at a new timestamp -- which looks to the charge loop like a brand-new,
// never-charged session. Kept comfortably under a week (the shortest real gap between two
// sessions of the same game, since even a twice-a-week slot is its own separate game key, and
// weekly/biweekly cadences are always at least 7/14 days apart) and comfortably over
// CATCH_UP_MS + CHARGE_DELAY_MS (the whole span a schedule edit could possibly reshuffle), so
// this is a safe signal that a nearby charge is the SAME session recomputed, not a second one.
const SAME_SESSION_MS = 4 * DAY_MS;
const SESSIONS_SHOWN = 8;
// The admin routes another Game Master may use (always limited to their own games and money).
const GM_ADMIN_ACTIONS = new Set(['admin/session-remove', 'admin/games', 'admin/stats', 'admin/charges', 'admin/roster', 'admin/skip', 'admin/refund', 'admin/retry', 'admin/remove', 'admin/player-price', 'admin/player-seats', 'admin/game-price', 'admin/game-price-cancel', 'admin/start', 'admin/stop']);

// Every game slot on the site is a bookable game. The schedule, seat limit and
// paused/running state come from the same list the admin page edits (Ash's
// schedule, kept by ash-schedule.js), so a time changed in the admin page
// changes the charge time too, and a new slot becomes bookable with no code change.
//
// The PRICE and the MINIMUM players are deliberately NOT read from that list.
// They are fixed here, so nothing in it can change what anyone pays.
import { readAshSchedule } from './ash-schedule.js';
const SESSION_PRICE = 10;
// Shown everywhere as "how many seats a table needs" (seat counts, the admin
// roster's "X of Y needed" text) — informational only, not itself a gate on
// charging. Ash clicking "Start game" for a specific game IS her judgment
// call that it has enough players, however many that actually is; see
// MIN_PLAYERS_TO_CHARGE below. A minimum the Game Master typed in for the campaign
// (min_players) is a real one: a session with fewer players than that charges nobody.
const MIN_PLAYERS = 3;
// The only real requirement for runCharges() to actually charge a session:
// somebody is really in it. Once a game is started, this is intentionally
// NOT tied to MIN_PLAYERS, so a manually-started game with 1 real player
// (e.g. a one-off test) charges normally instead of silently doing nothing.
// A campaign with its own minimum uses that instead (chargeMin on each game).
const MIN_PLAYERS_TO_CHARGE = 1;
const CAMPAIGN_TITLES = {
  'flying-city': 'The Prophecy of the Flying City',
  'curse-of-strahd': 'Curse of Strahd',
  'ravenloft-undead-survival': 'Ravenloft: Undead Survival',
  'crooked-moon': 'The Crooked Moon',
  'witchlight': 'The Wild Beyond the Witchlight',
};

// "legacyFilled" = seats taken by players who are NOT booked through this system
// (the ones still on PayPal). It is the "filled" number in the admin page.
let gamesCache = { at: 0, games: null };

export async function loadGames(env, fresh = false) {
  if (!fresh && gamesCache.games && Date.now() - gamesCache.at < 60 * 1000) return gamesCache.games;
  const data = await readAshSchedule(env);

  // Every campaign's title (for slugs the site doesn't hard-code), its own price,
  // its own minimum players and whether it opens later all live in campaign_content,
  // Firebase-scheduled (Ash) or not. A missing row, or a null field on one, just
  // means "use the site default" (the hardcoded price/minimum this always had).
  const slugs = Object.keys(data || {});
  const metaBySlug = {};
  if (slugs.length && env.DB) {
    for (const slug of slugs) {
      try {
        const row = await env.DB.prepare('SELECT title, price, min_players, open_mode, open_at, provider FROM campaign_content WHERE slug=?').bind(slug).first();
        if (row) metaBySlug[slug] = row;
      } catch { /* falls back to the raw slug and site defaults below */ }
    }
  }

  const games = {};
  for (const [slug, campaign] of Object.entries(data || {})) {
    const meta = metaBySlug[slug] || {};
    const price = meta.price > 0 ? meta.price : SESSION_PRICE;
    const min = meta.min_players > 0 ? meta.min_players : MIN_PLAYERS;
    const openMode = meta.open_mode === 'date' ? 'date' : 'now';
    const openAt = openMode === 'date' ? meta.open_at : null;
    for (const [slotId, s] of Object.entries((campaign && campaign.slots) || {})) {
      if (!s || !Number.isInteger(s.day) || !Number.isInteger(s.hour) || s.day < 0 || s.day > 6 || s.hour < 0 || s.hour > 23) continue;
      const key = slotId === 'default' ? slug : `${slug}::${slotId}`;
      const minute = Number.isInteger(s.minute) ? s.minute : 0;
      const offset = typeof s.offset === 'number' ? s.offset : 1;
      const freq = s.freq === 'biweekly' ? 'biweekly' : s.freq === 'once' ? 'once' : 'weekly';
      games[key] = {
        key,
        title: (CAMPAIGN_TITLES[slug] || meta.title || slug) + (s.group ? `, ${s.group}` : ''),
        day: s.day,
        hour: s.hour,
        minute,
        offset,
        freq,
        anchorTs: freq !== 'weekly' ? anchorTimestamp(s.anchor, s.hour, minute, offset) : null,
        price,
        max: Number.isInteger(s.max) && s.max > 0 ? s.max : 5,
        min,
        chargeMin: meta.min_players > 0 ? meta.min_players : MIN_PLAYERS_TO_CHARGE,
        openMode, openAt,
        legacyFilled: Number.isInteger(s.filled) && s.filled > 0 ? s.filled : 0,
        enabled: s.enabled !== false,
        provider: meta.provider || 'whop',
      };
    }
  }
  // Campaigns made by other Game Masters keep their sessions in the database, not in Firebase.
  // Each game carries its owner, so nothing here is ever mixed up with Ash's.
  if (env.DB) {
    const now = new Date();
    // Ash's own games must never be held up by this: if the lookup fails (for example the database has not been
    // updated yet), her schedule loads exactly as before and only the other Game Masters' games are missing.
    let owned = [];
    try {
      owned = (await env.DB.prepare(
        `SELECT c.slug, c.title, c.owner_uid, c.slots_json, c.price, c.min_players, c.open_mode, c.open_at, c.provider, gp.player_fee
         FROM campaign_content c LEFT JOIN gm_profiles gp ON gp.uid = c.owner_uid WHERE c.owner_uid IS NOT NULL`
      ).all()).results;
    } catch (err) { console.error('could not read the other Game Masters games', err && err.message); }
    for (const c of owned) {
      let slots = {};
      try { slots = JSON.parse(c.slots_json || '{}') || {}; } catch { slots = {}; }
      const price = c.price > 0 ? c.price : SESSION_PRICE;
      const min = c.min_players > 0 ? c.min_players : MIN_PLAYERS;
      const openMode = c.open_mode === 'date' ? 'date' : 'now';
      const openAt = openMode === 'date' ? c.open_at : null;
      for (const [slotId, s] of Object.entries(slots)) {
        if (!s || !Number.isInteger(s.day) || !Number.isInteger(s.hour)) continue;
        const u = slotToUtc(s, now);
        const key = slotId === 'default' ? c.slug : `${c.slug}::${slotId}`;
        if (games[key]) continue; // never take over one of Ash's own games
        const freq = s.freq === 'biweekly' ? 'biweekly' : s.freq === 'once' ? 'once' : 'weekly';
        games[key] = {
          key,
          title: c.title + (s.group ? `, ${s.group}` : ''),
          day: u.day, hour: u.hour, minute: u.minute, offset: 0,
          freq, anchorTs: freq !== 'weekly' ? anchorTimestamp(u.anchor, u.hour, u.minute, 0) : null,
          price,
          max: Number.isInteger(s.max) && s.max > 0 ? s.max : 5,
          min,
          chargeMin: c.min_players > 0 ? c.min_players : MIN_PLAYERS_TO_CHARGE,
          openMode, openAt,
          legacyFilled: 0,
          enabled: s.enabled !== false,
          owner: c.owner_uid,
          provider: c.provider || 'whop',
          playerFee: !!c.player_fee,
        };
      }
    }
  }
  for (const g of Object.values(games)) g.campaignPrice = g.price;
  if (env.DB) {
    try {
      const rows = (await env.DB.prepare('SELECT game, from_ts, price FROM game_prices WHERE mode=? ORDER BY from_ts').bind(cfg(env).mode).all()).results;
      for (const r of rows) {
        const g = games[r.game];
        if (g) (g.priceSteps = g.priceSteps || []).push({ from: r.from_ts, price: r.price });
      }
      const nowIso = new Date().toISOString();
      for (const g of Object.values(games)) g.price = priceAt(g, nowIso);
    } catch (err) { console.error('group prices not read', err && err.message); }
  }
  gamesCache = { at: Date.now(), games };
  return games;
}

// What one session costs: the last price change that had started by then. Never "whatever the price is
// right now", so a change can never reach back to a session it was not meant for.
export function priceAt(game, ts) {
  const base = game.campaignPrice != null ? game.campaignPrice : game.price;
  let price = base;
  for (const s of game.priceSteps || []) { if (s.from <= ts) price = s.price > 0 ? s.price : base; }
  return price;
}
export const gameAt = (game, ts) => ({ ...game, price: priceAt(game, ts) });
// The price to show someone looking at a game: what its next session costs.
function shownGame(game, now) {
  const next = nextStart(game, now);
  return next ? gameAt(game, iso(next)) : game;
}

// ---------------------------------------------------------------- utilities

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

export function cfg(env) {
  const live = env.PAY_MODE === 'live';
  return {
    mode: live ? 'live' : 'sandbox',
    api: live ? 'https://api.whop.com/api/v1' : 'https://sandbox-api.whop.com/api/v1',
    key: live ? env.WHOP_API_KEY : env.WHOP_SANDBOX_API_KEY,
    company: live ? env.WHOP_COMPANY_ID : env.WHOP_SANDBOX_COMPANY_ID,
  };
}

export async function whop(env, path, init = {}, idemKey) {
  const c = cfg(env);
  const headers = { Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' };
  // So a retried or doubled-up request (a flaky network, a timer re-run) can never create a
  // second real charge for the same thing -- Whop itself refuses to run the same key twice.
  if (idemKey) headers['Idempotency-Key'] = idemKey;
  const res = await fetch(c.api + path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// Whop's own error responses sometimes nest the real message inside an object
// (e.g. { error: { message: '...' } }) instead of a plain string. Passing that
// object straight into `new Error(...)` turns it into the literal text
// "[object Object]" for whoever reads it, so this always digs out real text.
function whopErrorText(data) {
  const e = data && data.error;
  if (typeof e === 'string' && e) return e;
  if (e && typeof e === 'object') return e.message || e.error || JSON.stringify(e);
  if (data && typeof data.message === 'string' && data.message) return data.message;
  return null;
}

export async function verifyUser(env, idToken) {
  const jwks = createRemoteJWKSet(new URL(FIREBASE_JWKS_URL));
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
    audience: env.FIREBASE_PROJECT_ID,
  });
  return payload;
}

function isAllowed(env, user) {
  if (user.sub === env.ADMIN_UID) return true;
  if (env.PAY_OPEN === 'yes') return true;
  const allowed = (env.TEST_PLAYER_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  return allowed.includes((user.email || '').toLowerCase());
}

// The date (in ms since epoch) of a slot's one fixed session, from its "YYYY-MM-DD"
// anchor plus the hour/minute/offset already resolved for that slot. Only biweekly and
// one-shot slots have an anchor; everyone else gets null and nextStart below just runs weekly.
function anchorTimestamp(anchorYmd, hour, minute, offset) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(anchorYmd || '');
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour - offset, minute);
}

// First session start strictly after `after`. Weekly by default; a biweekly game only
// counts the occurrence every 14 days from its anchor date, so there's never a "which
// week" guess — the cadence is always counted from one real, GM-picked date. A one-shot
// game has exactly one session, its anchor date, and nothing before or after it.
//
// A campaign that opens on a future date has no session before that date, no matter what
// the weekly schedule would otherwise say — a player can reserve a seat the moment it's
// published, but the first real (and first chargeable) session still can't land earlier
// than the date the Game Master actually chose to open.
function nextStart(game, after) {
  if (game.openMode === 'date' && game.openAt) {
    const openTs = Date.parse(`${game.openAt}T00:00:00Z`);
    if (Number.isFinite(openTs) && openTs > after.getTime()) after = new Date(openTs);
  }
  if (game.freq === 'once') {
    return Number.isFinite(game.anchorTs) && game.anchorTs > after.getTime() ? new Date(game.anchorTs) : null;
  }
  const utcHour = game.hour - game.offset;
  const targetDay = (game.day + (utcHour < 0 ? -1 : 0) + 7) % 7;
  const biweekly = game.freq === 'biweekly' && Number.isFinite(game.anchorTs);
  const horizon = biweekly ? 16 : 9; // two full weeks of candidates is enough to find the one that lands on the anchor's parity
  for (let i = -1; i < horizon; i++) {
    const d = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate() + i, utcHour, game.minute));
    if (d.getUTCDay() !== targetDay || d.getTime() <= after.getTime()) continue;
    if (!biweekly) return d;
    const sinceAnchorDays = Math.round((d.getTime() - game.anchorTs) / DAY_MS);
    if (((sinceAnchorDays % 14) + 14) % 14 === 0) return d;
  }
  return null;
}

export function upcoming(game, from, count) {
  const d = nextStart(game, from);
  if (game.freq === 'once') return d ? [d] : [];
  const out = [];
  let cur = d;
  const stepMs = (game.freq === 'biweekly' ? 14 : 7) * DAY_MS;
  for (let i = 0; i < count && cur; i++) {
    out.push(cur);
    cur = new Date(cur.getTime() + stepMs);
  }
  return out;
}

// Sessions with start in (from, to].
export function sessionsBetween(game, from, to) {
  const start = nextStart(game, from);
  if (game.freq === 'once') return start && start.getTime() <= to.getTime() ? [start] : [];
  const out = [];
  let d = start;
  const stepMs = (game.freq === 'biweekly' ? 14 : 7) * DAY_MS;
  while (d && d.getTime() <= to.getTime()) {
    out.push(d);
    d = new Date(d.getTime() + stepMs);
  }
  return out;
}

// ---- extra sessions
// A game normally meets on its weekly schedule. Ash or a Game Master can also add sessions at other times (one at a time,
// or a run of weekly ones). They live in their own table and are mixed in wherever the weekly times are used, so skips,
// charges, reminders and the player schedule all treat them exactly like any other session.
const EXTRA_AHEAD_MS = 800 * DAY_MS;
async function extraBetween(env, mode, gameKey, from, to) {
  const rows = (await env.DB.prepare('SELECT session_ts FROM extra_sessions WHERE mode=? AND game=? AND session_ts > ? AND session_ts <= ?')
    .bind(mode, gameKey, from.toISOString(), to.toISOString()).all()).results;
  return rows.map((r) => new Date(r.session_ts));
}
function mergeTimes(a, b) {
  const seen = new Set();
  return [...a, ...b].filter((d) => { const k = d.getTime(); if (seen.has(k)) return false; seen.add(k); return true; }).sort((x, y) => x - y);
}
// Sessions with start in (from, to], weekly and extra together.
export async function sessionsFor(env, mode, gameKey, game, from, to) {
  return mergeTimes(sessionsBetween(game, from, to), await extraBetween(env, mode, gameKey, from, to));
}
// The next count sessions after from, weekly and extra together.
export async function upcomingFor(env, mode, gameKey, game, from, count) {
  const weekly = upcoming(game, from, count);
  return mergeTimes(weekly, await extraBetween(env, mode, gameKey, from, new Date(from.getTime() + EXTRA_AHEAD_MS))).slice(0, count);
}

export const iso = (d) => d.toISOString();
const chargeKey = (mode, game, uid, ts) => `${mode}|${game}|${uid}|${ts}`;

// Seats taken online. Most players hold one seat; a player who joined as two holds two.
async function activeCount(env, mode, gameKey) {
  const r = await env.DB.prepare("SELECT COALESCE(SUM(seats), 0) AS n FROM players WHERE mode=? AND game=? AND status='active'").bind(mode, gameKey).first();
  return r ? r.n : 0;
}
// A player books 1 to MAX_SEATS seats (the table's own size is the real limit, checked wherever seats are added).
const MAX_SEATS = 20;
const cleanSeats = (v) => { const n = Math.floor(Number(v)); return n >= 1 && n <= MAX_SEATS ? n : 1; };
const seatsOf = (p) => cleanSeats(p && p.seats);

function seatInfo(game, online) {
  const filled = game.legacyFilled + online;
  return { filled, max: game.max, min: game.min, open: Math.max(0, game.max - filled) };
}

// Billing for a game only begins when Ash clicks "Start game" in the admin page.
export async function gameState(env, mode, gameKey) {
  const row = await env.DB.prepare('SELECT running, started_at, stopped_at FROM games WHERE mode=? AND game=?').bind(mode, gameKey).first();
  return { running: !!(row && row.running), startedAt: row ? row.started_at : null, stoppedAt: row ? row.stopped_at : null };
}

// Players playing one session: everyone still on PayPal, plus online players who
// had joined before it and have not skipped it. With countLeavers, someone who left after
// it began still counts, so one person leaving cannot make a full session look too small to charge.
export async function playingCount(env, mode, gameKey, game, ts, countLeavers = false) {
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(p.seats), 0) AS n FROM players p WHERE p.mode=?1 AND p.game=?2 AND ${countLeavers ? "(p.status='active' OR (p.status='left' AND p.left_at > ?3))" : "p.status='active'"} AND p.joined_at < ?3
     AND NOT EXISTS (SELECT 1 FROM skips s WHERE s.mode=p.mode AND s.game=p.game AND s.uid=p.uid AND s.session_ts=?3)`)
    .bind(mode, gameKey, ts).first();
  return game.legacyFilled + (r ? r.n : 0);
}

function cleanName(name, email) {
  const n = String(name || '').replace(/[<>]/g, '').trim().slice(0, 30);
  return n || (email || 'Player').split('@')[0].slice(0, 30);
}

// ------------------------------------------------------------------ routing

export async function handlePay(request, env, corsHeaders, origin, action, sendEmail, verify = verifyUser) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON body' }, 400, corsHeaders); }
  if (!body || !body.idToken) return json({ error: 'Please sign in again.' }, 401, corsHeaders);

  let user;
  try { user = await verify(env, body.idToken); } catch { return json({ error: 'Please sign in again.' }, 401, corsHeaders); }

  const isAdminRoute = action.startsWith('admin/');
  let actor = null;
  if (isAdminRoute) {
    // Ash can use every admin route. Another Game Master can use only the ones about their own games,
    // and each of those checks below that the game or the row really is theirs.
    actor = await actorFor(env, user);
    if (!actor.isAdmin && !(actor.isGm && GM_ADMIN_ACTIONS.has(action))) return json({ error: 'Not authorized' }, 403, corsHeaders);
  } else if (!isAllowed(env, user)) {
    return json({ error: 'Joining online is not open to everyone yet. Please message Ash.' }, 403, corsHeaders);
  }

  if (action === 'admin/games') return await adminGames(env, cfg(env).mode, corsHeaders, actor);
  if (action === 'admin/charges') return await adminAllCharges(env, corsHeaders, actor);
  if (action === 'admin/stats') return await adminStats(env, corsHeaders, actor);
  if (action === 'admin/notifications') {
    const mode = cfg(env).mode;
    // One shared list for Ash: the DM notifications plus any addressed to Ash's own player account.
    // Never anyone else's: other players' notifications stay theirs.
    // The + before uid makes the database read newest first and stop at 40, not every old notification.
    const items = (await env.DB.prepare('SELECT id, created_at, kind, game, title, body, read FROM notifications WHERE mode=? AND (+uid IS NULL OR +uid=?) ORDER BY id DESC LIMIT 40').bind(mode, env.ADMIN_UID).all()).results;
    const unread = await env.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE mode=? AND (uid IS NULL OR uid=?) AND read=0').bind(mode, env.ADMIN_UID).first();
    return json({ items, unread: unread ? unread.n : 0, emailOn: !!env.ADMIN_NOTIFY_EMAIL }, 200, corsHeaders);
  }
  // Ash only: two sample review emails (as Ash, and as another Game Master) to Ash's own inbox, so she can see them in Gmail.
  if (action === 'admin/review-email-test') {
    if (!actor.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    if (!env.ADMIN_NOTIFY_EMAIL) return json({ error: 'No email address is set up for you yet.' }, 400, corsHeaders);
    const { reviewInviteMail, reviewUrl } = await import('./reviews.js');
    const url = reviewUrl();
    for (const spec of [{ name: 'Alex', sessions: 3, url }, { name: 'Alex', sessions: 1, url, dm: { name: 'Silverbeam', picture: 'https://ashtabletop.com/medie/d20-icon.png' } }]) {
      const mail = reviewInviteMail(env, spec);
      await sendEmail(env, env.ADMIN_NOTIFY_EMAIL, '[TEST] ' + mail.subject, mail.html, mail.extra);
    }
    return json({ ok: true, sent: 2 }, 200, corsHeaders);
  }
  // Ash only: the real "Game reminder" email, sent to whatever address she gives so she can see
  // exactly what a player receives. When that address belongs to a real active player, it uses
  // THEIR own game, session and saved time zone, not a generic stand-in.
  if (action === 'admin/reminder-email-test') {
    if (!actor.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    const to = String(body.to || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json({ error: 'Please give a real email address.' }, 400, corsHeaders);
    const mode = cfg(env).mode;
    let games;
    try { games = await loadGames(env, true); } catch { return json({ error: 'Could not read the schedule.' }, 400, corsHeaders); }
    const now = new Date();

    const realPlayer = await env.DB.prepare(
      `SELECT p.uid, p.game, p.name AS pname, pr.name, pr.tz FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid
       WHERE p.mode=? AND lower(p.email)=? AND p.status='active' LIMIT 1`).bind(mode, to.toLowerCase()).first();

    let key, game, next, name, tz;
    if (realPlayer && games[realPlayer.game]) {
      key = realPlayer.game; game = games[realPlayer.game];
      next = (await upcomingFor(env, mode, key, game, now, 1))[0];
      name = realPlayer.name || realPlayer.pname;
      tz = realPlayer.tz || '';
    }
    if (!next) {
      // Not a real player (or their game has nothing upcoming): fall back to the soonest
      // session on the whole schedule, shown with Ash's own time zone as a stand-in.
      let soonest = null;
      for (const [k, g] of Object.entries(games)) {
        if (!g.enabled) continue;
        const n = (await upcomingFor(env, mode, k, g, now, 1))[0];
        if (n && (!soonest || n.getTime() < soonest.ts.getTime())) soonest = { key: k, game: g, ts: n };
      }
      if (!soonest) return json({ error: 'There is no upcoming session to show.' }, 400, corsHeaders);
      ({ key, game, ts: next } = soonest);
      name = 'there';
      const adminProfile = await env.DB.prepare('SELECT tz FROM profiles WHERE uid=?').bind(env.ADMIN_UID).first();
      tz = (adminProfile && adminProfile.tz) || '';
    }

    const ts = iso(next);
    const players = (await env.DB.prepare(
      `SELECT p.uid, p.name AS pname, pr.name FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid
       WHERE p.mode=? AND p.game=? AND p.status='active'`).bind(mode, key).all()).results;
    const skips = new Set((await env.DB.prepare('SELECT uid FROM skips WHERE mode=? AND game=? AND session_ts=?').bind(mode, key, ts).all()).results.map((r) => r.uid));
    const openSeats = Math.max(0, (game.max || 0) - (game.legacyFilled || 0) - players.length);
    const others = players.filter((p) => !(realPlayer && p.uid === realPlayer.uid) && !skips.has(p.uid))
      .map((p) => String(p.name || p.pname || '').trim()).filter(Boolean);
    const { playerEmail } = await import('./reminders.js');
    const html = playerEmail({ name, game, ts, tz, msLeft: next.getTime() - now.getTime(), openSeats, others });
    await sendEmail(env, to, `[TEST] Reminder: ${game.title} is in 24 hours`, html);
    return json({ ok: true, game: game.title, ts, usedRealPlayer: !!realPlayer }, 200, corsHeaders);
  }
  if (action === 'admin/notifications/test') {
    await notify(env, sendEmail, 'live', 'reminder', null, 'Test notification', 'If you can read this in your inbox and in your admin page, notifications are working. Nothing is wrong.');
    return json({ ok: true }, 200, corsHeaders);
  }
  if (action === 'admin/notifications/read') {
    await env.DB.prepare('UPDATE notifications SET read=1 WHERE mode=? AND (uid IS NULL OR uid=?) AND read=0').bind(cfg(env).mode, env.ADMIN_UID).run();
    return json({ ok: true }, 200, corsHeaders);
  }
  if (action === 'admin/notifications/read-one') {
    const id = parseInt(body.id, 10);
    if (!id) return json({ error: 'Missing notification id.' }, 400, corsHeaders);
    await env.DB.prepare('UPDATE notifications SET read=1 WHERE mode=? AND (uid IS NULL OR uid=?) AND id=?').bind(cfg(env).mode, env.ADMIN_UID, id).run();
    return json({ ok: true }, 200, corsHeaders);
  }

  // Every game this player is in, with their next few sessions (the My schedule tab on the profile page).
  if (action === 'my-games') {
    try { return await myGames(env, user, corsHeaders); } catch (err) { return json({ error: err.message || 'Something went wrong.' }, 502, corsHeaders); }
  }

  const gameKey = body.game;
  let game;
  try { game = (await loadGames(env))[gameKey]; } catch (err) { return json({ error: err.message }, 502, corsHeaders); }
  // Admin-only: a past one-shot (or any slot) someone already deleted from the live schedule still
  // needs to be manageable (roster, refund, remove) for as long as real players sit in it. A player
  // themselves can never reach a game this way -- only admin/* actions fall back to history.
  if (!game && isAdminRoute) game = await orphanGame(env, gameKey);
  if (!game) return json({ error: 'Unknown game' }, 400, corsHeaders);
  // A Game Master can only manage their own games. Anyone else's looks like it does not exist.
  if (isAdminRoute && !actor.isAdmin && game.owner !== user.sub) return json({ error: 'Unknown game' }, 400, corsHeaders);

  const ctx = { env, user, body, gameKey, game, origin, mode: cfg(env).mode, corsHeaders, sendEmail, request };
  try {
    switch (action) {
      case 'setup': return await doSetup(ctx);
      case 'complete': return await doComplete(ctx);
      case 'status': return await doStatus(ctx);
      case 'skip': return await doSkip(ctx, true);
      case 'unskip': return await doSkip(ctx, false);
      case 'leave': return await doLeave(ctx);
      case 'admin/roster': return await adminRoster(ctx);
      case 'admin/skip': return await adminSkip(ctx);
      case 'admin/refund': return await adminRefund(ctx);
      case 'admin/retry': return await adminRetry(ctx);
      case 'admin/remove': return await adminRemove(ctx);
      case 'admin/player-price': return await adminPlayerPrice(ctx);
      case 'admin/player-seats': return await adminPlayerSeats(ctx);
      case 'admin/game-price': return await adminGamePrice(ctx);
      case 'admin/game-price-cancel': return await adminGamePriceCancel(ctx);
      case 'admin/session-add': return await adminSessionAdd(ctx);
      case 'admin/session-remove': return await adminSessionRemove(ctx);
      case 'admin/start': return await adminGameRunning(ctx, true);
      case 'admin/stop': return await adminGameRunning(ctx, false);
      default: return json({ error: 'Unknown action' }, 404, corsHeaders);
    }
  } catch (err) {
    return json({ error: err.message || 'Something went wrong.' }, 502, corsHeaders);
  }
}

// Where a game's money goes: Ash's own Whop account for her games, and for another Game Master the account they set up
// under Ash Tabletop, but only once Whop says it is ready. Null means nobody can book or be charged for that table yet.
async function accountFor(env, game) {
  return game.owner ? await gmPayoutAccount(env, game.owner) : cfg(env).company;
}
// Is this GM's Stripe payout account ready? Every Stripe GM is 'recipient'-kind -- a charge
// lands on the platform's own balance, no connected account involved, with their share sent out
// to them separately afterwards (see recipientOwed below). Null means it isn't ready yet.
async function stripeAccountKind(env, game) {
  const uid = game.owner || env.ADMIN_UID;
  const recipient = await gmStripeRecipientPayoutAccount(env, uid);
  return recipient ? { kind: 'recipient', uid } : null;
}
// Ash Tabletop keeps this share of every payment made to another Game Master (taken by Whop as the application fee).
const PLATFORM_FEE_RATE = 0.05;
// What is added to a payment made to another Game Master: Ash Tabletop's share, and a product to attach it to.
function gmPlanExtras(game) {
  const fee = platformFee(game.price);
  return { ...(fee ? { application_fee_amount: fee } : {}), product: { external_identifier: 'ash-tabletop-game-session', title: 'Game session' } };
}
// A player on a custom price is charged that instead of the game's price (and Ash Tabletop's share follows it).
// price here is the TOTAL for that player's seats, since it is the amount charged.
export function playerGame(game, p) {
  const unit = p && p.price_override != null ? p.price_override : game.price;
  const total = Math.round(unit * seatsOf(p) * 100) / 100;
  return total === game.price ? game : { ...game, price: total };
}
function platformFee(price) {
  const fee = Math.round(price * PLATFORM_FEE_RATE * 100) / 100;
  return fee > 0 && fee < price ? fee : null;
}
// A brand-new GM's players pay this on top of the session price -- never carved out of the GM's
// own share, never anyone's but the platform's (see player_fee on gm_profiles for who this is).
// Stripe-only: every Stripe GM is 'recipient'-kind, so this just adds to that same charge; a
// 'merchant'-style charge or a Whop charge never passes playerFee true in the first place, since
// every pre-existing GM (the only ones left on either of those) has it unset.
function playerFeeCents(game, price = game.price) {
  if (!game.playerFee) return 0;
  return Math.round(price * PLATFORM_FEE_RATE * 100);
}

async function getPlayer(ctx, uid = ctx.user.sub) {
  return ctx.env.DB.prepare('SELECT * FROM players WHERE mode=? AND game=? AND uid=?').bind(ctx.mode, ctx.gameKey, uid).first();
}

// A handful of card-setup attempts an hour is plenty for one real person booking a real table --
// same cap tip.js and pbp.js already put on their own identical Whop/Stripe object creation, so a
// script can't spin up unlimited Customers/SetupIntents/checkout_configurations against the
// platform's shared API keys. Logs the attempt either way nobody needs to read this table back.
const SETUP_ATTEMPTS_MAX = 10;
async function allowSetupAttempt(env, uid) {
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM setup_attempts WHERE uid=? AND created_at > ?')
    .bind(uid, new Date(Date.now() - 3600000).toISOString()).first();
  if (recent && recent.n >= SETUP_ATTEMPTS_MAX) return false;
  await env.DB.prepare('INSERT INTO setup_attempts (uid, created_at) VALUES (?, ?)').bind(uid, iso(new Date())).run();
  return true;
}

// ------------------------------------------------------------ player: join

async function doSetup(ctx) {
  if (ctx.game.provider === 'stripe') return doSetupStripe(ctx);
  const { env, user, gameKey, game, corsHeaders } = ctx;
  const existing = await getPlayer(ctx);
  const updating = !!(existing && existing.status === 'active');
  // A player's card is saved under the account the money will go to: Ash's, or the Game Master's own once Whop has
  // approved it. Until then that table cannot take bookings.
  const account = await accountFor(env, game);
  if (!account) return json({ error: 'This game master has not finished setting up payouts yet, so seats cannot be booked.' }, 409, corsHeaders);
  if (!updating && !game.enabled) return json({ error: 'This group is not taking new players right now. Message Ash to be added to the waitlist.' }, 409, corsHeaders);
  // A campaign that opens later can still be reserved now — the seat is theirs, nextStart()
  // (above) already keeps the first real, chargeable session from landing before it opens.
  if (!updating) {
    const want = cleanSeats(ctx.body.seats);
    const seats = seatInfo(game, await activeCount(env, ctx.mode, gameKey));
    if (seats.open <= 0) return json({ error: 'This game is full right now. Talk to Ash about a spot.' }, 409, corsHeaders);
    if (seats.open < want) return json({ error: `Only ${seats.open} seat${seats.open === 1 ? ' is' : 's are'} open right now, so you can book up to ${seats.open}.` }, 409, corsHeaders);
  }
  if (!(await allowSetupAttempt(env, user.sub))) return json({ error: 'Please wait a little before trying again.' }, 429, corsHeaders);
  const c = cfg(env);
  // After the card is saved Whop sends the player back to their table page.
  // Only a plain query string is accepted, on the site the request came from.
  const rq = typeof ctx.body.returnQuery === 'string' && /^\?[A-Za-z0-9=&%_.:~+-]{0,600}$/.test(ctx.body.returnQuery) ? ctx.body.returnQuery : '';
  const returnUrl = `${ctx.origin}/player.html${rq}${rq ? '&' : '?'}saved=1`;
  const r = await whop(env, '/checkout_configurations', {
    method: 'POST',
    body: JSON.stringify({
      mode: 'setup',
      redirect_url: returnUrl,
      account_id: account,
      currency: 'usd',
      payment_method_configuration: { enabled: ['card'], disabled: [], include_platform_defaults: false },
      // The standard bank check is the default: the bank only asks the player to verify when it decides to.
      // A forced challenge on every card made some banks fail, so it is no longer requested.
      metadata: { uid: user.sub, email: (user.email || '').toLowerCase(), game: gameKey },
    }),
  });
  if (!r.ok) return json({ error: 'Could not start card setup.', detail: r.data }, 502, corsHeaders);
  return json({ configId: r.data.id, environment: c.mode, updating }, 200, corsHeaders);
}

// Called by the browser after Whop says the card was saved. We do not trust the
// browser: we ask Whop directly which card was saved for this checkout.
async function doComplete(ctx) {
  if (ctx.game.provider === 'stripe') return doCompleteStripe(ctx);
  const { env, user, body, gameKey, game, corsHeaders } = ctx;
  if (body.consent !== true || body.adult !== true) {
    return json({ error: 'Please tick both boxes to continue.' }, 400, corsHeaders);
  }
  if (!body.configId && !body.setupIntentId) return json({ error: 'Missing checkout.' }, 400, corsHeaders);

  const c = cfg(env);
  const account = await accountFor(env, game);
  if (!account) return json({ error: 'This game master has not finished setting up payouts yet.' }, 409, corsHeaders);
  let intent = null;
  if (body.setupIntentId) {
    const one = await whop(env, `/setup_intents/${encodeURIComponent(body.setupIntentId)}`);
    if (!one.ok) return json({ error: 'Could not confirm your card yet.', detail: one.data }, 502, corsHeaders);
    intent = one.data;
  } else {
    const r = await whop(env, `/setup_intents?account_id=${account}&first=50&direction=desc`);
    if (!r.ok) return json({ error: 'Could not confirm your card yet.', detail: r.data }, 502, corsHeaders);
    intent = (r.data.data || []).find((i) => i.checkout_configuration_id === body.configId);
  }
  // The saved card must belong to THIS signed-in player and THIS game.
  if (intent && !(intent.metadata && intent.metadata.uid === user.sub && intent.metadata.game === gameKey)) intent = null;
  if (!intent || intent.status === 'processing') return json({ pending: true }, 202, corsHeaders);
  if (intent.status !== 'succeeded' || !intent.member_id || !intent.payment_method_id) {
    return json({ error: 'Your card was not saved. Please try again.' }, 409, corsHeaders);
  }

  const memberId = intent.member_id;
  const pm = { id: intent.payment_method_id };
  const card = (intent.payment_instrument && intent.payment_instrument.card) || {};
  const now = iso(new Date());
  const existing = await getPlayer(ctx);
  const wantSeats = cleanSeats(body.seats);
  if (!existing || existing.status !== 'active') {
    const seats = seatInfo(game, await activeCount(env, ctx.mode, gameKey));
    if (seats.open <= 0) return json({ error: 'This game just filled up. Talk to Ash about a spot.' }, 409, corsHeaders);
    if (seats.open < wantSeats) return json({ error: `Only ${seats.open} seat${seats.open === 1 ? ' is' : 's are'} left, so you can book up to ${seats.open}.` }, 409, corsHeaders);
  }
  const email = (user.email || '').toLowerCase();
  const name = cleanName(body.name, email);
  const token = String(body.token || '').replace(/[^a-z]/g, '').slice(0, 12);
  // Captured straight from their browser while booking, so their very first reminder
  // email already shows the game time in their own zone, not a generic UTC list.
  await saveTz(env, user, body.tz);

  if (existing && existing.status === 'active') {
    await env.DB.prepare('UPDATE players SET member_id=?, payment_method_id=?, card_brand=?, card_last4=? WHERE mode=? AND game=? AND uid=?')
      .bind(memberId, pm.id, card.brand || null, card.last4 || null, ctx.mode, gameKey, user.sub).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO players (mode, game, uid, email, name, token, member_id, payment_method_id, card_brand, card_last4, status, consent_at, joined_at, seats)
       VALUES (?,?,?,?,?,?,?,?,?,?, 'active', ?, ?, ?)
       ON CONFLICT(mode, game, uid) DO UPDATE SET email=excluded.email, name=excluded.name, token=excluded.token,
         member_id=excluded.member_id, payment_method_id=excluded.payment_method_id, card_brand=excluded.card_brand,
         card_last4=excluded.card_last4, status='active', consent_at=excluded.consent_at, joined_at=excluded.joined_at, left_at=NULL, price_override=NULL, seats=excluded.seats`)
      .bind(ctx.mode, gameKey, user.sub, email, name, token, memberId, pm.id, card.brand || null, card.last4 || null, now, now, wantSeats).run();
    // A fresh join starts with a clean slate of skips.
    await env.DB.prepare('DELETE FROM skips WHERE mode=? AND game=? AND uid=?').bind(ctx.mode, gameKey, user.sub).run();
    await notify(env, ctx.sendEmail, ctx.mode, 'joined', gameKey, `${name} joined ${game.title}`, `${email} booked ${wantSeats > 1 ? wantSeats + ' seats (charged for each)' : 'a seat'}.\nCard on file: ${card.brand || 'card'} ${card.last4 || ''}.`);
  }
  return doStatus(ctx);
}

// The Stripe mirror of doSetup/doComplete above: same shape, same checks, same ON CONFLICT
// upsert into `players`, just talking to Stripe instead of Whop and writing the Stripe-shaped
// columns. Only reached for a campaign whose provider is 'stripe' (see the guards above).
async function doSetupStripe(ctx) {
  const { env, user, gameKey, game, corsHeaders } = ctx;
  const existing = await getPlayer(ctx);
  const updating = !!(existing && existing.status === 'active');
  const sk = await stripeAccountKind(env, game);
  if (!sk) return json({ error: 'This game master has not finished setting up payouts yet, so seats cannot be booked.' }, 409, corsHeaders);
  // No connected account to scope these to -- a 'recipient' GM's Customer/SetupIntent live on
  // the platform's own account instead. account stays undefined, which stripeFetch already
  // treats as "no header", and Stripe.js below already treats a missing connectedAccountId the
  // same way.
  const account = undefined;
  if (!updating && !game.enabled) return json({ error: 'This group is not taking new players right now. Message Ash to be added to the waitlist.' }, 409, corsHeaders);
  if (!updating) {
    const want = cleanSeats(ctx.body.seats);
    const seats = seatInfo(game, await activeCount(env, ctx.mode, gameKey));
    if (seats.open <= 0) return json({ error: 'This game is full right now. Talk to Ash about a spot.' }, 409, corsHeaders);
    if (seats.open < want) return json({ error: `Only ${seats.open} seat${seats.open === 1 ? ' is' : 's are'} open right now, so you can book up to ${seats.open}.` }, 409, corsHeaders);
  }
  if (!(await allowSetupAttempt(env, user.sub))) return json({ error: 'Please wait a little before trying again.' }, 429, corsHeaders);
  const c = cfgStripe(env);
  const email = (user.email || '').toLowerCase();
  // A Customer lives inside the GM's own connected account (Stripe-Account header), so a
  // returning player on the same table reuses the one they already have there.
  let customerId = existing && existing.provider === 'stripe' ? existing.stripe_customer_id : null;
  if (!customerId) {
    const r = await stripeFetch(env, '/customers', { method: 'POST', body: new URLSearchParams({ email, 'metadata[uid]': user.sub, 'metadata[game]': gameKey }).toString() }, account);
    if (!r.ok || !r.data.id) return json({ error: 'Could not start card setup.', detail: r.data }, 502, corsHeaders);
    customerId = r.data.id;
  }
  const si = await stripeFetch(env, '/setup_intents', {
    method: 'POST',
    // automatic_payment_methods (not the old payment_method_types list, which Stripe no longer
    // accepts -- payment methods are now managed from the connected account's own Dashboard
    // settings) with redirects off, so a card can be confirmed in one step with no return_url.
    body: new URLSearchParams({ customer: customerId, 'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never', usage: 'off_session', 'metadata[uid]': user.sub, 'metadata[game]': gameKey }).toString(),
  }, account);
  if (!si.ok || !si.data.client_secret) return json({ error: 'Could not start card setup.', detail: si.data }, 502, corsHeaders);
  return json({ provider: 'stripe', clientSecret: si.data.client_secret, connectedAccountId: account, publishableKey: c.publishableKey, environment: c.mode, updating }, 200, corsHeaders);
}

// Called by the browser after Stripe confirms the SetupIntent. We do not trust the browser: we
// ask Stripe directly, scoped to the GM's own connected account, which card was saved.
async function doCompleteStripe(ctx) {
  const { env, user, body, gameKey, game, corsHeaders } = ctx;
  if (body.consent !== true || body.adult !== true) return json({ error: 'Please tick both boxes to continue.' }, 400, corsHeaders);
  if (!body.setupIntentId) return json({ error: 'Missing checkout.' }, 400, corsHeaders);
  const sk = await stripeAccountKind(env, game);
  if (!sk) return json({ error: 'This game master has not finished setting up payouts yet.' }, 409, corsHeaders);
  const account = undefined; // no connected account -- a 'recipient' GM's SetupIntent lives on the platform's own account
  const r = await stripeFetch(env, `/setup_intents/${encodeURIComponent(body.setupIntentId)}`, {}, account);
  if (!r.ok) return json({ error: 'Could not confirm your card yet.', detail: r.data }, 502, corsHeaders);
  const intent = r.data;
  if (!(intent.metadata && intent.metadata.uid === user.sub && intent.metadata.game === gameKey)) {
    return json({ error: 'Your card was not saved. Please try again.' }, 409, corsHeaders);
  }
  if (intent.status === 'processing') return json({ pending: true }, 202, corsHeaders);
  if (intent.status !== 'succeeded' || !intent.payment_method || !intent.customer) {
    return json({ error: 'Your card was not saved. Please try again.' }, 409, corsHeaders);
  }
  const pmRes = await stripeFetch(env, `/payment_methods/${encodeURIComponent(intent.payment_method)}`, {}, account);
  const card = (pmRes.ok && pmRes.data.card) || {};
  const now = iso(new Date());
  const existing = await getPlayer(ctx);
  const wantSeats = cleanSeats(body.seats);
  if (!existing || existing.status !== 'active') {
    const seats = seatInfo(game, await activeCount(env, ctx.mode, gameKey));
    if (seats.open <= 0) return json({ error: 'This game just filled up. Talk to Ash about a spot.' }, 409, corsHeaders);
    if (seats.open < wantSeats) return json({ error: `Only ${seats.open} seat${seats.open === 1 ? ' is' : 's are'} left, so you can book up to ${seats.open}.` }, 409, corsHeaders);
  }
  const email = (user.email || '').toLowerCase();
  const name = cleanName(body.name, email);
  const token = String(body.token || '').replace(/[^a-z]/g, '').slice(0, 12);
  await saveTz(env, user, body.tz);

  if (existing && existing.status === 'active') {
    await env.DB.prepare('UPDATE players SET provider=?, stripe_customer_id=?, stripe_payment_method_id=?, card_brand=?, card_last4=? WHERE mode=? AND game=? AND uid=?')
      .bind('stripe', intent.customer, intent.payment_method, card.brand || null, card.last4 || null, ctx.mode, gameKey, user.sub).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO players (mode, game, uid, email, name, token, member_id, payment_method_id, provider, stripe_customer_id, stripe_payment_method_id, card_brand, card_last4, status, consent_at, joined_at, seats)
       VALUES (?,?,?,?,?,?, '', '', 'stripe', ?,?,?,?, 'active', ?, ?, ?)
       ON CONFLICT(mode, game, uid) DO UPDATE SET email=excluded.email, name=excluded.name, token=excluded.token,
         provider='stripe', stripe_customer_id=excluded.stripe_customer_id, stripe_payment_method_id=excluded.stripe_payment_method_id,
         card_brand=excluded.card_brand, card_last4=excluded.card_last4, status='active', consent_at=excluded.consent_at, joined_at=excluded.joined_at, left_at=NULL, price_override=NULL, seats=excluded.seats`)
      .bind(ctx.mode, gameKey, user.sub, email, name, token, intent.customer, intent.payment_method, card.brand || null, card.last4 || null, now, now, wantSeats).run();
    await env.DB.prepare('DELETE FROM skips WHERE mode=? AND game=? AND uid=?').bind(ctx.mode, gameKey, user.sub).run();
    await notify(env, ctx.sendEmail, ctx.mode, 'joined', gameKey, `${name} joined ${game.title}`, `${email} booked ${wantSeats > 1 ? wantSeats + ' seats (charged for each)' : 'a seat'}.\nCard on file: ${card.brand || 'card'} ${card.last4 || ''}.`);
  }
  return doStatus(ctx);
}

// ---------------------------------------------------------- player: status

async function doStatus(ctx) {
  const { env, user, gameKey, corsHeaders } = ctx;
  const now = new Date();
  const game = shownGame(ctx.game, now);
  const online = await activeCount(env, ctx.mode, gameKey);
  const seats = seatInfo(game, online);
  const { roster, dm } = await tableFor(env, ctx.mode, gameKey, new URL(ctx.request.url).origin, user.sub, game);
  const me = await getPlayer(ctx);
  const gs = await gameState(env, ctx.mode, gameKey);
  const price = me && me.status === 'active' && me.price_override != null ? me.price_override : game.price;
  const pf = playerFeeCents(game, price);
  const base = {
    seats, roster, dm, price, mySeats: me && me.status === 'active' ? seatsOf(me) : 1, mode: ctx.mode, running: gs.running, openMode: game.openMode, openAt: game.openAt,
    ...(pf ? { serviceFee: pf / 100, priceWithFee: Math.round(price * 100 + pf) / 100 } : {}),
  };
  if (!me || me.status !== 'active') return json({ ...base, joined: false, left: !!(me && me.status === 'left') }, 200, corsHeaders);

  const sessions = await upcomingFor(env, ctx.mode, gameKey, game, now, SESSIONS_SHOWN);
  const skips = (await env.DB.prepare('SELECT session_ts, by FROM skips WHERE mode=? AND game=? AND uid=?').bind(ctx.mode, gameKey, user.sub).all()).results;
  const skipMap = new Map(skips.map((s) => [s.session_ts, s.by]));
  const list = sessions.map((d) => {
    const ts = iso(d);
    const by = skipMap.get(ts) || null;
    return { ts, skipped: !!by, skippedBy: by, canChange: d.getTime() - now.getTime() >= SKIP_CUTOFF_MS && by !== 'admin', price: me.price_override != null ? me.price_override : priceAt(ctx.game, ts) };
  });
  const recent = (await env.DB.prepare('SELECT session_ts, status, amount, refunded_amount FROM charges WHERE mode=? AND game=? AND uid=? ORDER BY session_ts DESC LIMIT 6').bind(ctx.mode, gameKey, user.sub).all()).results;
  return json({
    ...base,
    joined: true,
    // A game that moved to Stripe after this player booked: the card they saved before cannot be charged
    // through Stripe, so it is not shown as their card on file and their page asks them to add it again.
    cardNeeded: game.provider === 'stripe' && me.provider !== 'stripe',
    card: game.provider === 'stripe' && me.provider !== 'stripe' ? null : { brand: me.card_brand, last4: me.card_last4 },
    sessions: list,
    charges: recent,
  }, 200, corsHeaders);
}

async function myGames(env, user, corsHeaders) {
  const mode = cfg(env).mode;
  const games = await loadGames(env);
  const now = new Date();
  const joined = (await env.DB.prepare("SELECT game FROM players WHERE mode=? AND uid=? AND status='active' ORDER BY joined_at").bind(mode, user.sub).all()).results;
  const skips = (await env.DB.prepare('SELECT game, session_ts, by FROM skips WHERE mode=? AND uid=?').bind(mode, user.sub).all()).results;
  const skipMap = new Map(skips.map((s) => [s.game + '|' + s.session_ts, s.by]));
  const list = [];
  for (const row of joined) {
    const game = games[row.game];
    if (!game) continue;
    const gs = await gameState(env, mode, row.game);
    const ups = await upcomingFor(env, mode, row.game, game, now, 4);
    const pf = playerFeeCents(game);
    list.push({
      key: row.game, title: game.title, price: game.price, running: gs.running,
      ...(pf ? { serviceFee: pf / 100, priceWithFee: Math.round(game.price * 100 + pf) / 100 } : {}),
      sessions: ups.map((d) => {
        const ts = iso(d);
        const by = skipMap.get(row.game + '|' + ts) || null;
        return { ts, skipped: !!by, skippedBy: by, canChange: d.getTime() - now.getTime() >= SKIP_CUTOFF_MS && by !== 'admin' };
      }),
    });
  }
  return json({ games: list }, 200, corsHeaders);
}

async function doSkip(ctx, skip) {
  const { env, user, body, gameKey, game, corsHeaders } = ctx;
  const me = await getPlayer(ctx);
  if (!me || me.status !== 'active') return json({ error: 'You are not in this game right now.' }, 409, corsHeaders);
  const now = new Date();
  const ts = String(body.ts || '');
  const valid = (await upcomingFor(env, ctx.mode, gameKey, game, now, 26)).some((d) => iso(d) === ts);
  if (!valid) return json({ error: 'That session is not available to change.' }, 400, corsHeaders);
  if (new Date(ts).getTime() - now.getTime() < SKIP_CUTOFF_MS) {
    return json({ error: 'It is less than an hour before this session, so it is too late to change it here. Please message Ash.' }, 409, corsHeaders);
  }
  if (skip) {
    const ins = await env.DB.prepare('INSERT OR IGNORE INTO skips (mode, game, uid, session_ts, by, created_at) VALUES (?,?,?,?,?,?)')
      .bind(ctx.mode, gameKey, user.sub, ts, 'player', iso(now)).run();
    // Only announce a skip that is actually new, so a double click or a repeat
    // does not email anyone twice.
    if (ins.meta && ins.meta.changes === 1) {
      const tz = await playerTz(env, user.sub);
      const w = when(ts, tz);
      const who = me.name || me.email;
      await notifyPlayer(env, ctx.mode, user.sub, 'skipped_self', gameKey, 'You skipped a session',
        `You skipped your ${w.day} session of ${game.title}. You will not be charged for it.`);
      await emailSkip(ctx, me, ts, tz, 'player');
      const playing = await playingCount(env, ctx.mode, gameKey, game, ts);
      const utc = when(ts, '');
      await notify(env, ctx.sendEmail, ctx.mode, 'skipped_player', gameKey, `${who} skipped ${game.title}`,
        `${who} (${me.email}) skipped the session on ${utc.day} at ${utc.time}. They will not be charged for it.\nPlaying that night: ${playing}${game.chargeMin > 1 ? ` (your minimum is ${game.chargeMin})` : ''}.`);
    }
  } else {
    const row = await env.DB.prepare('SELECT by FROM skips WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(ctx.mode, gameKey, user.sub, ts).first();
    if (row && row.by === 'admin') return json({ error: 'Ash skipped this one for you. Please message Ash to change it.' }, 409, corsHeaders);
    await env.DB.prepare('DELETE FROM skips WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(ctx.mode, gameKey, user.sub, ts).run();
  }
  return doStatus(ctx);
}

async function doLeave(ctx) {
  const { env, user, gameKey, game, corsHeaders } = ctx;
  const me = await getPlayer(ctx);
  if (!me || me.status !== 'active') return json({ error: 'You are not in this game right now.' }, 409, corsHeaders);
  const now = new Date();
  const next = nextStart(game, now);
  const nextSkipped = next && await env.DB.prepare('SELECT 1 AS x FROM skips WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(ctx.mode, gameKey, user.sub, iso(next)).first();
  if (next && !nextSkipped && next.getTime() - now.getTime() < SKIP_CUTOFF_MS) {
    return json({ error: 'It is less than an hour before the next session, so it is too late to leave before it. Please message Ash.' }, 409, corsHeaders);
  }
  await env.DB.prepare("UPDATE players SET status='left', left_at=? WHERE mode=? AND game=? AND uid=?").bind(iso(now), ctx.mode, gameKey, user.sub).run();
  await notify(env, ctx.sendEmail, ctx.mode, 'left', gameKey, `${me.name || me.email} left ${game.title}`, `${me.email} left the game and will not be charged again.`);
  return json({ joined: false, left: true }, 200, corsHeaders);
}

// ------------------------------------------------------------------- admin

async function adminRoster(ctx) {
  const { env, gameKey, game, corsHeaders } = ctx;
  const now = new Date();
  const players = (await env.DB.prepare('SELECT p.*, pr.token AS pr_token, pr.avatar_id AS avatar_id, pr.name AS pr_name FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid WHERE p.mode=? AND p.game=? ORDER BY p.status, p.joined_at').bind(ctx.mode, gameKey).all()).results;
  const skips = (await env.DB.prepare('SELECT uid, session_ts, by FROM skips WHERE mode=? AND game=?').bind(ctx.mode, gameKey).all()).results;
  const charges = (await env.DB.prepare('SELECT * FROM charges WHERE mode=? AND game=? ORDER BY session_ts DESC LIMIT 200').bind(ctx.mode, gameKey).all()).results;
  // A session that just started still has a full hour before anyone is actually charged for
  // it (CHARGE_DELAY_MS) -- Ash is often live with her players right then and needs to skip
  // someone who isn't playing before that charge fires. So the admin's own session list looks
  // this far into the past too, not just forward: a session stays pickable here until the
  // moment it would actually be charged, then it drops off like any other past one.
  const sessions = (await upcomingFor(env, ctx.mode, gameKey, game, new Date(now.getTime() - CHARGE_DELAY_MS), SESSIONS_SHOWN)).map(iso);
  const pastSessions = (await sessionsFor(env, ctx.mode, gameKey, game, new Date(now.getTime() - 28 * DAY_MS), now)).map(iso).reverse();
  const extras = (await env.DB.prepare('SELECT session_ts FROM extra_sessions WHERE mode=? AND game=? AND session_ts > ?').bind(ctx.mode, gameKey, iso(now)).all()).results.map((r) => r.session_ts);
  const gs = await gameState(env, ctx.mode, gameKey);
  const playing = {};
  for (const ts of sessions) playing[ts] = await playingCount(env, ctx.mode, gameKey, game, ts);
  return json({
    mode: ctx.mode,
    running: gs.running,
    startedAt: gs.startedAt,
    stoppedAt: gs.stoppedAt,
    playing,
    charging: env.CHARGING_MODE || 'off',
    game: { key: gameKey, title: game.title, price: game.price, max: game.max, min: game.min, chargeMin: game.chargeMin, legacyFilled: game.legacyFilled, freq: game.freq, openMode: game.openMode, openAt: game.openAt },
    seats: seatInfo(game, players.filter((p) => p.status === 'active').reduce((n, p) => n + seatsOf(p), 0)),
    pricing: await groupPricing(env, ctx.mode, gameKey, game, now),
    sessions,
    pastSessions,
    extras,
    players: players.map((p) => ({
      // the name the player chose on their own profile wins; the one typed when they joined is only a fallback
      uid: p.uid, email: p.email, name: p.pr_name || p.name, status: p.status, joinedAt: p.joined_at,
      token: p.pr_token || p.token || '', avatarId: p.avatar_id || null,
      card: p.card_last4 ? `${p.card_brand || 'card'} ${p.card_last4}` : '',
      priceOverride: p.price_override != null ? p.price_override : null,
      seatCount: seatsOf(p),
    })),
    skips,
    charges: charges.map((c) => ({
      uid: c.uid, ts: c.session_ts, status: c.status, amount: c.amount, refunded: c.refunded_amount,
      attempts: c.attempts, error: c.last_error, paymentId: c.payment_id,
    })),
  }, 200, corsHeaders);
}

async function adminSkip(ctx) {
  const { env, body, gameKey, game, corsHeaders } = ctx;
  const uid = String(body.uid || '');
  const ts = String(body.ts || '');
  const now = new Date();
  const player = await getPlayer(ctx, uid);
  if (!player) return json({ error: 'Player not found.' }, 404, corsHeaders);
  // Same hour of grace as adminRoster's own list: a session already running is still skippable
  // here, right up until the moment it would actually be charged.
  const ok = (await upcomingFor(env, ctx.mode, gameKey, game, new Date(now.getTime() - CHARGE_DELAY_MS), 26)).some((d) => iso(d) === ts);
  if (!ok) return json({ error: 'That session has already been charged, so it can no longer be skipped here.' }, 400, corsHeaders);
  if (body.skipped) {
    const prev = await env.DB.prepare('SELECT by FROM skips WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(ctx.mode, gameKey, uid, ts).first();
    await env.DB.prepare('INSERT INTO skips (mode, game, uid, session_ts, by, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(mode, game, uid, session_ts) DO UPDATE SET by=excluded.by')
      .bind(ctx.mode, gameKey, uid, ts, 'admin', iso(now)).run();
    // Already skipped by you earlier? Then the player was already told.
    if (!prev || prev.by !== 'admin') {
      const tz = await playerTz(env, uid);
      const w = when(ts, tz);
      await notifyPlayer(env, ctx.mode, uid, 'skipped_admin', gameKey, 'Your DM skipped a session',
        `Your DM skipped your ${w.day} session of ${game.title}. You will not be charged for it.`);
      await emailSkip(ctx, player, ts, tz, 'admin');
    }
  } else {
    await env.DB.prepare('DELETE FROM skips WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(ctx.mode, gameKey, uid, ts).run();
  }
  return json({ ok: true }, 200, corsHeaders);
}


async function adminRefund(ctx) {
  const { env, body, gameKey, corsHeaders } = ctx;
  const uid = String(body.uid || '');
  const ts = String(body.ts || '');
  const row = await env.DB.prepare('SELECT * FROM charges WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(ctx.mode, gameKey, uid, ts).first();
  if (!row || !row.payment_id || row.status !== 'paid') return json({ error: 'There is no paid charge to refund for that session.' }, 409, corsHeaders);
  const amount = body.amount ? Number(body.amount) : null;
  if (amount !== null && (!(amount > 0) || amount > row.amount - row.refunded_amount)) {
    return json({ error: 'That refund amount is not valid.' }, 400, corsHeaders);
  }
  const refunded = row.refunded_amount + (amount || (row.amount - row.refunded_amount));
  const full = refunded >= row.amount - 0.001;
  // Claim this exact refund BEFORE calling Stripe/Whop, the same way a charge and a withdraw are
  // claimed before their own real API call: only a request that still finds the row's
  // last-known refunded_amount/status unchanged can win this update, so two overlapping refund
  // clicks (or a retried request) on the same charge can never both go through Stripe/Whop.
  const now = iso(new Date());
  const claim = await env.DB.prepare(
    'UPDATE charges SET refunded_amount=?, status=?, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=? AND refunded_amount=? AND status=?')
    .bind(refunded, full ? 'refunded' : 'paid', now, ctx.mode, gameKey, uid, ts, row.refunded_amount, row.status).run();
  if (!claim.meta || claim.meta.changes !== 1) {
    return json({ error: 'That charge just changed (maybe refunded already). Refresh and check before trying again.' }, 409, corsHeaders);
  }
  // A Stripe refund has no connected account to scope to -- every Stripe charge is a 'recipient'
  // charge, settled onto the platform's own balance with no Stripe-Account header.
  const r = row.provider === 'stripe'
    ? await refundStripe(ctx.env, undefined, row.payment_id, amount ? Math.round(amount * 100) : undefined)
    : await whop(ctx.env, `/payments/${row.payment_id}/refund`, { method: 'POST', body: JSON.stringify(amount ? { partial_amount: amount } : {}) });
  if (!r.ok) {
    // The real refund never happened -- put the row back exactly as it was so it isn't stuck
    // showing a refund that was never actually sent.
    await env.DB.prepare('UPDATE charges SET refunded_amount=?, status=?, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?')
      .bind(row.refunded_amount, row.status, iso(new Date()), ctx.mode, gameKey, uid, ts).run();
    return json({ error: (row.provider === 'stripe' ? 'Stripe' : 'Whop') + ' would not refund this payment.', detail: r.data }, 502, corsHeaders);
  }
  return json({ ok: true, refunded, full }, 200, corsHeaders);
}

// Lets Ash reopen a charge that gave up after too many declines.
async function adminRetry(ctx) {
  const { env, body, gameKey, corsHeaders } = ctx;
  const uid = String(body.uid || '');
  const ts = String(body.ts || '');
  await env.DB.prepare("UPDATE charges SET status='failed', attempts=0, last_attempt_at=NULL, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=? AND status IN ('failed','failed_final')")
    .bind(iso(new Date()), ctx.mode, gameKey, uid, ts).run();
  return json({ ok: true }, 200, corsHeaders);
}

// A one-shot (or any other slot) whose own time slot has since been deleted from the campaign --
// the normal "it already happened, clean it up" action -- but whose roster still has real rows in
// `players`/`charges`. Treated exactly like any other one-shot whose date has already passed (freq
// 'once', an anchor in the past), so every existing "no more sessions, but the roster still works"
// code path (admin/roster, admin/remove, admin/refund, ...) just works on it with nothing
// special-cased, and the background charging loop (which reads loadGames() fresh, never this) can
// never pick it back up.
async function orphanGame(env, gameKey) {
  const slug = slugOfKey(gameKey);
  const c = await env.DB.prepare('SELECT title, owner_uid, price, min_players, provider FROM campaign_content WHERE slug=?').bind(slug).first();
  if (!c) return null;
  const group = gameKey.length > slug.length ? gameKey.slice(slug.length + 2) : '';
  return {
    key: gameKey, title: c.title + (group ? `, ${group}` : ''), day: 0, hour: 0, minute: 0, offset: 1,
    freq: 'once', anchorTs: 0, price: c.price > 0 ? c.price : SESSION_PRICE, max: 5,
    min: c.min_players > 0 ? c.min_players : MIN_PLAYERS, openMode: 'now', openAt: null,
    legacyFilled: 0, enabled: false, owner: c.owner_uid || undefined, provider: c.provider || 'whop',
    orphaned: true,
  };
}

async function adminGames(env, mode, corsHeaders, actor) {
  const games = await loadGames(env, true);
  const owners = await loadOwners(env);
  const players = (await env.DB.prepare("SELECT game, SUM(seats) AS n FROM players WHERE mode=? AND status='active' GROUP BY game").bind(mode).all()).results;
  const online = Object.fromEntries(players.map((r) => [r.game, r.n]));
  const states = (await env.DB.prepare('SELECT game, running FROM games WHERE mode=?').bind(mode).all()).results;
  const running = Object.fromEntries(states.map((r) => [r.game, !!r.running]));
  // Still-active players on a key with no live slot anymore -- a past one-shot someone already
  // cleaned up the schedule for. Without adding it here too, there would be nowhere in the admin
  // page to even open its roster, let alone remove anyone from it.
  for (const key of Object.keys(online)) {
    if (games[key]) continue;
    const orphan = await orphanGame(env, key);
    if (orphan) games[key] = orphan;
  }
  return json({
    games: Object.values(games).filter((g) => inScope(actor, owners, g.key)).map((g) => ({
      key: g.key, title: g.title, enabled: g.enabled, online: online[g.key] || 0, running: !!running[g.key],
      day: g.day, hour: g.hour, minute: g.minute || 0, offset: g.offset, orphaned: !!g.orphaned,
    })),
  }, 200, corsHeaders);
}

// Read-only: what Whop says is sitting in an account right now. Nothing here
// moves money — actually withdrawing still happens on Whop's own dashboard,
// which already has that built (and already knows the real payout details).
// Takes any ledger account id, Ash's own company or another Game Master's
// connected account, since Whop reports both the same shape.
//
// Uses its own dedicated API key (WHOP_CONNECT_API_KEY, falling back to the
// older WHOP_BALANCE_API_KEY, "Read company balance" permission only) instead
// of the shared charging/refund key, so a mistake here can never touch the key
// that actually moves real money. Always reads the live balance, regardless
// of PAY_MODE — a "sandbox balance" isn't a real number anyone would need to see.
export async function readLedgerBalance(env, accountId) {
  const key = env.WHOP_CONNECT_API_KEY || env.WHOP_BALANCE_API_KEY;
  if (!accountId || !key) return { error: 'Balance reading is not set up yet (missing WHOP_CONNECT_API_KEY).', status: 500 };
  const res = await fetch(`https://api.whop.com/api/v1/ledger_accounts/${accountId}`, {
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { error: whopErrorText(data) || 'Could not read the Whop balance.', status: 502 };
  const d = data || {};
  const usd = (d.balances || []).find((b) => b.currency === 'usd') || (d.balances && d.balances[0]) || null;
  const tb = d.treasury_balance || null;
  const balance = usd ? (usd.balance || 0) : 0;
  const pending = usd ? (usd.pending_balance || 0) : 0;
  const reserve = usd ? (usd.reserve_balance || 0) : 0;
  const withdrawable = tb ? (tb.total_withdrawable_balance || 0) : balance;
  // Whop sometimes settles part of what she's owed into a second ledger
  // entry in "usdt" (a dollar-pegged stablecoin) instead of "usd" — same
  // real dollar value, just a different bucket. The "usd" entry alone
  // silently dropped that money from the total. Sum every currency entry
  // Whop lists (they're each already dollar-equivalent here) instead of
  // only the one literally labeled "usd", so nothing she's owed goes missing.
  const total = (d.balances || []).reduce((sum, b) => sum + (b.balance || 0) + (b.pending_balance || 0) + (b.reserve_balance || 0), 0);
  return { currency: (usd && usd.currency) || 'usd', balance, pending, reserve, withdrawable, total };
}

// Every charge across every game in one list, for the admin Finance tab —
// the per-game "Players & payments" tab already shows this one game at a time.
// Raw material for the Finance charts: when each player joined and left, and every
// charge that actually brought money in. The page does the counting, so the range
// buttons (day, week, month, year, all) never need another round trip.
async function adminStats(env, corsHeaders, actor) {
  const mode = cfg(env).mode;
  const owners = await loadOwners(env);
  const players = (await env.DB.prepare('SELECT uid, game, joined_at, left_at FROM players WHERE mode=?').bind(mode).all()).results.filter((p) => inScope(actor, owners, p.game));
  const charges = (await env.DB.prepare("SELECT game, session_ts, amount, refunded_amount FROM charges WHERE mode=? AND status IN ('paid','refunded')").bind(mode).all()).results.filter((c) => inScope(actor, owners, c.game));
  const out = {
    mode,
    players: players.map((p) => ({ uid: p.uid, game: p.game, joined: p.joined_at, left: p.left_at })),
    charges: charges.map((c) => ({ game: c.game, ts: c.session_ts, net: Math.max(0, (c.amount || 0) - (c.refunded_amount || 0)) })),
  };
  // Admin-only: Ash Tabletop's own 5% cut of every OTHER Game Master's paid session, bucketed the
  // same way her own Income chart already is -- so that chart can show it stacked on top of her
  // own sessions, the same figure the "other GMs' fees" line already totals, just over time instead
  // of as one lump sum. Never sent to a non-admin GM; their own games are the only ones in `charges`.
  if (actor.isAdmin) {
    const otherRows = (await env.DB.prepare(
      "SELECT game, session_ts, amount, refunded_amount FROM charges WHERE mode=? AND status='paid' AND provider='stripe' AND stripe_kind='recipient'"
    ).bind(mode).all()).results.filter((c) => owners[slugOfKey(c.game)]);
    out.otherGmsIncome = otherRows.map((c) => ({ ts: c.session_ts, net: Math.round((platformFee(keptAmount(c)) || 0) * 100) / 100 }));
  }
  return json(out, 200, corsHeaders);
}

async function adminAllCharges(env, corsHeaders, actor) {
  const mode = cfg(env).mode;
  let games;
  try { games = await loadGames(env); } catch (err) { return json({ error: err.message }, 502, corsHeaders); }
  const owners = await loadOwners(env);
  const rows = (await env.DB.prepare('SELECT * FROM charges WHERE mode=? ORDER BY session_ts DESC LIMIT 300').bind(mode).all()).results.filter((c) => inScope(actor, owners, c.game));
  const players = rows.length
    ? (await env.DB.prepare("SELECT p.game, p.uid, COALESCE(NULLIF(pr.name, ''), p.name) AS name, p.email FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid WHERE p.mode=?").bind(mode).all()).results
    : [];
  const byKey = {};
  players.forEach((p) => { byKey[`${p.game}|${p.uid}`] = p; });
  const charges = rows.map((c) => {
    const p = byKey[`${c.game}|${c.uid}`];
    const g = games[c.game];
    return {
      game: c.game,
      gameTitle: g ? g.title : c.game,
      uid: c.uid,
      name: (p && p.name) || (p && p.email) || c.uid,
      email: p ? p.email : '',
      ts: c.session_ts,
      status: c.status,
      amount: c.amount,
      refunded: c.refunded_amount,
      paymentId: c.payment_id,
      error: c.last_error,
    };
  });
  // The other half of the same ledger: every time money actually left for someone's bank, a GM's
  // own Stripe withdraw or Ash sweeping the platform's collected fees. A GM only ever sees their
  // own; Ash (the only one who can also do a platform sweep) sees every withdrawal there is.
  const wRows = actor.isAdmin
    ? (await env.DB.prepare('SELECT * FROM withdrawals WHERE mode=? ORDER BY created_at DESC LIMIT 100').bind(mode).all()).results
    : (await env.DB.prepare('SELECT * FROM withdrawals WHERE mode=? AND uid=? ORDER BY created_at DESC LIMIT 100').bind(mode, actor.uid).all()).results;
  const wProfiles = wRows.length
    ? (await env.DB.prepare('SELECT uid, name, email FROM profiles WHERE uid IN (' + wRows.map(() => '?').join(',') + ')').bind(...wRows.map((w) => w.uid)).all()).results
    : [];
  const profileByUid = {};
  wProfiles.forEach((p) => { profileByUid[p.uid] = p; });
  const withdrawals = wRows.map((w) => {
    const p = profileByUid[w.uid];
    return {
      uid: w.uid,
      name: (p && p.name) || (p && p.email) || w.uid,
      kind: w.kind,
      cents: w.cents,
      ts: w.created_at,
    };
  });
  return json({ mode, charges, withdrawals }, 200, corsHeaders);
}

// Who sits at a table: the DM (Ash's own profile) and every active player, with
// the name, picture and pronouns each person chose on their profile page.
async function tableFor(env, mode, gameKey, selfOrigin, viewerUid, game) {
  const pic = (id) => (id ? `${selfOrigin}/profile/avatar/${id}` : null);
  const roster = (await env.DB.prepare(
    `SELECT p.name AS pname, p.token AS ptoken, p.uid, p.seats, pr.name AS name, pr.token AS token, pr.avatar_id, pr.pronouns
     FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid
     WHERE p.mode=? AND p.game=? AND p.status='active' ORDER BY p.joined_at`).bind(mode, gameKey).all()).results
    .map((p) => ({
      name: p.name || p.pname, token: p.token || p.ptoken || '', you: !!viewerUid && p.uid === viewerUid,
      pronouns: p.pronouns || '', avatar: pic(p.avatar_id), seats: cleanSeats(p.seats),
    }));
  // The Game Master at the table: the game's own owner, or Ash for her games.
  if (game && game.owner) {
    const g = await env.DB.prepare('SELECT slug, data FROM gm_profiles WHERE uid=?').bind(game.owner).first();
    let prof = {};
    try { prof = JSON.parse((g && g.data) || '{}') || {}; } catch { prof = {}; }
    const pic = g && String(prof.avatar || '').startsWith('data:image/') ? selfOrigin + '/gm/avatar?slug=' + encodeURIComponent(g.slug) : null;
    return { roster, dm: { name: prof.name || 'Your Game Master', token: 'dragon', avatar: pic, pronouns: prof.pronouns || '', slug: g ? g.slug : null } };
  }
  const d = await env.DB.prepare('SELECT name, token, avatar_id, pronouns FROM profiles WHERE uid=?').bind(env.ADMIN_UID).first();
  const dm = { name: (d && d.name) || 'Ash', token: (d && d.token) || 'dragon', avatar: pic(d && d.avatar_id), pronouns: (d && d.pronouns) || '' };
  return { roster, dm };
}

// Public (no sign-in): the table for one game, so anyone thinking of joining can
// see who is already there. Shows display names, pictures and pronouns only.
export async function handleRoster(request, env, corsHeaders) {
  const url = new URL(request.url);
  const gameKey = url.searchParams.get('game') || '';
  let game;
  try { game = (await loadGames(env))[gameKey]; if (game) game = shownGame(game, new Date()); } catch { return new Response(JSON.stringify({ error: 'Schedule unavailable' }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders } }); }
  if (!game) return new Response(JSON.stringify({ error: 'Unknown game' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  const mode = cfg(env).mode;
  const { roster, dm } = await tableFor(env, mode, gameKey, url.origin, null, game);
  const seats = seatInfo(game, await activeCount(env, mode, gameKey));
  const pf = playerFeeCents(game);
  return new Response(JSON.stringify({
    seats, roster, dm, price: game.price, openMode: game.openMode, openAt: game.openAt,
    ...(pf ? { serviceFee: pf / 100, priceWithFee: Math.round((game.price * 100 + pf)) / 100 } : {}),
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=20', ...corsHeaders },
  });
}

// Public: how many players are booked online per game, so the site's seat counts
// can add them to the manual "filled" number. Contains no names or emails.
export async function handleSeats(request, env, corsHeaders) {
  const mode = cfg(env).mode;
  const rows = (await env.DB.prepare("SELECT game, SUM(seats) AS n FROM players WHERE mode=? AND status='active' GROUP BY game").bind(mode).all()).results;
  return new Response(JSON.stringify({ seats: Object.fromEntries(rows.map((r) => [r.game, r.n])) }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=20', ...corsHeaders },
  });
}

async function adminGameRunning(ctx, running) {
  const { env, gameKey, game, corsHeaders } = ctx;
  const now = iso(new Date());
  // Billing another Game Master's table needs the payment to go to their own account. That is not switched on,
  // so starting it is refused rather than pretending to bill.
  if (running && game.owner) {
    const ready = game.provider === 'stripe' ? await stripeAccountKind(env, game) : await accountFor(env, game);
    if (!ready) return json({ error: 'Finish setting up your payouts first (Finance tab). Nothing was started.' }, 409, corsHeaders);
  }
  if (running) {
    // Starting again while already running keeps the original start time.
    await env.DB.prepare(
      `INSERT INTO games (mode, game, running, started_at) VALUES (?,?,1,?)
       ON CONFLICT(mode, game) DO UPDATE SET
         started_at = CASE WHEN games.running = 1 THEN games.started_at ELSE excluded.started_at END,
         running = 1, stopped_at = NULL`).bind(ctx.mode, gameKey, now).run();
  } else {
    await env.DB.prepare('UPDATE games SET running=0, stopped_at=? WHERE mode=? AND game=?').bind(now, ctx.mode, gameKey).run();
  }
  return json({ ok: true, ...(await gameState(env, ctx.mode, gameKey)) }, 200, corsHeaders);
}

// ---- adding and removing extra sessions
// Only Ash can add one (never in GM_ADMIN_ACTIONS) -- a Game Master billing their own
// players for ad-hoc extra sessions is the exact fraud risk this was removed for once
// already. Bulk-adding many at once is gone for good; one at a time, at least an hour
// out, is the narrower tool Ash asked back for.
const EXTRA_MIN_NOTICE_MS = 60 * 60 * 1000;
const MAX_EXTRA_PENDING = 10;

function cleanSessionTime(v, now) {
  const d = new Date(String(v || ''));
  if (isNaN(d.getTime())) return null;
  d.setUTCSeconds(0, 0);
  if (d.getTime() < now.getTime() + EXTRA_MIN_NOTICE_MS) return null;
  if (d.getTime() > now.getTime() + EXTRA_AHEAD_MS) return null;
  return d;
}

async function activePlayers(ctx) {
  return (await ctx.env.DB.prepare("SELECT p.uid, p.email, p.name AS pname, pr.name FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid WHERE p.mode=? AND p.game=? AND p.status='active'").bind(ctx.mode, ctx.gameKey).all()).results;
}

// One extra session on top of the normal weekly schedule, charged to everyone already
// playing this game, same price as any other session. The weekly schedule itself is
// untouched by this.
async function adminSessionAdd(ctx) {
  const { env, body, gameKey, game, corsHeaders } = ctx;
  const now = new Date();
  const d = cleanSessionTime(body.ts, now);
  if (!d) return json({ error: 'Pick a time at least an hour from now.' }, 400, corsHeaders);
  if (sessionsBetween(game, new Date(d.getTime() - 1000), d).length > 0) {
    return json({ error: 'That time is already a session of this game.' }, 409, corsHeaders);
  }
  const pending = (await env.DB.prepare('SELECT COUNT(*) AS n FROM extra_sessions WHERE mode=? AND game=? AND session_ts > ?').bind(ctx.mode, gameKey, iso(now)).first()).n;
  if (pending >= MAX_EXTRA_PENDING) return json({ error: 'This game already has as many extra sessions waiting as it can hold.' }, 409, corsHeaders);
  const r = await env.DB.prepare('INSERT OR IGNORE INTO extra_sessions (mode, game, session_ts, created_at, created_by) VALUES (?,?,?,?,?)').bind(ctx.mode, gameKey, iso(d), iso(now), ctx.user.sub).run();
  if (!(r.meta && r.meta.changes === 1)) return json({ error: 'That time is already an extra session of this game.' }, 409, corsHeaders);
  const players = await activePlayers(ctx);
  const w = when(iso(d), '');
  for (const p of players) {
    await notifyPlayer(env, ctx.mode, p.uid, 'extra_session', gameKey, 'An extra session was added', 'An extra session of ' + game.title + ' was added for ' + w.day + '. You are charged for it if you play, and you can skip it up to 1 hour before.');
  }
  return json({ ok: true, ts: iso(d), playing: players.length }, 200, corsHeaders);
}

// Takes an extra session away again, as long as nobody has been charged for it yet.
async function adminSessionRemove(ctx) {
  const { env, body, gameKey, corsHeaders } = ctx;
  const d = new Date(String(body.ts || ''));
  if (isNaN(d.getTime())) return json({ error: 'Missing session.' }, 400, corsHeaders);
  const ts = iso(d);
  const row = await env.DB.prepare('SELECT 1 AS x FROM extra_sessions WHERE mode=? AND game=? AND session_ts=?').bind(ctx.mode, gameKey, ts).first();
  if (!row) return json({ error: 'That is not an extra session.' }, 404, corsHeaders);
  if (d.getTime() <= Date.now()) return json({ error: 'That session has already started.' }, 409, corsHeaders);
  const charged = await env.DB.prepare('SELECT 1 AS x FROM charges WHERE mode=? AND game=? AND session_ts=?').bind(ctx.mode, gameKey, ts).first();
  if (charged) return json({ error: 'Players were already charged for this session, so it cannot be removed.' }, 409, corsHeaders);
  const skipped = new Set((await env.DB.prepare('SELECT uid FROM skips WHERE mode=? AND game=? AND session_ts=?').bind(ctx.mode, gameKey, ts).all()).results.map((r) => r.uid));
  await env.DB.prepare('DELETE FROM extra_sessions WHERE mode=? AND game=? AND session_ts=?').bind(ctx.mode, gameKey, ts).run();
  await env.DB.prepare('DELETE FROM skips WHERE mode=? AND game=? AND session_ts=?').bind(ctx.mode, gameKey, ts).run();
  await env.DB.prepare('DELETE FROM reminders WHERE mode=? AND game=? AND session_ts=?').bind(ctx.mode, gameKey, ts).run();
  const w = when(ts, '');
  for (const p of await activePlayers(ctx)) {
    if (skipped.has(p.uid)) continue;
    await notifyPlayer(env, ctx.mode, p.uid, 'extra_session_removed', gameKey, 'An extra session was cancelled', 'The extra session of ' + ctx.game.title + ' on ' + w.day + ' was cancelled. You will not be charged for it.');
  }
  return json({ ok: true }, 200, corsHeaders);
}

// The price of a whole group (one table). Most specific wins: a player's own price, then this group's price
// (game_prices), then the campaign's price. A row with a future date is a change waiting to start.
async function groupPricing(env, mode, gameKey, game, now) {
  const campaignPrice = game.campaignPrice != null ? game.campaignPrice : game.price;
  const lock = iso(new Date(now.getTime() + PRICE_NOTICE_MS));
  // Changes waiting to start. One that starts within 24 hours is locked in: it can no longer be cancelled.
  const waiting = (game.priceSteps || []).filter((s) => s.from > iso(now))
    .map((s) => ({ price: s.price > 0 ? s.price : campaignPrice, from: s.from, locked: s.from < lock }));
  return { price: game.price, campaignPrice, custom: game.price !== campaignPrice, pending: waiting[0] || null, waiting, noticeHours: PRICE_NOTICE_MS / HOUR_MS };
}

// A price can only change for a session that is at least this far away. Closer than that, players can no
// longer be told in good time, so the price they were expecting stands.
const PRICE_NOTICE_MS = 24 * HOUR_MS;

// The first session a new price may start with, or null when there is none.
async function firstPriceSession(env, mode, gameKey, game, now) {
  const d = (await upcomingFor(env, mode, gameKey, game, new Date(now.getTime() + PRICE_NOTICE_MS - 1), 1))[0];
  return d ? iso(d) : null;
}

const money = (n) => '$' + (Number.isInteger(n) ? n : n.toFixed(2));

// Tells players about a new price, on the site and by email. uid = just that one player; without it, everyone
// in the group who pays the group's price (someone on their own price is not affected by a group change).
async function tellPlayersAboutPrice(ctx, { oldPrice, newPrice, from, uid = null, cancelled = false }) {
  const { env, gameKey, game } = ctx;
  const players = (await env.DB.prepare(
    `SELECT p.uid, p.email, p.seats, COALESCE(NULLIF(pr.name, ''), p.name) AS name, pr.tz FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid
     WHERE p.mode=? AND p.game=? AND p.status='active' AND ${uid ? 'p.uid=?' : 'p.price_override IS NULL'}`)
    .bind(ctx.mode, gameKey, ...(uid ? [uid] : [])).all()).results;
  const who = game.owner ? 'Your Game Master' : 'Ash';
  const title = cancelled ? 'Price change cancelled' : 'The price of your game is changing';
  for (const p of players) {
    const day = from ? when(from, p.tz).day : '';
    const text = cancelled
      ? `The planned price change for ${game.title} was cancelled. Your price stays ${money(newPrice)} per session.`
      : `${who} is changing the price of ${game.title} from ${money(oldPrice)} to ${money(newPrice)} per session${seatsOf(p) > 1 ? ' for each seat' : ''}, starting with the session on ${day}. Every session before that stays at ${money(oldPrice)}.`;
    await notifyPlayer(env, ctx.mode, p.uid, 'price_changed', gameKey, title, text);
    if (ctx.mode === 'live' && ctx.sendEmail && p.email) {
      try {
        await ctx.sendEmail(env, p.email, cancelled ? `The price of ${game.title} is not changing` : `New price for ${game.title}`,
          priceEmailHtml({ name: p.name, who, game, gameKey, oldPrice, newPrice, seats: seatsOf(p), from, tz: p.tz, cancelled }));
      } catch (err) { console.error('price email failed', p.uid, err && err.message); }
    }
  }
  return players.length;
}

// Sets this group's price (or puts it back on the campaign price with price null), starting with the first
// session at least 24 hours away or a later one. Only one change can be waiting at a time: a new one replaces
// the old, unless the old one is already locked in.
async function adminGamePrice(ctx) {
  const { env, body, gameKey, corsHeaders } = ctx;
  const now = new Date();
  let price = null;
  if (body.price !== null && body.price !== undefined) {
    price = Math.round(Number(body.price) * 100) / 100;
    if (!(price >= 5) || price > 10000) return json({ error: 'The price has to be at least $5.' }, 400, corsHeaders);
  }
  const game = (await loadGames(env, true))[gameKey] || ctx.game;
  const campaignPrice = game.campaignPrice != null ? game.campaignPrice : game.price;
  const newPrice = price == null ? campaignPrice : price;
  const lock = iso(new Date(now.getTime() + PRICE_NOTICE_MS));
  const anyone = await activeCount(env, ctx.mode, gameKey);
  let from = String(body.from || 'now');
  if (from === 'now') {
    // Nobody booked yet: nobody to warn, so it simply changes.
    from = anyone ? await firstPriceSession(env, ctx.mode, gameKey, game, now) : iso(now);
    if (!from) return json({ error: 'There is no session at least 24 hours away, so the price can no longer change.' }, 409, corsHeaders);
  } else {
    const ok = (await upcomingFor(env, ctx.mode, gameKey, game, now, 8)).some((d) => iso(d) === from);
    if (!ok) return json({ error: 'Pick one of the upcoming sessions to start with.' }, 400, corsHeaders);
    if (anyone && from < lock) return json({ error: 'That session starts in less than 24 hours, so its price can no longer change. Pick a later one.' }, 409, corsHeaders);
  }
  const cut = anyone ? lock : iso(now);
  const steps = game.priceSteps || [];
  const kept = steps.filter((s) => s.from < cut);
  const oldPrice = priceAt({ ...game, priceSteps: kept }, from);
  if (newPrice === oldPrice && kept.length === steps.length) return json({ ok: true, unchanged: true }, 200, corsHeaders);
  await env.DB.prepare('DELETE FROM game_prices WHERE mode=? AND game=? AND from_ts>=?').bind(ctx.mode, gameKey, cut).run();
  await env.DB.prepare('INSERT OR REPLACE INTO game_prices (mode, game, from_ts, price, created_at) VALUES (?,?,?,?,?)').bind(ctx.mode, gameKey, from, price, iso(now)).run();
  await loadGames(env, true);
  await tellPlayersAboutPrice({ ...ctx, game }, { oldPrice, newPrice, from, cancelled: newPrice === oldPrice });
  return json({ ok: true, price: newPrice, from }, 200, corsHeaders);
}

async function adminGamePriceCancel(ctx) {
  const { env, body, gameKey, game, corsHeaders } = ctx;
  const from = String(body.from || '');
  const now = new Date();
  if (from > iso(now) && from < iso(new Date(now.getTime() + PRICE_NOTICE_MS)) && await activeCount(env, ctx.mode, gameKey)) {
    return json({ error: 'That session starts in less than 24 hours, so its price can no longer change.' }, 409, corsHeaders);
  }
  const r = await env.DB.prepare('DELETE FROM game_prices WHERE mode=? AND game=? AND from_ts=? AND from_ts>?').bind(ctx.mode, gameKey, from, iso(now)).run();
  if (!r.meta || r.meta.changes < 1) return json({ error: 'That change has already started or was already cancelled.' }, 409, corsHeaders);
  const fresh = (await loadGames(env, true))[gameKey] || game;
  const stays = priceAt(fresh, from);
  await tellPlayersAboutPrice(ctx, { oldPrice: stays, newPrice: stays, from, cancelled: true });
  return json({ ok: true }, 200, corsHeaders);
}

// The campaign's own price was edited (campaign form, see content.js). Every group that follows it and has
// players keeps the old price until its first session at least 24 hours away, and those players are told.
// Call it BEFORE saving the new campaign price. Returns { error } when it is too late, or a list of who to
// tell once the save went through (pass it to announceCampaignPrice).
export async function planCampaignPrice(env, slug, newPrice) {
  const mode = cfg(env).mode;
  const now = new Date();
  const lock = iso(new Date(now.getTime() + PRICE_NOTICE_MS));
  const games = await loadGames(env, true);
  const plan = [];
  for (const [gameKey, game] of Object.entries(games)) {
    if (slugOfKey(gameKey) !== slug || !(await activeCount(env, mode, gameKey))) continue;
    const steps = game.priceSteps || [];
    const last = steps[steps.length - 1];
    const follows = !last || !(last.price > 0);
    const waiting = follows ? steps.find((s) => s.from >= lock && !(s.price > 0)) : null;
    const from = follows ? (waiting ? waiting.from : await firstPriceSession(env, mode, gameKey, game, now)) : null;
    if (follows && !from && (await upcomingFor(env, mode, gameKey, game, now, 1)).length) {
      return { error: 'The next session starts in less than 24 hours, so the price can no longer change.' };
    }
    plan.push({ gameKey, game, from, waiting: !!waiting, oldPrice: from ? priceAt(game, iso(new Date(new Date(from).getTime() - 1))) : null, newPrice, first: !steps.some((s) => s.from <= iso(now)) });
  }
  for (const g of plan) {
    // Write the old price down wherever "the campaign price" was meant, so changing the campaign cannot reach it.
    await env.DB.prepare('UPDATE game_prices SET price=? WHERE mode=? AND game=? AND price IS NULL AND from_ts<?')
      .bind(g.game.campaignPrice, mode, g.gameKey, g.from && !g.waiting ? g.from : g.from || '9999').run();
    if (g.first) {
      await env.DB.prepare('INSERT OR IGNORE INTO game_prices (mode, game, from_ts, price, created_at) VALUES (?,?,?,?,?)')
        .bind(mode, g.gameKey, iso(new Date(now.getTime() - 5 * DAY_MS)), g.game.campaignPrice, iso(now)).run();
    }
    if (g.from && !g.waiting) {
      await env.DB.prepare('INSERT OR REPLACE INTO game_prices (mode, game, from_ts, price, created_at) VALUES (?,?,?,NULL,?)').bind(mode, g.gameKey, g.from, iso(now)).run();
    }
  }
  return { tell: plan.filter((g) => g.from && g.oldPrice !== newPrice) };
}
export async function announceCampaignPrice(env, sendEmail, tell) {
  await loadGames(env, true);
  for (const g of tell) {
    await tellPlayersAboutPrice({ env, sendEmail, mode: cfg(env).mode, gameKey: g.gameKey, game: g.game }, { oldPrice: g.oldPrice, newPrice: g.newPrice, from: g.from });
  }
}
export const DEFAULT_SESSION_PRICE = SESSION_PRICE;

// Gives a player more seats (or fewer). They pay their price for each seat, from their next session on.
async function adminPlayerSeats(ctx) {
  const { env, body, gameKey, game, corsHeaders } = ctx;
  const uid = String(body.uid || '');
  const player = await getPlayer(ctx, uid);
  if (!player || player.status !== 'active') return json({ error: 'That player is not in this game.' }, 404, corsHeaders);
  const n = Number(body.seats);
  if (!Number.isInteger(n) || n < 1 || n > MAX_SEATS) return json({ error: 'Pick a number of seats from 1 up.' }, 400, corsHeaders);
  const had = seatsOf(player);
  if (n === had) return json({ ok: true, unchanged: true }, 200, corsHeaders);
  if (n > had) {
    const seats = seatInfo(game, await activeCount(env, ctx.mode, gameKey));
    if (seats.open < n - had) return json({ error: 'There is no open seat to add.' }, 409, corsHeaders);
  }
  await env.DB.prepare('UPDATE players SET seats=? WHERE mode=? AND game=? AND uid=?').bind(n, ctx.mode, gameKey, uid).run();
  const who = game.owner ? 'Your DM' : 'Ash';
  const unit = player.price_override != null ? player.price_override : game.price;
  const total = Math.round(unit * n * 100) / 100;
  await notifyPlayer(env, ctx.mode, uid, 'seats_changed', gameKey, n === 1 ? 'You are back to one seat' : `You now have ${n} seats`,
    n === 1 ? `${who} set you back to one seat in ${game.title}. From your next session you pay $${unit}.`
      : `${who} gave you ${n} seats in ${game.title}. From your next session you pay $${unit} for each seat, $${total} in total.`);
  return json({ ok: true, seats: n }, 200, corsHeaders);
}

// Changes what ONE player pays per session, from their next session on. Past charges are never touched.
// price null puts them back on the game's standard price. Locked from 24 hours before a session they are
// playing until that session has been charged, the same rule as every other price.
async function adminPlayerPrice(ctx) {
  const { env, body, gameKey, game, corsHeaders } = ctx;
  const uid = String(body.uid || '');
  const player = await getPlayer(ctx, uid);
  if (!player || player.status !== 'active') return json({ error: 'That player is not in this game.' }, 404, corsHeaders);
  let price = null;
  if (body.price !== null && body.price !== undefined) {
    price = Math.round(Number(body.price) * 100) / 100;
    if (!(price >= 5) || price > 10000) return json({ error: 'The price has to be at least $5.' }, 400, corsHeaders);
    if (price === game.price) price = null;
  }
  const at = new Date();
  const skips = new Set((await env.DB.prepare('SELECT session_ts FROM skips WHERE mode=? AND game=? AND uid=?').bind(ctx.mode, gameKey, uid).all()).results.map((r) => r.session_ts));
  const plays = (d) => !skips.has(iso(d)) && iso(d) > player.joined_at;
  const near = (await sessionsFor(env, ctx.mode, gameKey, game, new Date(at.getTime() - CHARGE_DELAY_MS - 10 * 60 * 1000), new Date(at.getTime() + PRICE_NOTICE_MS - 1))).filter(plays);
  const busy = [];
  for (const d of near) {
    if (!(await env.DB.prepare('SELECT 1 AS x FROM charges WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(ctx.mode, gameKey, uid, iso(d)).first())) busy.push(d);
  }
  if (busy.length) {
    return json({ error: 'Their next session starts in less than 24 hours (or just started), so its price can no longer change. You can change it about an hour after that session starts, once it has been charged.' }, 409, corsHeaders);
  }
  const oldUnit = player.price_override != null ? player.price_override : game.price;
  await env.DB.prepare('UPDATE players SET price_override=? WHERE mode=? AND game=? AND uid=?').bind(price, ctx.mode, gameKey, uid).run();
  const next = (await upcomingFor(env, ctx.mode, gameKey, game, at, 26)).find(plays);
  const newUnit = price == null ? (next ? priceAt(game, iso(next)) : game.price) : price;
  if (newUnit !== oldUnit && next) await tellPlayersAboutPrice(ctx, { oldPrice: oldUnit, newPrice: newUnit, from: iso(next), uid });
  return json({ ok: true, price }, 200, corsHeaders);
}

async function adminRemove(ctx) {
  const { env, body, gameKey, game, corsHeaders } = ctx;
  const uid = String(body.uid || '');
  await env.DB.prepare("UPDATE players SET status='left', left_at=? WHERE mode=? AND game=? AND uid=?").bind(iso(new Date()), ctx.mode, gameKey, uid).run();
  await notifyPlayer(env, ctx.mode, uid, 'removed', gameKey, 'You were removed from a game', game.owner
    ? `Your DM removed you from ${game.title}. You will not be charged again. Message your DM if this was not expected.`
    : `Ash removed you from ${game.title}. You will not be charged again. Message Ash if this was not expected.`);
  return json({ ok: true }, 200, corsHeaders);
}

// -------------------------------------------------------- the charging timer

export async function runCharges(env, sendEmail) {
  const mode = env.CHARGING_MODE || 'off';
  if (mode === 'off') return { skipped: 'charging is off' };
  const c = cfg(env);
  const now = new Date();
  const report = { charged: 0, pending: 0, failed: 0, wouldCharge: 0, checked: 0 };

  // If the schedule cannot be read, do nothing this round rather than guess.
  let allGames;
  try { allGames = await loadGames(env, true); } catch (err) { return { skipped: 'could not read the schedule: ' + err.message }; }

  for (const [gameKey, game] of Object.entries(allGames)) {
    // account stays undefined for a Stripe GM on purpose -- every Stripe GM is 'recipient'-kind,
    // meaning "charge the platform's own account, no Stripe-Account header", so readiness below
    // has to check sk itself, never account's truthiness.
    let account, stripeKind = null;
    if (game.provider === 'stripe') {
      const sk = await stripeAccountKind(env, game);
      if (!sk) continue; // a Game Master whose payouts are not ready is never charged, and never through Ash's account
      stripeKind = sk.kind;
    } else {
      account = await accountFor(env, game);
      if (!account) continue; // a Game Master whose payouts are not ready is never charged, and never through Ash's account
    }
    const players = (await env.DB.prepare("SELECT * FROM players WHERE mode=? AND game=? AND status='active'").bind(c.mode, gameKey).all()).results;
    // Only sessions that started at least CHARGE_DELAY_MS ago are charged, so nobody pays for a game that never got going.
    const windowFrom = new Date(now.getTime() - CATCH_UP_MS - CHARGE_DELAY_MS);
    const windowTo = new Date(now.getTime() - CHARGE_DELAY_MS);
    const sessions = (await sessionsFor(env, c.mode, gameKey, game, windowFrom, windowTo)).map(iso);
    // Extra sessions have their own fixed timestamp in extra_sessions and can legitimately
    // land close to the weekly one, so the recomputed-schedule guard below must leave them alone.
    const extraSet = new Set((await extraBetween(env, c.mode, gameKey, windowFrom, windowTo)).map(iso));

    // A NEW charge needs both: Ash has started the game (and the session is after
    // that moment), and enough players are playing that session. Charges that
    // already exist (retries, pending checks) carry on regardless.
    const gs = await gameState(env, c.mode, gameKey);
    const canStart = new Map();
    for (const ts of sessions) {
      let ok = gs.running && ts > gs.startedAt;
      if (ok) {
        const playing = await playingCount(env, c.mode, gameKey, game, ts, true);
        ok = playing >= game.chargeMin;
        if (!ok) console.log(`${gameKey} ${ts}: only ${playing} playing and ${game.chargeMin} needed, so nobody is charged`);
      }
      canStart.set(ts, ok);
    }

    for (const p of players) {
      // Same case as cardNeeded in doStatus: no Stripe card saved yet, so there is nothing to charge and
      // nothing is attempted (no failed-payment notice for something that is not the player's fault).
      if (game.provider === 'stripe' && p.provider !== 'stripe') { console.log(gameKey + ': ' + p.email + ' has not added a card since this game moved to Stripe, so is not charged'); continue; }
      for (const ts of sessions) {
        // Never charge for a session that started before the player joined.
        if (ts <= p.joined_at) continue;
        const skipped = await env.DB.prepare('SELECT 1 AS x FROM skips WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(c.mode, gameKey, p.uid, ts).first();
        if (skipped) continue;
        const existing = await env.DB.prepare('SELECT 1 AS x FROM charges WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(c.mode, gameKey, p.uid, ts).first();
        if (!existing && !canStart.get(ts)) continue;

        // The weekly/biweekly schedule may have been edited since this player was last
        // charged, recomputing this same real session at a new timestamp. If a charge
        // already exists for this player and game within a few days of this one, this is
        // that same session seen again under its new time -- never charge it a second time.
        // (Extra sessions have their own fixed, never-recomputed timestamp, so a genuinely
        // nearby extra session is never mistaken for this.)
        if (!existing && !extraSet.has(ts)) {
          const nearby = await env.DB.prepare(
            'SELECT 1 AS x FROM charges WHERE mode=? AND game=? AND uid=? AND session_ts<>? AND session_ts BETWEEN ? AND ?')
            .bind(c.mode, gameKey, p.uid, ts, iso(new Date(new Date(ts).getTime() - SAME_SESSION_MS)), iso(new Date(new Date(ts).getTime() + SAME_SESSION_MS))).first();
          if (nearby) { console.log(`${gameKey} ${ts}: skipping, ${p.email} already has a charge within a few days of this time`); continue; }
        }

        report.checked++;
        // The price this session had, not today's: see priceAt.
        let g = playerGame(gameAt(game, ts), p);
        let pfCents = playerFeeCents(g);

        if (mode === 'dry') { report.wouldCharge++; console.log(`[dry] would charge ${p.email} $${g.price} for ${gameKey} ${ts}`); continue; }

        await env.DB.prepare("INSERT OR IGNORE INTO charges (mode, game, uid, session_ts, status, amount, provider, stripe_kind, player_fee_cents, updated_at) VALUES (?,?,?,?, 'new', ?,?,?,?,?)")
          .bind(c.mode, gameKey, p.uid, ts, g.price, g.provider || 'whop', stripeKind, pfCents || null, iso(now)).run();
        const row = await env.DB.prepare('SELECT * FROM charges WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(c.mode, gameKey, p.uid, ts).first();

        // Every later try asks for exactly what the first one did, even if a price changed in between.
        if (row.amount !== g.price) g = { ...g, price: row.amount };
        pfCents = row.player_fee_cents || 0;

        if (['paid', 'refunded', 'failed_final', 'unknown'].includes(row.status)) continue;
        if (row.status === 'pending') { await reconcile(env, c, row, sendEmail, p, g); continue; }
        if (row.status === 'failed') {
          if (row.attempts >= MAX_ATTEMPTS) {
            await env.DB.prepare("UPDATE charges SET status='failed_final', updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?").bind(iso(now), c.mode, gameKey, p.uid, ts).run();
            await notify(env, sendEmail, c.mode, 'gave_up', gameKey, `Charge gave up: ${p.name || p.email}`, `${p.name || ''} (${p.email}) could not be charged for ${game.title}, session ${fmtUtc(ts)}, after ${MAX_ATTEMPTS} tries. Use "Try again" on your admin page once they fix their card.`);
            continue;
          }
          if (row.last_attempt_at && now.getTime() - new Date(row.last_attempt_at).getTime() < RETRY_GAP_MS) continue;
        }

        // Claim the charge. Only one run can win this update, so a double-run
        // of the timer can never charge the same player twice. payment_id is cleared so that, if this
        // run stops halfway, the check on it never reads an earlier declined payment's answer instead.
        const claim = await env.DB.prepare(
          "UPDATE charges SET status='pending', payment_id=NULL, attempts=attempts+1, last_attempt_at=?, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=? AND status=?")
          .bind(iso(now), iso(now), c.mode, gameKey, p.uid, ts, row.status).run();
        if (!claim.meta || claim.meta.changes !== 1) continue;

        const key = chargeKey(c.mode, gameKey, p.uid, ts);
        // A Stripe charge has no connected account at all -- it lands on the platform's own
        // balance in full, GM and fee together, so no application_fee_amount is sent here; the
        // GM's own share is carved out and sent on to them separately, see recipientOwed below.
        // A brand-new GM's player_fee_cents rides along on top of g.price itself (never carved
        // out of it afterward, see playerFeeCents above) -- the player is simply charged more.
        const r = g.provider === 'stripe'
          ? await chargeStripe(env, account, p.stripe_customer_id, p.stripe_payment_method_id, Math.round(g.price * 100 + pfCents) / 100, undefined, { charge_key: key, uid: p.uid, game: gameKey, session_ts: ts }, row.stripe_try || 0)
          : await whop(env, '/payments', {
              method: 'POST',
              body: JSON.stringify({
                account_id: account,
                member_id: p.member_id,
                payment_method_id: p.payment_method_id,
                plan: {
                  currency: 'usd',
                  plan_type: 'one_time',
                  initial_price: g.price,
                  title: 'Ash Tabletop game session',
                  ...(g.owner ? gmPlanExtras(g) : {}),
                },
                metadata: { charge_key: key, uid: p.uid, game: gameKey, session_ts: ts },
              }),
            }, key);
        await settle(env, c, sendEmail, p, g, gameKey, ts, r, { pfCents, last: row.attempts + 1 >= MAX_ATTEMPTS });
        const outcome = r.ok ? classify(r.data) : 'failed';
        if (outcome === 'paid') report.charged++; else if (outcome === 'pending') report.pending++; else report.failed++;
      }
    }
  }
  return report;
}

// The other half of a 'recipient' GM's own charges above: their share (price minus Ash
// Tabletop's 5%) sits in the platform's own balance right alongside the fee, same as it would in
// their own Stripe dashboard on the other path -- never sent out on its own. Only the GM's own
// deliberate withdraw (below) ever moves it, so a refund can still come straight out of it right
// up until that moment, exactly the same safety a normal balance already gives for free.
const RECIPIENT_WITHDRAW_MIN_CENTS = 2500; // $25 -- below this a transfer is mostly fees

// Same 5% the platform keeps from a tip to another Game Master (see TIP_FEE_RATE in tip.js --
// duplicated here rather than imported, same as PLATFORM_FEE_RATE above being its own constant
// for session payments: two different kinds of payment, each with its own fee rate to tune).
const TIP_FEE_RATE = 0.05;
function tipFee(amount) {
  const fee = Math.round(amount * TIP_FEE_RATE * 100) / 100;
  return fee > 0 && fee < amount ? fee : null;
}

// What is left of a payment after any partial refund. A Game Master's share, and Ash Tabletop's 5%, are
// worked out from this, so money that went back to the player is never paid out to anyone.
const keptAmount = (row) => Math.max(0, Math.round((row.amount - (row.refunded_amount || 0)) * 100) / 100);

// Every one of a GM's own unpaid 'recipient' charges AND tips, with the running total of what Ash
// Tabletop's share has already been carved out of, so this is exactly what would reach their bank.
// `cents` is everything a recipient GM is genuinely owed; `availableCents`/`availableRows` is the
// subset of that whose own Stripe balance transaction has actually cleared (available_on already
// passed) -- the only part a withdraw can really move right now. A row with no available_on yet
// (still waiting on backfillStripeFees to catch up) is treated as not yet available, never as
// already-clear, so this never shows a bigger "ready" number than Stripe itself would confirm.
//
// That per-row date is still only an estimate, though -- Stripe's own real, account-wide
// settlement can lag behind it. So before this returns, it also asks Stripe directly (every single
// call, never cached) how much is genuinely liquid right now across the two pots a withdraw can
// draw from, and trims the "available" side down to fit if our own bookkeeping is ahead of that --
// never splitting a single row, just leaving some of them for next time. This is what keeps "ready
// to withdraw" always a live reflection of Stripe's own truth, not a locally-cached guess.
async function recipientOwed(env, ownerUid) {
  const rows = (await env.DB.prepare(
    "SELECT mode, game, uid, session_ts, amount, refunded_amount, stripe_fee_cents, stripe_available_on FROM charges WHERE provider='stripe' AND stripe_kind='recipient' AND status='paid' AND stripe_recipient_paid_at IS NULL"
  ).all()).results;
  const tipRows = (await env.DB.prepare(
    "SELECT id, gm_slug, amount, stripe_fee_cents, stripe_available_on FROM tips WHERE provider='stripe' AND stripe_kind='recipient' AND status='paid' AND stripe_recipient_paid_at IS NULL AND gm_uid=?"
  ).bind(ownerUid).all()).results;
  if (!rows.length && !tipRows.length) return { cents: 0, rows: [], availableCents: 0, availableRows: [] };
  let allGames = {};
  if (rows.length) { try { allGames = await loadGames(env, true); } catch { return { cents: 0, rows: [], availableCents: 0, availableRows: [] }; } }
  const now = Math.floor(Date.now() / 1000);
  let cents = 0, availableCents = 0;
  const mine = [], availableMine = [];
  const add = (row, platformCut, source) => {
    const stripeCut = Number.isInteger(row.stripe_fee_cents) ? row.stripe_fee_cents : 0;
    const net = Math.max(0, Math.round(keptAmount(row) * 100) - platformCut - stripeCut);
    const withNet = { ...row, netCents: net, source };
    cents += net;
    mine.push(withNet);
    if (Number.isInteger(row.stripe_available_on) && row.stripe_available_on <= now) {
      availableCents += net;
      availableMine.push(withNet);
    }
  };
  for (const row of rows) {
    const game = allGames[row.game];
    const uid = (game && game.owner) || env.ADMIN_UID;
    if (uid !== ownerUid) continue;
    // Ash's own games have no other Game Master to split with -- she is both the GM and the
    // platform, so nothing is carved out of her own sessions the way another GM's 5% is.
    // Either way, Stripe's own real processing fee on this exact charge (not an estimate) always
    // comes off the session price itself, never out of the platform's own pocket.
    add(row, uid === env.ADMIN_UID ? 0 : Math.round((platformFee(keptAmount(row)) || 0) * 100), 'charge');
  }
  for (const row of tipRows) {
    // A tip for Ash herself (gm_slug 'ash') goes to her in full, same exemption tip.js's own fee
    // math already gives -- nobody else can own that slug, so this can never miss a real GM's cut.
    add(row, row.gm_slug === 'ash' ? 0 : Math.round((tipFee(row.amount) || 0) * 100), 'tip');
  }
  if (availableCents > 0) {
    const liquid = await platformLiquidCents(env);
    if (liquid < availableCents) {
      let remaining = Math.max(0, liquid);
      const trimmed = [];
      for (const row of availableMine) {
        if (row.netCents > remaining) continue; // doesn't fit yet -- leave it for next time
        trimmed.push(row);
        remaining -= row.netCents;
      }
      availableMine.length = 0;
      availableMine.push(...trimmed);
      availableCents = trimmed.reduce((n, r) => n + r.netCents, 0);
    }
  }
  return { cents, rows: mine, availableCents, availableRows: availableMine };
}

// The one figure the "other GMs' fees" sweep must never touch: every cent still owed to ANY
// recipient-kind GM (every owner, Ash's own games included), none of which has reached their bank
// yet. The platform's own 5% is never part of this -- that carve-out already happens per row in
// recipientOwed above, the same way, just summed here across every owner instead of one. Whatever
// is left in the shared Stripe balance once this amount is set aside is genuinely free platform
// revenue, safe to forward; anything less than that was never other GMs' fees to begin with.
export async function allRecipientsOwedCents(env) {
  const rows = (await env.DB.prepare(
    "SELECT game, amount, refunded_amount, stripe_fee_cents FROM charges WHERE provider='stripe' AND stripe_kind='recipient' AND status='paid' AND stripe_recipient_paid_at IS NULL"
  ).all()).results;
  const tipRows = (await env.DB.prepare(
    "SELECT gm_slug, amount, stripe_fee_cents FROM tips WHERE provider='stripe' AND stripe_kind='recipient' AND status='paid' AND stripe_recipient_paid_at IS NULL"
  ).all()).results;
  if (!rows.length && !tipRows.length) return 0;
  let allGames = {};
  if (rows.length) { try { allGames = await loadGames(env, true); } catch { return 0; } }
  let cents = 0;
  for (const row of rows) {
    const game = allGames[row.game];
    const uid = (game && game.owner) || env.ADMIN_UID;
    const platformCut = uid === env.ADMIN_UID ? 0 : Math.round((platformFee(keptAmount(row)) || 0) * 100);
    const stripeCut = Number.isInteger(row.stripe_fee_cents) ? row.stripe_fee_cents : 0;
    cents += Math.max(0, Math.round(keptAmount(row) * 100) - platformCut - stripeCut);
  }
  for (const row of tipRows) {
    const platformCut = row.gm_slug === 'ash' ? 0 : Math.round((tipFee(row.amount) || 0) * 100);
    const stripeCut = Number.isInteger(row.stripe_fee_cents) ? row.stripe_fee_cents : 0;
    cents += Math.max(0, Math.round(row.amount * 100) - platformCut - stripeCut);
  }
  return cents;
}

// A charge's real Stripe fee is often not back from Stripe yet the instant it's charged (the
// balance transaction can land a few seconds to a minute later), so this re-checks any charge
// still missing it and fills the real number in. Runs automatically every 5 minutes (see
// scheduled() in index.js) so a balance never sits showing an un-feed, inflated number for long;
// also callable by hand (the admin 'backfill-fees' action below) for anything from before this
// existed. Safe to run repeatedly -- it only ever touches rows still missing the number.
export async function backfillStripeFees(env) {
  const rows = (await env.DB.prepare(
    "SELECT mode, game, uid, session_ts, payment_id FROM charges WHERE provider='stripe' AND status='paid' AND (stripe_fee_cents IS NULL OR stripe_available_on IS NULL) AND payment_id IS NOT NULL"
  ).all()).results;
  const tipRows = (await env.DB.prepare(
    "SELECT id, payment_id FROM tips WHERE provider='stripe' AND status='paid' AND (stripe_fee_cents IS NULL OR stripe_available_on IS NULL) AND payment_id IS NOT NULL"
  ).all()).results;
  if (!rows.length && !tipRows.length) return { checked: 0, fixed: [] };
  const fixed = [];
  for (const row of rows) {
    // No connected account to scope to -- every Stripe charge is a 'recipient' charge.
    const r = await getStripeIntent(env, undefined, row.payment_id);
    if (!r.ok || !r.data) continue;
    const cents = Number.isInteger(r.data.stripeFeeCents) ? r.data.stripeFeeCents : null;
    const availableOn = Number.isInteger(r.data.availableOn) ? r.data.availableOn : null;
    if (cents == null && availableOn == null) continue;
    await env.DB.prepare('UPDATE charges SET stripe_fee_cents=COALESCE(?, stripe_fee_cents), stripe_available_on=COALESCE(?, stripe_available_on) WHERE mode=? AND game=? AND uid=? AND session_ts=?')
      .bind(cents, availableOn, row.mode, row.game, row.uid, row.session_ts).run();
    fixed.push({ game: row.game, uid: row.uid, session_ts: row.session_ts, stripeFeeCents: cents, availableOn });
  }
  for (const row of tipRows) {
    const r = await getStripeIntent(env, undefined, row.payment_id);
    if (!r.ok || !r.data) continue;
    const cents = Number.isInteger(r.data.stripeFeeCents) ? r.data.stripeFeeCents : null;
    const availableOn = Number.isInteger(r.data.availableOn) ? r.data.availableOn : null;
    if (cents == null && availableOn == null) continue;
    await env.DB.prepare('UPDATE tips SET stripe_fee_cents=COALESCE(?, stripe_fee_cents), stripe_available_on=COALESCE(?, stripe_available_on) WHERE id=?')
      .bind(cents, availableOn, row.id).run();
    fixed.push({ tip: row.id, stripeFeeCents: cents, availableOn });
  }
  return { checked: rows.length + tipRows.length, fixed };
}

// A 'recipient' GM's own balance and withdraw button -- the mirror, for their side, of the
// admin's own "send it to me" button in stripe.js's platform-balance/platform-forward. Only ever
// moves money when the GM themselves asks, and only once they are owed at least the minimum.
export async function handleStripeRecipientPay(request, env, corsHeaders, origin, action, verify = verifyUser) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON body' }, 400, corsHeaders); }
  if (!body || !body.idToken) return json({ error: 'Please sign in again.' }, 401, corsHeaders);
  let user;
  try { user = await verify(env, body.idToken); } catch { return json({ error: 'Please sign in again.' }, 401, corsHeaders); }
  const st = await gmStatus(env, user.sub);
  if (!st.isGm) return json({ error: 'This is for Game Masters.' }, 403, corsHeaders);

  // Manual trigger for the same catch-up backfillStripeFees() now also runs automatically
  // every 5 minutes (see scheduled() in index.js) -- kept here for a one-off check by hand.
  if (action === 'backfill-fees') {
    if (!st.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
    const result = await backfillStripeFees(env);
    return json(result, 200, corsHeaders);
  }

  if (action === 'balance') {
    const { cents, availableCents } = await recipientOwed(env, user.sub);
    return json({ cents, availableCents, minimumCents: RECIPIENT_WITHDRAW_MIN_CENTS }, 200, corsHeaders);
  }

  if (action === 'withdraw') {
    const { availableCents, availableRows } = await recipientOwed(env, user.sub);
    if (availableCents < RECIPIENT_WITHDRAW_MIN_CENTS) {
      return json({ error: `You need at least $${(RECIPIENT_WITHDRAW_MIN_CENTS / 100).toFixed(2)} cleared and ready before you can withdraw.` }, 400, corsHeaders);
    }
    const recipientId = await gmStripeRecipientPayoutAccount(env, user.sub);
    if (!recipientId) return json({ error: 'Finish setting up your payout account first.' }, 400, corsHeaders);

    // Claim each row BEFORE calling Stripe, the same way runCharges claims a charge before paying
    // it: an UPDATE that only succeeds if the row is still unpaid. Two overlapping withdraw
    // requests (a double-click, a retried request) can then never both claim the same money, so
    // Stripe is never asked to pay the same earnings out twice. A row is either a session charge
    // or a tip (row.source, set by recipientOwed above), each its own table with its own key shape.
    const claimRow = (row, paidAt) => row.source === 'tip'
      ? env.DB.prepare("UPDATE tips SET stripe_recipient_paid_at=? WHERE id=? AND stripe_recipient_paid_at IS NULL").bind(paidAt, row.id).run()
      : env.DB.prepare("UPDATE charges SET stripe_recipient_paid_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=? AND stripe_recipient_paid_at IS NULL AND status='paid' AND refunded_amount=?").bind(paidAt, row.mode, row.game, row.uid, row.session_ts, row.refunded_amount).run();
    const releaseRow = (row) => row.source === 'tip'
      ? env.DB.prepare('UPDATE tips SET stripe_recipient_paid_at=NULL WHERE id=?').bind(row.id).run()
      : env.DB.prepare('UPDATE charges SET stripe_recipient_paid_at=NULL WHERE mode=? AND game=? AND uid=? AND session_ts=?').bind(row.mode, row.game, row.uid, row.session_ts).run();
    const now = iso(new Date());
    const claimed = [];
    let claimedCents = 0;
    for (const row of availableRows) {
      const claim = await claimRow(row, now);
      if (claim.meta && claim.meta.changes === 1) { claimed.push(row); claimedCents += row.netCents; }
    }
    if (claimedCents < RECIPIENT_WITHDRAW_MIN_CENTS) {
      // Someone else's concurrent withdraw already claimed this money first. Give back whatever
      // we did claim rather than strand it as "paid" when no payout for it actually happened.
      for (const row of claimed) await releaseRow(row);
      return json({ error: `You need at least $${(RECIPIENT_WITHDRAW_MIN_CENTS / 100).toFixed(2)} cleared and ready before you can withdraw.` }, 400, corsHeaders);
    }
    const result = await forwardToRecipient(env, recipientId, claimedCents, 'Ash Tabletop earnings', 'balance');
    if (!result.ok) {
      // The real Stripe payout never happened -- release the claim so this money isn't stuck
      // looking paid when the GM never actually received it.
      for (const row of claimed) await releaseRow(row);
      return json({ error: result.error }, 502, corsHeaders);
    }
    await env.DB.prepare('INSERT INTO withdrawals (mode, uid, kind, cents, created_at) VALUES (?,?,?,?,?)')
      .bind(cfg(env).mode, user.sub, 'recipient', claimedCents, now).run();
    return json({ cents: claimedCents }, 200, corsHeaders);
  }

  return json({ error: 'Not found' }, 404, corsHeaders);
}

async function settle(env, c, sendEmail, p, game, gameKey, ts, r, { pfCents = 0, last = false } = {}) {
  const now = iso(new Date());
  const d = r.data || {};
  const kind = r.ok ? classify(d) : 'failed';
  if (kind === 'paid') {
    await env.DB.prepare("UPDATE charges SET status='paid', payment_id=?, stripe_fee_cents=?, stripe_available_on=?, last_error=NULL, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?")
      .bind(d.id || null, Number.isInteger(d.stripeFeeCents) ? d.stripeFeeCents : null, Number.isInteger(d.availableOn) ? d.availableOn : null, now, c.mode, gameKey, p.uid, ts).run();
    return;
  }
  if (kind === 'pending' && d.id) {
    // Accepted but not settled yet. The timer will check on it next run.
    await env.DB.prepare("UPDATE charges SET payment_id=?, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?")
      .bind(d.id, now, c.mode, gameKey, p.uid, ts).run();
    return;
  }
  const cardDeclined = kind === 'failed' && (typeof d.declined === 'boolean' ? d.declined : !!d.id);
  const why = String(d.failure_message || (d.error && (d.error.message || d.error.type)) || `HTTP ${r.status}`).slice(0, 300);
  await env.DB.prepare("UPDATE charges SET status='failed', payment_id=COALESCE(?, payment_id), last_error=?, stripe_try=stripe_try+?, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?")
    .bind(d.id || null, (cardDeclined ? '' : 'System problem, not the card: ') + why, cardDeclined ? 1 : 0, now, c.mode, gameKey, p.uid, ts).run();
  if (cardDeclined) {
    const amount = Math.round(game.price * 100 + pfCents) / 100;
    await emailDeclined(env, c, sendEmail, p, game, gameKey, ts, amount, last);
    await notifyPlayer(env, c.mode, p.uid, 'declined', gameKey, 'Your card was declined', `We could not charge $${amount} for ${game.title}. Please update your card on your player page.`);
  }
  await notify(env, sendEmail, c.mode, 'charge_failed', gameKey, `Charge failed: ${p.name || p.email}`,
    `${p.name || ''} (${p.email}) could not be charged $${game.price} for ${game.title}, session ${fmtUtc(ts)}.\nReason: ${why}\n${cardDeclined ? 'The player was emailed to update their card.' + (last ? ' That was the last automatic try.' : ' It will retry automatically.') : 'This looks like a system problem, not the card. The player was NOT emailed.'}`);
}

async function emailDeclined(env, c, sendEmail, p, game, gameKey, ts, amount, last) {
  if (!sendEmail || c.mode !== 'live' || !p.email) return;
  try {
    await sendEmail(env, p.email, `Your card was declined for ${game.title}`,
      declinedEmailHtml({ name: p.name, game, gameKey, ts, tz: await playerTz(env, p.uid), amount, last }));
  } catch (err) { console.error('declined email failed', err && err.message); /* the failure is already recorded; the admin page shows it */ }
}

// A charge left "pending" (e.g. the Worker stopped mid-way). Ask Whop what
// really happened instead of guessing, so nobody is charged twice.
async function reconcile(env, c, row, sendEmail, p, game) {
  const now = new Date();
  const last = row.last_attempt_at ? new Date(row.last_attempt_at).getTime() : 0;
  if (now.getTime() - last < (row.payment_id ? 60 * 1000 : 10 * 60 * 1000)) return;
  if (row.payment_id) {
    // No connected account to scope to -- every Stripe charge is a 'recipient' charge.
    const r = game.provider === 'stripe' ? await getStripeIntent(env, undefined, row.payment_id) : await whop(env, `/payments/${row.payment_id}`);
    if (r.ok) {
      const d = r.data;
      const kind = classify(d);
      if (kind === 'paid') {
        await env.DB.prepare("UPDATE charges SET status='paid', last_error=NULL, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?").bind(iso(now), c.mode, row.game, row.uid, row.session_ts).run();
        return;
      }
      if (kind === 'failed') {
        const amount = Math.round(row.amount * 100 + (row.player_fee_cents || 0)) / 100;
        await env.DB.prepare("UPDATE charges SET status='failed', last_error=?, stripe_try=stripe_try+1, updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?").bind(String(d.failure_message || 'failed').slice(0, 300), iso(now), c.mode, row.game, row.uid, row.session_ts).run();
        await emailDeclined(env, c, sendEmail, p, game, row.game, row.session_ts, amount, row.attempts >= MAX_ATTEMPTS);
        await notifyPlayer(env, c.mode, p.uid, 'declined', row.game, 'Your card was declined', `We could not charge $${amount} for ${game.title}. Please update your card on your player page.`);
        await notify(env, sendEmail, c.mode, 'charge_failed', row.game, `Charge failed: ${p.name || p.email}`,
          `${p.name || ''} (${p.email}) was declined for ${game.title}, session ${fmtUtc(row.session_ts)}.\nReason: ${String(d.failure_message || 'declined').slice(0, 200)}\nThe player was emailed to update their card. It will retry automatically.`);
        return;
      }
    }
    return;
  }
  // No payment id was ever recorded: we cannot be sure whether money moved.
  // Flag it for Ash rather than risk a double charge.
  await env.DB.prepare("UPDATE charges SET status='unknown', last_error='Charge started but the result was not recorded. Check Whop before retrying.', updated_at=? WHERE mode=? AND game=? AND uid=? AND session_ts=?")
    .bind(iso(now), c.mode, row.game, row.uid, row.session_ts).run();
  await notify(env, sendEmail, c.mode, 'unknown', row.game, `Check Whop: ${p.name || p.email}`, `A charge for ${game.title}, session ${fmtUtc(row.session_ts)}, started but its result was not recorded. Check Whop before retrying, so nobody is charged twice.`);
}

function classify(d) {
  if (d && d.status === 'paid' && d.substatus !== 'failed') return 'paid';
  if (d && (d.substatus === 'failed' || d.failure_message)) return 'failed';
  return 'pending';
}

const KIND_ICON = { joined: 'New player', left: 'Player left', skipped_player: 'Player skipped', review: 'New review', new_account: 'New account', gm_application: 'GM application', charge_failed: 'Charge failed', gave_up: 'Charge gave up', unknown: 'Check Whop', reminder: 'Reminder sent' };

// Adds an entry to the notifications list in the admin page and, for real-money
// events, emails Ash at ADMIN_NOTIFY_EMAIL (a Worker secret, never in the site).
export async function notifyPlayer(env, mode, uid, kind, gameKey, title, body) {
  try {
    await env.DB.prepare('INSERT INTO notifications (created_at, mode, kind, game, title, body, read, uid) VALUES (?,?,?,?,?,?,0,?)')
      .bind(new Date().toISOString(), mode, kind, gameKey || null, String(title).slice(0, 200), String(body || '').slice(0, 1500), uid).run();
  } catch (err) { console.error('player notification not saved', err && err.message); }
}

export async function notify(env, sendEmail, mode, kind, gameKey, title, body) {
  try {
    await env.DB.prepare('INSERT INTO notifications (created_at, mode, kind, game, title, body, read) VALUES (?,?,?,?,?,?,0)')
      .bind(new Date().toISOString(), mode, kind, gameKey || null, String(title).slice(0, 200), String(body || '').slice(0, 1500)).run();
  } catch (err) { console.error('notification not saved', err && err.message); }
  const to = env.ADMIN_NOTIFY_EMAIL;
  if (mode !== 'live' || !to || !sendEmail) return;
  try {
    await sendEmail(env, to, title, adminEmailHtml(kind, title, body));
  } catch (err) { console.error('notification email failed', err && err.message); }
}

export function adminEmailHtml(kind, title, body) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#241a3d">
        <p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#9b6dff;font-weight:700">${escapeHtml(KIND_ICON[kind] || kind)}</p>
        <h2 style="margin:0 0 12px">${escapeHtml(title)}</h2>
        <p style="line-height:1.55">${escapeHtml(body || '').replace(/\n/g, '<br>')}</p>
        <p><a href="https://ashtabletop.com/admin.html" style="display:inline-block;background:#f2b84f;color:#241407;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:700">Open your admin page</a></p>
      </div>`;
}

function fmtUtc(ts) { return new Date(ts).toUTCString().replace(' GMT', ' UTC'); }

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ------------------------------------------------- time zones and skip emails

// Time zone abbreviation people recognize (AEST, EDT...) or "" when there is none.
function abbreviation(date, tz) {
  const raw = /^(GMT|UTC)[+\-−]/;
  for (const loc of ['en-US', 'en-GB', 'en-AU', 'en-NZ', 'en-CA', 'en-IN', 'en-ZA']) {
    try {
      const part = new Intl.DateTimeFormat(loc, { timeZone: tz, timeZoneName: 'short' }).formatToParts(date).find((p) => p.type === 'timeZoneName');
      if (part && !raw.test(part.value)) return part.value;
    } catch { /* try the next */ }
  }
  return '';
}

// "Saturday, October 3" and "9:00 PM AEST" for one person's own time zone.
export function when(ts, tz) {
  const d = new Date(ts);
  try {
    if (!tz) throw new Error('no zone');
    const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric' }).format(d);
    const time = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(d);
    const abbr = abbreviation(d, tz);
    return { day, time: time + (abbr ? ' ' + abbr : ' your local time'), known: true };
  } catch {
    const day = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(d);
    const time = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' }).format(d);
    return { day, time: time + ' UTC', known: false };
  }
}

async function playerTz(env, uid) {
  try {
    const row = await env.DB.prepare('SELECT tz FROM profiles WHERE uid=?').bind(uid).first();
    return (row && row.tz) || '';
  } catch { return ''; }
}

// Saves a player's own time zone, from wherever the browser happens to hand it to us
// (a profile visit, or booking a seat). Silently does nothing for a missing/invalid zone.
export async function saveTz(env, user, rawTz) {
  const tz = String(rawTz || '').slice(0, 64);
  if (!tz) return '';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return ''; }
  await env.DB.prepare(
    `INSERT INTO profiles (uid, email, name, slots, tz, slots_fmt, updated_at) VALUES (?,?,?,?,?,'local',?)
     ON CONFLICT(uid) DO UPDATE SET tz=excluded.tz`)
    .bind(user.sub, (user.email || '').toLowerCase(), String(user.name || (user.email || '').split('@')[0]).slice(0, 30), '0'.repeat(336), tz, new Date().toISOString()).run();
  return tz;
}

// The page where a player manages one game (skip, leave, update card).
function playerPageUrl(gameKey) {
  const [slug, slot] = String(gameKey).split('::');
  return 'https://ashtabletop.com/player.html?stay=1&campaign=' + encodeURIComponent(slug) + (slot ? '&slot=' + encodeURIComponent(slot) : '');
}

// The shared look of the emails below: dark card, a heading, then whatever rows are passed in.
function cardEmail(heading, inner) {
  return `<!doctype html><html><body style="margin:0;background:#120b1c;padding:24px 12px;font-family:Arial,Helvetica,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
   <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#1c1230;border-radius:20px;overflow:hidden;border:1px solid #3a2a5c">
    <tr><td style="padding:28px 32px 10px;background:linear-gradient(135deg,#3b2a6d,#1c1230)">
      <p style="margin:0;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#f2b84f;font-weight:700">Ash Tabletop</p>
      <h1 style="margin:8px 0 0;font-size:26px;line-height:1.2;color:#ffffff">${escapeHtml(heading)}</h1>
    </td></tr>
    <tr><td style="padding:20px 32px 30px;color:#d9cdf2;font-size:16px;line-height:1.55">${inner}</td></tr>
   </table>
  </td></tr></table></body></html>`;
}
const emailBox = (inner, edge = '#f2b84f') => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#2a1d47;border-radius:14px;border:1px solid #4a3877;border-left:4px solid ${edge}"><tr><td style="padding:18px 20px">${inner}</td></tr></table>`;
const emailNote = (strong, soft) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;background:#16301f;border-radius:14px;border:1px solid #2f6b4a"><tr><td style="padding:14px 18px">
        <p style="margin:0;font-size:15px;color:#8fe0b0;font-weight:700">${escapeHtml(strong)}</p>
        <p style="margin:4px 0 0;font-size:14px;color:#b7e8cb">${escapeHtml(soft)}</p>
      </td></tr></table>`;
const emailButton = (href, label) => `<p style="margin:22px 0 0;text-align:center"><a href="${escapeHtml(href)}" style="display:inline-block;background:#f2b84f;color:#241407;padding:12px 22px;border-radius:12px;text-decoration:none;font-weight:700;font-size:15px">${escapeHtml(label)}</a></p>`;
const emailLabel = (t) => `<p style="margin:0;font-size:13px;color:#b9a9d9;text-transform:uppercase;letter-spacing:.08em;font-weight:700">${escapeHtml(t)}</p>`;

export function priceEmailHtml({ name, who, game, gameKey, oldPrice, newPrice, seats = 1, from, tz, cancelled }) {
  const hi = `<p style="margin:0 0 16px">Hi ${escapeHtml(name || 'there')}, `;
  if (cancelled) {
    return cardEmail('Your price is not changing', hi + `the planned price change for your game was cancelled.</p>
      ${emailBox(emailLabel(game.title) + `<p style="margin:8px 0 0;font-size:26px;color:#f2b84f;font-weight:700">${money(newPrice)} <span style="font-size:15px;color:#d9cdf2;font-weight:400">per session${seats > 1 ? ', each seat' : ''}</span></p>`)}
      ${emailNote('Nothing changes for you.', 'You keep paying the same price as before.')}
      ${emailButton(playerPageUrl(gameKey), 'Open your player page')}`);
  }
  const w = when(from, tz);
  const fee = game.playerFee ? ' A 5% service fee is added on top, as before.' : '';
  const total = Math.round(newPrice * seats * 100) / 100;
  return cardEmail('Your price is changing', hi + `${escapeHtml(who === 'Ash' ? 'Ash' : 'your Game Master')} is changing the price of your game.</p>
      ${emailBox(emailLabel(game.title) + `
        <p style="margin:10px 0 0;font-size:28px;line-height:1.2;font-weight:700;color:#f2b84f"><span style="font-size:20px;color:#9d8cc4;font-weight:400;text-decoration:line-through">${money(oldPrice)}</span>&nbsp; ${money(newPrice)} <span style="font-size:15px;color:#d9cdf2;font-weight:400">per session${seats > 1 ? ', each seat' : ''}</span></p>
        ${seats > 1 ? `<p style="margin:4px 0 0;font-size:14px;color:#d9cdf2">You hold ${seats} seats, so ${money(total)} per session in total.</p>` : ''}
        <div style="border-top:1px solid #4a3877;margin:16px 0 12px"></div>
        ${emailLabel('Starts with')}
        <p style="margin:6px 0 2px;font-size:20px;color:#ffffff;font-weight:700">${escapeHtml(w.day)}</p>
        <p style="margin:0;font-size:16px;color:#d9cdf2">${escapeHtml(w.time)}</p>`)}
      ${emailNote(`Every session before that stays at ${money(oldPrice)}.`, 'Anything you already paid stays as it is.' + fee)}
      ${emailButton(playerPageUrl(gameKey), 'Open your player page')}
      <p style="margin:20px 0 0;font-size:14px;color:#b9a9d9">If the new price does not work for you, you can skip that session or leave the game on your player page, up to 1 hour before it starts.</p>`);
}

export function declinedEmailHtml({ name, game, gameKey, ts, tz, amount, last }) {
  const w = when(ts, tz);
  return cardEmail('Your card was declined', `<p style="margin:0 0 16px">Hi ${escapeHtml(name || 'there')}, we tried to charge your card for your last session, but your bank said no.</p>
      ${emailBox(emailLabel(game.title) + `
        <p style="margin:8px 0 2px;font-size:20px;color:#ffffff;font-weight:700">${escapeHtml(w.day)}</p>
        <p style="margin:0;font-size:24px;color:#ff9db0;font-weight:700">${money(amount)} <span style="font-size:15px;color:#d9cdf2;font-weight:400">not paid yet</span></p>`, '#ff9db0')}
      <p style="margin:18px 0 0">${last
    ? 'This was our last automatic try for this session. Please update your card so your next sessions go through, and message your Game Master about this one.'
    : 'Please check your card, or add a different one. We will try again by ourselves in about 6 hours.'}</p>
      ${emailButton(playerPageUrl(gameKey), 'Update my card')}
      <p style="margin:20px 0 0;font-size:14px;color:#b9a9d9">On that page, press "Update my card". Your seat is still yours. Questions? Message your Game Master on ashtabletop.com.</p>`);
}

// by = 'admin' (the DM skipped it for them) or 'player' (they skipped it themselves).
export function skipEmailHtml({ name, game, ts, tz, by }) {
  const w = when(ts, tz);
  const byDm = by === 'admin';
  const heading = byDm ? 'Your DM skipped a session' : 'Session skipped';
  const lead = byDm
    ? `Hi ${escapeHtml(name || 'there')}, your DM just skipped your session on <strong style="color:#ffffff">${escapeHtml(w.day)}</strong>.`
    : `Hi ${escapeHtml(name || 'there')}, you skipped your session on <strong style="color:#ffffff">${escapeHtml(w.day)}</strong>. Got it!`;
  const closing = byDm
    ? 'Think this is a mistake? Email Ash through the contact form on ashtabletop.com and it gets sorted out.'
    : 'Changed your mind? You can undo this on your player page up to 1 hour before the session.';
  return `<!doctype html><html><body style="margin:0;background:#120b1c;padding:24px 12px;font-family:Arial,Helvetica,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
   <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#1c1230;border-radius:20px;overflow:hidden;border:1px solid #3a2a5c">
    <tr><td style="padding:28px 32px 10px;background:linear-gradient(135deg,#3b2a6d,#1c1230)">
      <p style="margin:0;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#f2b84f;font-weight:700">Ash Tabletop</p>
      <h1 style="margin:8px 0 0;font-size:26px;line-height:1.2;color:#ffffff">${escapeHtml(heading)}</h1>
    </td></tr>
    <tr><td style="padding:20px 32px 30px;color:#d9cdf2;font-size:16px;line-height:1.55">
      <p style="margin:0 0 16px">${lead}</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#2a1d47;border-radius:14px;border:1px solid #4a3877;border-left:4px solid #f2b84f"><tr><td style="padding:18px 20px">
        <p style="margin:0 0 10px"><span style="display:inline-block;background:#3d2f10;border:1px solid #f2b84f;color:#f2b84f;font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;padding:4px 10px;border-radius:999px">Skipped</span></p>
        <p style="margin:0;font-size:13px;color:#b9a9d9;text-transform:uppercase;letter-spacing:.08em;font-weight:700">${escapeHtml(game.title)}</p>
        <p style="margin:6px 0 2px;font-size:22px;color:#ffffff;font-weight:700">${escapeHtml(w.day)}</p>
        <p style="margin:0;font-size:20px;color:#f2b84f;font-weight:700">${escapeHtml(w.time)}</p>
      </td></tr></table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;background:#16301f;border-radius:14px;border:1px solid #2f6b4a"><tr><td style="padding:14px 18px">
        <p style="margin:0;font-size:15px;color:#8fe0b0;font-weight:700">You will not be charged for this session.</p>
        <p style="margin:4px 0 0;font-size:14px;color:#b7e8cb">Your seat is still yours for all your other sessions.</p>
      </td></tr></table>
      ${w.known ? '' : '<p style="margin:10px 0 0;font-size:13px;color:#b9a9d9">Times are in UTC. Your player page shows the game in your own time zone.</p>'}
      <p style="margin:22px 0 0;text-align:center"><a href="https://ashtabletop.com/player.html" style="display:inline-block;background:#f2b84f;color:#241407;padding:12px 22px;border-radius:12px;text-decoration:none;font-weight:700;font-size:15px">Open your player page</a></p>
      <p style="margin:20px 0 0;font-size:14px;color:#b9a9d9">${escapeHtml(closing)}</p>
      <p style="margin:14px 0 0">See you at the next one. Roll well!</p>
    </td></tr>
   </table>
  </td></tr></table></body></html>`;
}

// Emails the player about a skip. Real-money games only, like reminders, so
// practice/test players never get a real email.
async function emailSkip(ctx, player, ts, tz, by) {
  if (ctx.mode !== 'live' || !ctx.sendEmail || !player || !player.email) return;
  try {
    await ctx.sendEmail(ctx.env, player.email,
      by === 'admin' ? `Your DM skipped your ${ctx.game.title} session` : `You skipped your ${ctx.game.title} session`,
      skipEmailHtml({ name: player.name, game: ctx.game, ts, tz, by }));
  } catch (err) { console.error('skip email failed', player.email, err && err.message); }
}
