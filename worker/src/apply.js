// Applications from people who want to run games on Ash Tabletop (apply.html).
//
// Anyone can send one, signed in or not. A signed-in applicant's account is attached, so Ash can
// answer them in the site's own Messages instead of from her personal email. Only Ash (ADMIN_UID)
// can read them, in the Applications tab of admin.html.

import { verifyUser, cfg, notify, notifyPlayer, escapeHtml } from './pay.js';

const EXPERIENCE = ['Less than a year', '1 to 2 years', '3 to 5 years', '6 to 10 years', 'More than 10 years'];
const PAID = ['Yes, regularly', 'A few times', 'Not yet'];
const PER_HOUR = 3;

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders } });
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// A short list of picks: each one cleaned, empty ones and repeats dropped.
function cleanList(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  const out = [];
  v.forEach((x) => {
    const s = clean(x, maxLen);
    if (s && out.indexOf(s) === -1 && out.length < maxItems) out.push(s);
  });
  return out;
}

function cleanLink(v) {
  const s = clean(v, 300);
  if (!s) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
  } catch { return ''; }
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function view(r) {
  let a = {};
  try { a = JSON.parse(r.answers || '{}') || {}; } catch { a = {}; }
  return {
    id: r.id, createdAt: r.created_at, name: r.name, email: r.email, status: r.status, hasAccount: !!r.uid, uid: r.uid || null,
    experience: a.experience || '', systems: a.systems || [], platforms: a.platforms || [], languages: a.languages || [],
    paid: a.paid || '', about: a.about || '', link: a.link || '', timezone: a.timezone || '',
  };
}

