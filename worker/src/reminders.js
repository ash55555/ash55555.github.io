// Reminder emails. 24 hours before each session, every player who is playing it gets
// a short, friendly reminder with the game and the time in their own time zone.
// Ash gets one summary email per session (who is playing, who skipped, billing).

import { loadGames, cfg, upcomingFor, iso, gameState, playingCount, escapeHtml, notify, when, gameAt, playerGame } from './pay.js';

const HOUR_MS = 60 * 60 * 1000;
const LEAD_MS = 24 * HOUR_MS;
// Same rate as PLATFORM_FEE_RATE in pay.js, duplicated here (see that file's own comment on why) --
// a brand-new Game Master's players are told about this charge up front, same as anyone else's price.
const PLAYER_FEE_RATE = 0.05;
function priceWithFee(game) {
  if (!game.playerFee) return game.price;
  return Math.round((game.price + Math.round(game.price * PLAYER_FEE_RATE * 100) / 100) * 100) / 100;
}

function untilText(ms) {
  const h = Math.max(0, Math.round(ms / HOUR_MS));
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.floor(h / 24);
  const r = h % 24;
  return `${d} day${d === 1 ? '' : 's'}${r ? ` ${r} hour${r === 1 ? '' : 's'}` : ''}`;
}

// When a player's time zone is not known yet, show the time in a few common zones.
function otherZones(ts) {
  const d = new Date(ts);
  const zones = [['America/New_York', 'New York'], ['America/Los_Angeles', 'Los Angeles'], ['Europe/London', 'London'], ['Europe/Berlin', 'Berlin'], ['Australia/Sydney', 'Sydney']];
  return zones.map(([tz, city]) => {
    try {
      const t = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', weekday: 'short' }).format(d);
      return `${city} ${t}`;
    } catch { return ''; }
  }).filter(Boolean).join(' \u00b7 ');
}

// "Bring a friend" box at the bottom of a reminder, only while the table has open seats.
function friendRow(game, openSeats) {
  const slug = String(game.key || '').split('::')[0];
  const link = slug ? `https://ashtabletop.com/blog/campaign.html?slug=${encodeURIComponent(slug)}` : 'https://ashtabletop.com';
  const group = String(game.title || '').split(', ').slice(1).join(', ') || 'Your table';
  return `<tr><td align="center" style="background:#241a3d;padding:28px 32px">
      <p style="margin:0 0 8px;font-size:20px;font-weight:700;color:#f3eefc">Bring a friend to the table \u{1F37B}</p>
      <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#b9a9d9">${escapeHtml(group)} still has ${openSeats} open seat${openSeats === 1 ? '' : 's'}. Share the link with someone who'd love to play with you.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td style="background:#9b6dff;border-radius:12px"><a href="${link}" style="display:inline-block;background:#9b6dff;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;padding:12px 26px;border-radius:12px">Share the Campaign</a></td></tr></table>
    </td></tr>`;
}

export function playerEmail({ name, game, ts, tz, msLeft, openSeats = 0, others = [] }) {
  const w = when(ts, tz);
  const hours = Math.max(1, Math.round(msLeft / HOUR_MS) >= 23 ? 24 : Math.round(msLeft / HOUR_MS));
  const inText = hours === 24 ? 'in 24 hours' : `in ${hours} hour${hours === 1 ? '' : 's'}`;
  return `<!doctype html><html><body style="margin:0;background:#120b1c;padding:24px 12px;font-family:Arial,Helvetica,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
   <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#1c1230;border-radius:20px;overflow:hidden;border:1px solid #3a2a5c">
    <tr><td style="padding:28px 32px 10px;background:linear-gradient(135deg,#3b2a6d,#1c1230)">
      <p style="margin:0;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#f2b84f;font-weight:700">Ash Tabletop</p>
      <h1 style="margin:8px 0 0;font-size:26px;line-height:1.2;color:#ffffff">Game reminder</h1>
    </td></tr>
    <tr><td style="padding:20px 32px 30px;color:#d9cdf2;font-size:16px;line-height:1.55">
      <p style="margin:0 0 16px">Hi ${escapeHtml(name || 'there')}, your game is ${escapeHtml(inText)}.</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#2a1d47;border-radius:14px;border:1px solid #4a3877"><tr><td style="padding:18px 20px">
        <p style="margin:0;font-size:13px;color:#b9a9d9;text-transform:uppercase;letter-spacing:.08em;font-weight:700">${escapeHtml(game.title)}</p>
        <p style="margin:6px 0 2px;font-size:22px;color:#ffffff;font-weight:700">${escapeHtml(w.day)}</p>
        <p style="margin:0;font-size:20px;color:#f2b84f;font-weight:700">${escapeHtml(w.time)}</p>
        <div style="border-top:1px solid #4a3877;margin:16px 0 12px"></div>
        <p style="margin:0;font-size:12px;color:#b9a9d9;text-transform:uppercase;letter-spacing:.08em;font-weight:700">\u{1F9D9} Who's playing \u00b7 ${others.length + 1} player${others.length ? 's' : ''}${game.max ? ` of ${game.max} seats` : ''}</p>
        <p style="margin:6px 0 0;font-size:15px;color:#ffffff;line-height:1.6">${others.length ? others.map(escapeHtml).join(' \u00b7 ') + ' \u00b7 You' : 'Just you so far'}</p>
      </td></tr></table>
      ${w.known ? '' : `<p style="margin:10px 0 0;font-size:13px;color:#b9a9d9">${escapeHtml(otherZones(ts))}</p><p style="margin:4px 0 0;font-size:12px;color:#7d6f9c">Visit ashtabletop.com while signed in and future emails will show your own local time.</p>`}
      <p style="margin:18px 0 0;font-size:14px;color:#b9a9d9">If billing is on for this game, your card is charged $${escapeHtml(String(priceWithFee(game)))} one hour after the session starts. Can't make it? You can skip this session any time up to 1 hour before it starts, and you won't be charged.</p>
      <p style="margin:16px 0 0"><a href="https://ashtabletop.com/profile.html#me-schedule" style="display:inline-block;background:#f2b84f;color:#241407;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:999px">See my schedule or skip</a></p>
      <p style="margin:22px 0 0">See you at the table. Roll well!</p>
    </td></tr>
    ${openSeats > 0 ? friendRow(game, openSeats) : ''}
   </table>
  </td></tr></table></body></html>`;
}

