// Link previews. Facebook, Discord, Roll20 and the rest read a page's <head> without running its
// scripts, and GitHub Pages sends the very same campaign.html (and gm.html) for every ?slug=, so a
// shared link used to preview with the site's generic text and Ash's own picture, whoever's game it was.
// This runs in front of those two pages only (see routes in wrangler.toml): it fetches the real page
// and fills in that one game's title, hook and banner, or that one Game Master's name, tagline and
// picture. Every game and every Game Master, now and later, gets their own preview with nothing to set
// up. If anything goes wrong the page is sent exactly as it was.

const API = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev';
const SITE = 'https://ashtabletop.com';
const NEUTRAL_IMAGE = SITE + '/medie/review-email-banner.jpg';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const oneLine = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

// Replaces each tag's content in the page head, and adds any tag the page does not have yet.
export function fillHead(html, m) {
  const end = html.indexOf('</head>');
  if (end < 0) return html;
  let head = html.slice(0, end);
  const set = (re, tag) => { head = re.test(head) ? head.replace(re, tag) : head + tag + '\n'; };
  set(/<title>[^<]*<\/title>/, `<title>${esc(m.title)}</title>`);
  set(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(m.desc)}">`);
  set(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${esc(m.title)}">`);
  set(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${esc(m.desc)}">`);
  set(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${esc(m.url)}">`);
  set(/<meta property="og:image" content="[^"]*">/, `<meta property="og:image" content="${esc(m.image)}">`);
  set(/<meta name="twitter:card" content="[^"]*">/, `<meta name="twitter:card" content="${m.large ? 'summary_large_image' : 'summary'}">`);
  set(/<meta name="twitter:title" content="[^"]*">/, `<meta name="twitter:title" content="${esc(m.title)}">`);
  set(/<meta name="twitter:description" content="[^"]*">/, `<meta name="twitter:description" content="${esc(m.desc)}">`);
  set(/<meta name="twitter:image" content="[^"]*">/, `<meta name="twitter:image" content="${esc(m.image)}">`);
  return head + html.slice(end);
}

async function campaignMeta(env, slug) {
  const row = await env.DB.prepare('SELECT title, eyebrow, hook, banner_id FROM campaign_content WHERE slug=? AND published=1').bind(slug).first();
  if (!row) return null;
  return {
    title: `${oneLine(row.title, 90)} | Ash Tabletop`,
    desc: oneLine(row.hook || row.eyebrow || 'A tabletop game you can book at Ash Tabletop.', 300),
    image: row.banner_id ? `${API}/content/banner/${row.banner_id}` : NEUTRAL_IMAGE,
    url: `${SITE}/blog/campaign.html?slug=${slug}`,
    large: true,
  };
}

async function gmMeta(env, slug) {
  if (slug === 'ash') return null; // Ash's own page already says who she is
  const row = await env.DB.prepare('SELECT data FROM gm_profiles WHERE slug=?').bind(slug).first();
  if (!row) return null;
  let p = {};
  try { p = JSON.parse(row.data || '{}'); } catch { p = {}; }
  const name = oneLine(p.name, 60) || 'Game Master';
  return {
    title: `${name} | Game Master at Ash Tabletop`,
    desc: oneLine(p.tagline || p.bio || `Meet ${name} and book a seat at their table.`, 300),
    image: gmAvatar(p) ? `${API}/gm/avatar/${slug}` : NEUTRAL_IMAGE,
    url: `${SITE}/gm.html?slug=${slug}`,
    large: false,
  };
}

// A Game Master's picture, stored with their profile as a data: URL.
export function gmAvatar(p) {
  return /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec((p && p.avatar) || '');
}

export async function handleGmAvatar(env, slug) {
  if (!/^[a-z0-9-]{1,40}$/.test(slug)) return new Response('Not found', { status: 404 });
  const row = await env.DB.prepare('SELECT data FROM gm_profiles WHERE slug=?').bind(slug).first();
  let p = {};
  try { p = JSON.parse((row && row.data) || '{}'); } catch { p = {}; }
  const m = gmAvatar(p);
  if (!m) return new Response('Not found', { status: 404 });
  const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
  return new Response(bytes, { status: 200, headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=3600' } });
}

// Requests for ashtabletop.com itself. Only the two shared pages are changed; anything else is passed
// straight through to GitHub Pages.
export async function handleSitePage(request, env) {
  const url = new URL(request.url);
  const kind = url.pathname === '/blog/campaign.html' ? 'campaign' : url.pathname === '/gm.html' ? 'gm' : null;
  const slug = url.searchParams.get('slug') || '';
  if (!kind || request.method !== 'GET' || !/^[a-z0-9-]{1,80}$/.test(slug)) return fetch(request);
  // Always ask GitHub for the whole page. Facebook's crawler asks for "part" of it (a Range request) and
  // browsers ask "has it changed?"; either way GitHub would answer with a 206 or 304 that cannot be filled in.
  const headers0 = new Headers(request.headers);
  ['range', 'if-range', 'if-none-match', 'if-modified-since'].forEach((h) => headers0.delete(h));
  const page = await fetch(new Request(request.url, { method: 'GET', headers: headers0 }));
  if (page.status !== 200) return page;
  const html = await page.text();
  const headers = new Headers(page.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('etag');
  try {
    const meta = kind === 'campaign' ? await campaignMeta(env, slug) : await gmMeta(env, slug);
    return new Response(meta ? fillHead(html, meta) : html, { status: 200, headers });
  } catch {
    return new Response(html, { status: 200, headers });
  }
}