export async function handleApply(request, env, corsHeaders, origin, action, sendEmail, verify = verifyUser) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  if (action === 'submit') {
    if (body.website) return json({ ok: true }, 200, corsHeaders); // a hidden field only bots fill in

    // Signed in: the account (and its verified email) come with the application.
    let uid = null, accountEmail = '';
    if (body.idToken) {
      try {
        const user = await verify(env, body.idToken);
        uid = user.sub;
        accountEmail = String(user.email || '').toLowerCase();
      } catch { return json({ error: 'Your sign-in has expired. Please refresh the page and try again.' }, 401, corsHeaders); }
    }

    const name = clean(body.name, 80);
    const email = (accountEmail || clean(body.email, 120)).toLowerCase();
    const experience = EXPERIENCE.indexOf(body.experience) !== -1 ? body.experience : '';
    const systems = cleanList(body.systems, 15, 40);
    const platforms = cleanList(body.platforms, 15, 40);
    const languages = cleanList(body.languages, 10, 30);
    const paid = PAID.indexOf(body.paid) !== -1 ? body.paid : '';
    const about = clean(body.about, 2000);
    const link = cleanLink(body.link);
    const timezone = clean(body.timezone, 60);

    if (name.length < 2) return json({ error: 'Please tell us your name.' }, 400, corsHeaders);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: 'Please enter a valid email address.' }, 400, corsHeaders);
    if (!experience) return json({ error: 'Please pick how long you have been a Game Master.' }, 400, corsHeaders);
    if (!systems.length) return json({ error: 'Please pick at least one system you love to run.' }, 400, corsHeaders);
    if (about.length < 20) return json({ error: 'Please tell us a little about your table (a couple of sentences is plenty).' }, 400, corsHeaders);
    if (body.adult !== true) return json({ error: 'Please confirm you are 18 or older.' }, 400, corsHeaders);

    const ip = request.headers.get('CF-Connecting-IP') || '';
    const ipHash = await sha256('apply:' + ip + ':' + (env.ADMIN_UID || ''));
    const since = new Date(Date.now() - 3600000).toISOString();
    const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM gm_applications WHERE (ip_hash=? OR email=?) AND created_at > ?').bind(ipHash, email, since).first();
    if (recent && recent.n >= PER_HOUR) return json({ error: 'We just got your application, so we already have it. If you need to change something, try again in an hour.' }, 429, corsHeaders);

    const id = randomHex(12);
    const now = new Date().toISOString();
    const answers = { experience, systems, platforms, languages, paid, about, link, timezone };
    await env.DB.prepare('INSERT INTO gm_applications (id, created_at, name, email, answers, status, uid, ip_hash) VALUES (?,?,?,?,?,?,?,?)')
      .bind(id, now, name, email, JSON.stringify(answers), 'new', uid, ipHash).run();

    await notify(env, sendEmail, cfg(env).mode, 'gm_application', null, `New GM application: ${name}`,
      `${name} wants to run games on Ash Tabletop. ${experience} as a Game Master, loves running ${systems.slice(0, 3).join(', ')}. Open the Applications tab in your admin page to read it.`);
    return json({ ok: true }, 200, corsHeaders);
  }

  // Everything below is Ash's alone.
  if (!body.idToken) return json({ error: 'Please sign in again.' }, 401, corsHeaders);
  let user;
  try { user = await verify(env, body.idToken); } catch { return json({ error: 'Please sign in again.' }, 401, corsHeaders); }
  if (user.sub !== env.ADMIN_UID) return json({ error: 'Not authorized' }, 403, corsHeaders);

  if (action === 'admin/list') {
    const rows = (await env.DB.prepare('SELECT * FROM gm_applications ORDER BY created_at DESC LIMIT 300').all()).results;
    return json({ applications: rows.map(view) }, 200, corsHeaders);
  }

  // Ash's answer. Accepted: they get an email with the agreement to sign, and once they sign it they are let
  // in by themselves (see acceptIfKnown in gm.js). Not accepted: nothing is sent, so Ash can write in their own words.
  if (action === 'admin/decide') {
    if (typeof body.accept !== 'boolean') return json({ error: 'Accept or not?' }, 400, corsHeaders);
    const row = await env.DB.prepare('SELECT id, name, email, uid, status FROM gm_applications WHERE id=?').bind(String(body.id || '')).first();
    if (!row) return json({ error: 'That application could not be found.' }, 404, corsHeaders);
    const to = body.accept ? 'accepted' : 'declined';
    const res = await env.DB.prepare('UPDATE gm_applications SET status=? WHERE id=? AND status<>?').bind(to, row.id, to).run();
    if (body.accept && res.meta && res.meta.changes === 1) {
      if (row.uid) await notifyPlayer(env, cfg(env).mode, row.uid, 'gm_accepted', null, 'Your Game Master application was accepted', 'Check your email for the agreement to sign. After that, your GM Dashboard opens.');
      if (sendEmail) {
        try {
          await sendEmail(env, row.email, 'Your Game Master application was accepted', `<h2 style="margin:0 0 12px">Good news, ${escapeHtml(row.name)}!</h2>
            <p style="line-height:1.55">Ash would love to have you as a Game Master on Ash Tabletop. One step is left: read and sign the Game Master Agreement${row.uid ? ', signed in with the account you applied with' : ' using this same email address'}.</p>
            <p><a href="https://ashtabletop.com/dm-agreement.html" style="display:inline-block;background:#f2b84f;color:#241407;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:700">Read and sign the agreement</a></p>`);
        } catch (err) { console.error('application accepted email failed', err && err.message); return json({ ok: true, status: to, emailed: false }, 200, corsHeaders); }
      }
    }
    return json({ ok: true, status: to, emailed: body.accept }, 200, corsHeaders);
  }

  // new -> read once Ash has looked at the list; read <-> archived from the buttons on each one.
  if (action === 'admin/status') {
    const status = ['read', 'archived'].indexOf(body.status) !== -1 ? body.status : '';
    if (!status) return json({ error: 'Unknown status.' }, 400, corsHeaders);
    if (body.allNew === true && status === 'read') {
      await env.DB.prepare("UPDATE gm_applications SET status='read' WHERE status='new'").run();
      return json({ ok: true }, 200, corsHeaders);
    }
    const id = String(body.id || '');
    if (!/^[a-f0-9]{24}$/.test(id)) return json({ error: 'That application could not be found.' }, 404, corsHeaders);
    await env.DB.prepare('UPDATE gm_applications SET status=? WHERE id=?').bind(status, id).run();
    return json({ ok: true }, 200, corsHeaders);
  }

  return json({ error: 'Not found' }, 404, corsHeaders);
}