export async function runReminders(env, sendEmail) {
  if (env.REMINDERS === 'off') return { skipped: 'reminders are off' };
  const mode = cfg(env).mode;
  if (mode !== 'live') return { skipped: 'reminders only go out in real-money mode' };
  let games;
  try { games = await loadGames(env, true); } catch (err) { return { skipped: 'could not read the schedule' }; }

  const now = new Date();
  const report = { players: 0, admin: 0 };
  const adminProfile = await env.DB.prepare('SELECT tz FROM profiles WHERE uid=?').bind(env.ADMIN_UID).first();
  const adminTz = (adminProfile && adminProfile.tz) || '';

  for (const [key, game] of Object.entries(games)) {
    if (!game.enabled) continue;
    const next = (await upcomingFor(env, mode, key, game, now, 1))[0];
    if (!next) continue;
    const msLeft = next.getTime() - now.getTime();
    if (msLeft > LEAD_MS || msLeft < 30 * 60 * 1000) continue;
    const ts = iso(next);

    const players = (await env.DB.prepare(
      `SELECT p.uid, p.email, p.name AS pname, p.joined_at, p.price_override, p.seats, pr.name, pr.tz
       FROM players p LEFT JOIN profiles pr ON pr.uid = p.uid
       WHERE p.mode=? AND p.game=? AND p.status='active'`).bind(mode, key).all()).results;
    const skips = new Set((await env.DB.prepare('SELECT uid FROM skips WHERE mode=? AND game=? AND session_ts=?').bind(mode, key, ts).all()).results.map((r) => r.uid));
    const gs = await gameState(env, mode, key);
    const playing = await playingCount(env, mode, key, game, ts);
    const billed = gs.running && gs.startedAt && ts > gs.startedAt;
    const enough = playing >= game.chargeMin;
    const priced = gameAt(game, ts); // what this very session costs
    const openSeats = Math.max(0, (game.max || 0) - (game.legacyFilled || 0) - players.length);
    // First names only for the player emails, never an email address.
    const shownName = (p) => String(p.name || p.pname || '').trim();
    const playingForEmail = players.filter((p) => !skips.has(p.uid));
    const playingNames = [];
    const skippedNames = [];
    for (const p of players) {
      const name = p.name || p.pname || p.email;
      if (skips.has(p.uid)) { skippedNames.push(name); continue; }
      playingNames.push(name);
      if (p.joined_at && new Date(p.joined_at).getTime() > now.getTime() - 2 * HOUR_MS) continue; // just joined, they know
      const claim = await env.DB.prepare('INSERT OR IGNORE INTO reminders (mode, game, session_ts, uid, sent_at) VALUES (?,?,?,?,?)').bind(mode, key, ts, p.uid, iso(now)).run();
      if (!claim.meta || claim.meta.changes !== 1) continue;
      try {
        await sendEmail(env, p.email, `Reminder: ${game.title} is in 24 hours`,
          playerEmail({ name: p.name || p.pname, game: playerGame(priced, p), ts, tz: p.tz, msLeft, openSeats,
            others: playingForEmail.filter((o) => o.uid !== p.uid).map(shownName).filter(Boolean) }));
        report.players++;
      } catch (err) { console.error('reminder email failed', p.email, err && err.message); }
    }

    // One summary for Ash per session.
    const adminClaim = await env.DB.prepare('INSERT OR IGNORE INTO reminders (mode, game, session_ts, uid, sent_at) VALUES (?,?,?,?,?)').bind(mode, key, ts, '__admin__', iso(now)).run();
    if (adminClaim.meta && adminClaim.meta.changes === 1 && (players.length || game.legacyFilled)) {
      const w = when(ts, adminTz);
      await notify(env, sendEmail, mode, 'reminder', key, `${game.title}: session in about ${untilText(msLeft)}`,
        `${w.day} at ${w.time}.\n` +
        `Playing (${playingNames.length} booked online${game.legacyFilled ? ` + ${game.legacyFilled} on PayPal` : ''}): ${playingNames.join(', ') || 'nobody booked online'}.\n` +
        (skippedNames.length ? `Skipping: ${skippedNames.join(', ')}.\n` : '') +
        (billed ? (enough ? `Billing is on: $${priced.price} each, one hour after it starts.` : `Billing is on, but only ${playing} ${playing === 1 ? 'is' : 'are'} playing and your minimum is ${game.chargeMin}, so nobody will be charged.`) : `Billing has not been started for this game.`));
      report.admin++;
    }
  }
  return report;
}
