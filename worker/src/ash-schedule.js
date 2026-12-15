// Ash's own session times, and the list of everyone signed up for game news.
//
// Both used to live only in Firebase, where only Ash's old account may change them. The session
// times now live in the site database instead, in exactly the shape Firebase kept them, so
// everything that reads the schedule (charging, seats, the public pages, the admin page) reads
// the same thing it always did. Until that copy exists, Firebase is still read, as before.

const FIREBASE_CAMPAIGNS = 'https://ash-ttrpg-default-rtdb.firebaseio.com/campaigns.json';
const ROW = 'campaigns';

export async function readAshSchedule(env) {
  if (env.DB) {
    let row = null, missingTable = false;
    try {
      row = await env.DB.prepare('SELECT data FROM ash_schedule WHERE id=?').bind(ROW).first();
    } catch (err) {
      // Only a database without the table yet falls back to Firebase. Any other failure stops here,
      // so charging never runs on an old copy of the times.
      if (!/no such table/i.test(String(err && err.message))) throw new Error('Could not load the game schedule.');
      missingTable = true;
    }
    if (row && row.data) {
      const data = JSON.parse(row.data);
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    }
    if (!missingTable && row) return {};
  }
  const res = await fetch(FIREBASE_CAMPAIGNS);
  if (!res.ok) throw new Error('Could not load the game schedule.');
  return (await res.json()) || {};
}

// Same kind of id Firebase gave a new session: time ordered, so new sessions still sort last.
const PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
function pushId() {
  let now = Date.now(), time = '';
  for (let i = 0; i < 8; i++) { time = PUSH_CHARS.charAt(now % 64) + time; now = Math.floor(now / 64); }
  const rnd = crypto.getRandomValues(new Uint8Array(12));
  return time + Array.from(rnd, (b) => PUSH_CHARS.charAt(b % 64)).join('');
}

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// Keys in the order Firebase handed them back (whole numbers first, then the rest alphabetically),
// so lists on the site come out in the same order as before.
function firebaseOrder(obj) {
  const num = (k) => /^-?\d{1,10}$/.test(k) && Math.abs(Number(k)) <= 2147483647;
  const keys = Object.keys(obj).sort((a, b) => {
    if (num(a) && num(b)) return Number(a) - Number(b);
    if (num(a) !== num(b)) return num(a) ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

// The fields the admin page saves for a session. Empty values are left out, the way Firebase drops them.
function cleanSlot(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { error: 'Missing session.' };
  if (!isInt(s.day, 0, 6) || !isInt(s.hour, 0, 23)) return { error: 'Pick a day and a time.' };
  const out = { day: s.day, hour: s.hour, minute: isInt(s.minute, 0, 59) ? s.minute : 0 };
  if (typeof s.offset === 'number' && s.offset >= -14 && s.offset <= 14) out.offset = s.offset;
  if (isInt(s.max, 1, 100)) out.max = s.max;
  if (isInt(s.filled, 0, 100)) out.filled = s.filled;
  if (typeof s.enabled === 'boolean') out.enabled = s.enabled;
  if (s.freq === 'weekly' || s.freq === 'biweekly' || s.freq === 'once') out.freq = s.freq;
  for (const [k, max] of [['group', 80], ['source', 40], ['planId', 100], ['anchor', 30]]) {
    if (typeof s[k] === 'string' && s[k].length <= max) out[k] = s[k];
  }
  if (out.freq === 'weekly' || !out.freq) delete out.anchor;
  return { slot: out };
}

// set / push / remove one of Ash's sessions. Only her own campaigns (no owner) can gain a first session.
export async function changeAshSchedule(env, op, body) {
  const slug = String((body && body.slug) || '');
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) return { error: 'Unknown campaign.', status: 404 };
  const data = await readAshSchedule(env);
  const campaign = data[slug] && typeof data[slug] === 'object' ? data[slug] : null;
  if (!campaign) {
    const own = await env.DB.prepare('SELECT 1 AS x FROM campaign_content WHERE slug=? AND owner_uid IS NULL').bind(slug).first();
    if (!own || op === 'remove') return { error: 'Unknown campaign.', status: 404 };
  }
  const slots = { ...((campaign && campaign.slots) || {}) };
  let slotId = String((body && body.slotId) || '');
  if (op === 'remove') {
    if (!Object.prototype.hasOwnProperty.call(slots, slotId)) return { error: 'That session no longer exists.', status: 404 };
    delete slots[slotId];
  } else if (op === 'set' || op === 'push') {
    const c = cleanSlot(body && body.slot);
    if (c.error) return { error: c.error, status: 400 };
    if (op === 'push') slotId = pushId();
    else if (!/^[-A-Za-z0-9_]{1,40}$/.test(slotId)) return { error: 'Unknown session.', status: 404 };
    slots[slotId] = c.slot;
  } else {
    return { error: 'Unknown action', status: 404 };
  }
  let next = { ...data };
  if (Object.keys(slots).length) next[slug] = { ...(campaign || {}), slots: firebaseOrder(slots) };
  else delete next[slug]; // Firebase dropped a campaign with no sessions left the same way
  next = firebaseOrder(next);
  await env.DB.prepare('INSERT INTO ash_schedule (id, data, updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at')
    .bind(ROW, JSON.stringify(next), new Date().toISOString()).run();
  return { slotId, campaigns: next };
}

// Everyone with an account is on the list (signing up is subscribing, as it always was). Firebase's own
// list can only be read by Ash's old account, so this one is built from the site database.
export async function siteSubscriberEmails(env) {
  const rows = (await env.DB.prepare(
    `SELECT email FROM accounts_seen WHERE email LIKE '%@%'
     UNION SELECT email FROM profiles WHERE email LIKE '%@%'
     UNION SELECT email FROM players WHERE mode='live' AND email LIKE '%@%'`
  ).all()).results;
  const seen = new Set();
  for (const r of rows) {
    const e = String(r.email || '').trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) seen.add(e);
  }
  return [...seen].sort();
}
