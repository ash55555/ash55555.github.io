// Whether each campaign is listed for players on the public site, and if not, why. The homepage and
// the Game Master's own Campaigns tab both use this one rule, so a game is never shown as live in one
// place and hidden in the other, and a Game Master can always see what is keeping a game off the site.
import { cfg, loadGames, upcoming } from './pay.js';
import { gmPayoutAccount } from './connect.js';
import { gmStripeRecipientPayoutAccount } from './stripe.js';

// Whether players can book a campaign right now. Ash's own campaigns are paid to the platform, so
// they always can, except a play-by-post game on Stripe: joining one still pays through Whop (pbp.js),
// so nobody can join it until that moves to Stripe. A Game Master's campaign needs their payment
// account for that campaign's provider to be fully ready.
export async function gmGameBookable(env, row) {
  if (row.type === 'pbp' && row.provider === 'stripe') return false;
  if (!row.owner_uid) return true;
  if (row.provider === 'stripe') return !!(await gmStripeRecipientPayoutAccount(env, row.owner_uid));
  return !!(await gmPayoutAccount(env, row.owner_uid));
}

// rows: campaign_content rows with slug, type, provider, owner_uid and (optionally) published.
// Returns { [slug]: { live: true } } or { [slug]: { live: false, reason } } where reason is one of:
//   draft        not published yet
//   pbp-stripe   play-by-post on Stripe, joining is not open yet
//   payouts      the Game Master's Stripe payout setup is not finished
//   whop         an older game on Whop, and the Game Master's Whop account is not ready
//   no-sessions  no session time that is still to come
//   full         every group is full (it comes back by itself when a seat opens)
// opts: games (loadGames result) and online (seats taken per slot) when the caller already has them,
// fresh: true to skip the one-minute schedule cache (the dashboard, right after a Game Master saves).
export async function listingStatus(env, rows, opts = {}) {
  const now = opts.now || new Date();
  const all = opts.games || await loadGames(env, !!opts.fresh);
  let online = opts.online;
  if (!online) {
    online = {};
    (await env.DB.prepare("SELECT game, SUM(seats) AS n FROM players WHERE mode=? AND status='active' GROUP BY game").bind(cfg(env).mode).all())
      .results.forEach((r) => { online[r.game] = r.n; });
  }
  const openOf = (g) => Math.max(0, g.max - g.legacyFilled - (online[g.key] || 0));
  const out = {};
  for (const r of rows) {
    const type = r.type === 'oneshot' || r.type === 'pbp' ? r.type : 'campaign';
    if (r.published === 0 || r.published === false) { out[r.slug] = { live: false, reason: 'draft' }; continue; }
    if (!(await gmGameBookable(env, r))) {
      out[r.slug] = { live: false, reason: type === 'pbp' && r.provider === 'stripe' ? 'pbp-stripe' : r.provider === 'stripe' ? 'payouts' : 'whop' };
      continue;
    }
    if (type === 'pbp') { out[r.slug] = { live: true }; continue; }
    const slots = Object.values(all).filter((g) => (g.key === r.slug || g.key.startsWith(r.slug + '::')) && g.enabled);
    const coming = slots.filter((g) => upcoming(g, now, 1)[0]);
    if (!coming.length) { out[r.slug] = { live: false, reason: 'no-sessions' }; continue; }
    const first = slots[0];
    const opensLater = first.openMode === 'date' && first.openAt && new Date(`${first.openAt}T00:00:00Z`).getTime() > now.getTime();
    if (!opensLater && !coming.some((g) => openOf(g) > 0)) { out[r.slug] = { live: false, reason: 'full' }; continue; }
    out[r.slug] = { live: true };
  }
  return out;
}
