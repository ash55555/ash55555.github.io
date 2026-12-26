// Campaign page content: title, hook, story, and the banner image, all editable
// from the admin "Campaigns" tab. Public blog pages fetch the published version
// with no sign-in needed. Ash writes her own campaigns; every other Game Master writes only
// their own (each campaign row remembers its owner, and every route below checks it).

import { verifyUser, cfg, notifyPlayer, planCampaignPrice, announceCampaignPrice, DEFAULT_SESSION_PRICE } from './pay.js';
import { gmGameBookable, listingStatus } from './listing.js';
import { actorFor, MAX_GM_CAMPAIGNS, MAX_GM_SLOTS, cleanSlot, slotToUtc } from './owner.js';
import { followersOf } from './follow.js';
import { readAshSchedule, changeAshSchedule, siteSubscriberEmails } from './ash-schedule.js';

const MAX_BANNER_CHARS = 260000; // a landscape banner, base64 text (~190KB of image)
const FIELDS = ['title', 'eyebrow', 'hook', 'intro', 'world', 'stakes', 'audience', 'tag'];
const FIELD_MAX = { title: 80, eyebrow: 70, hook: 220, intro: 2500, world: 2500, stakes: 2500, audience: 2500, tag: 24 };
const DEFAULT_TAG = 'Adventure'; // a Game Master picks their own; this is just the fallback for one that hasn't yet

// 'campaign' (ongoing weekly/biweekly sessions), 'oneshot' (a single scheduled session,
// the same freq='once' slot underneath) or 'pbp' (play-by-post: no schedule at all, joined
// with one flat payment instead). Anything else, including a row from before this column
// existed, is treated as 'campaign'.
const VALID_TYPES = new Set(['campaign', 'oneshot', 'pbp']);
const cleanType = (v) => (VALID_TYPES.has(v) ? v : 'campaign');

// Which payment provider a campaign uses. Set once at creation, exactly like type above, and
// never changed after that (switching providers mid-campaign would strand players' saved cards).
// Two different fallbacks for two different situations: reading an old/existing row with nothing
// in this column means 'whop' (every campaign made before this column existed), but a brand-new
// campaign with nothing valid in its creation payload defaults to 'stripe' (everything new does).
const VALID_PROVIDERS = new Set(['whop', 'stripe']);
const cleanProvider = (v, fallback) => (VALID_PROVIDERS.has(v) ? v : fallback);

// The 5 campaigns that already have their own hand-built page and URL. New
// campaigns created from the admin get a shared template page instead (see
// blog/campaign.html), so these slugs can never be reassigned to something else.
const RESERVED_SLUGS = new Set(['flying-city', 'curse-of-strahd', 'ravenloft-undead-survival', 'crooked-moon', 'witchlight']);

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[ \t]+/g, ' ').trim().slice(0, max);
}

// A blank value means "not set" (null); anything else must be a whole number in range, or the save fails.
function parseNullableInt(raw, lo, hi) {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
  const n = Math.round(Number(raw));
  if (!(Number.isInteger(n) && n >= lo && n <= hi)) return { ok: false };
  return { ok: true, value: n };
}

function slugify(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'campaign';
}

async function uniqueSlug(env, base) {
  let slug = base;
  let n = 2;
  while (true) {
    if (!RESERVED_SLUGS.has(slug)) {
      const row = await env.DB.prepare('SELECT 1 AS x FROM campaign_content WHERE slug=?').bind(slug).first();
      if (!row) return slug;
    }
    slug = `${base}-${n++}`;
  }
}

// A null/0 price or min_players means "use the site default" — see pay.js's SESSION_PRICE/MIN_PLAYERS.
const DEFAULT_PRICE = 10;
const DEFAULT_MIN_PLAYERS = 3;

// A brand-new GM's players pay this on top, shown as its own line everywhere the price is shown
// (see player_fee on gm_profiles for who this is and why) -- same rate as PLATFORM_FEE_RATE in
// pay.js, duplicated here since this file never otherwise needs the charging side's constants.
const PLAYER_FEE_RATE = 0.05;
function withFee(price, playerFee) {
  if (!playerFee) return { price };
  const fee = Math.round(price * PLAYER_FEE_RATE * 100) / 100;
  return { price, serviceFee: fee, priceWithFee: Math.round((price + fee) * 100) / 100 };
}

function view(row, origin, playerFee) {
  const out = {
    slug: row.slug, updatedAt: row.updated_at, bannerUrl: row.banner_id ? `${origin}/content/banner/${row.banner_id}` : null,
    ...withFee(row.price > 0 ? row.price : DEFAULT_PRICE, playerFee),
    minPlayers: row.min_players > 0 ? row.min_players : DEFAULT_MIN_PLAYERS,
    openMode: row.open_mode === 'date' ? 'date' : 'now',
    openAt: row.open_mode === 'date' ? row.open_at : null,
    levelMin: row.level_min || null,
    levelMax: row.level_max || null,
    sessionCountMin: row.session_count_min || null,
    sessionCountMax: row.session_count_max || null,
    sessionLength: row.session_length || '',
    contentWarning: row.content_warning || '',
  };
  FIELDS.forEach((f) => { out[f] = row[f] || ''; });
  out.tag = row.tag || DEFAULT_TAG;
  out.type = cleanType(row.type);
  out.provider = cleanProvider(row.provider, 'whop');
  return out;
}

function parseSlots(row) {
  try { const o = JSON.parse(row.slots_json || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
}

// The sessions as visitors need them: the time already turned into UTC (offset 0), nothing private.
function publicSlots(row) {
  const out = {};
  const now = new Date();
  Object.entries(parseSlots(row)).forEach(([id, s]) => {
    if (!s || !Number.isInteger(s.day) || !Number.isInteger(s.hour)) return;
    const u = slotToUtc(s, now);
    const freq = s.freq === 'biweekly' ? 'biweekly' : s.freq === 'once' ? 'once' : 'weekly';
    out[id] = { day: u.day, hour: u.hour, minute: u.minute, offset: 0, max: s.max, filled: 0, enabled: s.enabled !== false, group: s.group || '', freq, anchor: freq !== 'weekly' ? (u.anchor || null) : null };
  });
  return out;
}

// Ash's campaigns have no owner. Another Game Master's campaign belongs to them.
const ownedBy = (row, actor) => (actor.isAdmin ? !row.owner_uid : row.owner_uid === actor.uid);

export async function handleContentBanner(request, env, corsHeaders, id) {
  if (!/^[a-f0-9]{16,64}$/.test(id)) return new Response('Not found', { status: 404, headers: corsHeaders });
  const row = await env.DB.prepare('SELECT banner_data FROM campaign_content WHERE banner_id=?').bind(id).first();
  const m = row && /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(row.banner_data || '');
  if (!m) return new Response('Not found', { status: 404, headers: corsHeaders });
  const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
  return new Response(bytes, { status: 200, headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=86400', ...corsHeaders } });
}

// Public: one campaign's live content, for its blog page. No sign-in needed.
export async function handleContentPublic(request, env, corsHeaders) {
  const url = new URL(request.url);
  const slug = String(url.searchParams.get('slug') || '');
  if (!slug) return json({ error: 'Missing slug' }, 400, corsHeaders);
  const row = await env.DB.prepare('SELECT * FROM campaign_content WHERE slug=? AND published=1').bind(slug).first();
  if (!row) return json({ error: 'Not found' }, 404, corsHeaders);
  const gm = row.owner_uid ? await env.DB.prepare('SELECT slug, player_fee FROM gm_profiles WHERE uid=?').bind(row.owner_uid).first() : null;
  const out = view(row, url.origin, gm && gm.player_fee);
  if (row.owner_uid) {
    out.gm = gm ? gm.slug : '';
    out.slots = publicSlots(row);
    // seats can be booked once their payout account is approved, on whichever provider this campaign actually uses
    out.bookable = await gmGameBookable(env, row);
  }
  return json(out, 200, { 'Cache-Control': 'public, max-age=30', ...corsHeaders });
}

// Public: every published campaign, for the homepage's campaign grid and
// anywhere else on the live site that needs to list them all. No sign-in
// needed, and never includes a draft (published=0) campaign.
export async function handleContentPublicList(request, env, corsHeaders) {
  const url = new URL(request.url);
  // Ash's own session times, for the public pages (they used to read them live from Firebase).
  if (url.searchParams.get('schedule') === 'ash') {
    try {
      return json({ campaigns: await readAshSchedule(env) }, 200, { 'Cache-Control': 'public, max-age=15', ...corsHeaders });
    } catch (err) {
      return json({ error: 'Could not load the schedule.' }, 502, corsHeaders);
    }
  }
  // Ash's own pages ask for no one in particular and get only her campaigns. A Game Master's page
  // asks for them by their profile name (?gm=their-slug) and gets only theirs, with their sessions.
  const gmSlug = String(url.searchParams.get('gm') || '');
  let rows, playerFee = false;
  const META_COLS = 'price, min_players, open_mode, open_at, type, provider';
  if (gmSlug && gmSlug !== 'ash') {
    const gm = await env.DB.prepare('SELECT uid, player_fee FROM gm_profiles WHERE slug=?').bind(gmSlug).first();
    playerFee = !!(gm && gm.player_fee);
    rows = gm ? (await env.DB.prepare(
      `SELECT slug, title, eyebrow, hook, tag, banner_id, slots_json, owner_uid, ${META_COLS} FROM campaign_content WHERE published=1 AND owner_uid=? ORDER BY created_at ASC`).bind(gm.uid).all()).results : [];
  } else {
    rows = (await env.DB.prepare(
      `SELECT slug, title, eyebrow, hook, tag, banner_id, slots_json, owner_uid, ${META_COLS} FROM campaign_content WHERE published=1 AND owner_uid IS NULL ORDER BY created_at ASC`).all()).results;
  }
  // Per campaign: the same GM could have one provider ready and not the other (that's the whole
  // point of keeping both running side by side), and a play-by-post game has a rule of its own.
  const ready = {};
  for (const r of rows) {
    if (r.owner_uid) ready[r.slug] = await gmGameBookable(env, r);
  }
  const campaigns = rows.map((r) => ({
    slug: r.slug, title: r.title, eyebrow: r.eyebrow, hook: r.hook, tag: r.tag || DEFAULT_TAG, type: cleanType(r.type),
    ...withFee(r.price > 0 ? r.price : DEFAULT_PRICE, playerFee),
    minPlayers: r.min_players > 0 ? r.min_players : DEFAULT_MIN_PLAYERS,
    openMode: r.open_mode === 'date' ? 'date' : 'now',
    openAt: r.open_mode === 'date' ? r.open_at : null,
    ...(r.owner_uid ? { bookable: ready[r.slug] } : {}),
    bannerUrl: r.banner_id ? `${url.origin}/content/banner/${r.banner_id}` : null,
    ...(r.owner_uid ? { slots: publicSlots(r) } : {}),
  }));
  return json({ campaigns }, 200, { 'Cache-Control': 'public, max-age=30', ...corsHeaders });
}

export async function handleContentAdmin(request, env, corsHeaders, origin, action, sendEmail, verify = verifyUser) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON body' }, 400, corsHeaders); }
  if (!body || !body.idToken) return json({ error: 'Please sign in again.' }, 401, corsHeaders);
  let user;
  try { user = await verify(env, body.idToken); } catch { return json({ error: 'Please sign in again.' }, 401, corsHeaders); }
  // Ash, or a Game Master. A Game Master only ever reaches the campaigns that are theirs.
  const actor = await actorFor(env, user);
  if (!actor.isGm) return json({ error: 'Not authorized' }, 403, corsHeaders);

  const self = new URL(request.url).origin;
  try {
    if (action === 'list') {
      const rows = actor.isAdmin
        ? (await env.DB.prepare('SELECT slug, title, eyebrow, type, banner_id, published, updated_at, owner_uid, provider FROM campaign_content WHERE owner_uid IS NULL ORDER BY updated_at DESC').all()).results
        : (await env.DB.prepare('SELECT slug, title, eyebrow, type, banner_id, published, updated_at, owner_uid, provider FROM campaign_content WHERE owner_uid=? ORDER BY updated_at DESC').bind(actor.uid).all()).results;
      // Whether each one is on the public site right now, and if not, why, so nobody is left wondering where a game went.
      let listing = {};
      try { listing = await listingStatus(env, rows, { fresh: true }); } catch { listing = {}; }
      return json({ campaigns: rows.map((r) => ({ slug: r.slug, title: r.title, eyebrow: r.eyebrow, type: cleanType(r.type), published: !!r.published, updatedAt: r.updated_at, listing: listing[r.slug] || null, bannerUrl: r.banner_id ? `${self}/content/banner/${r.banner_id}` : null, reserved: RESERVED_SLUGS.has(r.slug) })) }, 200, corsHeaders);
    }
    if (action === 'get') {
      const slug = String(body.slug || '');
      const row = await env.DB.prepare('SELECT * FROM campaign_content WHERE slug=?').bind(slug).first();
      if (!row || !ownedBy(row, actor)) return json({ error: 'Not found' }, 404, corsHeaders);
      return json({ ...view(row, self), published: !!row.published, reserved: RESERVED_SLUGS.has(row.slug), ...(row.owner_uid ? { slots: parseSlots(row) } : {}) }, 200, corsHeaders);
    }
    if (action === 'save') return await saveCampaign(env, actor, body, self, corsHeaders, sendEmail);
    if (action === 'delete') {
      const slug = String(body.slug || '');
      const row = await env.DB.prepare('SELECT * FROM campaign_content WHERE slug=?').bind(slug).first();
      if (!row || !ownedBy(row, actor)) return json({ error: 'Not found' }, 404, corsHeaders);
      // A campaign with real, still-enrolled players can't vanish out from under them by a
      // mis-click -- its slots/roster have to be cleared first, same as every campaign that's
      // actually been retired so far.
      const active = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM players WHERE status='active' AND (game=? OR game LIKE ? || '::%')"
      ).bind(slug, slug).first();
      if (active && active.n > 0) return json({ error: `This campaign still has ${active.n} active player${active.n === 1 ? '' : 's'}. Remove them from the roster first.` }, 400, corsHeaders);
      await env.DB.prepare('DELETE FROM campaign_content WHERE slug=?').bind(slug).run();
      return json({ ok: true }, 200, corsHeaders);
    }
    // Ash's own sessions, and the sign-up list for her announcements. Only her account may use these.
    if (action.startsWith('ash-schedule/') || action === 'subscribers') {
      if (!actor.isAdmin) return json({ error: 'Not authorized' }, 403, corsHeaders);
      if (action === 'subscribers') return json({ emails: await siteSubscriberEmails(env) }, 200, corsHeaders);
      if (action === 'ash-schedule/all') return json({ campaigns: await readAshSchedule(env) }, 200, corsHeaders);
      const r = await changeAshSchedule(env, action.slice('ash-schedule/'.length), body);
      if (r.error) return json({ error: r.error }, r.status || 400, corsHeaders);
      return json({ ok: true, slotId: r.slotId, campaigns: r.campaigns }, 200, corsHeaders);
    }
    // Sessions for a Game Master's campaign. (Ash's own sessions use ash-schedule/ above.)
    if (action === 'slots/list' || action === 'slots/save' || action === 'slots/delete') return await slotAction(env, actor, action, body, corsHeaders);
    // Every session of every campaign the caller owns, for the calendar and the players tab.
    if (action === 'slots/all') {
      if (actor.isAdmin) return json({ campaigns: {} }, 200, corsHeaders);
      const rows = (await env.DB.prepare('SELECT slug, slots_json FROM campaign_content WHERE owner_uid=?').bind(actor.uid).all()).results;
      const out = {};
      rows.forEach((r) => { out[r.slug] = { slots: parseSlots(r) }; });
      return json({ campaigns: out }, 200, corsHeaders);
    }
    return json({ error: 'Unknown action' }, 404, corsHeaders);
  } catch (err) {
    return json({ error: err.message || 'Something went wrong.' }, 502, corsHeaders);
  }
}

async function slotAction(env, actor, action, body, corsHeaders) {
  if (actor.isAdmin) return json({ error: 'Your own sessions are edited in the schedule form, not here.' }, 400, corsHeaders);
  const slug = String(body.slug || '');
  const row = await env.DB.prepare('SELECT slug, owner_uid, slots_json FROM campaign_content WHERE slug=?').bind(slug).first();
  if (!row || row.owner_uid !== actor.uid) return json({ error: 'Not found' }, 404, corsHeaders);
  const slots = parseSlots(row);
  if (action === 'slots/list') return json({ slots }, 200, corsHeaders);

  const slotId = String(body.slotId || '');
  if (action === 'slots/delete') {
    if (!Object.prototype.hasOwnProperty.call(slots, slotId)) return json({ error: 'That session no longer exists.' }, 404, corsHeaders);
    delete slots[slotId];
  } else {
    const c = cleanSlot(body.slot);
    if (c.error) return json({ error: c.error }, 400, corsHeaders);
    let id = slotId;
    if (id) {
      // 'default' is the one session of a campaign made in the campaign editor; it may be created on first save.
      const known = Object.prototype.hasOwnProperty.call(slots, id);
      if (!known && id !== 'default') return json({ error: 'That session no longer exists.' }, 404, corsHeaders);
      if (!known && Object.keys(slots).length >= MAX_GM_SLOTS) return json({ error: `A campaign can have up to ${MAX_GM_SLOTS} sessions.` }, 400, corsHeaders);
    } else {
      if (Object.keys(slots).length >= MAX_GM_SLOTS) return json({ error: `A campaign can have up to ${MAX_GM_SLOTS} sessions.` }, 400, corsHeaders);
      id = 's' + Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
    }
    slots[id] = c.slot;
    body.__id = id;
  }
  await env.DB.prepare('UPDATE campaign_content SET slots_json=?, updated_at=? WHERE slug=? AND owner_uid=?')
    .bind(JSON.stringify(slots), new Date().toISOString(), slug, actor.uid).run();
  return json({ ok: true, slotId: body.__id || slotId, slots }, 200, corsHeaders);
}

async function saveCampaign(env, actor, body, self, corsHeaders, sendEmail) {
  const isNew = !body.slug;
  let slug = String(body.slug || '');
  const now = new Date().toISOString();

  let existing = null;
  if (!isNew) {
    existing = await env.DB.prepare('SELECT * FROM campaign_content WHERE slug=?').bind(slug).first();
    if (!existing || !ownedBy(existing, actor)) return json({ error: 'That campaign no longer exists.' }, 404, corsHeaders);
  } else if (!actor.isAdmin) {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM campaign_content WHERE owner_uid=?').bind(actor.uid).first();
    if (n && n.n >= MAX_GM_CAMPAIGNS) return json({ error: `You can have up to ${MAX_GM_CAMPAIGNS} campaigns.` }, 400, corsHeaders);
  }

  // A brand-new campaign needs a title (it's how the slug gets made). Updating
  // an existing one can touch just one field (like the banner) without resending
  // everything, so an empty/omitted title there just keeps what was there.
  const titleInput = body.title !== undefined ? clean(body.title, FIELD_MAX.title) : undefined;
  if (isNew && !titleInput) return json({ error: 'Please give the campaign a title.' }, 400, corsHeaders);
  const title = isNew ? titleInput : (titleInput || existing.title);

  if (isNew) {
    slug = await uniqueSlug(env, slugify(title));
  }

  const fields = { title };
  FIELDS.slice(1).forEach((f) => { if (body[f] !== undefined) fields[f] = clean(body[f], FIELD_MAX[f]); });

  let bannerId = existing ? existing.banner_id : null;
  let bannerData = existing ? existing.banner_data : null;
  if (body.removeBanner === true) { bannerId = null; bannerData = null; }
  if (typeof body.banner === 'string' && body.banner) {
    if (body.banner.length > MAX_BANNER_CHARS || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(body.banner)) {
      return json({ error: 'That image is too big or not a supported picture. Try a smaller JPEG, PNG or WebP.' }, 400, corsHeaders);
    }
    bannerData = body.banner;
    const rnd = crypto.getRandomValues(new Uint8Array(12));
    bannerId = Array.from(rnd, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  const published = body.published === false ? 0 : 1;

  // Price and the seat floor: $5 minimum, no ceiling. A blank field (sent as null)
  // means "use the site default"; field left out of the request entirely (undefined)
  // means "don't touch it", so a banner-only save can't accidentally wipe the price.
  let price = existing ? existing.price : null;
  if (body.price !== undefined) {
    if (body.price === null || body.price === '') {
      price = null;
    } else {
      const n = Math.round(Number(body.price) * 100) / 100;
      if (!(n >= 5)) return json({ error: 'Price must be at least $5.' }, 400, corsHeaders);
      price = n;
    }
  }
  let minPlayers = existing ? existing.min_players : null;
  if (body.minPlayers !== undefined) {
    if (body.minPlayers === null || body.minPlayers === '') {
      minPlayers = null;
    } else {
      const n = Math.round(Number(body.minPlayers));
      if (!(Number.isInteger(n) && n >= 1 && n <= 20)) return json({ error: 'Minimum players must be between 1 and 20.' }, 400, corsHeaders);
      minPlayers = n;
    }
  }
  let openMode = existing ? existing.open_mode : 'now';
  let openAt = existing ? existing.open_at : null;
  if (body.openMode !== undefined) {
    if (body.openMode === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.openAt || ''))) return json({ error: 'Please pick an opening date.' }, 400, corsHeaders);
      openMode = 'date';
      openAt = String(body.openAt);
    } else {
      openMode = 'now';
      openAt = null;
    }
  }

  // "Good to know" extras: a level range, an expected session-count range, a session length in
  // the GM's own words, and a content warning. Every one of these is optional -- a blank field
  // means "don't show this", not an error.
  let levelMin = existing ? existing.level_min : null;
  if (body.levelMin !== undefined) {
    const r = parseNullableInt(body.levelMin, 1, 20);
    if (!r.ok) return json({ error: 'Level must be between 1 and 20.' }, 400, corsHeaders);
    levelMin = r.value;
  }
  let levelMax = existing ? existing.level_max : null;
  if (body.levelMax !== undefined) {
    const r = parseNullableInt(body.levelMax, 1, 20);
    if (!r.ok) return json({ error: 'Level must be between 1 and 20.' }, 400, corsHeaders);
    levelMax = r.value;
  }
  if (levelMin != null && levelMax != null && levelMin > levelMax) return json({ error: 'Starting level must be at or below ending level.' }, 400, corsHeaders);

  let sessionCountMin = existing ? existing.session_count_min : null;
  if (body.sessionCountMin !== undefined) {
    const r = parseNullableInt(body.sessionCountMin, 1, 500);
    if (!r.ok) return json({ error: 'Expected sessions must be between 1 and 500.' }, 400, corsHeaders);
    sessionCountMin = r.value;
  }
  let sessionCountMax = existing ? existing.session_count_max : null;
  if (body.sessionCountMax !== undefined) {
    const r = parseNullableInt(body.sessionCountMax, 1, 500);
    if (!r.ok) return json({ error: 'Expected sessions must be between 1 and 500.' }, 400, corsHeaders);
    sessionCountMax = r.value;
  }
  if (sessionCountMin != null && sessionCountMax != null && sessionCountMin > sessionCountMax) return json({ error: 'The lower session estimate must be at or below the higher one.' }, 400, corsHeaders);

  let sessionLength = existing ? existing.session_length : null;
  if (body.sessionLength !== undefined) sessionLength = clean(body.sessionLength, 40) || null;
  let contentWarning = existing ? existing.content_warning : null;
  if (body.contentWarning !== undefined) contentWarning = clean(body.contentWarning, 300) || null;

  // A brand-new campaign's type is set once, from the type-picker screen, and never
  // changes after that — switching a live play-by-post to a scheduled campaign (or back)
  // would strand its members/sessions, so an update just keeps whatever it already was.
  const type = isNew ? cleanType(body.type) : cleanType(existing.type);
  // Same immutable-after-creation treatment for which payment provider a campaign uses.
  // body.provider is only ever read here, on a brand-new campaign -- an update never sends it
  // (see admin.html) and this ignores it even if it did, so a campaign can never change
  // providers mid-life and strand an already-booked player's saved card.
  const provider = isNew ? cleanProvider(body.provider, 'stripe') : cleanProvider(existing.provider, 'whop');

  // A new price never reaches a session that starts within 24 hours, and booked players are told about it.
  let tellPrice = [];
  if (existing) {
    const eff = (p) => (p > 0 ? p : DEFAULT_SESSION_PRICE);
    if (eff(existing.price) !== eff(price)) {
      const plan = await planCampaignPrice(env, slug, eff(price));
      if (plan.error) return json({ error: plan.error }, 409, corsHeaders);
      tellPrice = plan.tell;
    }
  }

  if (isNew) {
    await env.DB.prepare(
      `INSERT INTO campaign_content (slug, title, eyebrow, hook, intro, world, stakes, audience, tag, type, provider, banner_id, banner_data, published, created_at, updated_at, owner_uid, price, min_players, open_mode, open_at, level_min, level_max, session_count_min, session_count_max, session_length, content_warning)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(slug, title, fields.eyebrow || '', fields.hook || '', fields.intro || '', fields.world || '', fields.stakes || '', fields.audience || '', fields.tag || DEFAULT_TAG, type, provider, bannerId, bannerData, published, now, now, actor.isAdmin ? null : actor.uid, price, minPlayers, openMode, openAt, levelMin, levelMax, sessionCountMin, sessionCountMax, sessionLength, contentWarning)
      .run();
  } else {
    await env.DB.prepare(
      `UPDATE campaign_content SET title=?, eyebrow=?, hook=?, intro=?, world=?, stakes=?, audience=?, tag=?, banner_id=?, banner_data=?, published=?, updated_at=?, price=?, min_players=?, open_mode=?, open_at=?, level_min=?, level_max=?, session_count_min=?, session_count_max=?, session_length=?, content_warning=? WHERE slug=?`)
      .bind(title, fields.eyebrow ?? existing.eyebrow, fields.hook ?? existing.hook, fields.intro ?? existing.intro, fields.world ?? existing.world, fields.stakes ?? existing.stakes, fields.audience ?? existing.audience, fields.tag || existing.tag || DEFAULT_TAG, bannerId, bannerData, published, now, price, minPlayers, openMode, openAt, levelMin, levelMax, sessionCountMin, sessionCountMax, sessionLength, contentWarning, slug)
      .run();
  }
  if (tellPrice.length) await announceCampaignPrice(env, sendEmail, tellPrice);
  const row = await env.DB.prepare('SELECT * FROM campaign_content WHERE slug=?').bind(slug).first();

  // The moment a campaign first appears on a Game Master's public page (not on every
  // later edit of an already-published one), tell anyone who follows them.
  const wasPublished = existing ? !!existing.published : false;
  if (published && !wasPublished) {
    const followedUid = actor.isAdmin ? env.ADMIN_UID : actor.uid;
    const followers = await followersOf(env, followedUid);
    if (followers.length) {
      let gmName = 'Ash';
      if (!actor.isAdmin) {
        const prof = await env.DB.prepare('SELECT data FROM gm_profiles WHERE uid=?').bind(actor.uid).first();
        try { gmName = (prof && JSON.parse(prof.data).name) || 'Your Game Master'; } catch { gmName = 'Your Game Master'; }
      }
      const mode = cfg(env).mode;
      for (const uid of followers) {
        await notifyPlayer(env, mode, uid, 'new_campaign', slug, `${gmName} posted a new game`, `${title} just went up on ${gmName}'s page. Take a look and grab a seat.`);
      }
    }
  }

  return json({ ...view(row, self), published: !!row.published, reserved: RESERVED_SLUGS.has(row.slug), ...(row.owner_uid ? { slots: parseSlots(row) } : {}) }, 200, corsHeaders);
}
